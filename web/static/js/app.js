// The web app: login, synchronization, routing between views.

import { toast } from './dom.js';
import { openStorage } from './db.js';
import { OfflineSnapshots } from './offline.js';
import { Sync, createClient } from './shared/sync.js';
import { tabsView } from './views/tabs.js';
import { groupsView } from './views/groups.js';
import { groupView } from './views/group.js';
import { readerView } from './views/reader.js';
import { settingsView } from './views/settings.js';
import { shareView } from './views/share.js';
import { rssView } from './views/rss.js';
import { feedsView } from './views/feeds.js';
import { historyView } from './views/history.js';

const main = document.getElementById('main');
const client = createClient('');
const ctx = {
  client,
  sync: null,
  storage: null,
  features: {}, // {history}: what the server offers (from /api/status, remembered for offline starts)
  devices: {}, // device id → name, for the tab sections (from /api/devices, remembered for offline starts)
  knowDevices,
  offline: null,
  view: () => ctx.sync.view(),
  enqueue: (...ops) => ctx.sync.enqueue(...ops),
  logout,
  render: () => render(),
};

let current = null; // {view, key}
let online = false; // last rendered connection state
let area = 'tabs'; // 'tabs', 'bookmarks' or 'rss': the bottom navigation shown (History and Settings, common to all, keep the current one)

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

boot();

async function boot() {
  ctx.storage = await openStorage();
  let status = null;
  try {
    status = await client.request('GET', '/api/status');
  } catch (e) {
    if (e.status === 401 || !(await ctx.storage.get('loggedIn'))) {
      showLogin();
      return;
    }
    // Offline with a stored state: start from it.
  }
  await loadFeatures(status);
  ctx.devices = (await ctx.storage.get('devices')) || {};
  await start();
  if (status) checkVersion(status.version);
}

// What the server offers ({history}), remembered for starts without a connection.
async function loadFeatures(status) {
  if (status) await ctx.storage.set('features', { history: Boolean(status.history) });
  ctx.features = (await ctx.storage.get('features')) || {};
}

// Fetches the device names again when a device among ids is not known yet (once per unknown id: a revoked device
// never comes back), then renders.
const askedDevices = new Set();
async function knowDevices(ids) {
  const unknown = ids.filter((id) => id && !(id in ctx.devices) && !askedDevices.has(id));
  if (!unknown.length) return;
  unknown.forEach((id) => askedDevices.add(id));
  try {
    const list = await client.request('GET', '/api/devices');
    ctx.devices = Object.fromEntries(list.map((d) => [d.id, d.name]));
    await ctx.storage.set('devices', ctx.devices);
    render();
  } catch {
    unknown.forEach((id) => askedDevices.delete(id)); // offline: ask again at the next render
  }
}

async function start() {
  document.getElementById('login').hidden = true;
  document.getElementById('areas').hidden = false;
  document.getElementById('settings').hidden = false;
  document.getElementById('history').hidden = !ctx.features.history;
  document.querySelector('.brand').hidden = true;
  ctx.offline = await new OfflineSnapshots(() => render()).load();
  const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`;
  ctx.sync = await new Sync({
    client,
    storage: ctx.storage,
    wsUrl,
    onChange: (sync) => {
      render();
      ctx.offline.sync(sync.state);
    },
    onStatus: (status) => {
      showStatus(status);
      if (status.online !== online) {
        online = status.online;
        render(); // views enable or disable online-only actions
      }
    },
    onUnauthorized: () => logout(false),
  }).load();
  ctx.offline.sync(ctx.sync.state);
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => ctx.sync.reconnect());
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && ctx.sync.reconnect());
  render();
  ctx.sync.connect();
  ctx.sync.flush();
}

function showStatus({ online, pending, error }) {
  const el = document.getElementById('status');
  el.className = 'status ' + (online ? 'online' : 'offline');
  el.textContent = (online ? 'Online' : 'Offline') + (pending ? ` · ${pending} pending` : '');
  el.title = error || '';
}

// Route: /share?… or #/tabs, #/groups, #/group/{id}, #/read/{itemId}, #/history, #/rss, #/rss/{feedId}, #/feeds, #/settings.
function route() {
  if (location.pathname === '/share') return { view: shareView, key: 'share' };
  const [, section = 'tabs', id = ''] = location.hash.split('/');
  switch (section) {
    case 'groups': return { view: groupsView, key: 'groups' };
    case 'group': return { view: groupView, key: 'group/' + id, id };
    case 'read': return { view: readerView, key: 'read/' + id, id };
    case 'rss': return { view: rssView, key: 'rss', id };
    case 'feeds': return { view: feedsView, key: 'feeds' };
    case 'history': return { view: historyView, key: 'history' };
    case 'settings': return { view: settingsView, key: 'settings' };
    default: return { view: tabsView, key: 'tabs' };
  }
}

// Renders the current route: mounts the view when the route changed, otherwise updates it.
function render() {
  if (!ctx.sync) return;
  const r = route();
  const section = { group: 'groups', read: 'groups', share: 'tabs' }[r.key.split('/')[0]] || r.key;
  const common = section === 'settings' || section === 'history'; // the top bar icons, common to all areas: no area is underlined
  if (!common) area = { tabs: 'tabs', rss: 'rss', feeds: 'rss' }[section] || 'bookmarks';
  let shown = 0;
  for (const a of document.querySelectorAll('#nav a')) {
    a.classList.toggle('active', a.dataset.section === section);
    a.hidden = a.dataset.area !== area;
    if (!a.hidden) shown++;
  }
  document.getElementById('nav').hidden = shown < 2; // a single section (Tabs, Groups) needs no bottom navigation
  for (const a of document.querySelectorAll('#areas a, .topicon')) {
    const active = a.classList.contains('topicon') ? a.id === section : !common && a.dataset.area === area;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  if (current?.key !== r.key) {
    current?.view.unmount?.();
    current = r;
    main.replaceChildren();
    window.scrollTo(0, 0);
    r.view.mount(main, ctx, r.id);
  } else {
    r.view.update(ctx, r.id);
  }
}

const hidePassword = passwordReveal(document.getElementById('login-form'));

function showLogin() {
  document.getElementById('nav').hidden = true;
  document.getElementById('areas').hidden = true;
  document.getElementById('settings').hidden = true;
  document.getElementById('history').hidden = true;
  main.replaceChildren();
  const section = document.getElementById('login');
  const form = document.getElementById('login-form');
  section.hidden = false;
  form.device.value ||= /Android/i.test(navigator.userAgent) ? 'Phone' : 'Web app';
  form.onsubmit = async (e) => {
    e.preventDefault();
    const error = document.getElementById('login-error');
    error.textContent = '';
    try {
      await client.request('POST', '/api/login', {
        username: form.username.value, password: form.password.value, device: { name: form.device.value, kind: 'pwa' },
      });
    } catch (err) {
      error.textContent = err.status === 0 ? 'The server is not reachable.' : err.message;
      return;
    }
    form.password.value = '';
    hidePassword();
    await ctx.storage.set('loggedIn', true);
    await loadFeatures(await client.request('GET', '/api/status').catch(() => null));
    await start();
  };
  form.username.focus();
}

// Eye button next to a password input: shows or hides the typed password.
function passwordReveal(form) {
  const input = form.password;
  const button = form.querySelector('.reveal');
  const set = (shown) => {
    input.type = shown ? 'text' : 'password';
    button.setAttribute('aria-pressed', String(shown));
    button.title = shown ? 'Hide password' : 'Show password';
  };
  button.addEventListener('click', () => { set(input.type === 'password'); input.focus(); });
  return () => set(false);
}

async function logout(callServer = true) {
  if (callServer) await client.request('POST', '/api/logout').catch(() => {});
  ctx.sync?.stop();
  await ctx.storage.clear();
  await ctx.offline?.clear();
  location.replace('/');
}

function checkVersion(serverVersion) {
  const page = document.querySelector('meta[name="app-version"]')?.content;
  if (page && serverVersion && page !== serverVersion) {
    toast('A new version of the app is available.', { action: { label: 'Reload', run: () => location.reload() }, ms: 30000 });
  }
}

