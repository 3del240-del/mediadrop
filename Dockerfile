# MediDrop runs yt-dlp + ffmpeg, so it needs a real container, not serverless.
# Build: docker build -t mediadrop .   Run: docker run -p 3000:3000 mediadrop
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg python3 python3-pip ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp moves fast; rebuild this image regularly (see README).
RUN pip3 install --no-cache-dir --break-system-packages -U yt-dlp

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public

ENV NODE_ENV=production
ENV PORT=10000
EXPOSE 10000

CMD ["node", "server/index.js"]
