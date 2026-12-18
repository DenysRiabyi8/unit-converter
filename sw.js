// 1) App shell: network first (always the latest version), cache as offline fallback.
// 2) Streaming: serves decrypted videos chunk by chunk with HTTP Range support,
//    so a video of any length plays without being loaded into memory whole.
//    The decryption key is handed over by the page and kept in memory only.

const CACHE = 'vault-shell-v7';
const ASSETS = [
  './',
  'index.html',
  'styles.css',
  'js/app.js',
  'js/crypto.js',
  'js/db.js',
  'manifest.webmanifest',
  'icons/icon.svg',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
];
const STREAM_PREFIX = '__stream/';

const streams = new Map();

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  const msg = event.data || {};
  if (msg.type === 'stream') {
    streams.set(msg.id, { key: msg.key, size: msg.size, mime: msg.mime, chunkSize: 0 });
    event.ports[0]?.postMessage('ok');
  } else if (msg.type === 'forget') {
    if (msg.id) streams.delete(msg.id);
    else streams.clear();
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const at = url.pathname.indexOf(STREAM_PREFIX);
  if (at !== -1) {
    event.respondWith(serveStream(request, url.pathname.slice(at + STREAM_PREFIX.length)));
    return;
  }

  const scope = new URL(self.registration.scope);
  const path = url.pathname.startsWith(scope.pathname) ? url.pathname.slice(scope.pathname.length) : null;
  const isShell = path !== null && (path === '' || ASSETS.includes(path));
  if (!isShell) return;

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
        }
        return response;
      })
      .catch(() => caches.match(request, { ignoreSearch: true }).then((hit) => hit || Response.error())),
  );
});

/* ---------- IndexedDB (read-only, same database as the page) ---------- */

let dbPromise;
function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('vault');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function getChunk(id, i) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('chunks').objectStore('chunks').get([id, i]);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function plainChunk(stream, id, i) {
  const record = await getChunk(id, i);
  if (!record) throw new Error('Missing chunk');
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: record.iv }, stream.key, record.ct));
}

/* ---------- streaming ---------- */

async function serveStream(request, id) {
  const stream = streams.get(id);
  if (!stream) return new Response(null, { status: 404 });

  // All chunks except the last have the same size: learn it from chunk 0.
  if (!stream.chunkSize) {
    const first = await getChunk(id, 0);
    if (!first) return new Response(null, { status: 404 });
    stream.chunkSize = first.ct.byteLength - 16;
  }

  const { size, chunkSize } = stream;
  let start = 0;
  let end = size - 1;
  const range = request.headers.get('range');
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    if (m) {
      if (m[1] === '' && m[2] !== '') {
        start = Math.max(0, size - Number(m[2]));
      } else {
        start = Number(m[1] || 0);
        if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
      }
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }
  }

  let pos = start;
  const body = new ReadableStream({
    async pull(controller) {
      if (pos > end) {
        controller.close();
        return;
      }
      try {
        const index = Math.floor(pos / chunkSize);
        const data = await plainChunk(stream, id, index);
        const from = pos - index * chunkSize;
        const to = Math.min(data.length, end - index * chunkSize + 1);
        controller.enqueue(data.subarray(from, to));
        pos += to - from;
      } catch (err) {
        controller.error(err);
      }
    },
  });

  const headers = {
    'Content-Type': stream.mime,
    'Content-Length': String(end - start + 1),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  return new Response(body, { status: range ? 206 : 200, headers });
}
