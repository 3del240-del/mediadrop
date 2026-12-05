// ffmpeg / ffprobe helpers: strip audio, make animated WebP stickers, extract mp3.

import path from 'node:path';
import fs from 'node:fs';
import { run } from './ytdlp.js';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

export async function probeStreams(file) {
  const { stdout } = await run(FFPROBE, [
    '-v', 'error',
    '-show_entries', 'stream=index,codec_type,codec_name,width,height',
    '-of', 'json',
    file,
  ], { timeoutMs: 30_000 });
  const parsed = JSON.parse(stdout || '{}');
  return Array.isArray(parsed.streams) ? parsed.streams : [];
}

/**
 * Remove the audio track from a downloaded video.
 * Copies the video stream when that is safe, re-encodes only when it is not
 * (webm/vp9 or anything a phone browser would refuse inside mp4).
 */
export async function stripAudio(src, destDir) {
  const streams = await probeStreams(src);
  const video = streams.find((s) => s.codec_type === 'video');
  const dest = path.join(destDir, 'silent.mp4');
  const copyable = video && video.codec_name === 'h264';

  const args = copyable
    ? ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-c:v', 'copy', '-an', '-movflags', '+faststart', dest]
    : ['-hide_banner', '-loglevel', 'error', '-y', '-i', src,
       '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
       '-an', '-movflags', '+faststart', dest];

  await run(FFMPEG, args, { timeoutMs: 8 * 60 * 1000 });
  return dest;
}

/**
 * WhatsApp animated sticker: 512x512, silent, animated WebP, under 500 KB.
 * Steps down quality/fps until it fits.
 */
export async function makeSticker(src, destDir, { start = 0, duration = 3 } = {}) {
  const attempts = [
    { fps: 15, q: 70 },
    { fps: 12, q: 50 },
    { fps: 10, q: 35 },
    { fps: 8, q: 25 },
    { fps: 6, q: 15 },
  ];
  const out = path.join(destDir, 'sticker.webp');
  const filter = (fps) =>
    `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,` +
    `format=rgba,pad=512:512:-1:-1:color=0x00000000`;

  let lastSize = 0;
  for (const a of attempts) {
    await run(FFMPEG, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-ss', String(Math.max(0, start)), '-t', String(duration),
      '-i', src,
      '-an',
      '-vf', filter(a.fps),
      '-c:v', 'libwebp_anim',
      '-lossless', '0',
      '-q:v', String(a.q),
      '-compression_level', '6',
      '-loop', '0',
      out,
    ], { timeoutMs: 4 * 60 * 1000 });
    lastSize = fs.statSync(out).size;
    if (lastSize <= 480 * 1024) break;
  }
  return { file: out, size: lastSize, fits: lastSize <= 500 * 1024 };
}

/** mp3 of a section (or the whole thing when duration is 0). */
export async function extractMp3(src, destDir, { start = 0, duration = 0, name = 'audio.mp3' } = {}) {
  const dest = path.join(destDir, name);
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (start > 0) args.push('-ss', String(start));
  if (duration > 0) args.push('-t', String(duration));
  args.push('-i', src, '-vn', '-c:a', 'libmp3lame', '-q:a', '2', dest);
  await run(FFMPEG, args, { timeoutMs: 5 * 60 * 1000 });
  return dest;
}

export async function durationOf(file) {
  try {
    const { stdout } = await run(FFPROBE, [
      '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
    ], { timeoutMs: 20_000 });
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}
