// Abuse protection. The API is public and unauthenticated, and every download
// costs CPU on the host, so three cheap counters guard it:
//   - jobs per IP per hour
//   - jobs per IP per day
//   - jobs for the whole site per day (the free-tier ceiling)
// All in memory, per process. On a single Render instance that is exactly right.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

const perIpHour = Number(process.env.JOBS_PER_IP_PER_HOUR || 6);
const perIpDay = Number(process.env.JOBS_PER_IP_PER_DAY || 20);
const globalDay = Number(process.env.JOBS_GLOBAL_PER_DAY || 120);

const byIp = new Map(); // ip -> { hour: number[], day: number[] }
let global = []; // timestamps of every accepted job

function prune(list, cutoff) {
  while (list.length && list[0] < cutoff) list.shift();
  return list;
}

function bucket(ip) {
  let b = byIp.get(ip);
  if (!b) {
    b = { hour: [], day: [] };
    byIp.set(ip, b);
  }
  return b;
}

/**
 * Reserve one job slot for this IP.
 * Returns { ok: true } or { ok: false, status, error, retryAfter }.
 * Messages are in Arabic and say what to do, never what broke internally.
 */
export function takeJobSlot(ip) {
  const now = Date.now();
  prune(global, now - DAY);

  if (global.length >= globalDay) {
    return {
      ok: false,
      status: 429,
      retryAfter: 3600,
      error: 'الموقع وصل لحد التحميلات المسموح بيه النهارده. جرّب تاني بكرة.',
    };
  }

  const b = bucket(ip);
  prune(b.hour, now - HOUR);
  prune(b.day, now - DAY);

  if (b.hour.length >= perIpHour) {
    return {
      ok: false,
      status: 429,
      retryAfter: 600,
      error: `وصلت لحد التحميلات المسموحة في الساعة (${perIpHour}). استنى شوية وجرّب تاني.`,
    };
  }
  if (b.day.length >= perIpDay) {
    return {
      ok: false,
      status: 429,
      retryAfter: 3600,
      error: `وصلت لحد التحميلات المسموحة في اليوم (${perIpDay}). جرّب تاني بكرة.`,
    };
  }

  b.hour.push(now);
  b.day.push(now);
  global.push(now);
  return { ok: true };
}

/** Light housekeeping so the maps cannot grow forever. */
setInterval(() => {
  const now = Date.now();
  prune(global, now - DAY);
  for (const [ip, b] of byIp) {
    prune(b.hour, now - HOUR);
    prune(b.day, now - DAY);
    if (!b.hour.length && !b.day.length) byIp.delete(ip);
  }
}, 10 * 60 * 1000).unref();

export function limitInfo() {
  return { perIpHour, perIpDay, globalDay, usedToday: global.length };
}
