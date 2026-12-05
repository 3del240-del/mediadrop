// MediDrop front end. No framework, no build step.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  dl: { info: null, mode: 'both', quality: null, timer: null, busy: false },
  st: { info: null, duration: 2, timer: null, busy: false },
};

const fmtMB = (bytes) => {
  if (!bytes || bytes < 1024) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} جيجا` : `${mb.toFixed(mb < 10 ? 1 : 0)} ميجا`;
};

const fmtTime = (sec) => {
  const s = Math.max(0, Math.round(sec || 0));
  const m = Math.floor(s / 60);
  return m ? `${m}:${String(s % 60).padStart(2, '0')}` : `${s} ث`;
};

let toastTimer;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 7000);
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error(data.error || `خطأ ${res.status}`);
  return data;
}

function detectPlatform(value) {
  let host = '';
  try { host = new URL(value.trim()).hostname.toLowerCase(); } catch { return ''; }
  if (host.includes('youtu')) return 'youtube';
  if (host.includes('tiktok')) return 'tiktok';
  if (host.includes('facebook') || host.startsWith('fb.')) return 'facebook';
  return '';
}

function paintPlatformPills(inputSel) {
  const p = detectPlatform($(inputSel).value);
  $$('.pill').forEach((el) => el.classList.toggle('on', el.dataset.platform === p));
}

async function pasteInto(inputSel) {
  try {
    const text = await navigator.clipboard.readText();
    if (!text) return toast('الحافظة فاضية');
    $(inputSel).value = text.trim();
    paintPlatformPills(inputSel);
  } catch {
    toast('المتصفح مش سامح باللصق. دوس على الخانة واضغط لصق من الكيبورد.');
  }
}

// ------------------------------------------------------------------- tabs

$$('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    $$('.tab').forEach((t) => {
      const on = t === tab;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', String(on));
    });
    $$('.panel').forEach((panel) => {
      const on = panel.id === `panel-${tab.dataset.tab}`;
      panel.classList.toggle('is-active', on);
      panel.hidden = !on;
    });
  });
});

// --------------------------------------------------------------- download

const dlUrl = $('#dl-url');
dlUrl.addEventListener('input', () => paintPlatformPills('#dl-url'));
$('#dl-paste').addEventListener('click', () => pasteInto('#dl-url'));

$$('.mode').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('.mode').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-checked', String(on));
    });
    state.dl.mode = btn.dataset.mode;
    // Audio has no picture quality to choose.
    const audio = state.dl.mode === 'audio';
    $('#quality-label').classList.toggle('hidden', audio);
    $('#dl-qualities').classList.toggle('hidden', audio);
    $('#dl-start').textContent = audio ? 'نزّل الصوت MP3' : 'نزّل';
  });
});

function renderQualities(info) {
  const box = $('#dl-qualities');
  box.innerHTML = '';
  const list = info.qualities || [];
  // Default to 720p: high enough to look good, small enough to download fast.
  const preferred = list.find((q) => q.height && q.height <= 720) || list[0];
  state.dl.quality = preferred?.id || 'best';

  list.forEach((q) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `qual${q.id === state.dl.quality ? ' is-active' : ''}`;
    const size = fmtMB(q.approxBytes?.both);
    btn.innerHTML = `<span>${q.label}</span>${size ? `<small>${size}</small>` : ''}`;
    btn.addEventListener('click', () => {
      $$('.qual', box).forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      state.dl.quality = q.id;
    });
    box.appendChild(btn);
  });
}

$('#dl-fetch').addEventListener('click', async () => {
  const url = dlUrl.value.trim();
  if (!url) return toast('حط لينك الفيديو الأول');
  const btn = $('#dl-fetch');
  btn.disabled = true;
  btn.textContent = 'بجيب المعلومات…';
  try {
    const info = await api('/api/resolve', { url });
    state.dl.info = info;
    $('#dl-thumb').src = info.thumbnail || '';
    $('#dl-thumb').alt = info.title;
    $('#dl-title').textContent = info.title;
    const bits = [info.uploader, info.duration ? fmtTime(info.duration) : ''].filter(Boolean);
    $('#dl-sub').textContent = bits.join(' · ');
    renderQualities(info);
    $('#dl-info').classList.remove('hidden');
    $('#dl-result').classList.add('hidden');
    $('#dl-progress').classList.add('hidden');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'هات الفيديو';
  }
});

function setProgress(prefix, job) {
  const stageMap = {
    queued: 'في الانتظار…',
    starting: 'بجهّز…',
    downloading: 'جاري التحميل…',
    converting: 'بحوّل الملف…',
    done: 'خلص',
  };
  $(`#${prefix}-stage`).textContent = stageMap[job.stage] || 'شغال…';
  $(`#${prefix}-pct`).textContent = `${job.progress || 0}%`;
  $(`#${prefix}-bar`).style.width = `${job.progress || 0}%`;
}

function poll(prefix, id, onDone) {
  const key = prefix === 'dl' ? 'dl' : 'st';
  clearInterval(state[key].timer);
  state[key].timer = setInterval(async () => {
    try {
      const job = await api(`/api/job/${id}`);
      setProgress(prefix, job);
      if (job.status === 'done') {
        clearInterval(state[key].timer);
        onDone(job);
      } else if (job.status === 'error') {
        clearInterval(state[key].timer);
        $(`#${prefix}-progress`).classList.add('hidden');
        toast(job.error || 'حصل خطأ في التحميل');
        state[key].busy = false;
      }
    } catch (err) {
      clearInterval(state[key].timer);
      toast(err.message);
    }
  }, 900);
}

$('#dl-start').addEventListener('click', async () => {
  if (!state.dl.info || state.dl.busy) return;
  const btn = $('#dl-start');
  state.dl.busy = true;
  btn.disabled = true;
  $('#dl-result').classList.add('hidden');
  try {
    const job = await api('/api/download', {
      url: state.dl.info.url,
      mode: state.dl.mode,
      quality: state.dl.quality,
    });
    $('#dl-progress').classList.remove('hidden');
    setProgress('dl', job);
    poll('dl', job.id, (done) => {
      state.dl.busy = false;
      btn.disabled = false;
      $('#dl-progress').classList.add('hidden');
      $('#dl-result').classList.remove('hidden');
      $('#dl-file').textContent = `${done.fileName} · ${fmtMB(done.size)}`;
      $('#dl-save').href = done.fileUrl;
      $('#dl-save').setAttribute('download', done.fileName || 'video');
      $('#dl-open').href = `${done.fileUrl}?inline=1`;
    });
  } catch (err) {
    toast(err.message);
    state.dl.busy = false;
    btn.disabled = false;
  }
});

// ---------------------------------------------------------------- sticker

const stUrl = $('#st-url');
stUrl.addEventListener('input', () => paintPlatformPills('#st-url'));
$('#st-paste').addEventListener('click', () => pasteInto('#st-url'));

$('#st-fetch').addEventListener('click', async () => {
  const url = stUrl.value.trim();
  if (!url) return toast('حط لينك الفيديو الأول');
  const btn = $('#st-fetch');
  btn.disabled = true;
  btn.textContent = 'بجيب المعلومات…';
  try {
    const info = await api('/api/resolve', { url });
    state.st.info = info;
    $('#st-thumb').src = info.thumbnail || '';
    $('#st-thumb').alt = info.title;
    $('#st-title').textContent = info.title;
    $('#st-sub').textContent = [info.uploader, info.duration ? fmtTime(info.duration) : ''].filter(Boolean).join(' · ');

    const max = Math.max(0, Math.floor((info.duration || 10) - 1));
    const slider = $('#st-start');
    slider.max = String(max);
    slider.value = '0';
    $('#st-start-out').textContent = '0 ث';
    $('#st-info').classList.remove('hidden');
    $('#st-result').classList.add('hidden');
    $('#st-progress').classList.add('hidden');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'هات الفيديو';
  }
});

$('#st-start').addEventListener('input', (e) => {
  $('#st-start-out').textContent = `${e.target.value} ث`;
});

$$('#st-durations .qual').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#st-durations .qual').forEach((b) => b.classList.toggle('is-active', b === btn));
    state.st.duration = Number(btn.dataset.dur);
  });
});

$('#st-start-btn').addEventListener('click', async () => {
  if (!state.st.info || state.st.busy) return;
  const btn = $('#st-start-btn');
  state.st.busy = true;
  btn.disabled = true;
  $('#st-result').classList.add('hidden');
  try {
    const job = await api('/api/sticker', {
      url: state.st.info.url,
      start: Number($('#st-start').value) || 0,
      duration: state.st.duration,
      withAudio: $('#st-with-audio').checked,
    });
    $('#st-progress').classList.remove('hidden');
    setProgress('st', job);
    poll('st', job.id, (done) => {
      state.st.busy = false;
      btn.disabled = false;
      $('#st-progress').classList.add('hidden');
      $('#st-result').classList.remove('hidden');
      $('#st-preview').src = `${done.fileUrl}?inline=1&t=${Date.now()}`;
      $('#st-file').textContent = `${(done.size / 1024).toFixed(0)} كيلو · 512×512 · متحرك`;
      $('#st-save').href = done.fileUrl;
      $('#st-save').setAttribute('download', done.fileName || 'sticker.webp');
      const audio = $('#st-audio');
      if (done.audioUrl) {
        audio.href = done.audioUrl;
        audio.classList.remove('hidden');
        audio.textContent = `تحميل الصوت MP3 (${(done.audioSize / 1024).toFixed(0)} كيلو)`;
      } else {
        audio.classList.add('hidden');
      }
      if (!done.fits) toast('الاستيكر طلع أكبر من 500 كيلو. قلّل المدة وجرّب تاني.');
    });
  } catch (err) {
    toast(err.message);
    state.st.busy = false;
    btn.disabled = false;
  }
});

// Show what the server can actually do right now (cookies / proxy / limits).
api('/api/config').then((cfg) => {
  document.title = `${cfg.app} — تنزيل فيديوهات واستيكرات`;
  if (!cfg.cookies) {
    console.info('no yt-dlp cookies configured — YouTube may ask for a bot check');
  }
}).catch(() => {});
