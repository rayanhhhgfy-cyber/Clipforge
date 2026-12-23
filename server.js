'use strict';
/* ClipForge YouTube import backend.
 * POST /api/download {url}  -> streams merged MP4 (<=720p, <=480p if >20min)
 * GET  /api/download?url=   -> same
 * GET  /api/info?url=       -> {id,title,duration,uploader}
 * GET  /health              -> {ok:true}
 * Only youtube.com/youtu.be video IDs are accepted; the canonical URL is
 * rebuilt server-side, yt-dlp is spawned with execFile args (no shell),
 * temp files are deleted after streaming. Videos are never stored. */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const PORT = process.env.PORT || 10000;
const ALLOWED_ORIGINS = new Set([
  'https://clipforge-rayyan.vercel.app',
  'http://localhost:8123', 'http://127.0.0.1:8123', 'http://localhost:8000', 'http://127.0.0.1:8000',
  'http://localhost:3000', 'http://127.0.0.1:3000',
]);
const MAX_DURATION = 7200;           // 2 hours
const MAX_BYTES = 500 * 1024 * 1024; // 500 MB
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

let cookieFile = null;
if (process.env.YT_COOKIES_B64) {
  cookieFile = path.join(os.tmpdir(), 'yt-cookies.txt');
  fs.writeFileSync(cookieFile, Buffer.from(process.env.YT_COOKIES_B64, 'base64'), { mode: 0o600 });
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length,Content-Type,X-Video-Title,X-Video-Duration,X-Video-Id');
  res.setHeader('Vary', 'Origin');
}
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

/* rate limit: 12 downloads / hour / IP, max 2 concurrent */
const hits = new Map();
let active = 0;
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 3600_000);
  if (arr.length >= 12) { hits.set(ip, arr); return true; }
  arr.push(now); hits.set(ip, arr); return false;
}

function extractId(raw) {
  if (!raw || typeof raw !== 'string' || raw.length > 500) return null;
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (!['https:', 'http:'].includes(u.protocol)) return null;
  const host = u.hostname.toLowerCase().replace(/^www\.|^m\./, '');
  let id = null;
  if (host === 'youtu.be') id = u.pathname.split('/')[1];
  else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') id = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(shorts|live|embed|v)\/([^/?#]+)/);
      if (m) id = m[2];
    }
  } else return null;
  return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}

function baseArgs() {
  const a = ['--no-playlist', '--no-warnings', '--js-runtimes', 'node',
             '--remote-components', 'ejs:github', '--socket-timeout', '30',
             // WebPO clients + always mint a PO token via the local bgutil
             // provider; without fetch_pot=always the player request goes
             // out tokenless and YouTube bot-checks datacenter IPs.
             '--extractor-args', 'youtube:player_client=web_safari,mweb,tv;fetch_pot=always'];
  if (cookieFile) a.push('--cookies', cookieFile);
  return a;
}

function runInfo(id) {
  return new Promise((resolve, reject) => {
    const url = `https://www.youtube.com/watch?v=${id}`;
    execFile(YTDLP, [...baseArgs(), '--dump-single-json', '--skip-download', url],
      { timeout: 120_000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(cleanErr(stderr || err.message)));
        try {
          const d = JSON.parse(stdout);
          resolve({ id, title: d.title || id, duration: Math.round(d.duration || 0), uploader: d.uploader || '' });
        } catch { reject(new Error('Could not read video info')); }
      });
  });
}
function cleanErr(s) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  if (/sign in to confirm|not a bot/i.test(s)) return 'YouTube is asking this server to verify it is not a bot. Try again later or upload the file.';
  if (/private video/i.test(s)) return 'That video is private.';
  if (/unavailable|removed/i.test(s)) return 'That video is unavailable.';
  if (/age/i.test(s)) return 'That video is age-restricted and cannot be imported.';
  return s.slice(0, 300) || 'Download failed';
}

async function handleDownload(req, res, rawUrl) {
  const id = extractId(rawUrl);
  if (!id) return json(res, 400, { error: 'Not a valid YouTube video URL' });
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (rateLimited(ip)) return json(res, 429, { error: 'Too many imports from this connection. Try again in an hour or upload the file.' });
  if (active >= 2) return json(res, 503, { error: 'Server is busy importing other videos. Try again in a minute.' });

  let info;
  try { info = await runInfo(id); }
  catch (e) { return json(res, 502, { error: e.message }); }
  if (info.duration > MAX_DURATION) return json(res, 413, { error: 'Video is over 2 hours.' });

  const height = info.duration > 1200 ? 480 : 720;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipforge-'));
  const outTpl = path.join(dir, 'video.%(ext)s');
  const url = `https://www.youtube.com/watch?v=${id}`;
  const args = [...baseArgs(),
    '--max-filesize', '500M',
    '--concurrent-fragments', '4',
    '--retries', '3', '--fragment-retries', '3',
    // Force H.264 (avc1): AV1/VP9-in-MP4 cannot be decoded by ffmpeg.wasm/Safari.
    '-f', `bv*[height<=${height}][vcodec^=avc1]+ba[ext=m4a]/b[height<=${height}][vcodec^=avc1]/bv*[height<=${height}][ext=mp4][vcodec!*=av01]+ba[ext=m4a]`,
    '--merge-output-format', 'mp4',
    '-o', outTpl, url];

  active++;
  const cleanup = () => { active--; fs.rm(dir, { recursive: true, force: true }, () => {}); };
  const child = spawn(YTDLP, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
  child.stdout.on('data', () => {});
  const killer = setTimeout(() => child.kill('SIGKILL'), 12 * 60_000);
  req.on('close', () => { if (!res.writableEnded) child.kill('SIGKILL'); });

  child.on('error', (e) => { clearTimeout(killer); cleanup(); if (!res.headersSent) json(res, 500, { error: e.message }); });
  child.on('close', (code) => {
    clearTimeout(killer);
    const file = fs.readdirSync(dir).map((f) => path.join(dir, f))
      .find((f) => fs.statSync(f).isFile() && fs.statSync(f).size > 10000);
    if (code !== 0 || !file) {
      cleanup();
      if (!res.headersSent) json(res, 502, { error: cleanErr(stderr) });
      return;
    }
    const size = fs.statSync(file).size;
    if (size > MAX_BYTES) { cleanup(); return json(res, 413, { error: 'Video file is over 500 MB.' }); }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': size,
      'X-Video-Title': encodeURIComponent(info.title),
      'X-Video-Duration': String(info.duration),
      'X-Video-Id': id,
      'Cache-Control': 'no-store',
    });
    const stream = fs.createReadStream(file);
    stream.pipe(res);
    stream.on('close', cleanup);
    res.on('close', () => stream.destroy());
  });
}

const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/health' || u.pathname === '/') {
      return json(res, 200, { ok: true, service: 'clipforge-import', active });
    }
    if (u.pathname === '/api/info' && req.method === 'GET') {
      const id = extractId(u.searchParams.get('url'));
      if (!id) return json(res, 400, { error: 'Not a valid YouTube video URL' });
      try { return json(res, 200, await runInfo(id)); }
      catch (e) { return json(res, 502, { error: e.message }); }
    }
    if (u.pathname === '/api/download' && req.method === 'GET') {
      return await handleDownload(req, res, u.searchParams.get('url'));
    }
    if (u.pathname === '/api/download' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 4096) break; }
      let url = null;
      try { url = JSON.parse(body).url; } catch {}
      return await handleDownload(req, res, url);
    }
    return json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { error: String(e.message || e).slice(0, 300) });
  }
});
server.listen(PORT, () => console.log(`clipforge-import listening on ${PORT}`));
