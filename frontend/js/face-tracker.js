/**
 * Face tracking with MediaPipe Face Detector (blaze_face_short_range).
 * Samples each clip at ~2fps, takes the median face centre so the crop is
 * stable (no jitter), and falls back to centre crop when no face appears.
 * Everything is best-effort: any failure resolves to centre positions —
 * the caller logs that honestly instead of faking a face.
 */

const MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const WASM_URL =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';

async function loadVision() {
  try {
    return await import(
      /* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs'
    );
  } catch (_) {
    // Fallback: bundled+esm mirror
    return import(
      /* @vite-ignore */ 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/+esm'
    );
  }
}

function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function waitSeeked(video) {
  return new Promise((resolve) => {
    const done = () => { cleanup(); resolve(); };
    const cleanup = () => {
      video.removeEventListener('seeked', done);
      video.removeEventListener('error', done);
    };
    video.addEventListener('seeked', done);
    video.addEventListener('error', done);
    // Safety timeout: never hang a render forever on one seek.
    setTimeout(done, 2500);
  });
}

/**
 * @param {object} args
 * @param {Blob} args.videoBlob
 * @param {Array<{start:number,end:number}>} args.clips
 * @param {(done:number,total:number)=>void} [args.onProgress]
 * @returns {Promise<Array<{cx:number, cy:number, detected:boolean, samples:number}>>}
 *          one entry per clip, cx/cy in 0..1 relative video coords (0.5 = centre).
 */
export async function trackFaces({ videoBlob, clips, onProgress }) {
  const centre = () => ({ cx: 0.5, cy: 0.5, detected: false, samples: 0 });
  const fallbackAll = () => clips.map(centre);

  let detector;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'metadata';
  const url = URL.createObjectURL(videoBlob);
  video.src = url;

  try {
    await new Promise((resolve, reject) => {
      video.addEventListener('loadedmetadata', resolve, { once: true });
      video.addEventListener('error', () => reject(new Error('video load failed')), { once: true });
      setTimeout(() => reject(new Error('video metadata timeout')), 15000);
    });

    const { FaceDetector, FilesetResolver } = await loadVision();
    const fileset = await FilesetResolver.forVisionTasks(WASM_URL);
    detector = await FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
      runningMode: 'IMAGE',
      minDetectionConfidence: 0.5,
    });

    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const scale = Math.min(1, 480 / vw);
    const cw = Math.max(64, Math.round(vw * scale));
    const ch = Math.max(64, Math.round(vh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw; canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const results = [];
    for (let ci = 0; ci < clips.length; ci++) {
      const clip = clips[ci];
      const xs = [], ys = [];
      const dur = Math.max(0.5, clip.end - clip.start);
      // ~2 samples/sec, at least 4, at most 60 per clip.
      const n = Math.max(4, Math.min(60, Math.round(dur * 2)));
      for (let i = 0; i < n; i++) {
        const time = clip.start + (dur * (i + 0.5)) / n;
        try { video.currentTime = Math.min(time, Math.max(0, (video.duration || time) - 0.05)); } catch (_) {}
        await waitSeeked(video);
        // Give the decoder a tick to present the new frame.
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
        try {
          ctx.drawImage(video, 0, 0, cw, ch);
          const res = detector.detect(canvas);
          const dets = res?.detections ?? [];
          let best = null;
          for (const d of dets) {
            const bb = d?.boundingBox;
            if (!bb) continue;
            const area = (bb.width || 0) * (bb.height || 0);
            if (!best || area > best.area) best = { bb, area };
          }
          if (best) {
            xs.push(((best.bb.originX || 0) + (best.bb.width || 0) / 2) / cw);
            ys.push(((best.bb.originY || 0) + (best.bb.height || 0) / 2) / ch);
          }
        } catch (_) { /* skip this sample */ }
      }
      const mx = median(xs), my = median(ys);
      results.push(mx == null
        ? centre()
        : { cx: clamp01(mx), cy: clamp01(my ?? 0.5), detected: true, samples: xs.length });
      onProgress?.(ci + 1, clips.length);
    }
    return results;
  } catch (err) {
    // Honest fallback: caller must log that face detection was unavailable.
    const fb = fallbackAll();
    fb.error = err;
    return fb;
  } finally {
    try { detector?.close?.(); } catch (_) {}
    try { URL.revokeObjectURL(url); } catch (_) {}
    video.removeAttribute('src');
  }
}

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
