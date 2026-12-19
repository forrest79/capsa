// Service worker: keeps the app shell available offline and answers snapshot requests from the
// snapshot cache (filled by js/offline.js). State is kept by the app in IndexedDB; other API requests
// always go to the network.

const SHELL_CACHE = 'capsa-shell-v1';
const SNAPSHOT_CACHE = 'capsa-snapshots';
const NETWORK_TIMEOUT = 3000;

// Every static file (checked by a Go test).
const SHELL = [
  '/',
  '/css/app.css',
  '/icons/icon.svg',
  '/icons/icon-maskable.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/js/app.js',
  '/js/db.js',
  '/js/dom.js',
  '/js/offline.js',
  '/js/opml.js',
  '/js/shared/model.js',
  '/js/shared/sync.js',
  '/js/theme.js',
  '/js/transfer.js',
  '/js/views/group.js',
  '/js/views/feeds.js',
  '/js/views/groups.js',
  '/js/views/history.js',
  '/js/views/pick.js',
  '/js/views/reader.js',
  '/js/views/rss.js',
  '/js/views/settings.js',
  '/js/views/share.js',
  '/js/views/tabs.js',
  '/manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL_CACHE && k !== SNAPSHOT_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin) return;

  if (url.pathname.startsWith('/api/snapshots/')) {
    event.respondWith(cacheFirst(event.request, SNAPSHOT_CACHE));
  } else if (!url.pathname.startsWith('/api/')) {
    event.respondWith(networkFirst(event.request, event.request.mode === 'navigate'));
  }
});

async function cacheFirst(request, cacheName) {
  const cached = await (await caches.open(cacheName)).match(request, { ignoreSearch: true });
  return cached || fetch(request);
}

// Fresh response when the network answers in time, otherwise the cached copy. The whole body must
// arrive, so a connection broken mid-transfer falls back to the cache instead of a truncated script.
// Every page of the app (/, /share) is the same document: navigations fall back to the cached '/'.
async function networkFirst(request, navigation) {
  const cache = await caches.open(SHELL_CACHE);
  const key = navigation ? '/' : request;
  const network = fetch(request).then(async (response) => {
    if (!response.ok) return response;
    const { status, statusText, headers } = response;
    response = new Response(await response.blob(), { status, statusText, headers });
    cache.put(key, response.clone()).catch(() => {});
    return response;
  });
  network.catch(() => {}); // handled below
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT));
  try {
    const response = await Promise.race([network, timeout]);
    if (response) return response;
  } catch {
    // Offline: fall through to the cache.
  }
  return (await cache.match(key, { ignoreSearch: true })) || network;
}
