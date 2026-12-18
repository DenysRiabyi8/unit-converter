import { deriveKey, encrypt, decrypt, randomBytes } from './crypto.js';
import * as db from './db.js';

// Small chunks keep peak memory low on phones (iOS kills pages that use too much RAM).
const CHUNK_SIZE = 4 * 1024 * 1024;
const CHECK_TEXT = 'vault-ok';
const MIN_PASSWORD = 6;
const AUTO_LOCK_MS = 60_000;

const $ = (id) => document.getElementById(id);
const te = new TextEncoder();
const td = new TextDecoder();

const state = {
  mode: 'unlock',
  config: null,
  key: null,
  items: [],
  busy: false,
  failCount: 0,
  hiddenAt: 0,
  thumbUrls: [],
  playerUrl: null,
  playToken: 0,
};

const ui = {
  auth: $('auth'), authForm: $('auth-form'), authTitle: $('auth-title'), authHint: $('auth-hint'),
  pw: $('pw'), pw2: $('pw2'), pw2Field: $('pw2-field'), authError: $('auth-error'), authSubmit: $('auth-submit'),
  vault: $('vault'), stats: $('stats'), lockBtn: $('lock-btn'), empty: $('empty'), grid: $('grid'),
  progress: $('progress'), progressText: $('progress-text'), progressFill: $('progress-fill'),
  addBtn: $('add-btn'), fileInput: $('file-input'),
  player: $('player'), playerTitle: $('player-title'), playerClose: $('player-close'),
  video: $('video'), photo: $('photo'), playerStatus: $('player-status'),
  confirm: $('confirm'), confirmText: $('confirm-text'), toast: $('toast'),
};

/* ---------- helpers ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} КБ`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return `${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

function formatDate(ts) {
  return new Date(ts).toLocaleDateString('uk-UA', { day: 'numeric', month: 'short', year: 'numeric' });
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

const isImage = (type) => type.startsWith('image/');

let toastTimer;
function toast(message, ms = 3500) {
  ui.toast.textContent = message;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), ms);
}

function svgIcon(path, size = 20) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', path);
  svg.append(p);
  return svg;
}

const ICON_PLAY = 'M8 5.5v13l11-6.5z';
const ICON_IMAGE = 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9.5h.01';
const ICON_TRASH = 'M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3';

/* ---------- auth ---------- */

function showAuth(mode) {
  state.mode = mode;
  const setup = mode === 'setup';
  ui.authTitle.textContent = setup ? 'Створіть пароль' : 'Конвертер';
  ui.authHint.textContent = setup
    ? `Щонайменше ${MIN_PASSWORD} символів. Пароль неможливо відновити: якщо ви його забудете, відео буде втрачено.`
    : 'Введіть пароль.';
  ui.pw2Field.hidden = !setup;
  ui.pw.autocomplete = setup ? 'new-password' : 'current-password';
  ui.authSubmit.querySelector('.label').textContent = setup ? 'Зберегти пароль' : 'Відкрити';
  ui.pw.value = '';
  ui.pw2.value = '';
  ui.authError.textContent = '';
  ui.vault.hidden = true;
  ui.auth.hidden = false;
  ui.pw.focus({ preventScroll: true });
}

function setAuthLoading(loading) {
  ui.authSubmit.disabled = loading;
  ui.authSubmit.classList.toggle('is-loading', loading);
  ui.pw.readOnly = loading;
  ui.pw2.readOnly = loading;
}

async function onAuthSubmit(event) {
  event.preventDefault();
  if (ui.authSubmit.disabled) return;
  const password = ui.pw.value;
  ui.authError.textContent = '';

  if (state.mode === 'setup') {
    if (password.length < MIN_PASSWORD) {
      ui.authError.textContent = `Пароль має містити щонайменше ${MIN_PASSWORD} символів.`;
      ui.pw.focus();
      return;
    }
    if (password !== ui.pw2.value) {
      ui.authError.textContent = 'Паролі не збігаються.';
      ui.pw2.focus();
      return;
    }
  } else if (!password) {
    ui.authError.textContent = 'Введіть пароль.';
    ui.pw.focus();
    return;
  }

  setAuthLoading(true);
  try {
    if (state.mode === 'setup') {
      const salt = randomBytes(16);
      const key = await deriveKey(password, salt);
      const check = await encrypt(key, te.encode(CHECK_TEXT));
      const config = { salt, check, createdAt: Date.now() };
      await db.setConfig(config);
      state.config = config;
      state.key = key;
    } else {
      const key = await deriveKey(password, state.config.salt);
      let ok = false;
      try {
        ok = td.decode(await decrypt(key, state.config.check)) === CHECK_TEXT;
      } catch {
        ok = false;
      }
      if (!ok) {
        state.failCount += 1;
        if (state.failCount >= 3) await sleep(Math.min(1000 * 2 ** (state.failCount - 3), 30_000));
        ui.authError.textContent = 'Невірний пароль.';
        ui.pw.select();
        return;
      }
      state.failCount = 0;
      state.key = key;
    }
    ui.pw.value = '';
    ui.pw2.value = '';
    await openVault();
  } catch {
    ui.authError.textContent = 'Щось пішло не так. Спробуйте ще раз.';
  } finally {
    setAuthLoading(false);
  }
}

/* ---------- vault ---------- */

async function openVault() {
  ui.auth.hidden = true;
  ui.vault.hidden = false;
  navigator.storage?.persist?.().catch(() => {});
  await loadItems();
}

function lock() {
  state.key = null;
  state.items = [];
  closePlayer();
  if (ui.confirm.open) ui.confirm.close('cancel');
  releaseThumbs();
  ui.grid.replaceChildren();
  showAuth('unlock');
}

function releaseThumbs() {
  state.thumbUrls.forEach((url) => URL.revokeObjectURL(url));
  state.thumbUrls = [];
}

// An upload interrupted by a crash leaves chunks without a meta record.
// Rebuild a list entry for them so whatever was saved can still be opened.
async function recoverOrphans(key, records) {
  const known = new Set(records.map((r) => r.id));
  const found = new Map();
  for (const [id, i] of await db.listChunkKeys()) {
    if (known.has(id)) continue;
    if (!found.has(id)) found.set(id, new Set());
    found.get(id).add(i);
  }

  let recovered = 0;
  for (const [id, indexes] of found) {
    let chunks = 0;
    while (indexes.has(chunks)) chunks += 1;
    if (!chunks) continue;
    try {
      let size = 0;
      let type = 'video/mp4';
      for (let i = 0; i < chunks; i += 1) {
        const record = await db.getChunk(id, i);
        if (i === 0) {
          const head = new Uint8Array(await decrypt(key, record)).subarray(4, 12);
          if (td.decode(head) === 'ftypqt  ') type = 'video/quicktime';
        }
        size += record.ct.byteLength - 16;
      }
      const info = {
        name: 'Відновлене відео',
        type,
        size,
        duration: 0,
        chunks,
        addedAt: Date.now(),
        recovered: true,
      };
      await db.putMeta({ id, info: await encrypt(key, te.encode(JSON.stringify(info))), thumb: null });
      recovered += 1;
    } catch {
      // Not decryptable with this key: leave it untouched.
    }
  }
  return recovered;
}

async function loadItems() {
  const key = state.key;
  if (!key) return;
  let records = await db.listMeta();
  if (!state.busy && await recoverOrphans(key, records)) {
    records = await db.listMeta();
    toast('Знайдено недозаписане відео. Воно може відтворитися лише частково або не відтворитися.', 7000);
  }
  const items = [];
  for (const record of records) {
    try {
      const info = JSON.parse(td.decode(await decrypt(key, record.info)));
      let thumb = null;
      if (record.thumb) {
        const bytes = await decrypt(key, record.thumb);
        thumb = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
      }
      items.push({ id: record.id, ...info, thumb });
    } catch {
      // Unreadable record: skip it rather than break the whole list.
    }
  }
  if (state.key !== key) {
    items.forEach((it) => it.thumb && URL.revokeObjectURL(it.thumb));
    return;
  }
  releaseThumbs();
  state.thumbUrls = items.filter((it) => it.thumb).map((it) => it.thumb);
  state.items = items.sort((a, b) => b.addedAt - a.addedAt);
  render();
}

function render() {
  const { items } = state;
  const total = items.reduce((sum, it) => sum + it.size, 0);
  const n = items.length;
  ui.stats.textContent = n
    ? `${n} ${plural(n, 'файл', 'файли', 'файлів')} · ${formatBytes(total)}`
    : 'Зашифровано на цьому пристрої';
  ui.empty.hidden = items.length > 0;

  const nodes = items.map((item) => {
    const li = document.createElement('li');
    li.className = 'card';

    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'card-open';
    open.setAttribute('aria-label', `Відкрити ${item.name}`);
    open.addEventListener('click', () => play(item));

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    if (item.thumb) {
      const img = document.createElement('img');
      img.src = item.thumb;
      img.alt = '';
      img.width = 320;
      img.height = 200;
      img.decoding = 'async';
      thumb.append(img);
    } else {
      thumb.append(svgIcon(isImage(item.type) ? ICON_IMAGE : ICON_PLAY, 28));
    }
    const duration = formatDuration(item.duration);
    if (duration) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = duration;
      thumb.append(badge);
    }

    const body = document.createElement('div');
    body.className = 'card-body';
    const name = document.createElement('p');
    name.className = 'card-name';
    name.textContent = item.name;
    const meta = document.createElement('p');
    meta.className = 'card-meta';
    meta.textContent = `${formatBytes(item.size)} · ${formatDate(item.addedAt)}`;
    body.append(name, meta);
    open.append(thumb, body);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'card-del';
    del.setAttribute('aria-label', `Видалити ${item.name}`);
    del.append(svgIcon(ICON_TRASH));
    del.addEventListener('click', () => remove(item));

    li.append(open, del);
    return li;
  });
  ui.grid.replaceChildren(...nodes);
}

/* ---------- upload ---------- */

function readVideoInfo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'metadata';
    let duration = 0;
    let finished = false;
    const finish = (thumb) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      v.removeAttribute('src');
      v.load();
      URL.revokeObjectURL(url);
      resolve({ thumb, duration });
    };
    const timer = setTimeout(() => finish(null), 8000);
    v.addEventListener('loadedmetadata', () => {
      duration = v.duration || 0;
      v.currentTime = Math.min(1, duration / 3 || 0);
    }, { once: true });
    v.addEventListener('seeked', () => {
      if (!v.videoWidth) return finish(null);
      const w = 480;
      const h = Math.round((w * v.videoHeight) / v.videoWidth);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(v, 0, 0, w, h);
      canvas.toBlob(async (blob) => {
        finish(blob ? new Uint8Array(await blob.arrayBuffer()) : null);
      }, 'image/jpeg', 0.72);
    }, { once: true });
    v.addEventListener('error', () => finish(null), { once: true });
    v.src = url;
  });
}

function readImageInfo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    const finish = (thumb) => {
      URL.revokeObjectURL(url);
      resolve({ thumb, duration: 0 });
    };
    img.onload = () => {
      const w = 480;
      const h = Math.round((w * img.naturalHeight) / img.naturalWidth) || 300;
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      canvas.toBlob(async (blob) => {
        finish(blob ? new Uint8Array(await blob.arrayBuffer()) : null);
      }, 'image/jpeg', 0.72);
    };
    img.onerror = () => finish(null);
    img.src = url;
  });
}

function setProgress(text, fraction) {
  ui.progress.hidden = false;
  ui.progressText.textContent = text;
  ui.progressFill.style.transform = `scaleX(${fraction})`;
}

function setBusy(busy) {
  state.busy = busy;
  ui.fileInput.disabled = busy;
  ui.addBtn.classList.toggle('is-disabled', busy);
  ui.lockBtn.disabled = busy;
}

async function upload(files) {
  const key = state.key;
  if (!key || !files.length) return;
  setBusy(true);
  let saved = 0;

  for (const [index, file] of files.entries()) {
    const label = files.length > 1 ? `${index + 1} з ${files.length}: ` : '';
    const type = file.type || 'video/mp4';
    if (!isImage(type) && !type.startsWith('video/')) {
      toast(`«${file.name}» не фото і не відео, пропущено.`);
      continue;
    }
    if (!file.size) continue;

    const id = crypto.randomUUID();
    const chunks = Math.ceil(file.size / CHUNK_SIZE);
    try {
      setProgress(`${label}Готую «${file.name}»…`, 0);
      const { thumb, duration } = isImage(type) ? await readImageInfo(file) : await readVideoInfo(file);

      for (let i = 0; i < chunks; i += 1) {
        const buffer = await file.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE).arrayBuffer();
        await db.putChunk(id, i, await encrypt(key, buffer));
        const done = (i + 1) / chunks;
        setProgress(`${label}Шифрую «${file.name}» · ${Math.round(done * 100)}%`, done);
      }

      const info = {
        name: file.name,
        type,
        size: file.size,
        duration,
        chunks,
        addedAt: Date.now(),
      };
      await db.putMeta({
        id,
        info: await encrypt(key, te.encode(JSON.stringify(info))),
        thumb: thumb ? await encrypt(key, thumb) : null,
      });
      saved += 1;
    } catch (err) {
      await db.deleteVideo(id).catch(() => {});
      toast(err?.name === 'QuotaExceededError'
        ? 'Недостатньо місця на пристрої.'
        : `Не вдалося зберегти «${file.name}».`, 5000);
    }
  }

  ui.fileInput.value = '';
  ui.progress.hidden = true;
  setBusy(false);
  if (state.key === key) await loadItems();
  if (saved) toast('Збережено. Видаліть оригінал із галереї, якщо він там залишився.', 5000);
}

/* ---------- player ---------- */

async function play(item) {
  const key = state.key;
  if (!key) return;
  const token = ++state.playToken;
  ui.playerTitle.textContent = item.name;
  ui.playerStatus.textContent = 'Розшифровую…';
  ui.video.hidden = true;
  ui.photo.hidden = true;
  ui.player.showModal();

  try {
    const parts = [];
    for (let i = 0; i < item.chunks; i += 1) {
      const record = await db.getChunk(item.id, i);
      if (!record) throw new Error('Missing chunk');
      // Wrap each chunk in its own Blob so the raw buffer can be freed right away.
      parts.push(new Blob([await decrypt(key, record)]));
      if (token !== state.playToken) return;
      if (item.chunks > 2) ui.playerStatus.textContent = `Розшифровую… ${Math.round(((i + 1) / item.chunks) * 100)}%`;
    }
    state.playerUrl = URL.createObjectURL(new Blob(parts, { type: item.type }));
    ui.playerStatus.textContent = '';
    if (isImage(item.type)) {
      ui.photo.src = state.playerUrl;
      ui.photo.hidden = false;
    } else {
      ui.video.src = state.playerUrl;
      ui.video.hidden = false;
      ui.video.play().catch(() => {});
    }
  } catch {
    if (token === state.playToken) ui.playerStatus.textContent = 'Не вдалося відкрити файл.';
  }
}

function closePlayer() {
  state.playToken += 1;
  ui.video.pause();
  ui.video.removeAttribute('src');
  ui.video.load();
  ui.video.hidden = true;
  ui.photo.removeAttribute('src');
  ui.photo.hidden = true;
  if (state.playerUrl) URL.revokeObjectURL(state.playerUrl);
  state.playerUrl = null;
  if (ui.player.open) ui.player.close();
}

/* ---------- delete ---------- */

function remove(item) {
  ui.confirmText.textContent = `Видалити «${item.name}»?`;
  ui.confirm.returnValue = '';
  ui.confirm.showModal();
  ui.confirm.addEventListener('close', async () => {
    if (ui.confirm.returnValue !== 'ok' || !state.key) return;
    try {
      await db.deleteVideo(item.id);
      await loadItems();
      toast('Файл видалено.');
    } catch {
      toast('Не вдалося видалити файл.');
    }
  }, { once: true });
}

/* ---------- init ---------- */

function bindEvents() {
  ui.authForm.addEventListener('submit', onAuthSubmit);
  ui.lockBtn.addEventListener('click', lock);
  ui.fileInput.addEventListener('change', () => upload([...ui.fileInput.files]));
  ui.playerClose.addEventListener('click', closePlayer);
  ui.player.addEventListener('cancel', (e) => { e.preventDefault(); closePlayer(); });

  document.addEventListener('visibilitychange', () => {
    document.body.classList.toggle('cloak', document.hidden);
    if (document.hidden) {
      state.hiddenAt = Date.now();
      ui.video.pause();
    } else if (state.key && !state.busy && Date.now() - state.hiddenAt > AUTO_LOCK_MS) {
      lock();
    }
  });
}

async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  bindEvents();

  if (!window.isSecureContext || !crypto?.subtle) {
    showAuth('unlock');
    ui.authHint.textContent = 'Відкрийте застосунок через захищене з’єднання (https), інакше шифрування недоступне.';
    ui.authSubmit.disabled = true;
    return;
  }

  try {
    state.config = await db.getConfig();
  } catch {
    showAuth('unlock');
    ui.authHint.textContent = 'Сховище недоступне. Вимкніть приватний режим браузера і спробуйте ще раз.';
    ui.authSubmit.disabled = true;
    return;
  }
  showAuth(state.config ? 'unlock' : 'setup');
}

init();
