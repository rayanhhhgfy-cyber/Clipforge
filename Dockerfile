# ClipForge import backend + bgutil PO-token provider (same container).
# YouTube bot-checks datacenter IPs; the PO token provider mints tokens
# locally so yt-dlp requests look legitimate without cookies.
# Provider files come from its official image (Node 26, canvas prebuilt).
FROM brainicism/bgutil-ytdlp-pot-provider:2.0.2 AS pot
FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates \
      libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 \
 && pip3 install --break-system-packages --no-cache-dir \
      yt-dlp bgutil-ytdlp-pot-provider==2.0.2 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=pot /app /pot
WORKDIR /app
COPY server.js package.json ./
ENV PORT=10000
EXPOSE 10000
CMD ["sh", "-c", "node /pot/build/main.js --port 4416 & exec node server.js"]
