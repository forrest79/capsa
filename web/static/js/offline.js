// Snapshots of offline groups, kept in Cache Storage. The service worker answers /api/snapshots/{id} from
// this cache, so the reader works without a connection.

import { groupItems, groups } from './shared/model.js';

export const SNAPSHOT_CACHE = 'bookmarks-snapshots';
export const snapshotUrl = (id) => `/api/snapshots/${id}`;

// Downloads missing or outdated snapshots of offline groups and removes the ones no longer needed.
// Calls onProgress() after every change of the cache. Runs one at a time; a call during a run schedules another run.
export class OfflineSnapshots {
  constructor(onProgress = () => {}) {
    this.onProgress = onProgress;
    this.cached = new Map(); // item id → captured
    this.running = null;
    this.again = null;
  }

  async load() {
    const cache = await caches.open(SNAPSHOT_CACHE);
    for (const req of await cache.keys()) {
      const res = await cache.match(req);
      this.cached.set(new URL(req.url).pathname.split('/').pop(), Number(res.headers.get('X-Captured')));
    }
    return this;
  }

  wanted(state) {
    const wanted = new Map();
    for (const g of groups(state).filter((g) => g.offline)) {
      for (const it of groupItems(state, g.id)) if (it.snapshot) wanted.set(it.id, it.snapshot.captured);
    }
    return wanted;
  }

  sync(state) {
    if (this.running) {
      this.again = state;
      return this.running;
    }
    this.running = this.run(state).finally(() => {
      this.running = null;
      if (this.again) {
        const next = this.again;
        this.again = null;
        this.sync(next);
      }
    });
    return this.running;
  }

  async run(state) {
    const cache = await caches.open(SNAPSHOT_CACHE);
    const wanted = this.wanted(state);
    if (wanted.size) navigator.storage?.persist?.();
    for (const id of [...this.cached.keys()]) {
      if (!wanted.has(id)) {
        await cache.delete(snapshotUrl(id));
        this.cached.delete(id);
        this.onProgress();
      }
    }
    for (const [id, captured] of wanted) {
      if (this.cached.get(id) === captured) continue;
      try {
        const res = await fetch(snapshotUrl(id), { credentials: 'same-origin', cache: 'no-store' });
        if (!res.ok) continue;
        const headers = new Headers(res.headers);
        headers.set('X-Captured', String(captured));
        await cache.put(snapshotUrl(id), new Response(await res.blob(), { headers }));
        this.cached.set(id, captured);
        this.onProgress();
      } catch {
        return; // offline: the next sync continues
      }
    }
  }

  // {items, downloaded, waiting, server}: waiting = items without a snapshot (not captured yet),
  // server = items with the server's copy only (the desktop has not captured them yet).
  status(state, groupId) {
    const items = groupItems(state, groupId);
    return {
      items: items.length,
      downloaded: items.filter((it) => it.snapshot && this.cached.get(it.id) === it.snapshot.captured).length,
      waiting: items.filter((it) => !it.snapshot).length,
      server: items.filter((it) => it.snapshot?.source === 'server').length,
    };
  }

  has(itemId) {
    return this.cached.has(itemId);
  }

  async clear() {
    await caches.delete(SNAPSHOT_CACHE);
    this.cached.clear();
  }
}
