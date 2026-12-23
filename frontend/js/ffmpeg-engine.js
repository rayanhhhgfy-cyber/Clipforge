/**
 * ffmpeg.wasm engine: cutting, smart crop/scale and ASS caption burn-in.
 * Loaded lazily (core is ~30MB) and cached by the browser.
 * Tries the multi-thread core when cross-origin isolated, otherwise the
 * single-thread core — rendering works either way, just slower.
 */

const FFMPEG_ESM = 'https://cdn.jsdelivr.net/npm/@ffmpeg/ffmpeg@0.12.15/dist/esm/index.js';
const UTIL_ESM = 'https://cdn.jsdelivr.net/npm/@ffmpeg/util@0.12.2/dist/esm/index.js';
// The ffmpeg class worker must be SAME-ORIGIN: workers cannot be cross-origin,
// and its relative imports ("./const.js") break under a Blob URL (the load
// promise then never settles). We vendor the pinned worker files — see
// js/vendor/ffmpeg/ATTRIBUTION.md.
const CLASS_WORKER_URL = new URL('./vendor/ffmpeg/worker.js', import.meta.url).href;
// Bundled caption font (DejaVu Sans Bold: Latin + Arabic). ffmpeg.wasm's
// MEMFS ships no fonts, so libass would otherwise render invisible text.
const FONT_URL = new URL('../assets/fonts/DejaVuSans-Bold.ttf', import.meta.url).href;
const CORE_ST = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
const CORE_MT = 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/esm';

let ffmpeg = null;
let FFmpegCtor = null;
let toBlobURL = null;
let loaded = false;
let loadPromise = null;
let lastLogs = [];

async function loadModules() {
  if (!FFmpegCtor) {
    const mod = await import(/* @vite-ignore */ FFMPEG_ESM);
    FFmpegCtor = mod.FFmpeg;
  }
  if (!toBlobURL) {
    const util = await import(/* @vite-ignore */ UTIL_ESM);
    toBlobURL = util.toBlobURL;
  }
}

async function tryLoad(mt, onLog) {
  const inst = new FFmpegCtor();
  inst.on('log', ({ message }) => { if (message) { lastLogs.push(String(message)); if (lastLogs.length>40) lastLogs.shift(); onLog?.(String(message)); } });
  const base = mt ? CORE_MT : CORE_ST;
  const opts = {
    coreURL: await toBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript'),
    wasmURL: await toBlobURL(`${base}/ffmpeg-core.wasm`, 'application/wasm'),
    classWorkerURL: CLASS_WORKER_URL,
  };
  if (mt) {
    opts.workerURL = await toBlobURL(`${base}/ffmpeg-core.worker.js`, 'text/javascript');
  }
  // Hard timeout: the library never rejects if its worker fails to start,
  // so without an abort a broken core would hang the UI forever.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  try {
    await inst.load(opts, { signal: ctrl.signal });
  } catch (e) {
    try { inst.terminate?.(); } catch (_) {}
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return inst;
}

/**
 * Load ffmpeg (once). onProgress(0..1) is estimated from core-file downloads
 * done by toBlobURL — we surface log lines as they arrive.
 */
export async function loadFFmpeg({ onLog } = {}) {
  if (loaded && ffmpeg) return ffmpeg;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    await loadModules();
    const isolated = typeof window !== 'undefined' && window.crossOriginIsolated;
    // Low-memory / low-core devices: the MT core spawns several WASM workers
    // (each reserving large memory) on top of Whisper's session — the
    // single-thread core is far gentler there and always available.
    const lowResource =
      (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 2) ||
      (typeof navigator !== 'undefined' && (navigator.hardwareConcurrency || 4) <= 2);
    const useMT = false; // MT core Aborted() (OOM) after Whisper+face in real tests; ST is stable everywhere
    if (isolated && lowResource) {
      onLog?.('Low-memory/low-core device detected — using single-thread ffmpeg core for stability.');
    }
    try {
      ffmpeg = await tryLoad(useMT, onLog);
    } catch (mtErr) {
      if (!useMT) throw mtErr;
      onLog?.(`Multi-thread core unavailable (${mtErr?.message || mtErr}); falling back to single-thread core.`);
      ffmpeg = await tryLoad(false, onLog);
    }
    loaded = true;
    return ffmpeg;
  })();
  try { return await loadPromise; }
  catch (e) { loadPromise = null; throw e; }
}

export function isFFmpegLoaded() { return loaded; }

let fontWritten = false;
/** Copy the bundled caption font into the wasm FS (once per load). */
export async function ensureCaptionFont() {
  if (fontWritten || !ffmpeg) return;
  const res = await fetch(FONT_URL);
  if (!res.ok) throw new Error(`caption font fetch failed: HTTP ${res.status}`);
  const data = new Uint8Array(await res.arrayBuffer());
  await ffmpeg.writeFile('font.ttf', data);
  fontWritten = true;
}

/** Write the source video into the wasm FS once; reuse for every clip. */
export async function writeInput(blob, name = 'input.mp4') {
  if (!ffmpeg) throw new Error('ffmpeg not loaded');
  const data = new Uint8Array(await blob.arrayBuffer());
  await ffmpeg.writeFile(name, data);
  return name;
}

export async function removeInput(name = 'input.mp4') {
  try { await ffmpeg?.deleteFile(name); } catch (_) {}
}

/**
 * Render one clip.
 * plan: { cropX, cropY, cropW, cropH, outW, outH }
 * assText: full .ass contents (may be empty string -> no subtitle filter)
 * Resolves to a video/mp4 Blob. Rejects on ffmpeg failure (caller surfaces it).
 */
export async function renderClip({
  clip, plan, assText, inputName = 'input.mp4', outputName = 'output.mp4',
  onProgress,
}) {
  if (!ffmpeg) throw new Error('ffmpeg not loaded');
  const progressHandler = ({ progress }) => {
    if (typeof progress === 'number' && isFinite(progress)) {
      onProgress?.(Math.max(0, Math.min(1, progress)));
    }
  };
  ffmpeg.on('progress', progressHandler);

  const hasSubs = typeof assText === 'string' && assText.includes('[Events]');
  try {
    if (hasSubs) {
      await ensureCaptionFont();
      await ffmpeg.writeFile('captions.ass', assText);
    }
    const crop = `crop=${plan.cropW}:${plan.cropH}:${plan.cropX}:${plan.cropY}`;
    const vfParts = [crop, `scale=${plan.outW}:${plan.outH}:flags=lanczos+accurate_rnd`, 'unsharp=5:5:0.4:5:5:0.0', 'setsar=1'];
    if (hasSubs) vfParts.push('subtitles=captions.ass:fontsdir=/');
    const vf = vfParts.join(',');

    const args = [
      '-ss', String(clip.start.toFixed(3)),
      '-i', inputName,
      '-t', String(clip.duration.toFixed(3)),
      '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '19', '-profile:v', 'high', '-level', '4.1', '-maxrate', '12M', '-bufsize', '24M',
      '-threads', '4',
      '-pix_fmt', 'yuv420p',
      '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000',
      '-c:a', 'aac', '-b:a', '192k', '-ac', '2', '-ar', '48000',
      '-movflags', '+faststart',
      '-y', outputName,
    ];

    let code = await ffmpeg.exec(args);
    if (code !== 0) {
      // One honest retry without subtitles, flagged to the caller via error
      // property on the returned blob wrapper (we throw a typed error instead
      // if even that fails).
      if (hasSubs) {
        const vfNoSub = [crop, `scale=${plan.outW}:${plan.outH}:flags=lanczos+accurate_rnd`, 'unsharp=5:5:0.4:5:5:0.0', 'setsar=1'].join(',');
        const args2 = args.slice();
        args2[args2.indexOf(vf)] = vfNoSub;
        code = await ffmpeg.exec(args2);
        if (code === 0) {
          const data = await ffmpeg.readFile(outputName);
          const clean = new Blob([data], { type: 'video/mp4' });
          try { await ffmpeg.deleteFile(outputName); } catch (_) {}
          try { await ffmpeg.deleteFile('captions.ass'); } catch (_) {}
          const err = new Error('captions-filter-failed');
          err.blob = clean;
          err.captionFailed = true;
          throw err;
        }
      }
      // Last resort: single-thread encode (MT core can die on small frames).
      const args3 = args.slice();
      args3[args3.indexOf('-threads') + 1] = '1';
      if (hasSubs) args3[args3.indexOf(vf)] = [crop, `scale=${plan.outW}:${plan.outH}:flags=lanczos+accurate_rnd`, 'unsharp=5:5:0.4:5:5:0.0', 'setsar=1'].join(',');
      code = await ffmpeg.exec(args3);
      if (code === 0) {
        const data = await ffmpeg.readFile(outputName);
        const blob = new Blob([data], { type: 'video/mp4' });
        try { await ffmpeg.deleteFile(outputName); } catch (_) {}
        if (hasSubs) { const err = new Error('captions-filter-failed'); err.blob = blob; err.captionFailed = true; throw err; }
        return blob;
      }
      throw new Error(`ffmpeg exited with code ${code}: ${lastLogs.slice(-14).join(' | ').slice(-900)}`);
    }

    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data], { type: 'video/mp4' });
    try { await ffmpeg.deleteFile(outputName); } catch (_) {}
    if (hasSubs) { try { await ffmpeg.deleteFile('captions.ass'); } catch (_) {} }
    return blob;
  } finally {
    try { ffmpeg.off('progress', progressHandler); } catch (_) {}
  }
}

/** Mux separate video+audio streams (YouTube adaptive formats) into one MP4. */
export async function muxAudioVideo(videoBlob, audioBlob) {
  if (!ffmpeg) throw new Error('ffmpeg not loaded');
  await ffmpeg.writeFile('yt_video.mp4', new Uint8Array(await videoBlob.arrayBuffer()));
  await ffmpeg.writeFile('yt_audio.m4a', new Uint8Array(await audioBlob.arrayBuffer()));
  try {
    let code = await ffmpeg.exec([
      '-i', 'yt_video.mp4', '-i', 'yt_audio.m4a',
      '-map', '0:v:0', '-map', '1:a:0',
      '-c', 'copy', '-movflags', '+faststart', '-y', 'yt_muxed.mp4',
    ]);
    if (code !== 0) {
      code = await ffmpeg.exec([
        '-i', 'yt_video.mp4', '-i', 'yt_audio.m4a',
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k',
        '-movflags', '+faststart', '-y', 'yt_muxed.mp4',
      ]);
    }
    if (code !== 0) throw new Error(`mux failed (ffmpeg code ${code})`);
    const data = await ffmpeg.readFile('yt_muxed.mp4');
    return new Blob([data], { type: 'video/mp4' });
  } finally {
    for (const f of ['yt_video.mp4', 'yt_audio.m4a', 'yt_muxed.mp4']) {
      try { await ffmpeg.deleteFile(f); } catch (_) {}
    }
  }
}
