// Snapshots of every page in a group and every open tab saved offline, kept in Cache Storage. The service worker answers
// /api/snapshots/{id} from this cache, so the reader works without a connection.

import { pages } from './shared/model.js';

export const SNAPSHOT_CACHE = 'capsa-snapshots';
export const snapshotUrl = (id) => `/api/snapshots/${id}`;

const PARALLEL_DOWNLOADS = 3;

// Downloads missing or outdated snapshots and removes the ones no longer needed (closed tabs, deleted pages).
// Calls onProgress() after every change of the cache. Runs one at a time; a call during a run schedules another run.
export class OfflineSnapshots {
  constructor(onProgress = () => {}) {
    this.onProgress = onProgress;
    this.cached = new Map(); // tab or item id → captured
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
    return new Map(pages(state).filter((p) => p.snapshot).map((p) => [p.id, p.snapshot.captured]));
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
    // A few downloads at a time: one large snapshot does not hold up the others.
    const queue = [...wanted].filter(([id, captured]) => this.cached.get(id) !== captured);
    let offline = false;
    const download = async () => {
      while (!offline && queue.length) {
        const [id, captured] = queue.shift();
        try {
          const res = await fetch(snapshotUrl(id), { credentials: 'same-origin', cache: 'no-store' });
          if (!res.ok) continue;
          const headers = new Headers(res.headers);
          headers.set('X-Captured', String(captured));
          await cache.put(snapshotUrl(id), new Response(await res.blob(), { headers }));
          this.cached.set(id, captured);
          this.onProgress();
        } catch {
          offline = true; // the next sync continues
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_DOWNLOADS }, download));
  }

  // Of a list of tabs or items: {items, downloaded, waiting, server}: waiting = without a snapshot (not captured yet),
  // server = with the server's copy only (the desktop has not captured them yet).
  status(list) {
    return {
      items: list.length,
      downloaded: list.filter((p) => p.snapshot && this.cached.get(p.id) === p.snapshot.captured).length,
      waiting: list.filter((p) => !p.snapshot).length,
      server: list.filter((p) => p.snapshot?.source === 'server').length,
    };
  }

  // Whether the snapshot of a tab or an item can be read now: downloaded, or online.
  readable(page) {
    return Boolean(page.snapshot) && (navigator.onLine || this.cached.has(page.id));
  }

  async clear() {
    await caches.delete(SNAPSHOT_CACHE);
    this.cached.clear();
  }
}
