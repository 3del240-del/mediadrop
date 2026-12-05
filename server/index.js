// MediDrop — zero-dependency HTTP server.
// Serves the mobile front end and a small JSON API on top of yt-dlp + ffmpeg.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { friendlyError, initCookies, probe, run, YTDLP } from './ytdlp.js';
import {
  WORK_DIR, extraView, fileFor, getJob, jobView, startDownload, startSticker, stats,
} from './jobs.js';
import { limitInfo, takeJobSlot } from './limits.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';

const COOKIES = initCookies(WORK_DIR);

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
};

let ytdlpVersion = 'unknown';
run(YTDLP, ['--version'], { timeoutMs: 20_000 })
  .then(({ stdout }) => { ytdlpVersion = stdout.trim(); })
  .catch(() => {});

// ------------------------------------------------------------------ helpers

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJson(req, limit = 16 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('الطلب كبير أوي');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('الطلب مش JSON صح');
  }
}

// Very small per-IP throttle: the download endpoint spawns heavy processes.
const hits = new Map();
function throttled(ip, max = 40, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + windowMs });
    return false;
  }
  rec.count += 1;
  return rec.count > max;
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function serveFile(res, { path: filePath, mime, name }, { inline = false } = {}) {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'content-type': mime || 'application/octet-stream',
    'content-length': stat.size,
    'content-disposition': inline ? `inline; filename*=UTF-8''${encodeURIComponent(name)}` : contentDisposition(name),
    'cache-control': 'private, max-age=600',
  });
  fs.createReadStream(filePath).pipe(res);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  const ext = path.extname(full).toLowerCase();
  const body = fs.readFileSync(full);
  res.writeHead(200, {
    'content-type': STATIC_MIME[ext] || 'application/octet-stream',
    'content-length': body.length,
    'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
  });
  res.end(body);
}

// ------------------------------------------------------------------- routes

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'x';

  try {
    if (p === '/api/health') {
      return sendJson(res, 200, { ok: true, ytdlp: ytdlpVersion, cookies: Boolean(COOKIES), ...stats(), limits: limitInfo() });
    }

    if (p === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        app: 'MediDrop',
        ytdlp: ytdlpVersion,
        cookies: Boolean(COOKIES),
        proxy: Boolean(process.env.YTDLP_PROXY),
        maxFilesizeMb: Number(process.env.MAX_FILESIZE_MB || 250),
        maxVideoMinutes: Number(process.env.MAX_VIDEO_MINUTES || 90),
        sticker: { maxSeconds: 10, maxBytes: 500 * 1024, size: 512 },
        limits: limitInfo(),
      });
    }

    if (p === '/api/resolve' && req.method === 'POST') {
      if (throttled(ip)) return sendJson(res, 429, { error: 'طلبات كتير في وقت قصير. استنى دقيقة وجرّب.' });
      const body = await readJson(req);
      const info = await probe(body.url);
      return sendJson(res, 200, info);
    }

    if (p === '/api/download' && req.method === 'POST') {
      if (throttled(ip)) return sendJson(res, 429, { error: 'طلبات كتير في وقت قصير. استنى دقيقة وجرّب.' });
      const slot = takeJobSlot(ip);
      if (!slot.ok) {
        res.setHeader('retry-after', String(slot.retryAfter || 600));
        return sendJson(res, slot.status, { error: slot.error });
      }
      const body = await readJson(req);
      const job = await startDownload({ url: body.url, mode: body.mode, quality: body.quality });
      return sendJson(res, 202, jobView(job));
    }

    if (p === '/api/sticker' && req.method === 'POST') {
      if (throttled(ip)) return sendJson(res, 429, { error: 'طلبات كتير في وقت قصير. استنى دقيقة وجرّب.' });
      const slot = takeJobSlot(ip);
      if (!slot.ok) {
        res.setHeader('retry-after', String(slot.retryAfter || 600));
        return sendJson(res, slot.status, { error: slot.error });
      }
      const body = await readJson(req);
      const job = await startSticker({
        url: body.url,
        start: body.start,
        duration: body.duration,
        withAudio: body.withAudio,
      });
      return sendJson(res, 202, jobView(job));
    }

    if (p.startsWith('/api/job/') && req.method === 'GET') {
      const job = getJob(p.slice('/api/job/'.length));
      if (!job) return sendJson(res, 404, { error: 'الشغلة دي مش موجودة أو خلص وقتها' });
      return sendJson(res, 200, { ...jobView(job), ...extraView(job) });
    }

    if (p.startsWith('/api/file/') && req.method === 'GET') {
      const file = fileFor(p.slice('/api/file/'.length));
      if (!file) return sendJson(res, 404, { error: 'الملف مش موجود أو اتمسح' });
      return serveFile(res, file, { inline: url.searchParams.get('inline') === '1' });
    }

    if (p.startsWith('/api/audio/') && req.method === 'GET') {
      const file = fileFor(p.slice('/api/audio/'.length), 'audio');
      if (!file) return sendJson(res, 404, { error: 'الصوت مش موجود' });
      return serveFile(res, file);
    }

    if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'مش موجود' });

    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(res, p);

    res.writeHead(405).end();
  } catch (err) {
    const status = err.status || 400;
    if (status >= 500) console.error('[error]', err);
    if (!res.headersSent) sendJson(res, status, { error: friendlyError(err.message) || 'حصل خطأ' });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`MediDrop on http://${HOST}:${PORT}  (yt-dlp ${ytdlpVersion}, cookies: ${COOKIES ? 'yes' : 'no'})`);
});
