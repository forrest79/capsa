import { expect, request } from '@playwright/test';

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
  const anon = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Bookmarks': '1' } });
  const res = await anon.post('/api/login', { data: { username: 'test', password: 'secret', device: { name, kind: 'extension' } } });
  const { token, device: info } = await res.json();
  const api = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { 'X-Bookmarks': '1', Authorization: `Bearer ${token}` } });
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
