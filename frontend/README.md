# ClipForge AI — صانع مقاطع فيديو ذكي ومجاني بالكامل

A completely free, **serverless** AI video-clipping web app. Paste/identify a
YouTube video or upload a file, and ClipForge automatically finds the best
moments, cuts them, tracks the speaker's face, and burns in **TikTok-style
word-by-word captions** (the spoken word is highlighted in real time) — then
lets you download each clip as MP4. Everything runs **in the browser**: no
accounts, no API keys, no server costs, and your files never leave your device.

> Built by **Rayyan Aljamal** — rayanaljamal550@gmail.com

## Quick start

### Option A — Deploy on Vercel (recommended)

1. Push this folder to a Git repo (or drag-and-drop it in the Vercel dashboard).
2. Import it as a **static site** — no build command, no framework preset
   (`framework: null` is already set in `vercel.json`).
3. Deploy. `vercel.json` ships the `Cross-Origin-Opener-Policy` /
   `Cross-Origin-Embedder-Policy: credentialless` headers that let
   ffmpeg's multi-threaded WASM core and Whisper's WASM threads run at full
   speed (the app also works without them, just slower).

### Option B — Run locally

```bash
npm start          # or: node server.cjs
# open http://localhost:8000
```

A tiny zero-dependency server with the right headers + Range support for
video seeking. (`npx serve` also works, but without the COOP/COEP headers
you'll get the slower single-threaded fallback.)

## How it works

```
video file ──► Web Audio decode ──► mono 16 kHz ──► Whisper (transformers.js, WASM)
                                                          │ word timestamps
                                                          ▼
                                          scoring engine (pure JS, unit-tested)
                                          speech energy · hook keywords (AR/EN)
                                          sentence completeness · emotion cues
                                                          ▼
                              clips ──► MediaPipe face detector (median face centre)
                                                          ▼
                    ffmpeg.wasm: crop (± face) → scale → burn ASS captions → MP4 (H.264/AAC)
```

| Concern | Choice | Why |
|---|---|---|
| Transcription | **Whisper** via `@xenova/transformers@2.17.2` (tiny / base / small, quantized WASM) | Real word-level timestamps, Arabic + English, auto language detection, all local |
| Video engine | **ffmpeg.wasm** `@ffmpeg/ffmpeg@0.12.15` + `@ffmpeg/core(-mt)@0.12.10` | Cutting, crop/scale, libass subtitle burn-in, H.264/AAC MP4 output |
| Captions | Generated **ASS** (one Dialogue event per word, active word recoloured) + bundled **DejaVu Sans Bold** font written into the ffmpeg FS (`fontsdir=/`) | True karaoke-style highlight, exact word timings, libass/HarfBuzz shapes Arabic correctly. The font is essential: ffmpeg.wasm ships no fonts, without it captions render invisibly |
| Face tracking | **MediaPipe** Face Detector (`@mediapipe/tasks-vision@0.10.14`) | Samples ~2 fps per clip, median centre = stable crop, centre-crop fallback |
| Clip scoring | Custom engine (`js/scoring.js`) | Energy 25 · keywords 30 · completeness 20 · emotion 15 · length-fit 10 → 0–100 |
| UI | Vanilla HTML/CSS/JS ES modules, **Arabic RTL default** + English toggle | Zero build step, instant on Vercel, deployable anywhere static |
| ffmpeg worker | The pinned `@ffmpeg/ffmpeg@0.12.15` class-worker files are **vendored same-origin** (`js/vendor/ffmpeg/`) | Workers can't be cross-origin, and its relative imports break under a Blob URL (load would hang forever). Core/tests still load the standard CDNs; low-memory devices (`deviceMemory ≤ 2` or ≤2 cores) auto-use the single-thread core |

All third-party code/models load from public CDNs (jsDelivr, Hugging Face,
Google storage for the MediaPipe model) and are cached by the browser.
**There is no backend and no paid service anywhere in this app.**

## The YouTube question — answered honestly

A browser page **cannot** download the raw YouTube media file: YouTube's
CORS policy and bot protection block it, and there is no free, reliable
browser-only workaround. ClipForge therefore does the maximum that is
legally/technically possible client-side:

1. **YouTube tab** validates the link and fetches real metadata
   (title/author via YouTube's public oEmbed endpoint, thumbnail from
   `i.ytimg.com`).
2. It gives you a **copyable `yt-dlp` command** to download the video
   (only for content you own or have rights to) and upload it here —
   the upload path then runs the full pipeline.
3. A **direct MP4 URL** fetcher is included: it works when the host
   allows cross-origin reads, and fails with a clear CORS explanation
   otherwise.

It never fakes a successful download or clip.

## Honest limits

- **Browser-only processing.** You need a reasonably capable device and a
  one-time download: Whisper model (tiny ~40 MB / base ~140 MB / small
  ~500 MB, cached afterwards) and the ffmpeg core (~30 MB per visit,
  browser-cached). First run is slower; later runs reuse the cache.
- **File size / length.** Audio is decoded fully in memory (16 kHz mono
  float ≈ 230 MB per hour of speech) and ffmpeg.wasm holds the source in
  its virtual FS. Under ~500 MB / ~60 min is the comfortable zone;
  larger inputs may slow down or crash the tab. The UI warns above 500 MB.
- **Best browser:** Chrome/Edge (decodeAudioData coverage, WASM threads,
  MediaPipe). Safari works for basic MP4/AAC flows but with limitations,
  and multi-threaded cores need cross-origin isolation.
- **Arabic:** pick the **small** model — tiny/base Arabic is noticeably
  weaker. Word timings for Arabic rely on Whisper + libass/HarfBuzz
  shaping in ffmpeg.wasm.
- **Rendering speed** depends on the device: a 30 s 1080p clip typically
  takes tens of seconds single-threaded, faster multi-threaded.
  On low-resource devices (≤2 GB RAM / ≤2 cores reported by the browser)
  the app automatically selects the gentler single-thread core.
- Word timestamps are clamped to the audio bounds (Whisper's final-word
  timestamp can overshoot by seconds on some clips).
- Lengths are approximate: clips prefer sentence boundaries, so a “30 s”
  clip may be 26–36 s.
- Copyright: only clip videos you own or have permission to use.

## Project structure

```
index.html          UI skeleton (Arabic-first, RTL, all strings data-i18n)
css/styles.css      Dark premium design system, responsive, reduced-motion aware
js/app.js           Orchestration: upload/YT tabs, settings, pipeline, results UI
js/i18n.js          Full AR/EN dictionary + applyLang()
js/transcriber.js   Audio decode/resample + Whisper (segmented, progress)
js/scoring.js       Sentence splitting, candidate scoring, de-overlap selection
js/captions.js      ASS builder (word-by-word highlight), colour/time helpers
js/face-tracker.js  MediaPipe sampling → median face centre per clip
js/ffmpeg-engine.js ffmpeg.wasm load (MT→ST fallback), font install, write/render per clip
js/vendor/ffmpeg/ pinned ffmpeg class-worker (worker/const/errors) — see ATTRIBUTION.md
assets/fonts/      DejaVuSans-Bold.ttf bundled caption font (+ license)
server.cjs          Zero-dep local server (COOP/COEP + Range)
vercel.json         Static deploy + isolation headers
tests/logic.test.mjs  Node tests for scoring + captions (npm test)
```

## Testing

```bash
npm test   # node --test — scoring, selection and ASS generation
```

## Privacy

Your video is decoded, transcribed, tracked and rendered **on your
device only**. Nothing is uploaded anywhere. The only network requests
are library/model downloads from public CDNs and the optional YouTube
oEmbed metadata lookup.

## License

MIT — free to use, modify and deploy. Please keep the footer attribution:
*Made by Rayyan Aljamal — rayanaljamal550@gmail.com*.
