// Key/value storage in IndexedDB (the synchronized state and the outbox).

export async function openStorage(name = 'bookmarks') {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const request = (mode, fn) => new Promise((resolve, reject) => {
    const req = fn(db.transaction('kv', mode).objectStore('kv'));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return {
    get: (key) => request('readonly', (s) => s.get(key)),
    set: (key, value) => request('readwrite', (s) => s.put(value, key)),
    clear: () => request('readwrite', (s) => s.clear()),
  };
}
