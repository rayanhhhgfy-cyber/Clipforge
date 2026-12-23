# ClipForge import backend + bgutil PO-token provider (same container).
# YouTube bot-checks datacenter IPs; the PO token provider mints tokens
# locally so yt-dlp requests look legitimate without cookies.
FROM node:22-bookworm-slim AS pot-build
RUN apt-get update && apt-get install -y --no-install-recommends \
      git python3 make g++ pkg-config \
      libcairo2-dev libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev \
 && git clone --single-branch --branch 2.0.2 --depth 1 \
      https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /pot-src \
 && cd /pot-src/server && npm ci && npx tsc && npm prune --omit=dev \
 && rm -rf /var/lib/apt/lists/*

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates \
      libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 \
 && pip3 install --break-system-packages --no-cache-dir \
      yt-dlp bgutil-ytdlp-pot-provider==2.0.2 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=pot-build /pot-src/server /pot
WORKDIR /app
COPY server.js package.json ./
ENV PORT=10000
EXPOSE 10000
CMD ["sh", "-c", "node /pot/build/main.js --port 4416 & exec node server.js"]
