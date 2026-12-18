// IndexedDB storage. Everything except record ids is stored encrypted.

const DB_NAME = 'vault';
const DB_VERSION = 1;
let dbPromise;

function openDb() {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('config');
      db.createObjectStore('meta', { keyPath: 'id' });
      db.createObjectStore('chunks', { keyPath: ['id', 'i'] });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function result(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function committed(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new DOMException('Transaction aborted', 'AbortError'));
  });
}

async function store(name, mode = 'readonly') {
  const db = await openDb();
  return db.transaction(name, mode).objectStore(name);
}

export async function getConfig() {
  return result((await store('config')).get('main'));
}

export async function setConfig(config) {
  const s = await store('config', 'readwrite');
  s.put(config, 'main');
  return committed(s.transaction);
}

export async function listMeta() {
  return result((await store('meta')).getAll());
}

export async function putMeta(record) {
  const s = await store('meta', 'readwrite');
  s.put(record);
  return committed(s.transaction);
}

export async function putChunk(id, i, { iv, ct }) {
  const s = await store('chunks', 'readwrite');
  s.put({ id, i, iv, ct });
  return committed(s.transaction);
}

export async function listChunkKeys() {
  return result((await store('chunks')).getAllKeys());
}

export async function getChunk(id, i) {
  return result((await store('chunks')).get([id, i]));
}

export async function deleteVideo(id) {
  const db = await openDb();
  const tx = db.transaction(['meta', 'chunks'], 'readwrite');
  tx.objectStore('meta').delete(id);
  tx.objectStore('chunks').delete(IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]));
  return committed(tx);
}
