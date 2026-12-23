/**
 * In-browser Whisper transcription via transformers.js (WebAssembly).
 * No server, no API key. Models are downloaded once from the Hugging Face
 * CDN and cached by the browser (Cache Storage / IndexedDB).
 *
 * Audio is decoded with Web Audio, resampled to mono 16kHz, then fed to
 * Whisper in segments so very long videos don't need one giant inference.
 */

export const WHISPER_MODELS = {
  tiny: { id: 'Xenova/whisper-tiny', label: 'whisper-tiny', approxMB: 40 },
  base: { id: 'Xenova/whisper-base', label: 'whisper-base', approxMB: 140 },
  small: { id: 'Xenova/whisper-small', label: 'whisper-small', approxMB: 500 },
};

const SEGMENT_SEC = 600; // 10-minute segments: progress + bounded memory

/**
 * Decode a video Blob to mono 16kHz Float32Array using Web Audio.
 * Throws with an honest, actionable message if the browser cannot decode it.
 */
export async function extractAudio16k(videoBlob) {
  let arrayBuffer;
  try {
    arrayBuffer = await videoBlob.arrayBuffer();
  } catch (_) {
    throw new Error('Could not read the uploaded file.');
  }

  let decoded;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('This browser has no Web Audio API. Please use Chrome or Edge.');
  const ctx = new AudioCtx();
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch (err) {
    try { await ctx.close(); } catch (_) {}
    throw new Error(
      'The browser could not decode this file’s audio (unsupported codec/container). ' +
      'Try an MP4 with AAC audio, ideally in Chrome/Edge. Original: ' + (err?.message || err)
    );
  }

  const durationSec = decoded.duration;
  const targetLen = Math.ceil(durationSec * 16000);
  let mono;
  try {
    const offline = new OfflineAudioContext(1, targetLen, 16000);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    // Mixdown: connecting a stereo buffer to a mono destination sums channels.
    src.connect(offline.destination);
    src.start();
    const rendered = await offline.startRendering();
    mono = rendered.getChannelData(0).slice();
  } finally {
    try { await ctx.close(); } catch (_) {}
  }
  // Gain-normalize quiet audio: Whisper misses speech in low-volume AAC.
  let peak = 0;
  for (let i = 0; i < mono.length; i += 16) { const a = Math.abs(mono[i]); if (a > peak) peak = a; }
  if (peak > 0.001 && peak < 0.85) {
    const gain = Math.min(0.92 / peak, 12);
    for (let i = 0; i < mono.length; i++) mono[i] = Math.max(-1, Math.min(1, mono[i] * gain));
  }
  return { audio: mono, durationSec };
}

let transformersPromise = null;
async function loadTransformers() {
  if (!transformersPromise) {
    transformersPromise = import(
      /* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js'
    ).catch(() => import(
      /* @vite-ignore */ 'https://unpkg.com/@xenova/transformers@2.17.2/dist/transformers.min.js'
    ));
  }
  return transformersPromise;
}

/**
 * Transcribe Float32Array (16kHz mono).
 * opts: { modelKey, language ('ar'|'en'|null), onModelProgress(pct,file),
 *         onSegment(index,total), onLog(msg) }
 * Resolves to [{ word, start, end }] with absolute timestamps.
 */
export async function transcribe(audio, opts = {}) {
  const modelKey = WHISPER_MODELS[opts.modelKey] ? opts.modelKey : 'base';
  const model = WHISPER_MODELS[modelKey];

  const { pipeline, env } = await loadTransformers();
  if (env) {
    env.allowLocalModels = false; // always fetch from the HF CDN, never a missing local path
    if (env.backends?.onnx?.wasm) {
      // Single-threaded WASM is the safe default; multithreading needs COOP/COEP
      // (we ship those headers, but never *require* them).
      try {
        env.backends.onnx.wasm.numThreads = window.crossOriginIsolated
          ? Math.min(4, navigator.hardwareConcurrency || 2)
          : 1;
      } catch (_) { /* ignore */ }
    }
  }

  const fileProgress = new Map();
  const pipe = await pipeline('automatic-speech-recognition', model.id, {
    quantized: true,
    progress_callback: (p) => {
      if (!opts.onModelProgress || !p) return;
      if (p.status === 'progress' && p.file) {
        fileProgress.set(p.file, Number(p.progress) || 0);
        const vals = [...fileProgress.values()];
        const avg = vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length);
        opts.onModelProgress(avg, p.file);
      } else if (p.status === 'downloading' || p.status === 'download-progress') {
        opts.onModelProgress(null, p.file || '');
      } else if (p.status === 'ready' || p.status === 'done' || p.status === 'initiate') {
        opts.onModelProgress(null, p.file || '');
      }
    },
  });

  const totalSec = audio.length / 16000;
  const segments = Math.max(1, Math.ceil(totalSec / SEGMENT_SEC));
  const allWords = [];

  for (let s = 0; s < segments; s++) {
    const from = Math.floor(s * SEGMENT_SEC * 16000);
    const to = Math.min(audio.length, Math.floor((s + 1) * SEGMENT_SEC * 16000));
    const slice = audio.subarray(from, to);
    const offset = from / 16000;
    opts.onSegment?.(s + 1, segments);

    const runOpts = {
      chunk_length_s: 30,
      stride_length_s: 5,
      return_timestamps: 'word',
    };
    if (opts.language === 'ar' || opts.language === 'en') runOpts.language = opts.language;

    const out = await pipe(slice, runOpts);
    const chunks = Array.isArray(out?.chunks) ? out.chunks : [];
    for (const c of chunks) {
      const text = String(c?.text ?? '').trim();
      if (!text) continue;
      const ts = c.timestamp;
      let start = offset, end = offset;
      if (Array.isArray(ts)) { start = offset + (Number(ts[0]) || 0); end = offset + (Number(ts[1]) || start); }
      if (end <= start) end = start + 0.05;
      allWords.push({ word: text, start, end });
    }
    // Free the slice reference between segments (GC-friendly for long videos).
    void slice;
  }

  allWords.sort((a, b) => a.start - b.start);

  // Whisper's DTW word timestamps can overshoot badly — notably the final
  // word sometimes ends seconds past the audio. Clamp every word to the
  // real audio bounds, a sane max duration, and the next word's start.
  const totalAudioSec = audio.length / 16000;
  const cleaned = [];
  for (let i = 0; i < allWords.length; i++) {
    const w = allWords[i];
    const start = Math.max(0, w.start);
    if (start >= totalAudioSec) continue;
    let end = Math.min(w.end, totalAudioSec, start + 2.0);
    const next = allWords[i + 1];
    if (next && next.start > start) end = Math.min(end, next.start);
    if (end <= start) end = Math.min(totalAudioSec, start + 0.08);
    cleaned.push({ word: w.word, start, end: Math.max(end, start + 0.03) });
  }
  return cleaned;
}
