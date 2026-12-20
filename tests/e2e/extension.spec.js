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

// Tests share the server: every test starts with an empty session (a new browser would list all its tabs),
// no groups nor pages (the extension would capture them), no ignored sites and an empty speed dial.
async function emptySession() {
  const desk = await device('Phone');
  const st = await desk.state();
  const ops = [
    ...st.tabs.filter((t) => !t.closed).map((t) => ({ op: 'tab.close', id: t.id })),
    ...st.groups.filter((g) => !g.deleted).map((g) => ({ op: 'group.delete', id: g.id })),
    ...st.items.filter((i) => !i.deleted).map((i) => ({ op: 'item.delete', id: i.id })),
    ...st.ignored.filter((ig) => !ig.deleted).map((ig) => ({ op: 'site.unignore', id: ig.id })),
    ...st.dials.filter((d) => !d.deleted).map((d) => ({ op: 'dial.delete', id: d.id })),
  ];
  if (ops.length) await desk.ops(...ops);
  return desk;
}

async function connect(context, sw) {
  const id = new URL(sw.url()).host;
  // on a new profile the extension opens its options page itself, which may take over this navigation
  const url = `chrome-extension://${id}/options.html`;
  const page = context.pages().find((p) => p.url() === url) || await context.newPage();
  if (page.url() !== url) await page.goto(url).catch(() => {});
  await expect(page).toHaveURL(url);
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

// Server tabs not open in the browser (as listed in the popup).
const missing = (sw) => sw.evaluate(() => engine.missing().map((t) => t.url));
const badge = (sw) => sw.evaluate(() => chrome.action.getBadgeText({}));

test('mirrors tabs to the server; tabs from elsewhere are only listed until opened', async ({ context, sw }) => {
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

  // new tab, navigation; closing it in the browser removes it from the server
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
  expect(await missing(sw)).toEqual([]);

  // a tab added on the phone is not opened, only listed
  const p = unique('phone');
  await desk.ops({ op: 'tab.put', id: p, url: `https://${p}.example/`, title: 'From phone', win: '' });
  await expect.poll(() => missing(sw)).toEqual([`https://${p}.example/`]);
  await expect.poll(() => badge(sw)).toBe('1');
  expect(await urls(sw)).not.toContain(`https://${p}.example/`);
  // …until it is opened from the list (loaded, in this window) and moves to the desktop window's section
  await sw.evaluate((id) => engine.queue(() => engine.openMissing(id)), p);
  await expect.poll(() => urls(sw)).toContain(`https://${p}.example/`);
  await expect.poll(async () => (await desk.tab(p)).win).not.toBe('');
  expect(await missing(sw)).toEqual([]);

  // closed (deleted) on the phone → closed in the browser
  await desk.ops({ op: 'tab.close', id: preTab.id });
  await expect.poll(() => urls(sw)).not.toContain(`https://${pre}.example/`);

  // restored on the phone → listed, not opened
  await desk.ops({ op: 'tab.restore', id: preTab.id });
  await expect.poll(() => missing(sw)).toEqual([`https://${pre}.example/`]);
  expect(await urls(sw)).not.toContain(`https://${pre}.example/`);
});

test('tabs of an ignored site stay open in the browser but are not synchronized until it is removed', async ({ context, sw }) => {
  const desk = await emptySession();
  await connect(context, sw);
  const site = unique('mail');
  const open = (url) => async () => (await desk.state()).tabs.filter((t) => t.url === url && !t.closed).length;
  const page = await context.newPage();
  await page.goto(`https://${site}.example/`);
  await expect.poll(open(`https://${site}.example/`)).toBe(1);
  const id = (await desk.state()).tabs.find((t) => t.url === `https://${site}.example/`).id;

  // ignored on the phone: the server tab is removed, the browser tab stays open, unlinked
  const ig = unique('ig');
  await desk.ops({ op: 'site.ignore', id: ig, url: `https://${site}.example/` });
  await expect.poll(async () => sw.evaluate((syncId) => engine.tabIdOf(syncId) === undefined, id)).toBe(true);
  expect(await urls(sw)).toContain(`https://${site}.example/`);
  // navigating within the site, or another tab getting there, adds nothing
  await page.goto(`https://${site}.example/other`);
  const other = unique('other');
  const page2 = await context.newPage();
  await page2.goto(`https://${other}.example/`);
  await expect.poll(open(`https://${other}.example/`)).toBe(1);
  const otherId = (await desk.state()).tabs.find((t) => t.url === `https://${other}.example/` && !t.closed).id;
  await page2.goto(`https://${site}.example/third`);
  await expect.poll(async () => (await desk.tab(otherId)).closed).toBeGreaterThan(0);
  await sw.evaluate(() => engine.queue(() => engine.verify()));
  expect((await desk.state()).tabs.filter((t) => t.url.startsWith(`https://${site}.example/`) && !t.closed)).toEqual([]);
  expect(await urls(sw)).toEqual(expect.arrayContaining([`https://${site}.example/other`, `https://${site}.example/third`]));
  expect(await missing(sw)).toEqual([]);

  // removed from the ignored sites: its open tabs are synchronized again
  await desk.ops({ op: 'site.unignore', id: ig });
  await expect.poll(open(`https://${site}.example/other`)).toBe(1);
  await expect.poll(open(`https://${site}.example/third`)).toBe(1);
});

test('popup: tabs not open here are opened or deleted one by one; the current tab is deleted; restore opens it', async ({ context, sw }) => {
  const desk = await emptySession();
  const page = context.pages()[0] || await context.newPage();
  const cur = unique('cur');
  await page.goto(`https://${cur}.example/`);
  const ext = await connect(context, sw);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${cur}.example/` && !t.closed)).toBe(true);
  const curId = (await desk.state()).tabs.find((t) => t.url === `https://${cur}.example/` && !t.closed).id;
  const x = unique('x');
  const y = unique('y');
  await desk.ops(
    { op: 'tab.put', id: x, url: `https://${x}.example/`, title: `Tab ${x}`, win: '' },
    { op: 'tab.put', id: y, url: `https://${y}.example/`, title: `Tab ${y}`, win: '' },
  );
  await expect.poll(async () => (await missing(sw)).length).toBe(2);

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${ext}/popup.html`);
  await expect(popup.getByText('Not open in this browser (2)')).toBeVisible();
  await popup.getByRole('button', { name: `Open Tab ${x}` }).click();
  await expect.poll(() => urls(sw)).toContain(`https://${x}.example/`);
  await expect(popup.getByText('Not open in this browser (1)')).toBeVisible();
  await popup.getByRole('button', { name: `Delete Tab ${y}` }).click();
  await expect.poll(async () => (await desk.tab(y)).closed).toBeGreaterThan(0);
  await expect(popup.locator('#missing-section')).toBeHidden();
  await expect(popup.locator('#closed').getByText(`Tab ${y}`)).toBeVisible();

  // Delete on the current tab removes it from the session and closes it
  await page.bringToFront();
  await popup.reload();
  await popup.locator('#delete-current').click();
  await expect.poll(async () => (await desk.tab(curId)).closed).toBeGreaterThan(0);
  await expect.poll(() => urls(sw)).not.toContain(`https://${cur}.example/`);

  // Recently removed → Restore opens it in this browser
  await popup.reload();
  await popup.locator('#closed li', { hasText: `Tab ${y}` }).getByRole('button', { name: 'Restore' }).click();
  await expect.poll(async () => (await desk.tab(y)).closed).toBe(0);
  await expect.poll(() => urls(sw)).toContain(`https://${y}.example/`);
  expect(await missing(sw)).toEqual([]);
});

test('reconciliation after a pause: local tabs are added, server tabs are listed, nothing is duplicated', async ({ context, sw }) => {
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
  expect((await desk.state()).tabs.some((t) => t.url === `https://${loc}.example/`)).toBe(false);

  // like a browser start: links are gone, the tabs are paired again by URL
  await sw.evaluate(() => { engine.links.clear(); return engine.setSettings({ paused: false }); });
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${loc}.example/` && !t.closed)).toBe(true);
  await expect.poll(() => missing(sw)).toEqual([`https://${remote}.example/`]);
  expect(await urls(sw)).not.toContain(`https://${remote}.example/`);
  const st = await desk.state();
  for (const u of [keep, remote, loc]) expect(st.tabs.filter((t) => !t.closed && t.url === `https://${u}.example/`).length, u).toBe(1);
});

test('closing a window or the last window keeps its tabs in the session', async ({ context, sw }) => {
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

  await sw.evaluate((id) => chrome.windows.remove(id), winB);
  await expect.poll(() => missing(sw)).toEqual([`https://${b}.example/`]);
  await expect.poll(() => badge(sw)).toBe('1');
  expect((await desk.tab(idB)).closed).toBe(0);

  // opened again by hand: it takes its server tab back, no duplicate
  await (await context.newPage()).goto(`https://${b}.example/`);
  await expect.poll(() => missing(sw)).toEqual([]);
  await expect.poll(() => badge(sw)).toBe('');
  await new Promise((r) => setTimeout(r, 1000));
  expect((await desk.state()).tabs.filter((t) => !t.closed && t.url === `https://${b}.example/`).map((t) => t.id)).toEqual([idB]);

  // a tab closed while paused is kept
  await sw.evaluate(() => engine.setSettings({ paused: true }));
  await sw.evaluate(async (url) => chrome.tabs.remove((await chrome.tabs.query({})).find((t) => t.url === url).id), `https://${b}.example/`);
  await expect.poll(() => sw.evaluate((id) => engine.tabIdOf(id) === undefined, idB)).toBe(true);
  await sw.evaluate(() => engine.setSettings({ paused: false }));
  await expect.poll(() => missing(sw)).toEqual([`https://${b}.example/`]);

  // the last window: the browser fires onRemoved for its tabs
  await sw.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({})).find((t) => t.url === url);
    await engine.queue(() => engine.onTabRemoved(tab.id, { isWindowClosing: true }));
  }, `https://${a}.example/`);
  expect(await sw.evaluate(() => engine.sync.pending().some((op) => op.op === 'tab.close'))).toBe(false);
  await new Promise((r) => setTimeout(r, 500));
  expect((await desk.tab(idA)).closed).toBe(0);
  expect((await desk.tab(idB)).closed).toBe(0);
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

test('saving to a group captures the page; pages not open are opened for a capture unless the option is off', async ({ context, sw }) => {
  const desk = await emptySession();
  const page = context.pages()[0] || await context.newPage();
  const s = unique('save');
  await page.goto(`https://${s}.example/`);
  const ext = await connect(context, sw);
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
  await expect.poll(() => urls(sw)).not.toContain(`https://${s}.example/`); // closed after saving…
  expect((await desk.state()).tabs.some((t) => t.url === `https://${s}.example/` && !t.closed)).toBe(false); // …and removed

  // with the option off an item added elsewhere is not opened by itself…
  const options = await context.newPage();
  await options.goto(`chrome-extension://${ext}/options.html`);
  const option = options.getByLabel('Capture also pages not open here');
  await expect(option).toBeChecked(); // on by default
  await option.uncheck();
  await expect.poll(() => sw.evaluate(() => engine.config.captureClosed)).toBe(false);
  const other = unique('later');
  const iid = unique('i');
  await desk.ops({ op: 'item.put', id: iid, group: gid, url: `https://${other}.example/`, title: 'Later' });
  await expect.poll(() => sw.evaluate((id) => Boolean(engine.sync.view().items[id]), iid)).toBe(true);
  expect(await sw.evaluate(async () => {
    let opened = 0;
    const count = () => { opened++; };
    chrome.tabs.onCreated.addListener(count);
    await engine.runCapture();
    await new Promise((r) => setTimeout(r, 3000));
    chrome.tabs.onCreated.removeListener(count);
    return opened;
  })).toBe(0);
  expect((await desk.state()).items.find((i) => i.id === iid).snapshot?.source).not.toBe('extension');

  // …but captured when the user opens it
  const opened = await context.newPage();
  await opened.goto(`https://${other}.example/`);
  await expect.poll(async () => (await desk.state()).items.find((i) => i.id === iid)?.snapshot?.source, { timeout: 20_000 }).toBe('extension');

  // with the option on a page is captured in the hidden capture window, which is never synchronized
  await option.check();
  await expect.poll(() => sw.evaluate(() => engine.config.captureClosed)).toBe(true);
  const hidden = unique('hidden');
  const hid = unique('i');
  await desk.ops({ op: 'item.put', id: hid, group: gid, url: `https://${hidden}.example/`, title: 'Hidden' });
  await expect.poll(async () => (await desk.state()).items.find((i) => i.id === hid)?.snapshot?.size || 0, { timeout: 30_000 }).toBeGreaterThan(0);
  expect((await desk.state()).tabs.some((t) => t.url === `https://${hidden}.example/`)).toBe(false);
  await expect.poll(() => urls(sw)).not.toContain(`https://${hidden}.example/`);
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

test('new tab page: the speed dial is synchronized and edited, tabs not open here are opened in it or deleted, groups are listed, their pages deleted', async ({ context, sw }) => {
  const desk = await emptySession();
  const ext = await connect(context, sw);
  const laptop = await device(unique('Laptop'));
  const [d, lt, p, g, it, win] = ['dial', 'lt', 'ph', 'g', 'it', 'w'].map(unique);
  await laptop.ops({ op: 'window.put', id: win }, { op: 'tab.put', id: lt, url: `https://${lt}.example/`, title: `Laptop ${lt}`, win });
  await desk.ops(
    { op: 'dial.put', id: d, url: `https://${d}.example/`, title: `Dial ${d}` },
    { op: 'tab.put', id: p, url: `https://${p}.example/`, title: `Phone ${p}`, win: '' },
    { op: 'group.put', id: g, name: `Group ${g}`, onlineOnly: true }, // nothing to capture
    { op: 'item.put', id: it, group: g, url: `https://${it}.example/`, title: `Item ${it}` },
  );
  await expect.poll(async () => (await missing(sw)).length).toBe(2);

  // the page replaces the browser's new tab page
  const page = await context.newPage();
  await page.goto('chrome://newtab/');
  await expect(page).toHaveTitle('New tab');
  await expect(page.getByRole('link', { name: `Dial ${d}` })).toHaveAttribute('href', `https://${d}.example/`);
  await expect(page.getByRole('link', { name: 'Capsa' })).toHaveAttribute('href', BASE + '/');
  // other tabs per device (named), the phone's last; groups collapsed until opened, Open all opens their pages
  await expect(page.locator('#sections h3 .name')).toHaveText([`${laptop.info.name} · 1`, 'From phone · 1']);
  await expect(page.getByRole('button', { name: 'Options' })).toBeVisible();
  await expect(page.locator('details.group summary .name')).toHaveText(`Group ${g} · 1`);
  await expect(page.getByRole('link', { name: `Item ${it}` })).toBeHidden();
  await page.getByText(`Group ${g}`).click();
  await expect(page.getByRole('link', { name: `Item ${it}` })).toBeVisible();
  await page.getByRole('button', { name: `Open all pages of Group ${g}` }).click();
  await expect.poll(() => urls(sw)).toContain(`https://${it}.example/`);

  // a tab not open here and a page of a group are deleted one by one (from the server)
  const [p2, it2] = ['ph2', 'it2'].map(unique);
  await desk.ops(
    { op: 'tab.put', id: p2, url: `https://${p2}.example/`, title: `Phone ${p2}`, win: '' },
    { op: 'item.put', id: it2, group: g, url: `https://${it2}.example/`, title: `Item ${it2}` },
  );
  await expect(page.locator('details.group summary .name')).toHaveText(`Group ${g} · 2`);
  await page.getByRole('button', { name: `Delete Phone ${p2}` }).click();
  await expect(page.getByRole('link', { name: `Phone ${p2}` })).toBeHidden();
  await expect.poll(async () => Boolean((await desk.tab(p2)).closed)).toBe(true);
  await page.getByRole('button', { name: `Delete Item ${it2}` }).click();
  await expect(page.getByRole('link', { name: `Item ${it2}` })).toBeHidden();
  await expect(page.locator('details.group summary .name')).toHaveText(`Group ${g} · 1`);
  await expect.poll(async () => Boolean((await desk.state()).items.find((x) => x.id === it2).deleted)).toBe(true);
  expect(await urls(sw)).not.toContain(`https://${p2}.example/`);

  // a tab not open here opens in this tab, which takes the server tab over
  await page.getByRole('link', { name: `Phone ${p}` }).click();
  await expect(page).toHaveURL(`https://${p}.example/`);
  await expect.poll(async () => (await desk.tab(p)).win).not.toBe('');
  expect(await missing(sw)).toEqual([`https://${lt}.example/`]);
  expect((await desk.state()).tabs.filter((t) => t.url === `https://${p}.example/` && !t.closed)).toHaveLength(1);

  // the icon of a device opens all its tabs here (the laptop's window comes back), without duplicates
  await page.goto(`chrome-extension://${ext}/newtab.html`);
  await page.getByRole('button', { name: `Open all tabs of ${laptop.info.name}` }).click();
  await expect.poll(() => urls(sw)).toContain(`https://${lt}.example/`);
  await expect.poll(() => missing(sw)).toEqual([]);
  await expect(page.locator('#sections')).toContainText('No tabs open elsewhere.');
  expect((await desk.state()).tabs.filter((t) => t.url === `https://${lt}.example/` && !t.closed)).toHaveLength(1);

  // adding a tile (+ at the top; the address without https://); an address that is not a web page is refused
  await page.goto(`chrome-extension://${ext}/newtab.html`);
  await expect(page.locator('#dials .tile')).toHaveCount(1);
  await page.getByTitle('Add a page to the speed dial').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('URL', { exact: true }).fill('ftp://files.example/');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByText('Enter the address of a web page')).toBeVisible();
  const n = unique('new');
  await dialog.getByLabel('URL', { exact: true }).fill(`${n}.example/`);
  await dialog.getByLabel('Title').fill(`New ${n}`);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toBeHidden();
  const live = async () => (await desk.state()).dials.filter((x) => !x.deleted).sort((a, b) => a.pos - b.pos);
  await expect.poll(async () => (await live()).map((x) => x.title)).toEqual([`Dial ${d}`, `New ${n}`]);
  const added = (await live())[1];
  expect(added.url).toBe(`https://${n}.example/`);

  // dragged before the first tile
  const tile = (name) => page.locator('#dials .tile', { hasText: name });
  await tile(`New ${n}`).dragTo(tile(`Dial ${d}`), { targetPosition: { x: 5, y: 50 } });
  await expect.poll(async () => (await live()).map((x) => x.id)).toEqual([added.id, d]);
  await expect(page.locator('#dials .tile-title')).toHaveText([`New ${n}`, `Dial ${d}`]);
  // dropped on the right half of the last tile: last
  await tile(`New ${n}`).dragTo(tile(`Dial ${d}`), { targetPosition: { x: 100, y: 50 } });
  await expect.poll(async () => (await live()).map((x) => x.id)).toEqual([d, added.id]);
  await expect(page.locator('.drop-before, .drop-after, .dragging')).toHaveCount(0);
  // Move left / Move right in the edit dialog, which stays open
  await page.getByRole('button', { name: `Edit New ${n}` }).click();
  await expect(dialog.getByRole('button', { name: 'Move right' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Move left' }).click();
  await expect.poll(async () => (await live()).map((x) => x.id)).toEqual([added.id, d]);
  await expect(dialog.getByRole('button', { name: 'Move left' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Move right' })).toBeEnabled();
  await expect(page.locator('#dials .tile-title')).toHaveText([`New ${n}`, `Dial ${d}`]);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  // an icon URL; one that fails to load falls back to the page's icon from the browser
  await page.getByRole('button', { name: `Edit Dial ${d}` }).click();
  await expect(dialog.getByLabel('Title')).toHaveValue(`Dial ${d}`);
  await dialog.getByLabel('Icon URL').fill('https://icons.example/broken.png');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect.poll(async () => (await desk.state()).dials.find((x) => x.id === d).icon).toBe('https://icons.example/broken.png');
  await expect(tile(`Dial ${d}`).locator('img')).toHaveAttribute('src', new RegExp(`^chrome-extension://${ext}/_favicon/`));

  // deleted
  await page.getByRole('button', { name: `Edit New ${n}` }).click();
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(tile(`New ${n}`)).toBeHidden();
  await expect.poll(async () => (await live()).map((x) => x.id)).toEqual([d]);

  // changes made elsewhere show up at once; the context menu adds the page
  await desk.ops({ op: 'dial.put', id: d, title: `Renamed ${d}` });
  await expect(page.getByRole('link', { name: `Renamed ${d}` })).toBeVisible();
  const c = unique('ctx');
  await sw.evaluate((url) => engine.addDial({ url, title: 'From the menu' }), `https://${c}.example/`);
  await expect(page.getByRole('link', { name: 'From the menu' })).toBeVisible();
  await expect.poll(async () => (await live()).map((x) => x.url)).toEqual([`https://${d}.example/`, `https://${c}.example/`]);
  // without an icon URL, the large icon its page declares (found once, then kept), not the small favicon
  const big = unique('big');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  let fetched = 0;
  await context.route(new RegExp(`^https://${big}\\.example/`), (route) => {
    if (new URL(route.request().url()).pathname === '/touch.png') return route.fulfill({ contentType: 'image/png', body: png });
    fetched++;
    return route.fulfill({ contentType: 'text/html', body: '<html><head><link rel="icon" href="/favicon.ico"><link rel="apple-touch-icon" href="/touch.png"></head></html>' });
  });
  await desk.ops({ op: 'dial.put', id: big, url: `https://${big}.example/`, title: `Big ${big}` });
  await expect(tile(`Big ${big}`).locator('img')).toHaveAttribute('src', `https://${big}.example/touch.png`);
  await page.reload();
  await expect(tile(`Big ${big}`).locator('img')).toHaveAttribute('src', `https://${big}.example/touch.png`);
  expect(fetched).toBe(1);

  // a list longer than the window scrolls inside its box, the page does not scroll
  await page.setViewportSize({ width: 1000, height: 500 });
  const many = Array.from({ length: 30 }, (_, i) => unique('many' + i));
  await desk.ops(...many.map((m) => ({ op: 'tab.put', id: m, url: `https://${m}.example/`, title: `Many ${m}`, win: '' })));
  await expect(page.locator('#sections li')).toHaveCount(30);
  const sizes = await page.evaluate(() => {
    const list = document.getElementById('sections');
    return { page: document.scrollingElement.scrollHeight, window: innerHeight, list: list.scrollHeight, box: list.clientHeight, bottom: list.closest('section').getBoundingClientRect().bottom };
  });
  expect(sizes.page).toBeLessThanOrEqual(sizes.window);
  expect(sizes.list).toBeGreaterThan(sizes.box);
  expect(sizes.bottom).toBeLessThanOrEqual(sizes.window);

  // tiles per row from the options (this browser only), applied to an open new tab page at once
  const columns = () => page.locator('#dials').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
  const automatic = await columns();
  const options = await context.newPage();
  await options.goto(`chrome-extension://${ext}/options.html`);
  await expect(options.getByLabel('Speed dial tiles per row')).toHaveValue('0');
  await options.getByLabel('Speed dial tiles per row').selectOption('3');
  await expect(options.getByText('Saved.')).toBeVisible();
  await expect.poll(columns).toBe(3);
  await options.reload();
  await expect(options.getByLabel('Speed dial tiles per row')).toHaveValue('3');
  await options.getByLabel('Speed dial tiles per row').selectOption('0');
  await expect.poll(columns).toBe(automatic);

  // an empty speed dial says how to add pages
  await desk.ops(...(await live()).map((x) => ({ op: 'dial.delete', id: x.id })));
  await expect(page.locator('#dials .tile')).toHaveCount(0);
  await expect(page.locator('#dials')).toContainText('Add pages to the speed dial with + at the top');
});

test('browser restart: the session survives quitting, Open all brings the tabs back without duplicates', async ({ dir }) => {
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

  // the restarted browser (here not restoring its tabs) lists the whole session; Open all opens it
  context = await launch(dir);
  sw = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const wanted = [t1, t2, t3].map((x) => `https://${x}.example/`);
  await expect.poll(async () => (await missing(sw)).sort()).toEqual(wanted.sort());
  await expect.poll(() => badge(sw)).toBe('3');
  await sw.evaluate(() => engine.queue(() => engine.openMissing()));
  await expect.poll(async () => (await urls(sw)).filter((u) => wanted.includes(u)).sort()).toEqual(wanted.sort());
  await new Promise((r) => setTimeout(r, 1500));
  const open = (await desk.state()).tabs.filter((t) => !t.closed);
  expect(open.map((t) => t.url).sort()).toEqual(wanted.sort());
  await context.close();
});
