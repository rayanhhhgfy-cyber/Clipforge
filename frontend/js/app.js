/**
 * ClipForge AI — application orchestration (100% client-side).
 * Pipeline: file -> audio decode -> Whisper words -> scored clips ->
 * face-centred crop plans -> ffmpeg.wasm renders with burned-in ASS captions.
 * No server, no uploads, no API keys. Every failure path surfaces an
 * honest message + log line instead of faking a result.
 */
import { t, applyLang, getLang } from './i18n.js?v=5';
import {
  buildCandidates, selectClips, fallbackCandidate, recommendedCount,
} from './scoring.js?v=5';
import { buildASS } from './captions.js?v=5';
import { extractAudio16k, transcribe } from './transcriber.js?v=5';
import { trackFaces } from './face-tracker.js?v=5';
import { loadFFmpeg, writeInput, removeInput, renderClip, muxAudioVideo } from './ffmpeg-engine.js?v=5';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const state = {
  sourceFile: null,      // Blob
  sourceName: '',
  sourceURL: null,
  meta: null,            // { duration, width, height }
  processing: false,
  inputWritten: false,
  lastClips: [],         // clip objects enriched with blob/url/plan
  lastSettings: null,
  lastPositions: [],
  lastSummary: null,     // { n, dur, time }
  stagePct: { audio: 0, transcribe: 0, scoring: 0, face: 0, render: 0 },
  currentStage: null,
  startedAt: 0,
};

/* ---------------- helpers ---------------- */

function fmtClock(sec) {
  sec = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

function fmtSize(bytes) {
  const b = Number(bytes) || 0;
  if (b > 1024 * 1024 * 1024) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b > 1024 * 1024) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  if (b > 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

function sanitize(text, max = 48) {
  return String(text || '')
    .replace(/[\\/:*?"<>|#]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max);
}

let toastTimer = null;
function toast(msg, type = '') {
  const wrap = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${type ? 'is-' + type : ''}`;
  el.textContent = msg;
  wrap.appendChild(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), 4600);
}

function log(msg, cls = '') {
  const list = $('#logList');
  const li = document.createElement('li');
  if (cls) li.className = cls;
  const elapsed = state.startedAt ? fmtClock((Date.now() - state.startedAt) / 1000) : '0:00';
  li.textContent = `[${elapsed}] ${msg}`;
  list.appendChild(li);
  while (list.children.length > 260) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

function showError(msg) {
  const box = $('#errorBox');
  $('#errorText').textContent = msg;
  box.hidden = false;
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function setStep(n) {
  $$('.step').forEach((el) => {
    const s = Number(el.dataset.step);
    el.classList.toggle('is-on', s === n);
    el.classList.toggle('is-done', s < n);
  });
}

/* ---------------- stages ---------------- */

const stageEls = {};
function initStages() {
  $$('.stage').forEach((el) => { stageEls[el.dataset.stage] = el; });
}
const STAGE_WEIGHTS = { audio: 12, transcribe: 36, scoring: 6, face: 10, render: 36 };

function setStage(name, mode, pct = null, detail = '') {
  const el = stageEls[name];
  if (!el) return;
  el.classList.toggle('is-run', mode === 'run');
  el.classList.toggle('is-done', mode === 'done');
  if (mode === 'err') el.classList.add('is-error');
  else el.classList.remove('is-error');
  if (pct != null) {
    state.stagePct[name] = Math.max(0, Math.min(100, pct));
    el.querySelector('.stage-bar i').style.width = `${state.stagePct[name]}%`;
  }
  if (detail) el.querySelector('.stage-detail').textContent = detail;
  if (mode === 'run') state.currentStage = name;
  updateOverall();
}

function updateOverall() {
  let total = 0;
  for (const [k, w] of Object.entries(STAGE_WEIGHTS)) total += (state.stagePct[k] / 100) * w;
  total = Math.round(total);
  $('#overallBar').style.width = `${total}%`;
  $('#overallPct').textContent = `${total}%`;
}

function resetStages() {
  for (const k of Object.keys(state.stagePct)) state.stagePct[k] = 0;
  for (const el of Object.values(stageEls)) {
    el.classList.remove('is-run', 'is-done', 'is-error');
    el.querySelector('.stage-bar i').style.width = '0%';
    el.querySelector('.stage-detail').textContent = '';
  }
  updateOverall();
}

/* ---------------- settings readers ---------------- */

function makeChoiceGroup(containerId, onChange) {
  const wrap = document.getElementById(containerId);
  if (!wrap) return () => null;
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-value]');
    if (!btn) return;
    $$('[data-value]', wrap).forEach((b) => {
      b.classList.toggle('is-active', b === btn);
      if (b.hasAttribute('role')) b.setAttribute('aria-checked', String(b === btn));
    });
    onChange?.(btn.dataset.value);
  });
  return () => wrap.querySelector('.is-active')?.dataset.value || null;
}

const getAspect = makeChoiceGroup('aspectGroup');
const getModel = makeChoiceGroup('modelGroup');

function getPosPills() {
  const wrap = $('#capPosPills');
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pos]');
    if (!btn) return;
    $$('.pill', wrap).forEach((b) => b.classList.toggle('is-active', b === btn));
  });
}
function getCapPosition() {
  return $('#capPosPills .pill.is-active')?.dataset.pos || 'bottom';
}

function getLengthSettings() {
  const active = $('#lenPills .pill.is-active')?.dataset.len || '30';
  if (active === 'custom') {
    let min = Number($('#lenMin').value) || 20;
    let max = Number($('#lenMax').value) || 45;
    if (max <= min) max = min + 5;
    return { minDuration: min, maxDuration: max, targetDuration: (min + max) / 2 };
  }
  const L = Number(active) || 30;
  return { minDuration: Math.max(4, Math.round(L * 0.8)), maxDuration: Math.round(L * 1.25), targetDuration: L };
}

function getCount() {
  const n = Number($('#clipsCountNum').value) || 5;
  return Math.max(1, Math.min(30, Math.round(n)));
}

function collectSettings() {
  return {
    count: getCount(),
    length: getLengthSettings(),
    aspect: getAspect() || '9:16',
    model: getModel() || 'base',
    sttLang: (() => { const v = $('#sttLang').value; return (v === 'ar' || v === 'en') ? v : null; })(),
    face: $('#faceEnabled').checked,
    captions: {
      enabled: $('#capEnabled').checked,
      textColor: $('#capTextColor').value || '#ffffff',
      highlightColor: $('#capHighlightColor').value || '#facc15',
      box: $('#capBox').checked,
      fontScale: (Number($('#capFontSize').value) || 100) / 100,
      wordsPerLine: Number($('#capWords').value) || 3,
      position: getCapPosition(),
    },
    title: $('#optTitle').value.trim(),
    tags: $('#optTags').value.trim(),
  };
}

/* ---------------- render plan (crop/scale) ---------------- */

function evenDown(n) { const v = Math.floor(Number(n)); return v % 2 === 0 ? v : v - 1; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function computePlan(meta, aspect, face) {
  const ratios = { '9:16': 9 / 16, '1:1': 1, '16:9': 16 / 9 };
  const caps = { '9:16': [1080, 1920], '1:1': [1080, 1080], '16:9': [1920, 1080] };
  const ratio = ratios[aspect] || 9 / 16;
  const [capW, capH] = caps[aspect] || caps['9:16'];
  const srcW = Math.max(2, meta.width || 1280);
  const srcH = Math.max(2, meta.height || 720);

  let cropW = Math.min(srcW, Math.round(srcH * ratio));
  let cropH = Math.round(cropW / ratio);
  if (cropH > srcH) { cropH = srcH; cropW = Math.round(cropH * ratio); }
  cropW = Math.max(2, evenDown(cropW));
  cropH = Math.max(2, evenDown(cropH));

  // Standard output sizes: 1080x1920 (9:16) whenever the crop carries
  // >=1080px of height (any 1080p source), 720x1280 minimum for HD-ish
  // crops. Lanczos upscale of a 607x1080 crop to 1080x1920 is what every
  // clipping tool ships; rendering at native crop size looked blurry and
  // platforms re-upscale it worse. Tiny sources floor at 540 wide.
  let outW, outH;
  if (cropH >= 1000 || cropW >= 1000) { outW = capW; outH = capH; }
  else if (cropH >= 640) { outW = evenDown(capW * 2 / 3); outH = evenDown(capH * 2 / 3); }
  else {
    const f = Math.min(540 / cropW, capH / cropH, 4);
    outW = Math.max(2, evenDown(cropW * Math.max(1, f)));
    outH = Math.max(2, evenDown(cropH * Math.max(1, f)));
  }

  const cx = face?.cx ?? 0.5;
  const cy = face?.cy ?? 0.5;
  // Face slightly above centre reads better in vertical crops.
  let cropX = evenDown(clamp(Math.round(cx * srcW - cropW / 2), 0, srcW - cropW));
  let cropY = evenDown(clamp(Math.round(cy * srcH - cropH * 0.38), 0, Math.max(0, srcH - cropH)));
  if (cropX < 0) cropX = 0;
  if (cropY < 0) cropY = 0;

  return { cropX, cropY, cropW, cropH, outW, outH };
}

function captionFontSize(plan, scale) {
  const base = plan.outH * (plan.outW < plan.outH ? 0.052 : 0.062);
  return Math.max(18, Math.round(base * (scale || 1)));
}

/* ---------------- source handling ---------------- */

const SUPPORTED_EXT_RE = /\.(mp4|mov|webm|m4v|mkv)$/i;

async function setSourceFile(blob, name) {
  if (!blob || blob.size === 0) { toast(t('errFileType'), 'err'); return; }
  const looksVideo = /^video\//.test(blob.type || '') || SUPPORTED_EXT_RE.test(name || '');
  if (!looksVideo && blob.type !== 'application/octet-stream') {
    // Still attempt: some direct links serve generic types. Metadata load decides.
    log(t('errFileType'));
  }

  // Revoke previous preview URL.
  if (state.sourceURL) URL.revokeObjectURL(state.sourceURL);
  for (const c of state.lastClips) { if (c.blobUrl) URL.revokeObjectURL(c.blobUrl); }
  state.lastClips = [];

  const preview = $('#sourcePreview');
  const url = URL.createObjectURL(blob);
  state.sourceURL = url;
  preview.src = url;

  try {
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('metadata timeout')), 20000);
      preview.addEventListener('loadedmetadata', () => { clearTimeout(to); resolve(); }, { once: true });
      preview.addEventListener('error', () => { clearTimeout(to); reject(new Error('metadata error')); }, { once: true });
    });
  } catch (_) {
    toast(t('errFileType'), 'err');
    log(t('errFileType'), 'log-err');
    URL.revokeObjectURL(url);
    state.sourceURL = null;
    preview.removeAttribute('src');
    return;
  }

  state.sourceFile = blob;
  state.sourceName = name || 'video.mp4';
  state.meta = {
    duration: Number(preview.duration) || 0,
    width: preview.videoWidth || 0,
    height: preview.videoHeight || 0,
  };

  $('#fileName').textContent = state.sourceName;
  refreshFileMeta();

  const warn = $('#fileWarn');
  if (blob.size > 500 * 1024 * 1024) {
    warn.textContent = t('warnLarge', { size: fmtSize(blob.size) });
    warn.hidden = false;
  } else warn.hidden = true;

  $('#dropZone').hidden = true;
  $('#fileInfo').hidden = false;
  $('#resultsSection').hidden = true;
  $('#progressPanel').hidden = true;
  $('#errorBox').hidden = true;
  setStep(2);

  const rec = recommendedCount(state.meta.duration);
  $('#recClipsVal').textContent = rec ? `(${rec})` : '';
  $('#recHintText').textContent = `${t('durLabel')} ${fmtClock(state.meta.duration)} · ${t('clipsLabel')}: ${rec}`;
  toast(`${t('fileReady')} ✓`, 'ok');
  log(`${t('fileReady')}: ${state.sourceName} (${fmtClock(state.meta.duration)}, ${state.meta.width}×${state.meta.height})`);
}

function refreshFileMeta() {
  if (!state.meta || !state.sourceFile) return;
  $('#fileMetaText').textContent =
    `${t('durLabel')}: ${fmtClock(state.meta.duration)} · ${t('resLabel')}: ${state.meta.width}×${state.meta.height} · ${t('sizeLabel')}: ${fmtSize(state.sourceFile.size)}`;
}

function clearSource() {
  if (state.sourceURL) URL.revokeObjectURL(state.sourceURL);
  state.sourceURL = null;
  state.sourceFile = null;
  state.meta = null;
  for (const c of state.lastClips) { if (c.blobUrl) URL.revokeObjectURL(c.blobUrl); }
  state.lastClips = [];
  const preview = $('#sourcePreview');
  preview.removeAttribute('src');
  try { preview.load(); } catch (_) {}
  $('#fileInfo').hidden = true;
  $('#dropZone').hidden = false;
  $('#fileInput').value = '';
  $('#resultsSection').hidden = true;
  $('#progressPanel').hidden = true;
  $('#errorBox').hidden = true;
  $('#recHintText').textContent = t('recHint');
  $('#recClipsVal').textContent = '';
  setStep(1);
}

function switchSourceTab(which) {
  $$('[data-source-tab]').forEach((b) => {
    const on = b.dataset.sourceTab === which;
    b.classList.toggle('is-active', on);
    b.setAttribute('aria-selected', String(on));
  });
  $('#panelUpload').hidden = which !== 'upload';
  $('#panelYoutube').hidden = which !== 'youtube';
}

/* ---------------- YouTube import (Invidious public mirror) ----------------
 * YouTube itself sends no CORS headers, so a browser cannot fetch its
 * streams directly. Public Invidious instances that enable both API + CORS
 * proxy the adaptive (separate video/audio) streams with
 * Access-Control-Allow-Origin, which the browser CAN fetch. We discover
 * such instances live from api.invidious.io, fall back to a known-good one,
 * download video+audio with parallel byte-range chunks (the proxy throttles
 * single connections), then mux them locally with ffmpeg.wasm. If every
 * mirror fails we say so plainly and the upload / yt-dlp path remains.
 */

function extractYouTubeId(url) {
  const m = String(url || '').match(
    /(?:youtube\.com\/(?:watch\?[^#]*v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/i
  );
  return m ? m[1] : null;
}

let lastYtUrl = '';
const YT_FALLBACK_INSTANCES = ['https://yt.chocolatemoo53.com'];

async function fetchWithTimeout(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctrl.signal }); }
  finally { clearTimeout(to); }
}

async function discoverInvidiousInstances() {
  const found = [];
  try {
    const res = await fetchWithTimeout('https://api.invidious.io/instances.json', 10000);
    if (res.ok) {
      const list = await res.json();
      for (const [, info] of list) {
        if (info && info.type === 'https' && info.cors && info.api && info.uri) {
          found.push(String(info.uri).replace(/\/$/, ''));
        }
      }
    }
  } catch (_) { /* discovery is best-effort; fallback below still applies */ }
  for (const f of YT_FALLBACK_INSTANCES) if (!found.includes(f)) found.push(f);
  return found;
}

function pickFormats(data) {
  const formats = Array.isArray(data?.adaptiveFormats) ? data.adaptiveFormats : [];
  const duration = Number(data?.lengthSeconds) || 0;
  const heightCap = duration > 1200 ? 480 : 720;
  const sizeOf = (f) => Number(f.clen || f.contentLength || 0) || 0;
  const heightOf = (f) => {
    const m = String(f.resolution || f.qualityLabel || '').match(/(\d+)\s*x\s*(\d+)|(\d+)p/);
    return m ? Number(m[2] || m[3]) : 0;
  };
  const videos = formats
    .filter((f) => /^video\/mp4/.test(f.type || '') && /avc1/.test(f.type || ''))
    .map((f) => ({ f, h: heightOf(f), size: sizeOf(f) }))
    .filter((v) => v.h > 0)
    .sort((a, b) => b.h - a.h);
  const audios = formats
    .filter((f) => /^audio\/mp4/.test(f.type || ''))
    .map((f) => ({ f, size: sizeOf(f), bitrate: Number(f.bitrate) || 0 }))
    .sort((a, b) => b.bitrate - a.bitrate);
  if (!videos.length || !audios.length) return null;
  const audio = audios[0];
  // Highest resolution within cap whose total size fits the browser budget.
  const BUDGET = 500 * 1024 * 1024;
  let video = videos.find((v) => v.h <= heightCap && (!v.size || v.size + audio.size <= BUDGET))
    || videos.filter((v) => v.h <= heightCap).pop()
    || videos[videos.length - 1];
  return { video: video.f, audio: audio.f, height: video.h,
           totalSize: (video.size || 0) + (audio.size || 0), duration };
}

/** Download one proxied stream with parallel range chunks + progress. */
async function downloadStream(url, totalSize, onBytes) {
  const CHUNK = 4 * 1024 * 1024;
  if (!totalSize || totalSize <= CHUNK) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    onBytes(blob.size);
    return blob;
  }
  const parts = new Array(Math.ceil(totalSize / CHUNK));
  let next = 0;
  async function worker() {
    for (;;) {
      const i = next++;
      if (i >= parts.length) return;
      const startB = i * CHUNK;
      const endB = Math.min(totalSize - 1, startB + CHUNK - 1);
      let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await fetch(url, { headers: { Range: `bytes=${startB}-${endB}` } });
          if (res.status === 200 && i === 0) {
            // Proxy ignored Range and sent the whole file: take it all.
            const blob = await res.blob();
            parts[0] = blob;
            next = parts.length;
            onBytes(blob.size);
            return;
          }
          if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
          parts[i] = await res.blob();
          onBytes(parts[i].size);
          lastErr = null;
          break;
        } catch (e) { lastErr = e; }
      }
      if (lastErr) throw lastErr;
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, parts.length) }, worker));
  const filled = parts.filter(Boolean);
  if (filled.length === 1 && filled[0].size >= totalSize) return filled[0];
  if (filled.length !== parts.length) throw new Error('incomplete download');
  return new Blob(filled, { type: 'application/octet-stream' });
}


/* ---- ClipForge import backend (Railway, free tier) ----
 * Primary path: our own yt-dlp server. It sleeps when idle, so we poll
 * /health with an honest "waking" status before POSTing the download.
 * The deployed Railway domain is set here once the service is live;
 * ?backend=https://<name>.up.railway.app overrides it for testing. */
const BACKEND_URL = (() => {
  const q = new URLSearchParams(location.search).get('backend');
  if (q && /^https:\/\/[a-z0-9-]+\.(up\.railway\.app|onrender\.com)$/.test(q)) return q;
  if (q && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(q)) return q;
  return 'https://clipforge-import-production.up.railway.app';
})();

async function importViaBackend(id, setProg) {
  // Wake the free server (cold start can take ~50s).
  const deadline = Date.now() + 120_000;
  let awake = false;
  while (Date.now() < deadline) {
    try {
      const h = await fetchWithTimeout(`${BACKEND_URL}/health`, 15000);
      if (h.ok) { awake = true; break; }
    } catch (_) {}
    setProg(4, t('ytWaking'));
    await new Promise((r) => setTimeout(r, 4000));
  }
  if (!awake) throw new Error('import server did not wake up');
  setProg(8, t('ytServerDl'));
  log(t('ytServerDl'));
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 15 * 60_000);
  let res;
  try {
    res = await fetch(`${BACKEND_URL}/api/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: `https://www.youtube.com/watch?v=${id}` }),
      signal: ctrl.signal,
    });
  } finally { clearTimeout(to); }
  if (!res.ok) {
    let msg = `server HTTP ${res.status}`;
    try { msg = (await res.json())?.error || msg; } catch (_) {}
    throw new Error(msg);
  }
  const total = Number(res.headers.get('content-length')) || 0;
  const titleHdr = res.headers.get('x-video-title');
  const serverTitle = titleHdr ? decodeURIComponent(titleHdr) : '';
  const reader = res.body?.getReader();
  let blob;
  if (reader) {
    const chunks = []; let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); received += value.length;
      if (total > 0) {
        setProg(10 + 85 * Math.min(1, received / total),
                `${t('ytDownloading')} ${fmtSize(received)} / ${fmtSize(total)}`);
      } else {
        setProg(50, `${t('ytDownloading')} ${fmtSize(received)}`);
      }
    }
    blob = new Blob(chunks, { type: 'video/mp4' });
  } else {
    blob = await res.blob();
  }
  if (!blob || blob.size < 10000) throw new Error('server returned an empty file');
  return { blob, title: serverTitle };
}

async function importYouTube() {
  const url = $('#ytUrl').value.trim();
  const id = extractYouTubeId(url);
  if (!id) { toast(t('errYtInvalid'), 'err'); showError(t('errYtInvalid')); return; }
  lastYtUrl = url.replace(/"/g, "'");
  $('#ytCmd').textContent =
    `yt-dlp -f "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]" "${lastYtUrl}"`;
  const btn = $('#ytFetchBtn');
  const wrap = $('#ytProgressWrap'), bar = $('#ytBar'), pct = $('#ytPct'), status = $('#ytStatus');
  btn.disabled = true;
  wrap.hidden = false;
  const setProg = (p, msg) => {
    bar.style.width = `${Math.max(0, Math.min(100, Math.round(p)))}%`;
    pct.textContent = `${Math.round(p)}%`;
    if (msg) status.textContent = msg;
  };
  setProg(2, t('ytConnecting'));

  // Preview (title/thumb) — best effort, never blocks the import.
  let title = `YouTube — ${id}`;
  try {
    const oembed = `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + id)}&format=json`;
    const res = await fetchWithTimeout(oembed, 10000);
    if (res.ok) {
      const data = await res.json();
      title = data?.title || title;
      $('#ytAuthor').textContent = data?.author_name || '';
    }
  } catch (_) {}
  $('#ytThumb').src = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  $('#ytTitle').textContent = title;
  $('#ytInfo').hidden = false;

  try {
    // Primary: our Railway backend (guaranteed path). Fallback: mirrors.
    try {
      const { blob, title: serverTitle } = await importViaBackend(id, setProg);
      if (serverTitle) { title = serverTitle; $('#ytTitle').textContent = title; }
      setProg(100, t('ytDone'));
      log(t('ytDone'));
      toast(`${t('ytDone')} ✓`, 'ok');
      switchSourceTab('upload');
      await setSourceFile(blob, `${sanitize(title) || id}.mp4`);
      return;
    } catch (be) {
      log(`backend: ${be?.message || be}`, 'log-err');
      setProg(5, t('ytConnecting'));
    }
    const instances = await discoverInvidiousInstances();
    let lastErr = null;
    for (const inst of instances) {
      try {
        log(`${t('ytTryingMirror')} ${new URL(inst).hostname}…`);
        const res = await fetchWithTimeout(`${inst}/api/v1/videos/${id}`, 25000);
        if (!res.ok) throw new Error(`mirror HTTP ${res.status}`);
        const data = await res.json();
        if (data?.error) throw new Error(String(data.error));
        const picked = pickFormats(data);
        if (!picked) throw new Error('no usable mp4 formats');
        if (picked.duration > 7200) throw new Error(t('errYtTooLong'));
        title = data.title || title;
        $('#ytTitle').textContent = title;
        log(`${t('ytFound')}: ${picked.height}p · ${fmtClock(picked.duration)} · ~${fmtSize(picked.totalSize)}`);

        const total = picked.totalSize || 1;
        let received = 0;
        const onBytes = (n) => {
          received += n;
          setProg(5 + 80 * Math.min(1, received / total),
                  `${t('ytDownloading')} ${fmtSize(Math.min(received, total))} / ${fmtSize(total)}`);
        };
        const vUrl = `${inst}/latest_version?id=${id}&itag=${picked.video.itag}&local=true`;
        const aUrl = `${inst}/latest_version?id=${id}&itag=${picked.audio.itag}&local=true`;
        const [videoBlob, audioBlob] = await Promise.all([
          downloadStream(vUrl, Number(picked.video.clen) || 0, onBytes),
          downloadStream(aUrl, Number(picked.audio.clen) || 0, onBytes),
        ]);
        if (videoBlob.size < 10000 || audioBlob.size < 1000) throw new Error('downloaded streams too small');

        setProg(88, t('ytMuxing'));
        log(t('logFfmpeg'));
        await loadFFmpeg({ onLog: () => {} });
        const muxed = await muxAudioVideo(videoBlob, audioBlob);
        setProg(100, t('ytDone'));
        log(t('ytDone'));
        toast(`${t('ytDone')} ✓`, 'ok');
        switchSourceTab('upload');
        await setSourceFile(muxed, `${sanitize(title) || id}.mp4`);
        return;
      } catch (e) {
        lastErr = e;
        log(`${new URL(inst).hostname}: ${e?.message || e}`, 'log-err');
      }
    }
    throw lastErr || new Error('no mirror available');
  } catch (err) {
    console.error(err);
    const msg = err?.message === t('errYtTooLong') ? err.message : t('errYtImport');
    toast(msg, 'err');
    showError(msg);
    log(`${msg} (${err?.message || err})`, 'log-err');
    setProg(0, msg);
  } finally {
    btn.disabled = false;
    setTimeout(() => { wrap.hidden = true; }, 4000);
  }
}

async function copyText(text, okMsg) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg || t('copied'), 'ok');
    return true;
  } catch (_) {
    // Fallback for non-secure contexts.
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      document.execCommand('copy'); ta.remove();
      toast(okMsg || t('copied'), 'ok');
      return true;
    } catch (_) {
      toast(t('errProcess'), 'err');
      return false;
    }
  }
}

async function fetchDirectUrl() {
  const url = $('#directUrl').value.trim();
  if (!/^https?:\/\//i.test(url)) { toast(t('errDirect'), 'err'); showError(t('errDirect')); return; }
  const btn = $('#directFetchBtn');
  const wrap = $('#directProgressWrap'), bar = $('#directBar'), pct = $('#directPct');
  btn.disabled = true;
  wrap.hidden = false;
  bar.style.width = '0%'; pct.textContent = '0%';
  log(t('logDirectStart'));
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || 0;
    const reader = res.body?.getReader();
    let blob;
    if (reader && total > 0) {
      const chunks = []; let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value); received += value.length;
        const p = Math.min(100, Math.round((received / total) * 100));
        bar.style.width = `${p}%`; pct.textContent = `${p}%`;
      }
      blob = new Blob(chunks, { type: res.headers.get('content-type') || 'video/mp4' });
    } else {
      blob = await res.blob();
      bar.style.width = '100%'; pct.textContent = '100%';
    }
    let name = 'video.mp4';
    try {
      const pathName = new URL(url).pathname.split('/').filter(Boolean).pop();
      if (pathName && /\.(mp4|mov|webm|m4v|mkv)$/i.test(pathName)) name = decodeURIComponent(pathName);
    } catch (_) {}
    log(t('logDirectDone'));
    switchSourceTab('upload');
    await setSourceFile(blob, name);
  } catch (err) {
    console.error(err);
    toast(t('errDirect'), 'err');
    showError(t('errDirect'));
    log(`${t('errDirect')} (${err?.message || err})`, 'log-err');
  } finally {
    btn.disabled = false;
    setTimeout(() => { wrap.hidden = true; }, 1200);
  }
}

/* ---------------- clip cards ---------------- */

function clipFilename(clip, settings) {
  const start = String(Math.floor(clip.start)).padStart(3, '0');
  const parts = ['clipforge', `c${clip.rank}`, `${settings.aspect.replace(':', 'x')}`, `${start}s`];
  const titleSlug = sanitize(settings.title, 36);
  if (titleSlug) parts.push(titleSlug);
  const tagsSlug = sanitize((settings.tags || '').replace(/#/g, ' '), 36);
  if (tagsSlug) parts.push(tagsSlug);
  parts.push(`score${Math.round(clip.score)}`);
  return `${parts.join('-')}.mp4`;
}

function createClipCard(clip, settings) {
  const card = document.createElement('article');
  card.className = 'clip-card';
  card.dataset.idx = String(clip.rank - 1);

  const media = document.createElement('div');
  media.className = 'clip-media' + (settings.aspect === '9:16' ? ' vertical' : settings.aspect === '1:1' ? ' square' : '');
  const rendering = document.createElement('div');
  rendering.className = 'clip-rendering';
  const rText = document.createElement('p');
  rText.style.margin = '0 0 8px';
  rText.textContent = t('rendering');
  const rBar = document.createElement('div');
  rBar.className = 'rc-bar';
  const rFill = document.createElement('i');
  rBar.appendChild(rFill);
  rendering.append(rText, rBar);
  media.appendChild(rendering);

  const scoreBadge = document.createElement('span');
  scoreBadge.className = 'score-badge';
  scoreBadge.append(document.createTextNode(`${t('scoreLabel')} `));
  const sb = document.createElement('b');
  sb.textContent = String(Math.round(clip.score));
  const sbSmall = document.createElement('small');
  sbSmall.textContent = '/100';
  scoreBadge.append(sb, sbSmall);

  const rankBadge = document.createElement('span');
  rankBadge.className = 'rank-badge';
  rankBadge.textContent = `${t('rankLabel')} #${clip.rank}`;
  media.append(scoreBadge, rankBadge);

  const body = document.createElement('div');
  body.className = 'clip-body';

  const times = document.createElement('div');
  times.className = 'clip-times';
  const range = document.createElement('span');
  range.dir = 'ltr';
  range.textContent = `${fmtClock(clip.start)} → ${fmtClock(clip.end)}`;
  const dur = document.createElement('span');
  dur.textContent = `${clip.duration.toFixed(1)} ${t('secShort')}`;
  times.append(range, dur);

  const transcript = document.createElement('div');
  transcript.className = 'clip-transcript';
  const trLabel = document.createElement('span');
  trLabel.className = 'tr-label';
  trLabel.textContent = t('transcriptLabel');
  const trText = document.createElement('span');
  trText.setAttribute('dir', 'auto');
  trText.textContent = clip.text;
  transcript.append(trLabel, trText);

  const note = document.createElement('p');
  note.className = 'file-warn';
  note.hidden = true;
  note.style.margin = '0';

  const actions = document.createElement('div');
  actions.className = 'clip-actions';

  const download = document.createElement('a');
  download.className = 'btn btn-primary';
  download.style.opacity = '.45';
  download.style.pointerEvents = 'none';
  download.textContent = t('download');
  download.setAttribute('download', clipFilename(clip, settings));

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn btn-ghost';
  copyBtn.textContent = t('copyText');
  copyBtn.addEventListener('click', () => copyText(clip.text));

  const retryBtn = document.createElement('button');
  retryBtn.type = 'button';
  retryBtn.className = 'btn btn-danger-ghost';
  retryBtn.textContent = t('retryClip');
  retryBtn.hidden = true;
  retryBtn.addEventListener('click', () => renderOneClip(clip.rank - 1));

  actions.append(download, copyBtn, retryBtn);
  body.append(times, transcript, note, actions);
  card.append(media, body);

  return { clip, card, media, rendering, rFill, rText, download, copyBtn, retryBtn, note };
}

function attachRenderedVideo(ref, blob) {
  const { clip } = ref;
  if (clip.blobUrl) URL.revokeObjectURL(clip.blobUrl);
  clip.blob = blob;
  clip.blobUrl = URL.createObjectURL(blob);
  clip.failed = false;
  ref.download.href = clip.blobUrl;
  ref.download.style.opacity = '';
  ref.download.style.pointerEvents = '';
  ref.retryBtn.hidden = true;
  ref.card.classList.remove('is-error');

  const video = document.createElement('video');
  video.controls = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.src = clip.blobUrl;
  ref.media.prepend(video);
  ref.rendering.remove();
}

function markCardError(ref, message) {
  const { clip } = ref;
  clip.failed = true;
  ref.card.classList.add('is-error');
  ref.rText.textContent = t('renderFailed');
  ref.rText.style.color = '#fda4af';
  ref.note.hidden = false;
  ref.note.textContent = message;
  ref.retryBtn.hidden = false;
}

/* ---------------- rendering one clip ---------------- */

async function renderOneClip(idx) {
  const ref = state.cardRefs?.[idx];
  const clip = state.lastClips[idx];
  if (!ref || !clip || state.processing) return;
  const settings = state.lastSettings;
  clip.failed = false;
  ref.retryBtn.disabled = true;
  ref.rText.textContent = t('rendering');
  log(t('logRenderClip', {
    cur: idx + 1, total: state.lastClips.length,
    start: fmtClock(clip.start), end: fmtClock(clip.end),
  }));
  try {
    if (!state.inputWritten) {
      await writeInput(state.sourceFile);
      state.inputWritten = true;
    }
    const blob = await renderClipWithSettings(clip, idx, settings, (p) => {
      ref.rFill.style.width = `${Math.round(p * 100)}%`;
    });
    attachRenderedVideo(ref, blob);
    log(t('logClipDone', { i: idx + 1, size: fmtSize(blob.size) }), 'log-ok');
  } catch (err) {
    if (err?.captionFailed && err.blob) {
      attachRenderedVideo(ref, err.blob);
      ref.note.hidden = false;
      ref.note.textContent = t('warnCaptionFailed');
      log(t('warnCaptionFailed'), 'log-err');
    } else {
      markCardError(ref, err?.message || String(err));
      log(t('logClipFail', { i: idx + 1, err: err?.message || err }), 'log-err');
    }
  } finally {
    ref.retryBtn.disabled = false;
    if (!state.processing && state.inputWritten) {
      await removeInput().catch(() => {});
      state.inputWritten = false;
    }
  }
}

async function renderClipWithSettings(clip, idx, settings, onProgress) {
  const face = state.lastPositions[idx] || { cx: 0.5, cy: 0.5, detected: false };
  const plan = computePlan(state.meta, settings.aspect, face);
  clip.plan = plan;
  let ass = '';
  if (settings.captions.enabled) {
    ass = buildASS(clip.words, {
      width: plan.outW, height: plan.outH, clipStart: clip.start,
      textColor: settings.captions.textColor,
      highlightColor: settings.captions.highlightColor,
      fontSize: captionFontSize(plan, settings.captions.fontScale),
      wordsPerLine: settings.captions.wordsPerLine,
      position: settings.captions.position,
      box: settings.captions.box,
      title: settings.title,
    });
  }
  return renderClip({ clip, plan, assText: ass, onProgress });
}

/* ---------------- main pipeline ---------------- */

async function process() {
  if (state.processing) return;
  if (!state.sourceFile || !state.meta) {
    switchSourceTab('upload');
    toast(t('errNoFile'), 'err');
    showError(t('errNoFile'));
    $('#studio').scrollIntoView({ behavior: 'smooth' });
    return;
  }

  const settings = collectSettings();
  state.processing = true;
  state.startedAt = Date.now();
  const startBtn = $('#startBtn');
  startBtn.disabled = true;
  $('#startSpinner').hidden = false;
  $('#startBtnText').textContent = t('processing');
  $('#progressPanel').hidden = false;
  $('#resultsSection').hidden = true;
  $('#errorBox').hidden = true;
  $('#logList').innerHTML = '';
  resetStages();
  setStep(3);
  $('#progressPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });

  let successCount = 0;
  try {
    /* 1 — audio */
    setStage('audio', 'run', 8, t('stageAudio'));
    log(t('logAudioStart'));
    let { audio, durationSec } = await extractAudio16k(state.sourceFile);
    setStage('audio', 'done', 100, fmtClock(durationSec));
    log(t('logAudioDone', { dur: Math.round(durationSec) }), 'log-ok');

    /* 2 — transcribe */
    setStage('transcribe', 'run', 2, '');
    log(t('logModel', { model: settings.model }));
    let words = await transcribe(audio, {
      modelKey: settings.model,
      language: settings.sttLang,
      onModelProgress: (pct, file) => {
        if (pct != null) setStage('transcribe', 'run', Math.round(pct * 0.6), `${Math.round(pct)}% · ${file || ''}`);
      },
      onSegment: (cur, total) => {
        log(t('logTranscribeSeg', { cur, total }));
        setStage('transcribe', 'run', 60 + Math.round(((cur - 1) / Math.max(1, total)) * 40), `${cur}/${total}`);
      },
    });
    audio = null; // release the (potentially ~200MB) decoded waveform before rendering
    if (!words.length) throw new Error(t('errNoSpeech'));
    setStage('transcribe', 'done', 100, `${words.length}`);
    log(t('logTranscribeDone', { n: words.length }), 'log-ok');

    /* 3 — scoring */
    setStage('scoring', 'run', 40, '');
    const built = buildCandidates(words, settings.length);
    const candidates = built.candidates;
    const cleanWords = built.words;
    words = null;
    log(t('logCandidates', { n: candidates.length }));
    let picked = selectClips(candidates, settings.count);
    if (!picked.length) {
      // Video shorter than the requested minimum: fall back to covering the speech.
      const fb = fallbackCandidate(cleanWords, settings.length.targetDuration);
      picked = fb ? [fb] : [];
    }
    if (!picked.length) throw new Error(t('errNoClips'));
    picked.sort((a, b) => b.score - a.score);
    picked.forEach((c, i) => { c.rank = i + 1; c.failed = false; });
    log(t('logPicked', { n: settings.count, picked: picked.length }), picked.length < settings.count ? '' : 'log-ok');
    setStage('scoring', 'done', 100, `${picked.length}`);
    // Keep words slices needed for captions (candidates already carry them).

    /* 4 — face tracking */
    let positions = picked.map(() => ({ cx: 0.5, cy: 0.5, detected: false, samples: 0 }));
    if (settings.face) {
      setStage('face', 'run', 5, '');
      try {
        const tracked = await trackFaces({
          videoBlob: state.sourceFile,
          clips: picked,
          onProgress: (done, total) => setStage('face', 'run', Math.round((done / total) * 100), `${done}/${total}`),
        });
        if (tracked.error) {
          log(t('logFaceFail'), 'log-err');
          positions = tracked.map((p) => ({ ...p }));
        } else {
          positions = tracked;
          const det = positions.filter((p) => p.detected).length;
          log(t('logFace', { detected: det, total: picked.length }), det ? 'log-ok' : '');
        }
      } catch (e) {
        log(`${t('logFaceFail')} (${e?.message || e})`, 'log-err');
      }
      setStage('face', 'done', 100, `${positions.filter((p) => p.detected).length}/${picked.length}`);
    } else {
      setStage('face', 'done', 100, '');
      log(t('logFaceSkip'));
    }
    state.lastPositions = positions;
    state.lastClips = picked;
    state.lastSettings = settings;

    /* 5 — render */
    setStage('render', 'run', 2, '');
    log(t('logFfmpeg'));
    try {
      await loadFFmpeg({
        onLog: (m) => { if (/error|invalid|failed/i.test(m)) log(m.slice(0, 300), 'log-err'); },
      });
    } catch (e) {
      throw new Error(`${t('errFfmpeg')} (${e?.message || e})`);
    }
    log(t('logFfmpegReady'), 'log-ok');
    await writeInput(state.sourceFile);
    state.inputWritten = true;

    $('#resultsSection').hidden = false;
    $('#clipsGrid').innerHTML = '';
    state.cardRefs = picked.map((clip) => {
      const ref = createClipCard(clip, settings);
      $('#clipsGrid').appendChild(ref.card);
      return ref;
    });

    for (let i = 0; i < picked.length; i++) {
      const clip = picked[i];
      const ref = state.cardRefs[i];
      log(t('logRenderClip', {
        cur: i + 1, total: picked.length,
        start: fmtClock(clip.start), end: fmtClock(clip.end),
      }));
      try {
        const blob = await renderClipWithSettings(clip, i, settings, (p) => {
          ref.rFill.style.width = `${Math.round(p * 100)}%`;
          setStage('render', 'run', Math.round(((i + p) / picked.length) * 100), `${i + 1}/${picked.length}`);
        });
        attachRenderedVideo(ref, blob);
        successCount++;
        log(t('logClipDone', { i: i + 1, size: fmtSize(blob.size) }), 'log-ok');
      } catch (err) {
        if (err?.captionFailed && err.blob) {
          attachRenderedVideo(ref, err.blob);
          successCount++;
          ref.note.hidden = false;
          ref.note.textContent = t('warnCaptionFailed');
          log(t('warnCaptionFailed'), 'log-err');
        } else {
          markCardError(ref, err?.message || String(err));
          log(t('logClipFail', { i: i + 1, err: err?.message || err }), 'log-err');
        }
      }
      setStage('render', 'run', Math.round(((i + 1) / picked.length) * 100), `${i + 1}/${picked.length}`);
    }

    await removeInput().catch(() => {});
    state.inputWritten = false;

    if (successCount === 0) throw new Error(t('errProcess'));

    setStage('render', 'done', 100, `${successCount}/${picked.length}`);
    setStep(4);
    log(t('logAllDone'), 'log-ok');
    state.lastSummary = {
      n: successCount,
      dur: fmtClock(state.meta.duration),
      time: Math.round((Date.now() - state.startedAt) / 1000),
    };
    $('#resultsSummary').textContent = t('summaryLine', state.lastSummary);
    $('#resultsSection').scrollIntoView({ behavior: 'smooth', block: 'start' });
    toast(t('logAllDone'), 'ok');
  } catch (err) {
    console.error(err);
    if (state.currentStage) setStage(state.currentStage, 'err', state.stagePct[state.currentStage], '');
    log(err?.message || t('errProcess'), 'log-err');
    showError(err?.message || t('errProcess'));
    if (state.inputWritten) { await removeInput().catch(() => {}); state.inputWritten = false; }
  } finally {
    state.processing = false;
    startBtn.disabled = false;
    $('#startSpinner').hidden = true;
    $('#startBtnText').textContent = t('startBtn');
  }
}

/* ---------------- download all ---------------- */

async function downloadAll() {
  const ready = state.lastClips.filter((c) => c.blobUrl && !c.failed);
  if (!ready.length) { toast(t('errNoClips'), 'err'); return; }
  const settings = state.lastSettings || collectSettings();
  for (const clip of ready) {
    const a = document.createElement('a');
    a.href = clip.blobUrl;
    a.download = clipFilename(clip, settings);
    document.body.appendChild(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, 700));
  }
}

/* ---------------- wiring ---------------- */

function init() {
  initStages();
  applyLang('ar');
  getPosPills();

  // Language toggle
  $$('[data-lang-btn]').forEach((b) => {
    b.addEventListener('click', () => {
      applyLang(b.dataset.langBtn);
      refreshFileMeta();
      if (state.meta) {
        const rec = recommendedCount(state.meta.duration);
        $('#recHintText').textContent = `${t('durLabel')} ${fmtClock(state.meta.duration)} · ${t('clipsLabel')}: ${rec}`;
      } else {
        $('#recHintText').textContent = t('recHint');
      }
      if (state.lastSummary) $('#resultsSummary').textContent = t('summaryLine', state.lastSummary);
      // Rebuild card labels in the new language (cheap: text nodes only).
      for (const ref of state.cardRefs || []) {
        ref.download.textContent = t('download');
        ref.copyBtn.textContent = t('copyText');
        ref.retryBtn.textContent = t('retryClip');
      }
    });
  });

  // Source tabs
  $$('[data-source-tab]').forEach((b) => b.addEventListener('click', () => switchSourceTab(b.dataset.sourceTab)));

  // Dropzone
  const dz = $('#dropZone'), fi = $('#fileInput');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', () => { if (fi.files?.[0]) setSourceFile(fi.files[0], fi.files[0].name); });
  ['dragenter', 'dragover'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add('is-drag'); }));
  ['dragleave', 'drop'].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove('is-drag'); }));
  dz.addEventListener('drop', (e) => {
    e.stopPropagation();
    const f = e.dataTransfer?.files?.[0];
    if (f) setSourceFile(f, f.name);
  });
  // Whole-studio drop (when file info is showing, dropping replaces the file too).
  ['dragover', 'drop'].forEach((ev) => document.addEventListener(ev, (e) => {
    e.preventDefault();
    if (ev === 'drop') {
      const f = e.dataTransfer?.files?.[0];
      if (f && /^video\//.test(f.type || '') && !state.processing) setSourceFile(f, f.name);
    }
  }));

  $('#changeFileBtn').addEventListener('click', () => fi.click());
  $('#removeFileBtn').addEventListener('click', clearSource);

  // YouTube + direct
  $('#ytFetchBtn').addEventListener('click', importYouTube);
  $('#ytUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') importYouTube(); });
  $('#ytCopyBtn').addEventListener('click', () => copyText($('#ytCmd').textContent.trim()));
  $('#directFetchBtn').addEventListener('click', fetchDirectUrl);
  $('#directUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') fetchDirectUrl(); });

  // Count sync
  const range = $('#clipsCountRange'), num = $('#clipsCountNum');
  range.addEventListener('input', () => { num.value = range.value; });
  num.addEventListener('input', () => {
    const v = Math.max(1, Math.min(30, Number(num.value) || 1));
    range.value = v;
  });
  $('#recClipsBtn').addEventListener('click', () => {
    if (!state.meta) { toast(t('recHint'), 'err'); return; }
    const rec = recommendedCount(state.meta.duration);
    range.value = Math.min(20, rec); num.value = rec;
    toast(`${t('clipsLabel')}: ${rec}`, 'ok');
  });

  // Length pills
  $('#lenPills').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-len]');
    if (!btn) return;
    $$('#lenPills .pill').forEach((b) => b.classList.toggle('is-active', b === btn));
    $('#customLenWrap').hidden = btn.dataset.len !== 'custom';
  });
  const lenMin = $('#lenMin'), lenMax = $('#lenMax');
  const syncLen = () => {
    let a = Number(lenMin.value), b = Number(lenMax.value);
    if (b <= a) { b = a + 5; lenMax.value = b; }
    $('#lenMinVal').textContent = a;
    $('#lenMaxVal').textContent = b;
  };
  lenMin.addEventListener('input', syncLen);
  lenMax.addEventListener('input', syncLen);

  // Captions panel
  $('#capEnabled').addEventListener('change', (e) => {
    const off = !e.target.checked;
    $('#capPanel').classList.toggle('is-off', off);
    $$('#capPanel input, #capPanel button').forEach((el) => { el.disabled = off; });
  });
  const bindColor = (id, labelId) => {
    const el = $(id), lab = $(labelId);
    const upd = () => { lab.textContent = el.value.toUpperCase(); };
    el.addEventListener('input', upd); upd();
  };
  bindColor('#capTextColor', '#capTextColorVal');
  bindColor('#capHighlightColor', '#capHighlightColorVal');
  $('#capFontSize').addEventListener('input', (e) => { $('#capFontSizeVal').textContent = e.target.value; });
  $('#capWords').addEventListener('input', (e) => { $('#capWordsVal').textContent = e.target.value; });

  // Main actions
  $('#startBtn').addEventListener('click', process);
  $('#clearLogBtn').addEventListener('click', () => { $('#logList').innerHTML = ''; });
  $('#errorCloseBtn').addEventListener('click', () => { $('#errorBox').hidden = true; });
  $('#downloadAllBtn').addEventListener('click', downloadAll);
  $('#newVideoBtn').addEventListener('click', () => {
    clearSource();
    $('#studio').scrollIntoView({ behavior: 'smooth' });
  });

  log(getLang() === 'ar'
    ? 'ClipForge جاهز — ارفع ملف فيديو أو الصق رابط يوتيوب للبدء. كل المعالجة تتم محلياً في متصفحك.'
    : 'ClipForge is ready — upload a video file or paste a YouTube link to start. All processing is local in your browser.');
}

init();
