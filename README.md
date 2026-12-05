# MediDrop — سحب

موقع موبايل بسيط: تنزيل فيديوهات من يوتيوب وتيك توك وفيسبوك، بجودات مختلفة، وتلات اختيارات —
صوت بس (MP3)، فيديو من غير صوت، أو فيديو + صوت في نفس الملف — وكمان صانع استيكرات واتساب متحركة.

Mobile-first downloader for YouTube / TikTok / Facebook with three output modes (audio only,
silent video, video+audio), multiple qualities, and a WhatsApp animated sticker maker.

- **Front end:** plain HTML/CSS/JS, no build step, no framework.
- **Back end:** Node 18+ HTTP server, **zero npm dependencies**. It shells out to `yt-dlp` and `ffmpeg`.
- **Why a server at all:** YouTube/TikTok/Facebook cannot be downloaded from the browser (CORS,
  signatures, merging audio+video). The API also keeps the format strings server-side, so the
  browser can never ask yt-dlp for something arbitrary.

```
mediadrop/
├── server/
│   ├── index.js     HTTP server + JSON API + static files
│   ├── jobs.js      in-process job queue, file store, TTL cleanup
│   ├── ytdlp.js     yt-dlp wrapper: URL allowlist, probe, formats, progress
│   └── media.js     ffmpeg: strip audio, animated WebP sticker, mp3
├── public/          index.html · styles.css · app.js · icon.svg · manifest
├── scripts/smoke-test.sh
├── Dockerfile
├── render.yaml
└── .env.example
```

## Run it locally

```bash
# needs: node >= 18, ffmpeg, yt-dlp
brew install ffmpeg yt-dlp        # macOS
# or: pip install -U yt-dlp && sudo apt install ffmpeg   # Linux

cd mediadrop
node server/index.js              # http://localhost:3000
```

No `npm install` — there is nothing to install. Open the page on your phone over your LAN
(`http://<your-ip>:3000`) or in Chrome DevTools device mode.

## Deploy

### Render (what this repo is set up for)

1. Push this folder to a GitHub repo.
2. Render → **New → Blueprint** → pick the repo (`render.yaml` is already there), or
   **New → Web Service → Docker** with `Dockerfile` as the path.
3. Health check path: `/api/health`. Region: Frankfurt is closest to Egypt.
4. Deploy. First build takes ~3 minutes (installs ffmpeg + yt-dlp).

**Cost:** Starter plan ≈ **$7/month** (512 MB RAM, always on). The **free** plan works but the
instance sleeps after 15 min idle (first request after that takes ~30 s) and has a weak CPU, so a
4K merge can time out. No persistent disk is needed: downloads are temp files deleted after
`JOB_TTL_MINUTES`.

### Vercel — why not

Vercel's serverless functions cannot run this: no `ffmpeg`/`yt-dlp` binaries in the runtime, a
~50 MB bundle limit, and a hard execution timeout (10 s on Hobby, 60 s on Pro). Downloading a
720p video and merging audio+video takes longer than that. Vercel can host the **static** front end
(`public/`) pointing at the Render API, but the API itself needs a container host. Same story for
Netlify. Fly.io / Railway / a €4 VPS work the same way as Render (Dockerfile included).

## Environment variables

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` (`10000` in Docker) | HTTP port |
| `MAX_FILESIZE_MB` | `250` | yt-dlp refuses anything bigger |
| `MAX_CONCURRENT_JOBS` | `2` | downloads running at once |
| `QUEUE_LIMIT` | `20` | jobs allowed to wait; beyond that returns 429 |
| `JOB_TTL_MINUTES` | `45` | temp files are deleted this long after the job starts |
| `MAX_VIDEO_MINUTES` | `90` | longer videos are rejected up front |
| `YTDLP_PATH` / `FFMPEG_PATH` / `FFPROBE_PATH` | on `PATH` | custom binary locations |
| `WORK_DIR` | OS temp dir | where downloads land |
| `YTDLP_COOKIES_FILE` | — | path to a `cookies.txt` (fixes YouTube bot checks) |
| `YTDLP_COOKIES_B64` | — | the same file, base64-encoded, for env-var-only hosts |
| `YTDLP_PROXY` | — | e.g. `http://user:pass@host:port` (fixes TikTok IP blocks) |
| `YTDLP_RATE_LIMIT` | — | bandwidth cap per download, e.g. `3M` (keeps one job from eating the box) |
| `JOBS_PER_IP_PER_HOUR` | `6` | jobs one visitor can start per hour |
| `JOBS_PER_IP_PER_DAY` | `20` | jobs one visitor can start per day |
| `JOBS_GLOBAL_PER_DAY` | `120` | jobs the whole site accepts per day (the free-tier ceiling) |

## The two real-world blockers

Both are the platform fighting the server, not bugs in this app. The API reports them in Arabic
with the fix attached.

**1. YouTube "Sign in to confirm you're not a bot."**
YouTube blocks datacenter IPs. Some videos still download; others get the check. Fix: cookies from
a logged-in browser session.

```bash
# In a browser profile that is logged into YouTube, use the "Get cookies.txt LOCALLY"
# extension to export youtube.com cookies, then:
export YTDLP_COOKIES_FILE=/app/cookies.txt
# or, for Render:
base64 -w0 cookies.txt | pbcopy   # paste into YTDLP_COOKIES_B64
```

Use a throwaway Google account, not a main one: heavy downloading can get an account flagged.
A residential proxy (`YTDLP_PROXY`) also clears the check, and is the more reliable of the two.

**2. TikTok "Unexpected response from webpage request."**
TikTok refuses requests from datacenter IP ranges, and it changes its API often. Cookies sometimes
help, a residential/mobile proxy usually does. Also keep yt-dlp current — TikTok fixes land weekly.

**Keeping yt-dlp fresh:** yt-dlp ships a release most weeks. On Render, redeploy (or add a cron
job that rebuilds the image) weekly; on a VPS run `pip install -U yt-dlp` from cron. The running
version is visible at `/api/health`.

## Limitations, honestly

- **Legal:** downloading from YouTube/TikTok/Facebook breaks their terms of service. Hosting a
  public downloader can get the domain blocked, the hosting account suspended, and in some
  countries creates real liability. Keep it private (a link only you and friends use) or add auth.
- **No auth on the API.** Anyone with the URL can burn your server's CPU and bandwidth. Three
  counters guard it (jobs per IP per hour, per IP per day, and a site-wide daily cap, all in
  `server/limits.js`, all configurable). They return a clean Arabic 429, not a crash. For real
  traffic, add Cloudflare in front or a queue with a worker.
- **Rate limits and IP blocks** are per-server-IP. Heavy use gets throttled by the platforms.
- **Ephemeral storage.** Files live in `WORK_DIR` and disappear after `JOB_TTL_MINUTES` or on
  redeploy. Nothing is kept.
- **One download per request, no playlists, no live streams, ≤ 90 minutes.**
- **No 4K guarantee.** yt-dlp offers what the platform offers to an anonymous (or cookie) session.
  YouTube often serves 4K only with a PO token / logged-in session; the quality list shows what is
  actually available for that video.
- **Stickers:** WhatsApp caps animated stickers at 512×512, 500 KB and 10 s. The server steps
  quality and frame rate down until the file fits, so a busy 10 s clip may come out chunky. Sticker
  packs need 3–30 stickers, so one file is not a pack by itself — save it, then build a pack in
  WhatsApp's sticker maker or any pack app. Audio stickers do not exist in WhatsApp; that is why the
  audio is a separate MP3.

## Screenshots

`screenshots/` — phone viewport (390×844): home, video info + qualities, mid-download progress,
finished silent video, sticker form, finished sticker + MP3, Facebook HD/SD, and the TikTok block.

## API

| Method | Path | Body / notes |
|---|---|---|
| `GET` | `/api/config` | yt-dlp version, limits, whether cookies/proxy are set |
| `GET` | `/api/health` | liveness + queue stats |
| `POST` | `/api/resolve` | `{url}` → title, duration, thumbnail, `qualities[]` with approximate sizes |
| `POST` | `/api/download` | `{url, mode: both\|video\|audio, quality}` → `{id}`, poll below |
| `POST` | `/api/sticker` | `{url, start, duration, withAudio}` → `{id}` |
| `GET` | `/api/job/:id` | `{status, stage, progress, error, fileUrl, audioUrl, fits}` |
| `GET` | `/api/file/:id` | the file (add `?inline=1` to preview in a tab) |
| `GET` | `/api/audio/:id` | the sticker's MP3, when `withAudio` was set |

Only `youtube.com`, `youtu.be`, `tiktok.com`, `facebook.com` and `fb.watch`/`fb.me` are accepted.

## Test results (5 Dec 2026, from a datacenter IP)

Run `bash scripts/smoke-test.sh <url> <quality>` yourself.

| Case | Result |
|---|---|
| Facebook, video+audio | ✅ mp4, h264 720p + AAC |
| Facebook, video without sound | ✅ mp4, h264, no audio stream |
| Facebook, audio only | ✅ mp3 |
| YouTube, video+audio | ✅ mp4, h264 720p + AAC (one video: other videos hit the bot check) |
| YouTube, audio only | ✅ mp3 |
| YouTube, video without sound | ✅ mp4, h264, no audio stream |
| YouTube, sticker | ✅ animated WebP 512×512, 162 KB, 45 frames + 3 s MP3 |
| TikTok | ❌ blocked from this server IP ("unexpected response from webpage request") — needs cookies or a proxy |
| Bad URL / unsupported site / unknown job | ✅ rejected with an Arabic message |
