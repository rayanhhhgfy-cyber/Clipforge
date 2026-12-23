# Vendored: @ffmpeg/ffmpeg@0.12.15 (dist/esm/{worker,const,errors}.js)

These three files are copied verbatim (pinned version 0.12.15) from the
MIT-licensed `@ffmpeg/ffmpeg` package:
https://github.com/ffmpegwasm/ffmpeg — Copyright (c) 2023 Jerome Wu and
ffmpegwasm contributors. MIT License.

Why vendored? The ffmpeg class worker (`worker.js`) uses relative ES
module imports (`./const.js`, `./errors.js`). Browsers cannot create a
cross-origin `Worker` from a CDN URL, and a Blob-URL module worker cannot
resolve those relative imports — `ffmpeg.load()` then hangs forever
(the library registers no worker `onerror` handler). Serving the worker
same-origin from the app's own static files fixes both problems, and it
works identically for the single-thread and multi-thread cores.

Everything else (the FFmpeg class, utils, and the ~30 MB WASM cores) is
loaded from the jsDelivr CDN at runtime. To upgrade: re-copy the three
files from the new version's `dist/esm/` folder.
