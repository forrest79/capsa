// Service worker of the extension: wires browser events to the engine.
// Listeners are registered synchronously at the top level, so Chrome wakes the worker for them.

import { Engine } from './lib/engine.js';
import { updateMenus, onMenuClicked } from './lib/menus.js';

const engine = new Engine({
  onChanged: (e) => {
    updateMenus(e);
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {}); // an open popup or new tab page refreshes
  },
});
globalThis.engine = engine; // for debugging in the service worker console (and the end-to-end tests)
const ready = engine.init().catch((e) => console.error('capsa: init', e));
const run = (fn) => ready.then(() => engine.queue(fn));

chrome.tabs.onCreated.addListener((tab) => run(() => engine.onTabChanged(tab.id)));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url !== undefined || info.pinned !== undefined) run(() => engine.onTabChanged(tabId));
  else if (info.title !== undefined || info.favIconUrl !== undefined || info.status === 'complete') ready.then(() => engine.tabUpdated(tabId));
});
chrome.tabs.onRemoved.addListener((tabId, info) => run(() => engine.onTabRemoved(tabId, info)));
chrome.tabs.onMoved.addListener(() => ready.then(() => engine.scheduleOrder()));
chrome.tabs.onAttached.addListener((tabId) => {
  run(() => engine.onTabChanged(tabId));
  ready.then(() => engine.scheduleOrder());
});
chrome.tabs.onReplaced.addListener((added, removed) => run(() => engine.onTabReplaced(added, removed)));
chrome.windows.onRemoved.addListener((windowId) => ready.then(() => engine.onWindowRemoved(windowId)));

chrome.runtime.onStartup.addListener(() => ready); // init() reconciles on a new browser session
chrome.runtime.onInstalled.addListener(({ reason }) => {
  chrome.alarms.create('sync', { periodInMinutes: 5 });
  if (reason === 'install') chrome.runtime.openOptionsPage();
});
chrome.alarms.onAlarm.addListener(() => ready.then(() => {
  if (!engine.sync) return;
  engine.sync.reconnect();
  engine.queue(() => engine.verify());
}));

chrome.contextMenus.onClicked.addListener((info, tab) => ready.then(() => onMenuClicked(engine, info, tab)));

// Messages from the popup, the options page and the new tab page: {type, ...} → result or {error}.
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type === 'changed') return false;
  ready.then(() => handle(msg)).then((result) => respond(result ?? {}), (e) => respond({ error: e.message || String(e) }));
  return true;
});

async function handle(msg) {
  const needSync = () => {
    if (!engine.sync) throw new Error('Not logged in.');
  };
  switch (msg.type) {
    case 'summary': return engine.summary();
    case 'login': return engine.login(msg);
    case 'logout': return engine.logout();
    case 'settings': return engine.setSettings(msg.settings);
    case 'syncNow': needSync(); engine.sync.reconnect(); return engine.sync.flush();
    case 'saveTabs': needSync(); return engine.saveTabs(msg);
    case 'saveTabOffline': needSync(); return engine.saveTabOffline();
    case 'saveUrl': {
      needSync();
      let groupId = msg.groupId;
      if (!groupId) {
        groupId = crypto.randomUUID();
        await engine.sync.enqueue({ op: 'group.put', id: groupId, name: msg.newGroup || 'Saved' });
      }
      await chrome.storage.session.remove('pendingSave');
      return engine.saveUrl({ ...msg, groupId });
    }
    case 'cancelPending': return chrome.storage.session.remove('pendingSave');
    case 'openGroup': needSync(); return engine.openGroup(msg);
    case 'openMissing': needSync(); return engine.queue(() => engine.openMissing(msg.id));
    case 'deleteTab': needSync(); return engine.queue(() => engine.deleteTab(msg.id));
    case 'deleteItem': needSync(); return engine.sync.enqueue({ op: 'item.delete', id: msg.id });
    case 'deleteCurrentTab': needSync(); return engine.queue(() => engine.deleteCurrentTab());
    case 'restore': needSync(); return engine.queue(() => engine.restoreTab(msg.id));
    case 'newTab': return engine.newTab();
    case 'openTabs': needSync(); return engine.queue(() => engine.openMissingTabs(msg.ids));
    case 'openHere': needSync(); return engine.queue(() => engine.openHere(msg.id, msg.tabId));
    case 'dialPut': needSync(); return engine.sync.enqueue({ ...msg.dial, op: 'dial.put', id: msg.dial.id || crypto.randomUUID() });
    case 'dialDelete': needSync(); return engine.sync.enqueue({ op: 'dial.delete', id: msg.id });
    default: throw new Error('unknown message ' + msg.type);
  }
}
