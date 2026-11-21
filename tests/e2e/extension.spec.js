import { chromium, expect, test as base } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, device, pages, unique } from './helpers.js';

// A browser (profile in dir) with the extension loaded; pages on *.example are served by a route.
async function launch(dir) {
  const ext = path.resolve('extension');
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  await context.route(/^https:\/\/[^/]+\.example\//, (route) => {
    const host = new URL(route.request().url()).hostname;
    route.fulfill({ contentType: 'text/html', body: `<html><head><title>Page ${host}</title></head><body><h1>Content of ${host}</h1><p style="color:red">styled</p></body></html>` });
  });
  return context;
}

const test = base.extend({
  // eslint-disable-next-line no-empty-pattern
  dir: async ({}, use) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capsa-ext-'));
    await use(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  },
  context: async ({ dir }, use) => {
    const context = await launch(dir);
    await use(context);
    await context.close();
  },
  sw: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    await use(sw);
  },
});

// Browser tabs as seen by the extension.
const browserTabs = (sw) => sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url || t.pendingUrl, windowId: t.windowId, discarded: t.discarded })));
const urls = async (sw) => (await browserTabs(sw)).map((t) => t.url);

// Tests share the server: every test starts with an empty session (a new browser would open all its tabs)
// and no groups nor pages (the extension would capture them; the RSS group cannot be deleted, only emptied).
async function emptySession() {
  const desk = await device('Phone');
  const st = await desk.state();
  const ops = [
    ...st.tabs.filter((t) => !t.closed).map((t) => ({ op: 'tab.close', id: t.id })),
    ...st.groups.filter((g) => !g.deleted).map((g) => ({ op: 'group.delete', id: g.id })),
    ...st.items.filter((i) => !i.deleted).map((i) => ({ op: 'item.delete', id: i.id })),
  ];
  if (ops.length) await desk.ops(...ops);
  return desk;
}

async function connect(context, sw) {
  const id = new URL(sw.url()).host;
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/options.html`);
  await page.getByLabel('Server URL').fill(BASE);
  await page.getByLabel('Username').fill('test');
  await page.getByLabel('Password').fill('secret');
  await page.getByRole('button', { name: 'Show password' }).click();
  await expect(page.getByLabel('Password')).toHaveAttribute('type', 'text');
  await page.getByLabel('Device name').fill(unique('Chrome'));
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByText('Connected')).toBeVisible();
  await page.close();
  return id;
}

test('mirrors tabs both ways', async ({ context, sw }) => {
  const desk = await emptySession();
  const pre = unique('pre');
  const first = context.pages()[0] || await context.newPage();
  await first.goto(`https://${pre}.example/`);
  await connect(context, sw);

  // existing tab uploaded with its title and window
  await expect.poll(async () => (await desk.state()).tabs.find((t) => t.url === `https://${pre}.example/` && !t.closed)?.title).toBe(`Page ${pre}.example`);
  const st = await desk.state();
  const preTab = st.tabs.find((t) => t.url === `https://${pre}.example/`);
  expect(st.windows.some((w) => w.id === preTab.win)).toBe(true);

  // new tab, navigation, close
  const a = unique('a');
  const page = await context.newPage();
  await page.goto(`https://${a}.example/`);
  await expect.poll(async () => (await desk.state()).tabs.find((t) => t.url === `https://${a}.example/` && !t.closed)?.title).toBe(`Page ${a}.example`);
  const aId = (await desk.state()).tabs.find((t) => t.url === `https://${a}.example/`).id;
  const b = unique('b');
  await page.goto(`https://${b}.example/`);
  await expect.poll(async () => (await desk.tab(aId)).url).toBe(`https://${b}.example/`);
  await page.close();
  await expect.poll(async () => (await desk.tab(aId)).closed).toBeGreaterThan(0);

  // a tab added on the phone opens in the browser
  const p = unique('phone');
  await desk.ops({ op: 'tab.put', id: p, url: `https://${p}.example/`, title: 'From phone', win: '' });
  await expect.poll(() => urls(sw)).toContain(`https://${p}.example/`);
  // unloaded until used (the URL is kept)
  await expect.poll(async () => (await browserTabs(sw)).find((t) => t.url === `https://${p}.example/`)?.discarded).toBe(true);
  // …and moves to the desktop window's section
  await expect.poll(async () => (await desk.tab(p)).win).not.toBe('');

  // closed on the phone → closed in the browser
  await desk.ops({ op: 'tab.close', id: preTab.id });
  await expect.poll(() => urls(sw)).not.toContain(`https://${pre}.example/`);

  // restored on the phone → opened again
  await desk.ops({ op: 'tab.restore', id: preTab.id });
  await expect.poll(() => urls(sw)).toContain(`https://${pre}.example/`);
  // no duplicates on the server
  const open = (await desk.state()).tabs.filter((t) => !t.closed && t.url === `https://${pre}.example/`);
  expect(open.length).toBe(1);
});

test('reconciliation after a pause: server tabs open, local tabs are added, nothing is duplicated', async ({ context, sw }) => {
  const desk = await emptySession();
  const keep = unique('keep');
  await (context.pages()[0] || await context.newPage()).goto(`https://${keep}.example/`);
  await connect(context, sw);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${keep}.example/` && !t.closed)).toBe(true);

  await sw.evaluate(() => engine.setSettings({ paused: true }));
  const remote = unique('remote');
  await desk.ops({ op: 'tab.put', id: remote, url: `https://${remote}.example/`, title: 'Remote', win: '' });
  const loc = unique('local');
  const page = await context.newPage();
  await page.goto(`https://${loc}.example/`);
  await new Promise((r) => setTimeout(r, 1000));
  expect(await urls(sw)).not.toContain(`https://${remote}.example/`);
  expect((await desk.state()).tabs.some((t) => t.url === `https://${loc}.example/`)).toBe(false);

  // like a browser start: links are gone, the tabs are paired again by URL
  await sw.evaluate(() => { engine.links.clear(); return engine.setSettings({ paused: false }); });
  await expect.poll(() => urls(sw)).toContain(`https://${remote}.example/`);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${loc}.example/` && !t.closed)).toBe(true);
  const st = await desk.state();
  for (const u of [keep, remote, loc]) expect(st.tabs.filter((t) => !t.closed && t.url === `https://${u}.example/`).length, u).toBe(1);
  expect((await urls(sw)).filter((u) => u === `https://${keep}.example/`).length).toBe(1);
});

test('closing the last window keeps the tabs in the session', async ({ context, sw }) => {
  const desk = await emptySession();
  const q = unique('quit');
  await (context.pages()[0] || await context.newPage()).goto(`https://${q}.example/`);
  await connect(context, sw);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${q}.example/` && !t.closed)).toBe(true);
  const id = (await desk.state()).tabs.find((t) => t.url === `https://${q}.example/` && !t.closed).id;
  // only the window with the tab stays open
  for (const p of context.pages()) if (p.url() !== `https://${q}.example/`) await p.close();
  // the browser fires onRemoved with isWindowClosing for every tab of the last window
  const closed = await sw.evaluate(async ({ url, id }) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
    await engine.onTabRemoved(tab.id, { windowId: tab.windowId, isWindowClosing: true });
    await new Promise((resolve) => setTimeout(resolve, 2500)); // the tabs of a closed window wait a while
    await engine.chain;
    return engine.sync.pending().some((op) => op.op === 'tab.close' && op.id === id);
  }, { url: `https://${q}.example/`, id });
  expect(closed).toBe(false);
  expect((await desk.tab(id)).closed).toBe(0);
});

test('closing a window closes its tabs; quitting with more windows (closed one by one) keeps them', async ({ context, sw }) => {
  const desk = await emptySession();
  const a = unique('wina');
  const b = unique('winb');
  await (context.pages()[0] || await context.newPage()).goto(`https://${a}.example/`);
  await connect(context, sw);
  const synced = async (u) => {
    const find = async () => (await desk.state()).tabs.find((t) => t.url === `https://${u}.example/` && !t.closed);
    await expect.poll(async () => Boolean(await find())).toBe(true);
    return (await find()).id;
  };
  const idA = await synced(a);
  const winB = await sw.evaluate(async (url) => (await chrome.windows.create({ url })).id, `https://${b}.example/`);
  const idB = await synced(b);

  // another window stays open: the tab of the closed window is closed on the server
  await sw.evaluate((id) => chrome.windows.remove(id), winB);
  await expect.poll(async () => (await desk.tab(idB)).closed).toBeGreaterThan(0);

  // quitting: the browser closes the window with the tab while another one is still open, then that one
  const winC = await sw.evaluate(async () => (await chrome.windows.create({ url: 'about:blank' })).id);
  const closed = await sw.evaluate(async ({ url, id, winC }) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
    await engine.onTabRemoved(tab.id, { windowId: tab.windowId, isWindowClosing: true });
    await chrome.windows.remove(winC);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await engine.chain;
    return engine.sync.pending().some((op) => op.op === 'tab.close' && op.id === id);
  }, { url: `https://${a}.example/`, id: idA, winC });
  expect(closed).toBe(false);
  expect((await desk.tab(idA)).closed).toBe(0);
});

test('a replaced tab keeps its link; a service worker start closes a leftover capture window', async ({ context, sw }) => {
  const desk = await emptySession();
  const r = unique('repl');
  await (context.pages()[0] || await context.newPage()).goto(`https://${r}.example/`);
  await connect(context, sw);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${r}.example/` && !t.closed)).toBe(true);
  const id = (await desk.state()).tabs.find((t) => t.url === `https://${r}.example/` && !t.closed).id;
  const moved = await sw.evaluate(async (id) => {
    const old = engine.tabIdOf(id);
    await engine.queue(() => engine.onTabReplaced(old + 100000, old)); // e.g. discarding gave the tab a new id
    const linked = engine.tabIdOf(id) === old + 100000 && !engine.links.has(old);
    await engine.queue(() => engine.onTabReplaced(old, old + 100000));
    return linked;
  }, id);
  expect(moved).toBe(true);

  // a capture interrupted by a stopped service worker left its minimized window open
  const exists = await sw.evaluate(async () => {
    const w = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
    await chrome.storage.session.set({ captureWindowId: w.id });
    await engine.init();
    return chrome.windows.get(w.id).then(() => true, () => false);
  });
  expect(exists).toBe(false);
});

test('saving to a group captures the page; the capture queue loads pages that are not open', async ({ context, sw }) => {
  const desk = await emptySession();
  const page = context.pages()[0] || await context.newPage();
  const s = unique('save');
  await page.goto(`https://${s}.example/`);
  await connect(context, sw);
  const gid = unique('g');
  await desk.ops({ op: 'group.put', id: gid, name: `Saved ${gid}` });
  await expect.poll(() => sw.evaluate((id) => Boolean(engine.sync.view().groups[id]), gid)).toBe(true);

  await page.bringToFront();
  const res = await sw.evaluate((groupId) => engine.saveTabs({ scope: 'current', groupId, close: true }), gid);
  expect(res.saved).toBe(1);
  await expect.poll(async () => (await desk.state()).items.find((i) => i.group === gid)?.snapshot?.size || 0).toBeGreaterThan(0);
  const item = (await desk.state()).items.find((i) => i.group === gid);
  const html = await (await desk.api.get(`/api/snapshots/${item.id}`)).text();
  expect(html).toContain(`Content of ${s}.example`);
  await expect.poll(() => urls(sw)).not.toContain(`https://${s}.example/`); // closed after saving

  // an item added elsewhere is captured in the hidden capture window, which is never synchronized
  const other = unique('later');
  const iid = unique('i');
  await desk.ops({ op: 'item.put', id: iid, group: gid, url: `https://${other}.example/`, title: 'Later' });
  await expect.poll(async () => (await desk.state()).items.find((i) => i.id === iid)?.snapshot?.size || 0, { timeout: 30_000 }).toBeGreaterThan(0);
  expect((await desk.state()).tabs.some((t) => t.url === `https://${other}.example/`)).toBe(false);
  await expect.poll(() => urls(sw)).not.toContain(`https://${other}.example/`);
});

test('a tab is saved offline from the popup only; navigating elsewhere drops it', async ({ context, sw }) => {
  const desk = await emptySession();
  const page = context.pages()[0] || await context.newPage();
  const a = unique('cap');
  await page.goto(`https://${a}.example/`);
  const ext = await connect(context, sw);
  const tabOf = async (url) => (await desk.state()).tabs.find((t) => !t.closed && t.url === url);
  await expect.poll(async () => Boolean(await tabOf(`https://${a}.example/`))).toBe(true);
  const id = (await tabOf(`https://${a}.example/`)).id;
  await page.waitForTimeout(2000);
  expect((await desk.tab(id)).snapshot).toBe(null); // never captured without asking

  // the popup (opened here as a tab) works on the active tab of the last focused window
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${ext}/popup.html`);
  await page.bringToFront();
  await popup.reload();
  await expect(popup.locator('#offline-state')).toHaveText('Not saved offline');
  await popup.getByRole('button', { name: 'Save offline' }).click();
  await expect.poll(async () => (await desk.tab(id)).snapshot?.source, { timeout: 20_000 }).toBe('extension');
  expect(await (await desk.api.get(`/api/snapshots/${id}`)).text()).toContain(`Content of ${a}.example`);
  await popup.reload();
  await expect(popup.locator('#offline-state')).toHaveText('Saved offline');
  await popup.close();

  // the same tab on another page is not saved offline any more
  const b = unique('nav');
  await page.goto(`https://${b}.example/`);
  await expect.poll(async () => (await desk.tab(id)).url).toBe(`https://${b}.example/`);
  const tab = await desk.tab(id);
  expect(tab.snapshot).toBe(null);
  expect(tab.wantSnapshot).toBe(0);
});

test("the extension replaces the server's copy with its own capture", async ({ context, sw }) => {
  const web = await pages();
  const desk = await emptySession();
  const gid = unique('g');
  const iid = unique('i');
  await desk.ops(
    { op: 'group.put', id: gid, name: `Pages ${gid}` },
    { op: 'item.put', id: iid, group: gid, url: web.page(iid), title: 'Server first' },
  );
  const source = async () => (await desk.state()).items.find((i) => i.id === iid)?.snapshot?.source;
  await expect.poll(source).toBe('server');
  expect(await (await desk.api.get(`/api/snapshots/${iid}`)).text()).toContain(`Content of ${iid}`);

  await connect(context, sw);
  await expect.poll(source, { timeout: 20_000 }).toBe('extension');
  expect(await (await desk.api.get(`/api/snapshots/${iid}`)).text()).toContain('scripted'); // the page as rendered
  await web.close();
});

test('popup lists groups and saves to a new group', async ({ context, sw }) => {
  const desk = await emptySession();
  const page = context.pages()[0] || await context.newPage();
  const s = unique('pop');
  await page.goto(`https://${s}.example/`);
  const id = await connect(context, sw);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${id}/popup.html`);
  await expect(popup.getByRole('status').first()).toHaveText(/Online/);
  const name = unique('PopupGroup');
  await popup.getByLabel('Group', { exact: true }).selectOption({ label: 'New group…' });
  await popup.getByLabel('New group name').fill(name);
  await popup.getByText('All in window').click();
  await popup.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(popup.getByText(/saved|Saved/)).toBeVisible();
  await expect.poll(async () => {
    const st = await desk.state();
    const g = st.groups.find((x) => x.name === name);
    return g ? st.items.filter((i) => i.group === g.id).map((i) => i.url) : [];
  }).toContain(`https://${s}.example/`);
  await expect(popup.locator('#groups').getByText(name)).toBeVisible();
});

test('browser restart: the session survives quitting, tabs come back without duplicates', async ({ dir }) => {
  const desk = await emptySession();
  let context = await launch(dir);
  let sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const t1 = unique('r1');
  const t2 = unique('r2');
  await (context.pages()[0] || await context.newPage()).goto(`https://${t1}.example/`);
  await connect(context, sw);
  await (await context.newPage()).goto(`https://${t2}.example/`);
  await expect.poll(async () => (await desk.state()).tabs.filter((t) => !t.closed).map((t) => t.url).sort())
    .toEqual([`https://${t1}.example/`, `https://${t2}.example/`]);
  await context.close(); // quit

  // while the browser is off, a tab is added on the phone
  const t3 = unique('r3');
  await desk.ops({ op: 'tab.put', id: t3, url: `https://${t3}.example/`, title: 'Phone', win: '' });
  await new Promise((r) => setTimeout(r, 500));
  expect((await desk.state()).tabs.filter((t) => !t.closed).length).toBe(3); // quitting closed nothing

  // the restarted browser (here not restoring its tabs) opens the whole session
  context = await launch(dir);
  sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const wanted = [t1, t2, t3].map((x) => `https://${x}.example/`);
  await expect.poll(async () => (await urls(sw)).filter((u) => wanted.includes(u)).sort()).toEqual(wanted.sort());
  await new Promise((r) => setTimeout(r, 1500));
  const open = (await desk.state()).tabs.filter((t) => !t.closed);
  expect(open.map((t) => t.url).sort()).toEqual(wanted.sort());
  await context.close();
});
