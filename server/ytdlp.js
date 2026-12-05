// Thin, safe wrapper around the yt-dlp binary.
// Everything the browser can influence is validated here; the browser never
// gets to hand yt-dlp a raw format string.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';

// ---------------------------------------------------------------- URL checks

const ALLOWED_HOSTS = [
  /^(www\.|m\.|music\.)?youtube\.com$/i,
  /^youtu\.be$/i,
  /^(www\.|m\.|vm\.|vt\.)?tiktok\.com$/i,
  /^(www\.|m\.|web\.|mbasic\.|business\.)?facebook\.com$/i,
  /^fb\.watch$/i,
  /^fb\.me$/i,
];

export function normalizeUrl(raw) {
  if (typeof raw !== 'string') throw badRequest('اللينك مش صح');
  const trimmed = raw.trim();
  if (!trimmed) throw badRequest('حط لينك الفيديو الأول');
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw badRequest('اللينك مش صح. الصقه كامل، مثل https://www.youtube.com/watch?v=...');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw badRequest('اللينك لازم يبدأ بـ http أو https');
  }
  if (!ALLOWED_HOSTS.some((re) => re.test(u.hostname))) {
    throw badRequest('الموقع ده مش مدعوم. المدعوم: يوتيوب، تيك توك، فيسبوك');
  }
  u.protocol = 'https:';
  u.hash = '';
  return u.toString();
}

export function platformOf(url) {
  const h = new URL(url).hostname.toLowerCase();
  if (h.includes('youtu')) return 'youtube';
  if (h.includes('tiktok')) return 'tiktok';
  if (h.includes('facebook') || h.startsWith('fb.')) return 'facebook';
  return 'other';
}

export class HttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export const badRequest = (m) => new HttpError(m, 400);

// ------------------------------------------------------------ process runner

const ANSI = /\x1b\[[0-9;]*m/g;

function cleanError(stderr) {
  const lines = stderr.replace(ANSI, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const err = lines.filter((l) => l.startsWith('ERROR:')).pop() || lines.pop() || 'فشل التحميل';
  return err.replace(/^ERROR:\s*/, '');
}

/** Human-readable, actionable message for the errors people actually hit. */
export function friendlyError(msg) {
  const m = (msg || '').toLowerCase();
  if (m.includes('sign in to confirm') || m.includes('not a bot')) {
    return 'يوتيوب طلب تأكيد إن السيرفر مش بوت. الحل: ملف كوكيز من متصفحك (YTDLP_COOKIES_FILE) أو بروكسي (YTDLP_PROXY). التفاصيل في README.';
  }
  if (m.includes('unexpected response from webpage request')) {
    return 'تيك توك رفض الطلب من سيرفر الاستضافة ده (حجب IP). جرّب تاني، أو حط كوكيز/بروكسي من إعدادات السيرفر.';
  }
  if (m.includes('private') || m.includes('login') || m.includes('sign in')) {
    return 'الفيديو ده خاص أو محتاج تسجيل دخول، فمش ممكن ننزّله.';
  }
  if (m.includes('unavailable') || m.includes('removed') || m.includes('not available')) {
    return 'الفيديو مش متاح (ممكن يكون اتحذف أو متقفل في بلد السيرفر).';
  }
  if (m.includes('max-filesize') || m.includes('larger than max')) {
    return 'حجم الفيديو أكبر من الحد المسموح على السيرفر. اختار جودة أقل.';
  }
  if (m.includes('unsupported url')) {
    return 'اللينك ده مش فيديو مدعوم.';
  }
  if (m.includes('timed out') || m.includes('timeout')) {
    return 'الاتصال بالموقع خد وقت طويل. جرّب تاني.';
  }
  return msg;
}

export function run(cmd, args, { onLine, timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (buf) => {
      const text = buf.toString();
      stdout += text;
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line.replace(ANSI, ''));
    });
    child.stderr.on('data', (buf) => {
      const text = buf.toString();
      stderr += text;
      if (onLine) for (const line of text.split('\n')) if (line.trim()) onLine(line.replace(ANSI, ''));
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `${cmd} مش متسطّب على السيرفر` : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return reject(new Error('العملية خدت وقت أطول من المسموح'));
      if (code === 0) return resolve({ stdout, stderr });
      reject(new Error(cleanError(stderr)));
    });
  });
}

// ------------------------------------------------------------- shared flags

let cookiesPath = null;
export function initCookies(workDir) {
  if (process.env.YTDLP_COOKIES_FILE && fs.existsSync(process.env.YTDLP_COOKIES_FILE)) {
    cookiesPath = process.env.YTDLP_COOKIES_FILE;
  } else if (process.env.YTDLP_COOKIES_B64) {
    // Convenience for hosts that only give you env vars (Render, Fly, Railway).
    const p = path.join(workDir, 'cookies.txt');
    fs.writeFileSync(p, Buffer.from(process.env.YTDLP_COOKIES_B64, 'base64'), { mode: 0o600 });
    cookiesPath = p;
  }
  return cookiesPath;
}

export function commonArgs() {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--no-mtime',
    '--socket-timeout', '20',
    '--retries', '3',
    '--fragment-retries', '3',
    '--playlist-items', '1',
  ].filter(Boolean);
  if (cookiesPath) args.push('--cookies', cookiesPath);
  if (process.env.YTDLP_PROXY) args.push('--proxy', process.env.YTDLP_PROXY);
  // Optional bandwidth cap, e.g. YTDLP_RATE_LIMIT=3M keeps one download from
  // eating the whole box (and keeps long jobs inside the host's timeouts).
  if (process.env.YTDLP_RATE_LIMIT) args.push('--limit-rate', process.env.YTDLP_RATE_LIMIT);
  return args;
}

// ------------------------------------------------------------------- probe

const probeCache = new Map(); // url -> { at, info }
const PROBE_TTL_MS = 10 * 60 * 1000;

function approxSize(f) {
  return Number(f.filesize || f.filesize_approx || 0) || 0;
}

function buildQualities(data) {
  const formats = Array.isArray(data.formats) ? data.formats.filter((f) => f && f.format_id) : [];
  const heights = [...new Set(
    formats
      .filter((f) => f.vcodec && f.vcodec !== 'none' && Number(f.height) > 0)
      .map((f) => Number(f.height)),
  )].sort((a, b) => b - a);

  const audioOnly = formats.filter((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
  const bestAudio = audioOnly.reduce((max, f) => Math.max(max, approxSize(f)), 0);
  const bestAudioExt = audioOnly.sort((a, b) => approxSize(b) - approxSize(a))[0]?.ext || 'm4a';

  const out = [];

  if (heights.length) {
    for (const h of heights) {
      if (h < 144) continue;
      const atHeight = formats.filter((f) => Number(f.height) === h && f.vcodec && f.vcodec !== 'none');
      const best = atHeight.sort((a, b) => (approxSize(b) || (b.tbr || 0)) - (approxSize(a) || (a.tbr || 0)))[0];
      const vSize = best ? approxSize(best) : 0;
      const suffix = h >= 2160 ? ' 4K' : h >= 1440 ? ' 2K' : '';
      out.push({
        id: String(h),
        height: h,
        label: `${h}p${suffix}`,
        // h264/mp4 first: plays everywhere on phones, including iOS.
        selectorBoth: `bv*[height<=${h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=${h}]+ba/b[height<=${h}]`,
        selectorVideo: `bv*[height<=${h}][vcodec^=avc1]/bv*[height<=${h}]/b[height<=${h}]`,
        approxBytes: { both: vSize ? vSize + bestAudio : 0, video: vSize, audio: bestAudio },
      });
    }
  } else {
    // Facebook exposes named streams ("sd", "hd") with no height, no codec and
    // no size at all. Fall back to the format ids themselves.
    const anyCodecInfo = formats.some((f) => f.vcodec || f.acodec);
    const videoExts = ['mp4', 'webm', 'mkv', 'mov'];
    const videos = anyCodecInfo
      ? formats.filter((f) => f.vcodec && f.vcodec !== 'none')
      : formats.filter((f) => videoExts.includes((f.ext || '').toLowerCase()));
    const seen = new Set();
    for (const f of videos) {
      if (seen.has(f.format_id)) continue;
      seen.add(f.format_id);
      const note = (f.format_note || f.format_id || '').toString();
      out.push({
        id: `f:${f.format_id}`,
        height: Number(f.height) || null,
        label: note.length <= 6 ? note.toUpperCase() : note,
        selectorBoth: f.format_id,
        selectorVideo: f.format_id,
        approxBytes: { both: approxSize(f) + bestAudio, video: approxSize(f), audio: bestAudio },
      });
    }
    // HD first when the labels are sd/hd.
    out.sort((a, b) => (/hd/i.test(b.label) ? 1 : 0) - (/hd/i.test(a.label) ? 1 : 0));
  }

  if (!out.length) {
    out.push({
      id: 'best',
      height: null,
      label: 'أعلى جودة',
      selectorBoth: 'bv*+ba/b',
      selectorVideo: 'bv*/b',
      approxBytes: { both: bestAudio, video: 0, audio: bestAudio },
    });
  }

  return { qualities: out.slice(0, 8), audioExt: bestAudioExt, audioBytes: bestAudio };
}

export async function probe(rawUrl) {
  const url = normalizeUrl(rawUrl);
  const cached = probeCache.get(url);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.info;

  const { stdout } = await run(YTDLP, [...commonArgs(), '-J', '--no-progress', url], { timeoutMs: 90_000 });
  const start = stdout.indexOf('{');
  if (start < 0) throw new HttpError('مش عارف أقرا معلومات الفيديو ده', 502);

  let data;
  try {
    data = JSON.parse(stdout.slice(start));
  } catch {
    throw new HttpError('مش عارف أقرا معلومات الفيديو ده', 502);
  }

  const { qualities, audioExt, audioBytes } = buildQualities(data);
  const info = {
    url,
    platform: platformOf(url),
    title: (data.title || 'فيديو').toString().slice(0, 200),
    duration: Number(data.duration) || 0,
    thumbnail: typeof data.thumbnail === 'string' ? data.thumbnail : '',
    uploader: (data.uploader || data.channel || data.uploader_id || '').toString().slice(0, 80),
    isLive: Boolean(data.is_live),
    qualities,
    audio: { ext: audioExt, bytes: audioBytes },
    resolvedAt: Date.now(),
  };
  probeCache.set(url, { at: Date.now(), info });
  return info;
}

export function getQuality(info, id) {
  if (typeof id !== 'string' || !/^(f:[A-Za-z0-9_.-]{1,40}|\d{3,4}|best)$/.test(id)) {
    throw badRequest('جودة مش معروفة');
  }
  const q = info.qualities.find((x) => x.id === id) || info.qualities[0];
  if (!q) throw badRequest('مفيش جودات متاحة للفيديو ده');
  return q;
}

/** Parse `[download]  42.3% of ~ 12.34MiB at ...` lines into a percentage. */
export function parseProgress(line) {
  const m = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
  if (!m) return null;
  const pct = Number(m[1]);
  return Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null;
}
