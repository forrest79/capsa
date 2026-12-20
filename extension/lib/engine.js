// The extension's synchronization engine: sends the browser's tabs to the server, follows changes and removals
// made elsewhere, lists the server's tabs that are not open here (opened only on request), pairs tabs again after
// a browser start, captures page snapshots (of tabs saved offline and every page in a group), and performs the
// popup's actions and those of the new tab page (speed dial, tabs not open here, groups). Closing a tab removes it from the server, closing a window or the browser does not. Tabs of
// ignored sites (chosen in the web app) are never synchronized.
//
// Every browser event and every remote change is handled in one serialized queue, so the engine's own
// actions (opening and closing tabs) are linked before their events are processed and never echo back.

import { Sync, createClient } from '../shared/sync.js';
import { dials, groupItems, groups, isIgnored, isSyncableUrl, keptOffline, needsCapture, openTabs, pages, recentlyClosed, savedOffline, uuid } from '../shared/model.js';
import { faviconOf, matchTabs, missingFor, missingSections, missingTabs, normalizeUrl, sameOrder, tabUpdate } from './mirror.js';

const local = chrome.storage.local;
const session = chrome.storage.session; // cleared when the browser (or the extension) restarts

export const DEFAULTS = {
  server: '', token: '', deviceId: '', deviceName: '', username: '',
  includePinned: false, lazy: true, captureClosed: true, paused: false,
  dialColumns: 0, // speed dial tiles per row on the new tab page; 0 = as many as fit
};

const MAX_CAPTURE_ATTEMPTS = 3;
const CAPTURE_TIMEOUT = 60_000;
const CAPTURE_SETTLE = 3000;

export async function getConfig() {
  const { config } = await local.get('config');
  return { ...DEFAULTS, ...config };
}

const syncStorage = {
  get: async (key) => (await local.get('sync.' + key))['sync.' + key],
  set: (key, value) => local.set({ ['sync.' + key]: value }),
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Engine {
  constructor({ onChanged = () => {} } = {}) {
    this.onChanged = onChanged;
    this.chain = Promise.resolve();
    this.config = { ...DEFAULTS };
    this.sync = null;
    this.links = new Map(); // browser tab id → synced tab id
    this.winLinks = new Map(); // browser window id → synced window id
    this.captureWindowId = null;
    this.captureReady = Promise.resolve();
    this.updateTimers = new Map();
    this.devices = null; // device id → name (GET /api/devices), for the new tab page
    this.askedDevices = new Set();
  }

  // Runs fn after everything queued before it; errors are logged, never break the queue.
  queue(fn) {
    const run = this.chain.then(fn).catch((e) => console.error('capsa:', e));
    this.chain = run;
    return run;
  }

  async init() {
    this.config = await getConfig();
    const s = await session.get(['links', 'winLinks', 'started', 'captureWindowId']);
    this.links = new Map(s.links || []);
    this.winLinks = new Map(s.winLinks || []);
    this.captureWindowId = s.captureWindowId ?? null;
    // A capture window of a stopped service worker (its capture was interrupted) is not needed any more.
    await this.closeCaptureWindow();
    if (!this.configured()) return;
    await this.startSync();
    if (!s.started) {
      // A new browser session (or the extension was reloaded): pair the tabs again.
      await session.set({ started: true });
      this.queue(() => this.reconcile());
    }
  }

  configured() {
    return Boolean(this.config.server && this.config.token);
  }

  active() {
    return this.configured() && !this.config.paused && this.sync && !this.sync.stopped;
  }

  async startSync() {
    this.sync?.stop();
    const base = this.config.server;
    this.client = createClient(base, this.config.token);
    this.sync = await new Sync({
      client: this.client,
      storage: syncStorage,
      wsUrl: base.replace(/^http/, 'ws') + '/api/ws',
      wsToken: this.config.token,
      onChange: (sync, changes) => {
        if (changes) this.queue(() => this.applyRemote(changes));
        this.changed();
      },
      onStatus: () => this.changed(),
      onUnauthorized: () => this.queue(() => this.logout(false)),
    }).load();
    this.sync.connect();
    this.sync.flush();
  }

  changed() {
    clearTimeout(this.changedTimer);
    this.changedTimer = setTimeout(() => {
      this.updateBadge();
      this.onChanged(this);
      this.scheduleCapture();
    }, 200);
  }

  async saveLinks() {
    await session.set({ links: [...this.links], winLinks: [...this.winLinks] });
    this.updateBadge();
  }

  // Open server tabs not open in this browser (in server order).
  missing() {
    if (!this.active()) return [];
    return missingTabs(openTabs(this.sync.view()), new Set(this.links.values()), this.config.includePinned);
  }

  // The toolbar icon shows the number of tabs not open here.
  updateBadge() {
    const n = this.missing().length;
    chrome.action.setBadgeText({ text: n ? String(n) : '' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#0969da' }).catch(() => {});
    chrome.action.setTitle({ title: n ? `Capsa · ${n} ${n === 1 ? 'tab' : 'tabs'} not open in this browser` : 'Capsa' }).catch(() => {});
  }

  tabIdOf(syncId) {
    for (const [tabId, id] of this.links) if (id === syncId) return tabId;
    return undefined;
  }

  // Tabs that take part in synchronization: normal, non-incognito windows, not the capture window.
  async eligible(tab) {
    if (tab.incognito || tab.windowId === this.captureWindowId) return false;
    try {
      return (await chrome.windows.get(tab.windowId)).type === 'normal';
    } catch {
      return false;
    }
  }

  // ---- local → server

  // Debounced per tab: titles and favicons change several times while a page loads.
  tabUpdated(tabId) {
    clearTimeout(this.updateTimers.get(tabId));
    this.updateTimers.set(tabId, setTimeout(() => {
      this.updateTimers.delete(tabId);
      this.queue(() => this.onTabChanged(tabId));
    }, 500));
  }

  async onTabChanged(tabId) {
    if (!this.active()) return;
    await this.captureReady;
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return; // closed meanwhile
    }
    if (!(await this.eligible(tab))) return;
    let syncId = this.links.get(tabId);
    if (tab.pinned && !this.config.includePinned) {
      if (syncId) {
        this.links.delete(tabId);
        await this.saveLinks();
        await this.sync.enqueue({ op: 'tab.close', id: syncId });
      }
      return;
    }
    const url = tab.url || tab.pendingUrl;
    if (!isSyncableUrl(url)) return;
    if (isIgnored(this.sync.view(), url)) {
      if (syncId) { // navigated to an ignored site: it leaves the session, the browser tab stays
        this.links.delete(tabId);
        await this.saveLinks();
        await this.sync.enqueue({ op: 'tab.close', id: syncId });
      }
      return;
    }
    let rec = syncId ? this.sync.view().tabs[syncId] : undefined;
    if (rec?.closed) return; // closed on another device: applyRemote closes it
    const win = await this.winOf(tab.windowId);
    if (!syncId) {
      // a page not open here (e.g. one of a closed window) takes its server tab back instead of a duplicate
      rec = missingFor(this.missing(), url, win);
      syncId = rec?.id || uuid();
      this.links.set(tabId, syncId);
      await this.saveLinks();
    }
    const op = tabUpdate(syncId, rec, {
      url,
      title: tab.title || '',
      favicon: faviconOf(tab),
      win,
      pinned: tab.pinned,
      titleKnown: tab.status === 'complete' && !tab.discarded && Boolean(tab.title) && tab.title !== url,
    });
    if (op) await this.sync.enqueue(op);
    if (tab.status === 'complete') this.scheduleCapture(); // a page loaded in a tab can be captured now
  }

  async winOf(windowId) {
    let win = this.winLinks.get(windowId);
    if (!win) {
      win = uuid();
      this.winLinks.set(windowId, win);
      await this.saveLinks();
      await this.sync.enqueue({ op: 'window.put', id: win });
    }
    return win;
  }

  // A closed browser tab is removed from the session. Tabs closed with their window stay on the server, they are
  // only not open here: a quitting browser closes its windows the same way.
  async onTabRemoved(tabId, { isWindowClosing }) {
    const syncId = this.links.get(tabId);
    if (!syncId) return; // not synchronized, or closed by the engine
    this.links.delete(tabId);
    await this.saveLinks();
    if (!isWindowClosing && this.active()) await this.sync.enqueue({ op: 'tab.close', id: syncId });
  }

  // Prerendering or discarding replaced a browser tab: the new one keeps its link.
  async onTabReplaced(added, removed) {
    const id = this.links.get(removed);
    if (id) {
      this.links.delete(removed);
      this.links.set(added, id);
      await this.saveLinks();
    }
    await this.onTabChanged(added);
  }

  onWindowRemoved(windowId) {
    if (windowId === this.captureWindowId) {
      this.captureWindowId = null;
      session.set({ captureWindowId: null });
    }
    if (this.winLinks.delete(windowId)) this.saveLinks();
  }

  scheduleOrder() {
    clearTimeout(this.orderTimer);
    this.orderTimer = setTimeout(() => this.queue(() => this.sendOrder()), 1000);
  }

  async sendOrder() {
    if (!this.active()) return;
    const ids = [];
    for (const w of await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })) {
      if (w.incognito || w.id === this.captureWindowId) continue;
      for (const t of w.tabs.sort((a, b) => a.index - b.index)) {
        const id = this.links.get(t.id);
        if (id) ids.push(id);
      }
    }
    const linked = new Set(ids);
    const current = openTabs(this.sync.view()).filter((t) => linked.has(t.id)).map((t) => t.id);
    if (!sameOrder(ids, current)) await this.sync.enqueue({ op: 'tabs.order', ids });
  }

  // ---- server → local

  async applyRemote(changes) {
    if (!this.active()) return;
    if (changes.reset) {
      await this.reconcile();
      return;
    }
    const view = this.sync.view();
    for (const { id } of changes.tabs || []) {
      const rec = view.tabs[id];
      if (!rec) continue;
      const tabId = this.tabIdOf(id);
      if (rec.closed) {
        if (tabId !== undefined) {
          this.links.delete(tabId);
          await this.saveLinks();
          // removed because its site is ignored (also when the browser tab got there first): only unlinked
          const tab = await chrome.tabs.get(tabId).catch(() => null);
          if (!isIgnored(view, rec.url) && !(tab && isIgnored(view, tab.url || tab.pendingUrl))) await chrome.tabs.remove(tabId).catch(() => {});
        }
      } else if (tabId !== undefined && rec.by !== this.config.deviceId && !this.sync.hasPending(id)) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab && normalizeUrl(tab.url || tab.pendingUrl) !== normalizeUrl(rec.url)) await chrome.tabs.update(tabId, { url: rec.url });
      }
    }
    if (changes.ignored?.length) await this.verify(); // tabs of a site no longer ignored are synchronized again
  }

  // Opens server tabs here, in the window mapped to their window, else in the last focused window; with
  // newWindows, the tabs of another known desktop window go to a new window (its windows come back), and they
  // are unloaded when the lazy option is on.
  async openRemote(recs, { newWindows = false } = {}) {
    if (!recs.length) return;
    const normal = (await chrome.windows.getAll({ windowTypes: ['normal'] })).filter((w) => !w.incognito && w.id !== this.captureWindowId);
    const byWin = new Map();
    for (const [windowId, win] of this.winLinks) if (normal.some((w) => w.id === windowId)) byWin.set(win, windowId);
    let focused = null;
    try {
      focused = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    } catch {
      // No window.
    }
    if (!focused || focused.incognito || focused.id === this.captureWindowId) focused = normal[0] || null;
    const windows = this.sync.view().windows;

    for (const rec of [...recs].sort((a, b) => a.pos - b.pos)) {
      let windowId = byWin.get(rec.win);
      if (windowId === undefined && focused && !(newWindows && rec.win && windows[rec.win])) windowId = focused.id;
      let tab;
      if (windowId === undefined) {
        const w = await chrome.windows.create({ url: rec.url, focused: false });
        tab = w.tabs[0];
        if (rec.win) {
          this.winLinks.set(w.id, rec.win);
          byWin.set(rec.win, w.id);
        }
        if (!focused) focused = w;
      } else {
        tab = await chrome.tabs.create({ windowId, url: rec.url, active: false });
      }
      this.links.set(tab.id, rec.id);
      await this.saveLinks();
      if (newWindows && this.config.lazy) this.discardWhenCommitted(tab.id);
    }
  }

  // Unloads a background tab as soon as its URL is committed (discarding it earlier would lose the URL).
  async discardWhenCommitted(tabId) {
    for (let i = 0; i < 50; i++) {
      await sleep(200);
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab || tab.active || tab.discarded) return;
      if (isSyncableUrl(tab.url)) {
        // Discarding may replace the tab (a new id); onReplaced is not relied on to keep the link.
        const discarded = await chrome.tabs.discard(tabId).catch(() => null);
        if (discarded && discarded.id !== tabId) this.queue(() => this.onTabReplaced(discarded.id, tabId));
        return;
      }
    }
  }

  // Pairs the browser's tabs with the server's (browser start, login, resume): matched tabs are linked,
  // unmatched local tabs are added to the session, unmatched server tabs stay listed as not open here.
  async reconcile() {
    if (!this.active()) return;
    await this.sync.flush();
    const view = this.sync.view();
    const remote = openTabs(view).filter((r) => this.config.includePinned || !r.pinned);
    const local = await this.localTabs();
    const m = matchTabs(local, remote);
    this.links = new Map(m.pairs);
    this.winLinks = new Map([...m.windows].filter(([, win]) => view.windows[win]));
    await this.saveLinks();
    for (const t of local) await this.onTabChanged(t.id);
    await this.sendOrder();
  }

  async localTabs() {
    const out = [];
    for (const w of await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] })) {
      if (w.incognito || w.id === this.captureWindowId) continue;
      for (const t of w.tabs.sort((a, b) => a.index - b.index)) {
        const url = t.url || t.pendingUrl;
        if (isSyncableUrl(url) && (this.config.includePinned || !t.pinned) && !isIgnored(this.sync.view(), url)) out.push({ id: t.id, windowId: w.id, url });
      }
    }
    return out;
  }

  // Periodic check: tabs whose events were missed are synchronized, stale links dropped.
  async verify() {
    if (!this.active()) return;
    const existing = new Set((await chrome.tabs.query({})).map((t) => t.id));
    let dropped = false;
    for (const tabId of this.links.keys()) {
      if (!existing.has(tabId)) {
        this.links.delete(tabId);
        dropped = true;
      }
    }
    if (dropped) await this.saveLinks();
    for (const t of await this.localTabs()) if (!this.links.has(t.id)) await this.onTabChanged(t.id);
  }

  // ---- snapshots

  scheduleCapture() {
    clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => this.runCapture(), 1000);
  }

  // Captures the tabs and items that need a snapshot, one at a time, from the loaded browser tabs showing them;
  // pages not open here are opened in the capture window, unless the captureClosed option is off. Each is tried at most MAX_CAPTURE_ATTEMPTS times
  // (counted again after a new recapture request). A tab still loading in the browser waits until it has loaded
  // (onTabChanged schedules another run then).
  async runCapture() {
    if (!this.active()) return;
    if (this.capturing) {
      this.captureAgain = true; // pages skipped in this run (still loading) are looked at again
      return;
    }
    this.capturing = true;
    this.captureAgain = false;
    const done = new Set();
    try {
      const { attempts = {} } = await local.get('attempts');
      for (;;) {
        const view = this.sync.view();
        const page = pages(view).find((p) => !done.has(p.id) && needsCapture(view, p) &&
          !(attempts[p.id]?.want === (p.wantSnapshot || 0) && attempts[p.id].count >= MAX_CAPTURE_ATTEMPTS));
        if (!page) break;
        done.add(page.id);
        const linked = view.tabs[page.id] ? await this.linkedTab(page.id) : null;
        if (linked && linked.status !== 'complete') continue;
        const tab = linked || await this.loadedTab(page.url);
        if (!tab && !this.config.captureClosed) continue; // option off: captured when the user opens it
        try {
          await this.captureItem(page, tab?.id ?? null);
          delete attempts[page.id];
        } catch (e) {
          const want = page.wantSnapshot || 0;
          const prev = attempts[page.id]?.want === want ? attempts[page.id].count : 0;
          attempts[page.id] = { want, count: prev + 1, error: String(e?.message || e) };
          console.warn('capsa: capture failed', page.url, e);
        }
        await local.set({ attempts });
        await this.sync.flush();
      }
    } finally {
      this.capturing = false;
      await this.closeCaptureWindow();
      if (this.captureAgain) this.scheduleCapture();
    }
  }

  // The loaded browser tab of a synced tab showing its page (null when it is unloaded, or elsewhere).
  async linkedTab(syncId) {
    const tabId = this.tabIdOf(syncId);
    const tab = tabId === undefined ? null : await chrome.tabs.get(tabId).catch(() => null);
    const url = this.sync.view().tabs[syncId]?.url;
    return tab && !tab.discarded && normalizeUrl(tab.url || tab.pendingUrl) === normalizeUrl(url) ? tab : null;
  }

  // Any loaded browser tab showing the URL.
  async loadedTab(url) {
    return (await chrome.tabs.query({})).find((t) => !t.incognito && !t.discarded && t.status === 'complete' &&
      normalizeUrl(t.url) === normalizeUrl(url));
  }

  // Chrome's first capture may return a Blob whose temporary file is already gone (reading it fails): the bytes
  // are read here and the capture is tried again.
  async saveAsMHTML(tabId, tries = 3) {
    for (;;) {
      const blob = await chrome.pageCapture.saveAsMHTML({ tabId });
      try {
        return new Blob([await blob.arrayBuffer()]);
      } catch (e) {
        if (--tries <= 0) throw e;
      }
    }
  }

  // Captures a tab's or an item's page from the browser tab tabId, or (null) from the capture window.
  async captureItem(item, tabId) {
    const temporary = tabId === null;
    const tab = temporary ? await this.openCaptureTab(item.url) : await chrome.tabs.get(tabId);
    try {
      const mhtml = await this.saveAsMHTML(tab.id);
      await this.client.request('PUT', `/api/snapshots/${item.id}`, mhtml);
    } finally {
      if (temporary) await chrome.tabs.remove(tab.id).catch(() => {});
    }
  }

  // Opens a page in the minimized capture window (never synchronized) and waits until it has loaded.
  async openCaptureTab(url) {
    this.captureReady = (async () => {
      if (this.captureWindowId !== null) {
        try {
          await chrome.windows.get(this.captureWindowId);
          return;
        } catch {
          this.captureWindowId = null;
        }
      }
      const w = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
      this.captureWindowId = w.id;
      await session.set({ captureWindowId: w.id });
    })();
    await this.captureReady;
    const tab = await chrome.tabs.create({ windowId: this.captureWindowId, url, active: true });
    const deadline = Date.now() + CAPTURE_TIMEOUT;
    for (;;) {
      const t = await chrome.tabs.get(tab.id);
      if (t.status === 'complete' && t.url && t.url !== 'about:blank') break;
      if (Date.now() > deadline) {
        await chrome.tabs.remove(tab.id).catch(() => {});
        throw new Error('page load timeout');
      }
      await sleep(250);
    }
    await sleep(CAPTURE_SETTLE); // late content (lazy images, fonts)
    return tab;
  }

  async closeCaptureWindow() {
    if (this.captureWindowId === null) return;
    const id = this.captureWindowId;
    this.captureWindowId = null;
    await session.set({ captureWindowId: null });
    await chrome.windows.remove(id).catch(() => {});
  }

  // ---- actions (popup, context menu)

  async login({ server, username, password, deviceName }) {
    server = server.trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^/]+/.test(server)) throw new Error('The server URL must start with https://');
    const name = deviceName.trim() || 'Chrome';
    let res;
    try {
      res = await fetch(server + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Capsa': '1' },
        body: JSON.stringify({ username, password, device: { name, kind: 'extension' } }),
      });
    } catch {
      throw new Error('The server is not reachable.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    await this.saveConfig({ server, username, token: data.token, deviceId: data.device.id, deviceName: name, paused: false });
    // A new login starts from the server's state.
    await local.remove(['sync.state', 'sync.outbox', 'attempts']);
    await this.startSync();
    await session.set({ started: true });
    this.queue(() => this.reconcile());
  }

  async logout(callServer = true) {
    if (callServer && this.client) await this.client.request('POST', '/api/logout').catch(() => {});
    this.sync?.stop();
    this.sync = null;
    this.links.clear();
    this.winLinks.clear();
    await this.saveLinks();
    await local.remove(['sync.state', 'sync.outbox', 'attempts', 'devices']);
    this.devices = null;
    await this.saveConfig({ token: '', deviceId: '' });
    this.onChanged(this);
  }

  async saveConfig(patch) {
    this.config = { ...this.config, ...patch };
    await local.set({ config: this.config });
  }

  async setSettings(patch) {
    const resync = (patch.paused === false && this.config.paused) || (patch.includePinned !== undefined && patch.includePinned !== this.config.includePinned);
    await this.saveConfig(patch);
    if (resync) await this.reconcile();
    this.changed();
  }

  // Saves tabs ('current' | 'selected' | 'window') to a group (groupId, or a new group named newGroup).
  // The pages are captured from their tabs first; then the tabs are closed if asked.
  async saveTabs({ scope, groupId, newGroup, close }) {
    const query = { current: { active: true }, selected: { highlighted: true }, window: {} }[scope] || { active: true };
    const tabs = (await chrome.tabs.query({ ...query, lastFocusedWindow: true })).filter((t) => isSyncableUrl(t.url));
    if (!tabs.length) throw new Error('No web pages to save.');
    const ops = [];
    if (!groupId) {
      groupId = uuid();
      ops.push({ op: 'group.put', id: groupId, name: newGroup.trim() || 'Saved' });
    }
    const saved = tabs.map((t) => ({ tab: t, id: uuid() }));
    for (const { tab, id } of saved) ops.push({ op: 'item.put', id, group: groupId, url: tab.url, title: tab.title, favicon: faviconOf(tab) });
    await this.sync.enqueue(...ops);
    await this.captureSaved(saved);
    if (close) for (const t of tabs) await this.deleteTab(this.links.get(t.id), t.id);
    return { saved: tabs.length };
  }

  async saveUrl({ url, title, favicon = '', groupId, tabId = null }) {
    const id = uuid();
    await this.sync.enqueue({ op: 'item.put', id, group: groupId, url, title, favicon });
    if (tabId !== null) await this.captureSaved([{ tab: { id: tabId, url }, id }]);
  }

  // Saved pages are captured right away from their (loaded) tabs.
  async captureSaved(saved) {
    await this.sync.flush(); // the items must exist on the server
    for (const { tab, id } of saved) {
      try {
        const t = await chrome.tabs.get(tab.id);
        if (t.discarded || normalizeUrl(t.url) !== normalizeUrl(tab.url)) continue; // the queue captures it once it is loaded
        await this.captureItem({ id, url: t.url }, t.id);
      } catch (e) {
        console.warn('capsa: capture failed', tab.url, e);
      }
    }
    await this.sync.flush();
  }

  // The active tab of the last focused window and its synced record (null when it is not synchronized).
  async currentTab() {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const id = tab && this.links.get(tab.id);
    const rec = id && this.sync?.view().tabs[id];
    return rec && !rec.closed ? { tab, rec } : null;
  }

  // Saves the active tab offline (or captures it again): it is captured right away from the loaded tab.
  async saveTabOffline() {
    const cur = await this.currentTab();
    if (!cur) throw new Error('This tab is not synchronized.');
    await this.sync.enqueue({ op: 'tab.recapture', id: cur.rec.id });
    await this.captureSaved([{ tab: cur.tab, id: cur.rec.id }]);
  }

  // Opens a tab not open here (id), or all of them.
  async openMissing(id = null) {
    if (!this.active()) return;
    const missing = this.missing();
    await this.openRemote(id ? missing.filter((r) => r.id === id) : missing, { newWindows: !id });
  }

  // Opens the given tabs not open here (a device's, from the new tab page) like Open all: another desktop's windows come back.
  async openMissingTabs(ids) {
    if (!this.active()) return;
    const wanted = new Set(ids);
    await this.openRemote(this.missing().filter((r) => wanted.has(r.id)), { newWindows: true });
  }

  // Removes a tab from the session (it goes to Recently removed) and closes it in this browser.
  async deleteTab(id, tabId = this.tabIdOf(id)) {
    if (id) await this.sync.enqueue({ op: 'tab.close', id });
    if (tabId === undefined) return;
    if (this.links.delete(tabId)) await this.saveLinks();
    await chrome.tabs.remove(tabId).catch(() => {});
  }

  async deleteCurrentTab() {
    const cur = await this.currentTab();
    if (!cur) throw new Error('This tab is not synchronized.');
    await this.deleteTab(cur.rec.id, cur.tab.id);
  }

  // Restores a removed tab and opens it here.
  async restoreTab(id) {
    await this.sync.enqueue({ op: 'tab.restore', id });
    const rec = this.sync.view().tabs[id];
    if (rec && !rec.closed && this.tabIdOf(id) === undefined) await this.openRemote([rec]);
  }

  async openGroup({ id, newWindow }) {
    const urls = groupItems(this.sync.view(), id).map((it) => it.url);
    if (!urls.length) return;
    if (newWindow) {
      await chrome.windows.create({ url: urls });
    } else {
      const w = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      for (const url of urls) await chrome.tabs.create({ windowId: w.id, url, active: false });
    }
  }

  // Opens a tab not open here (id) in the browser tab tabId (the new tab page showing the list).
  async openHere(id, tabId) {
    const rec = this.sync.view().tabs[id];
    if (!rec || rec.closed || this.tabIdOf(id) !== undefined) return;
    this.links.set(tabId, id);
    await this.saveLinks();
    await chrome.tabs.update(tabId, { url: rec.url });
  }

  // Adds a page to the speed dial (the context menu).
  async addDial({ url, title }) {
    if (!isSyncableUrl(url)) throw new Error('Only web pages can be added.');
    await this.sync.enqueue({ op: 'dial.put', id: uuid(), url, title: title || '' });
  }

  // Names of the devices (this one's from the config); unknown ids are asked for in the background, once.
  async deviceNames(ids) {
    if (!this.devices) this.devices = (await local.get('devices')).devices || {};
    const unknown = ids.filter((id) => id && id !== this.config.deviceId && !(id in this.devices) && !this.askedDevices.has(id));
    if (unknown.length && this.client) {
      unknown.forEach((id) => this.askedDevices.add(id));
      this.client.request('GET', '/api/devices').then(async (list) => {
        this.devices = Object.fromEntries(list.map((d) => [d.id, d.name]));
        await local.set({ devices: this.devices });
        this.changed();
      }, () => unknown.forEach((id) => this.askedDevices.delete(id))); // offline: asked again next time
    }
    return { ...this.devices, [this.config.deviceId]: this.config.deviceName };
  }

  // What the new tab page shows: the speed dial, the tabs not open here per device, the groups with their pages.
  async newTab() {
    const view = this.sync?.view();
    const base = {
      configured: this.configured(), server: this.config.server, paused: this.config.paused, status: this.sync ? this.sync.status() : null,
      dialColumns: this.config.dialColumns,
    };
    if (!view) return { ...base, dials: [], sections: [], groups: [] };
    const page = ({ id, url, title, favicon }) => ({ id, url, title, favicon });
    const missing = this.missing();
    const names = await this.deviceNames(Object.values(view.windows).map((w) => w.by));
    return {
      ...base,
      dials: dials(view).map(({ id, url, title, icon, pos }) => ({ id, url, title, icon, pos })),
      sections: missingSections(view, missing, names).map((s) => ({ name: s.name, tabs: s.tabs.map(page) })),
      groups: groups(view).map((g) => ({ id: g.id, name: g.name, items: groupItems(view, g.id).map(page) })),
    };
  }

  // A summary for the popup.
  async summary() {
    const view = this.sync?.view();
    const highlighted = (await chrome.tabs.query({ highlighted: true, lastFocusedWindow: true })).length;
    const { pendingSave } = await session.get('pendingSave');
    const { attempts = {} } = await local.get('attempts');
    const cur = view ? await this.currentTab() : null;
    return {
      current: cur ? { saved: savedOffline(cur.rec), captured: Boolean(cur.rec.snapshot) } : null,
      configured: this.configured(),
      config: { ...this.config, token: undefined },
      status: this.sync ? this.sync.status() : null,
      tabs: view ? openTabs(view).length : 0,
      missing: this.missing().map((t) => ({ id: t.id, title: t.title, url: t.url })),
      highlighted,
      groups: view ? groups(view).map((g) => {
        const items = groupItems(view, g.id);
        const kept = items.filter((it) => keptOffline(view, it));
        return {
          id: g.id, name: g.name, count: items.length, onlineOnly: Boolean(g.onlineOnly), kept: kept.length,
          captured: kept.filter((it) => it.snapshot && !needsCapture(view, it)).length,
          failed: items.filter((it) => attempts[it.id]?.count >= MAX_CAPTURE_ATTEMPTS).length,
        };
      }) : [],
      closed: view ? recentlyClosed(view, 10) : [],
      pendingSave: pendingSave || null,
    };
  }
}
