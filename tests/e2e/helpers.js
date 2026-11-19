import { expect, request } from '@playwright/test';
import http from 'node:http';

export const BASE = 'http://127.0.0.1:8099';

// Unique value so tests sharing the server state do not interfere.
export function unique(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export const main = (page) => page.locator('main');

export async function login(page, hash = '#/tabs') {
  await page.goto('/' + hash);
  await page.getByLabel('Username').fill('test');
  await page.getByLabel('Password').fill('secret');
  await page.getByLabel('Device name').fill('Test phone');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.locator('#login')).toBeHidden();
  await expect(page.locator('#status')).toHaveText(/Online/);
}

// Waits until the service worker controls the page (needed for offline tests).
export async function controlled(page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    }
  });
}

// Another device talking to the API directly (like the extension).
export async function device(name = 'Test desktop') {
  const anon = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Capsa': '1' } });
  const res = await anon.post('/api/login', { data: { username: 'test', password: 'secret', device: { name, kind: 'extension' } } });
  const { token, device: info } = await res.json();
  const api = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Capsa': '1', Authorization: `Bearer ${token}` } });
  return {
    token,
    info,
    api,
    async ops(...ops) {
      const r = await api.post('/api/ops', { data: { ops } });
      expect(r.ok()).toBe(true);
      return r.json();
    },
    async state() {
      return (await api.get('/api/state')).json();
    },
    async tab(id) {
      return (await this.state()).tabs.find((t) => t.id === id);
    },
  };
}

// A minimal MHTML capture of a page.
export function mhtml(body) {
  return 'From: <Saved by Blink>\r\nSnapshot-Content-Location: https://example.com/\r\nMIME-Version: 1.0\r\n' +
    'Content-Type: multipart/related; type="text/html"; boundary="b"\r\n\r\n' +
    '--b\r\nContent-Type: text/html\r\nContent-Location: https://example.com/\r\n\r\n' +
    `<html><head><title>Saved</title></head><body>${body}</body></html>\r\n--b--\r\n`;
}

// Horizontal touch swipe over an element, by a fraction of its width (negative = to the left).
export async function swipe(locator, fraction) {
  await locator.evaluate((el, f) => {
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const send = (type, cx) => el.dispatchEvent(new PointerEvent(type, { pointerType: 'touch', clientX: cx, clientY: y, bubbles: true }));
    send('pointerdown', x);
    send('pointermove', x + (f * r.width) / 2);
    send('pointermove', x + f * r.width);
    send('pointerup', x + f * r.width);
  }, fraction);
}

// 1×1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// A web server with test pages (reachable by the Capsa server: the test config allows private networks).
// /page/{name}: an HTML page with a stylesheet; /feed/{name}.xml: an RSS feed with the given items;
// /image.png: an image.
export async function pages() {
  const feeds = new Map(); // name → [{title, link, image?}]
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, kind, name = ''] = url.pathname.split('/');
    if (kind === 'page') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<html><head><title>Page ${name}</title><link rel="stylesheet" href="/style.css"></head>` +
        `<body><h1>Content of ${name}</h1><script>document.body.innerHTML = 'scripted'</script></body></html>`);
    } else if (kind === 'image.png') {
      res.setHeader('Content-Type', 'image/png');
      res.end(PNG);
    } else if (kind === 'style.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end('h1 { color: rgb(200, 0, 0) }');
    } else if (kind === 'feed' && feeds.has(name.replace(/\.xml$/, ''))) {
      const items = feeds.get(name.replace(/\.xml$/, ''));
      res.setHeader('Content-Type', 'application/rss+xml');
      res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Feed ${name}</title><link>${base}/</link>` +
        items.map((it) => `<item><title>${it.title}</title><link>${it.link}</link><description>About ${it.title}</description>` +
          (it.image ? `<enclosure url="${it.image}" type="image/png"/>` : '') + '</item>').join('') +
        '</channel></rss>');
    } else {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    page: (name) => `${base}/page/${name}`,
    image: `${base}/image.png`,
    feed: (name, items) => { feeds.set(name, items); return `${base}/feed/${name}.xml`; },
    close: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }), // browsers keep connections open
  };
}
