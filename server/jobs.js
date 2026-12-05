// Job manager: a small in-process queue around yt-dlp + ffmpeg.
// Each job owns a folder under WORK_DIR; files are served back by id and
// deleted after JOB_TTL_MINUTES.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  YTDLP, HttpError, badRequest, commonArgs, friendlyError, getQuality,
  normalizeUrl, parseProgress, probe, run,
} from './ytdlp.js';
import { extractMp3, makeSticker, stripAudio } from './media.js';

export const WORK_DIR = process.env.WORK_DIR || path.join(os.tmpdir(), 'mediadrop');
fs.mkdirSync(WORK_DIR, { recursive: true });

const MAX_MB = Number(process.env.MAX_FILESIZE_MB || 250);
const CONCURRENCY = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS || 2));
const QUEUE_LIMIT = Math.max(4, Number(process.env.QUEUE_LIMIT || 20));
const TTL_MIN = Number(process.env.JOB_TTL_MINUTES || 45);
const MAX_MINUTES = Number(process.env.MAX_VIDEO_MINUTES || 90);

const jobs = new Map();
const queue = [];
let running = 0;

const MIME = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.webp': 'image/webp',
};

export function jobView(job) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    stage: job.stage,
    progress: Math.round(job.progress),
    title: job.title || '',
    error: job.error || '',
    size: job.size || 0,
    mime: job.mime || '',
    fileName: job.fileName || '',
    duration: job.duration || 0,
    fileUrl: job.filePath && job.status === 'done' ? `/api/file/${job.id}` : '',
    mode: job.mode || '',
    qualityLabel: job.qualityLabel || '',
  };
}

export function getJob(id) {
  return jobs.get(id);
}

export function stats() {
  return { running, queued: queue.length, jobs: jobs.size };
}

function safeName(title, ext) {
  const base = (title || 'video')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'video';
  return `${base}.${ext}`;
}

function fileIn(dir) {
  const files = fs.readdirSync(dir)
    .filter((f) => f.startsWith('src.'))
    .map((f) => ({ f, size: fs.statSync(path.join(dir, f)).size }))
    .sort((a, b) => b.size - a.size);
  if (!files.length) throw new Error('التحميل خلص من غير ما يطلع ملف');
  return path.join(dir, files[0].f);
}

function schedule(job, task) {
  if (queue.length >= QUEUE_LIMIT) {
    throw new HttpError('السيرفر مشغول دلوقتي، جرّب بعد شوية', 429);
  }
  jobs.set(job.id, job);
  queue.push({ job, task });
  pump();
  return job;
}

function pump() {
  while (running < CONCURRENCY && queue.length) {
    const { job, task } = queue.shift();
    running++;
    job.status = 'running';
    job.stage = 'starting';
    job.startedAt = Date.now();

    task(job)
      .then((result) => {
        job.status = 'done';
        job.stage = 'done';
        job.progress = 100;
        Object.assign(job, result);
        job.finishedAt = Date.now();
      })
      .catch((err) => {
        job.status = 'error';
        job.stage = 'error';
        job.error = friendlyError(err.message || String(err));
        job.finishedAt = Date.now();
      })
      .finally(() => {
        running--;
        pump();
      });
  }
}

function newJob(fields) {
  return {
    id: randomUUID(),
    status: 'queued',
    stage: 'queued',
    progress: 0,
    createdAt: Date.now(),
    ...fields,
  };
}

// ------------------------------------------------------------------ download

export async function startDownload({ url, mode, quality }) {
  const cleanUrl = normalizeUrl(url);
  if (!['audio', 'video', 'both'].includes(mode)) throw badRequest('اختار نوع التحميل');
  const info = await probe(cleanUrl);
  if (info.isLive) throw badRequest('الفيديو ده بث مباشر، مش ممكن تحمّله');
  if (info.duration && info.duration > MAX_MINUTES * 60) {
    throw badRequest(`الفيديو أطول من ${MAX_MINUTES} دقيقة، والحد المسموح على السيرفر ${MAX_MINUTES} دقيقة`);
  }
  const q = getQuality(info, quality);

  const job = newJob({ kind: 'download', url: cleanUrl, mode, qualityId: q.id, qualityLabel: q.label, title: info.title });

  return schedule(job, async (j) => {
    const dir = path.join(WORK_DIR, j.id);
    fs.mkdirSync(dir, { recursive: true });

    const args = [];
    if (j.mode === 'audio') {
      args.push('-f', 'ba/b', '-x', '--audio-format', 'mp3', '--audio-quality', '0');
    } else if (j.mode === 'video') {
      args.push('-f', q.selectorVideo);
    } else {
      args.push('-f', q.selectorBoth, '--merge-output-format', 'mp4');
    }
    args.push(
      ...commonArgs(),
      '--max-filesize', `${MAX_MB}M`,
      '-o', path.join(dir, 'src.%(ext)s'),
      j.url,
    );

    j.stage = 'downloading';
    await run(YTDLP, args, {
      timeoutMs: 15 * 60 * 1000,
      onLine: (line) => {
        const pct = parseProgress(line);
        if (pct !== null) {
          j.progress = pct;
          j.stage = 'downloading';
        } else if (/\[(Merger|ExtractAudio|VideoConvertor|Fixup)/.test(line)) {
          j.stage = 'converting';
          j.progress = 99;
        }
      },
    });

    let file = fileIn(dir);
    j.stage = 'converting';

    if (j.mode === 'video') {
      const silent = await stripAudio(file, dir);
      fs.rmSync(file, { force: true });
      file = silent;
    }

    const ext = path.extname(file).slice(1).toLowerCase();
    j.filePath = file;
    j.size = fs.statSync(file).size;
    j.mime = MIME[`.${ext}`] || 'application/octet-stream';
    j.fileName = safeName(j.title, ext);
    return {};
  });
}

// ------------------------------------------------------------------- sticker

export async function startSticker({ url, start, duration, withAudio }) {
  const cleanUrl = normalizeUrl(url);
  const info = await probe(cleanUrl);
  if (info.isLive) throw badRequest('البث المباشر مش ممكن يتحوّل استيكر');

  const startSec = Math.max(0, Math.min(Number(start) || 0, Math.max(0, (info.duration || 0) - 0.5)));
  const durSec = Math.min(10, Math.max(1, Number(duration) || 3));
  if (info.duration && startSec + durSec > info.duration + 0.5) {
    throw badRequest('المقطع أطول من الفيديو نفسه. قلّل المدة أو حرّك البداية.');
  }

  const job = newJob({
    kind: 'sticker',
    url: cleanUrl,
    title: info.title,
    start: startSec,
    duration: durSec,
    withAudio: Boolean(withAudio),
    qualityLabel: `${durSec} ث`,
  });

  return schedule(job, async (j) => {
    const dir = path.join(WORK_DIR, j.id);
    fs.mkdirSync(dir, { recursive: true });

    j.stage = 'downloading';
    // Stickers are small: 720p is plenty and keeps the download quick.
    await run(YTDLP, [
      '-f', 'bv*[height<=720]+ba/b[height<=720]/b',
      '--merge-output-format', 'mp4',
      ...commonArgs(),
      '--max-filesize', `${Math.min(MAX_MB, 120)}M`,
      '-o', path.join(dir, 'src.%(ext)s'),
      j.url,
    ], {
      timeoutMs: 12 * 60 * 1000,
      onLine: (line) => {
        const pct = parseProgress(line);
        if (pct !== null) j.progress = pct * 0.7;
      },
    });

    const src = fileIn(dir);
    j.stage = 'converting';
    j.progress = 80;

    const sticker = await makeSticker(src, dir, { start: j.start, duration: j.duration });
    j.progress = 92;

    let audioPath = null;
    if (j.withAudio) {
      audioPath = await extractMp3(src, dir, {
        start: j.start,
        duration: j.duration,
        name: 'sticker-audio.mp3',
      });
    }

    j.filePath = sticker.file;
    j.size = sticker.size;
    j.mime = 'image/webp';
    j.fileName = safeName(`${j.title} - sticker`, 'webp');
    j.fits = sticker.fits;
    j.audioUrl = audioPath ? `/api/audio/${j.id}` : '';
    j.audioSize = audioPath ? fs.statSync(audioPath).size : 0;
    j.progress = 100;
    return {};
  });
}

// --------------------------------------------------------------- file access

export function fileFor(id, which = 'video') {
  const job = jobs.get(id);
  if (!job || job.status !== 'done') return null;
  if (which === 'audio') {
    const p = path.join(WORK_DIR, job.id, 'sticker-audio.mp3');
    if (!fs.existsSync(p)) return null;
    return { path: p, mime: 'audio/mpeg', name: safeName(`${job.title} - audio`, 'mp3') };
  }
  if (!job.filePath || !fs.existsSync(job.filePath)) return null;
  return { path: job.filePath, mime: job.mime, name: job.fileName };
}

export function extraView(job) {
  return { audioUrl: job.audioUrl || '', audioSize: job.audioSize || 0, fits: job.fits !== false };
}

// ------------------------------------------------------------------ cleanup

setInterval(() => {
  const cutoff = Date.now() - TTL_MIN * 60 * 1000;
  for (const [id, job] of jobs) {
    if (job.createdAt < cutoff && job.status !== 'running' && job.status !== 'queued') {
      fs.rmSync(path.join(WORK_DIR, id), { recursive: true, force: true });
      jobs.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

export { WORK_DIR as workDir, CONCURRENCY, MAX_MB };
