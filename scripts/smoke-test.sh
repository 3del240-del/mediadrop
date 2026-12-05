#!/usr/bin/env bash
# Smoke test: starts the server, resolves a URL, downloads it in all three modes,
# builds a sticker, and probes the outputs with ffprobe.
#
#   bash scripts/smoke-test.sh [url] [quality-id]
#   bash scripts/smoke-test.sh https://youtu.be/dQw4w9WgXcQ 720
set -u
cd "$(dirname "$0")/.." || exit 1

URL="${1:-https://www.facebook.com/watch/?v=10153231379946729}"
QID="${2:-}"
PORT="${PORT:-3000}"
WORK_DIR="${WORK_DIR:-/tmp/mediadrop-smoke}"
export PORT WORK_DIR
rm -rf "$WORK_DIR"; mkdir -p "$WORK_DIR"

node server/index.js >/tmp/mediadrop-smoke.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null' EXIT
for _ in $(seq 1 40); do curl -sf "localhost:$PORT/api/health" >/dev/null && break; sleep 0.25; done

api () { curl -s -X POST "localhost:$PORT$1" -H 'content-type: application/json' --data-binary "$2"; }
wait_job () {
  for _ in $(seq 1 120); do
    J=$(curl -s "localhost:$PORT/api/job/$1")
    S=$(printf '%s' "$J" | jq -r .status)
    [ "$S" = done ] || [ "$S" = error ] && { printf '%s' "$J"; return; }
    sleep 1
  done
  echo '{"status":"timeout"}'
}

echo "== resolve"
INFO=$(api /api/resolve "$(jq -nc --arg u "$URL" '{url:$u}')")
printf '%s' "$INFO" | jq -c '{platform: .platform, title: .title, duration: .duration, error: .error,
  qualities: [.qualities[] | {id: .id, label: .label, mb: ((.approxBytes.both // 0) / 1048576 | floor)}]}'
[ -z "$QID" ] && QID=$(printf '%s' "$INFO" | jq -r '.qualities[0].id')

for MODE in both video audio; do
  echo "== download: $MODE ($QID)"
  ID=$(api /api/download "$(jq -nc --arg u "$URL" --arg m "$MODE" --arg q "$QID" '{url:$u, mode:$m, quality:$q}')" | jq -r '.id // empty')
  if [ -z "$ID" ]; then echo "  could not start"; continue; fi
  OUT=$(wait_job "$ID")
  printf '%s' "$OUT" | jq -c '{status: .status, error: .error, fileName: .fileName, size: .size}'
  if [ "$(printf '%s' "$OUT" | jq -r .status)" = done ]; then
    curl -s "localhost:$PORT/api/file/$ID" -o "/tmp/smoke-$MODE.bin"
    ffprobe -v error -show_entries stream=codec_type,codec_name,width,height -of csv=p=0 "/tmp/smoke-$MODE.bin" | sed 's/^/  stream: /'
  fi
done

echo "== sticker"
ID=$(api /api/sticker "$(jq -nc --arg u "$URL" '{url:$u, start:2, duration:3, withAudio:true}')" | jq -r '.id // empty')
OUT=$(wait_job "$ID")
printf '%s' "$OUT" | jq -c '{status: .status, error: .error, size: .size, fits: .fits, audioSize: .audioSize}'
if [ "$(printf '%s' "$OUT" | jq -r .status)" = done ]; then
  curl -s "localhost:$PORT/api/file/$ID" -o /tmp/smoke-sticker.webp
  curl -s "localhost:$PORT/api/audio/$ID" -o /tmp/smoke-sticker.mp3
  file /tmp/smoke-sticker.webp
  ffprobe -v error -show_entries stream=codec_name,duration -of csv=p=0 /tmp/smoke-sticker.mp3 | sed 's/^/  audio: /'
fi

echo "== rejections"
api /api/resolve '{"url":"https://vimeo.com/123"}' | jq -c .
api /api/resolve '{"url":"nope"}' | jq -c .
curl -s "localhost:$PORT/api/job/does-not-exist" | jq -c .
