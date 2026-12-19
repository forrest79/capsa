// The synchronized state and the operations on it, shared by the web app and the extension
// (the extension has a copy in extension/shared, kept identical by a test).
//
// state = {rev, tabs: {id: tab}, windows: {id: window}, groups: {id: group}, items: {id: item}, feeds: {id: feed}, entries: {id: entry},
//          ignored: {id: ignored site}, dials: {id: speed dial}}
// The server is authoritative; pending operations (the outbox) are applied on top of its state
// with the same rules as the server (internal/store/ops.go), so the UI is updated immediately.

export const emptyState = () => ({ rev: 0, tabs: {}, windows: {}, groups: {}, items: {}, feeds: {}, entries: {}, ignored: {}, dials: {} });

const KINDS = ['tabs', 'windows', 'groups', 'items', 'feeds', 'entries', 'ignored', 'dials'];

// A copy of the state whose record maps can be changed.
const copy = (state) => {
  const next = { rev: state.rev };
  for (const kind of KINDS) next[kind] = { ...state[kind] }; // a state stored before a kind existed lacks it
  return next;
};

// Merges changes from the server (GET /api/changes) into a state and returns the new state.
export function applyChanges(state, changes) {
  const next = changes.reset ? emptyState() : copy(state);
  for (const kind of KINDS) {
    for (const rec of changes[kind] || []) next[kind][rec.id] = rec;
  }
  next.rev = changes.rev;
  return next;
}

export function uuid() {
  return crypto.randomUUID();
}

// The limits and checks of internal/store/ops.go.
const MAX_URL = 8192;
const MAX_TITLE = 1000;
const MAX_NAME = 200;
const MAX_FAVICON = 32 << 10;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isSyncableUrl(url) {
  return typeof url === 'string' && url.length <= MAX_URL && /^https?:\/\/[^/]/i.test(url);
}

// The lower-case host name of a URL ('' when it has none; hostOf in ignored.go).
export function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Whether a URL is on an ignored site (its tabs are never synchronized; ignoredURL in ignored.go).
export function isIgnored(state, url) {
  const host = hostOf(url);
  return Object.values(state.ignored || {}).some((ig) => !ig.deleted && ig.host === host);
}

// The ignored sites, by host name.
export function ignoredSites(state) {
  return Object.values(state.ignored || {}).filter((ig) => !ig.deleted).sort((a, b) => a.host.localeCompare(b.host));
}

// A trimmed string of at most limit characters (setString in ops.go).
const text = (v, limit) => [...String(v).trim()].slice(0, limit).join('');
// http(s) URLs and small data:image URLs; anything else clears the favicon (setFavicon in ops.go).
const favicon = (v) => (new TextEncoder().encode(v).length <= MAX_FAVICON && (isSyncableUrl(v) || String(v).startsWith('data:image/')) ? v : '');

const set = (rec, op, fields) => {
  for (const f of fields) if (op[f] !== undefined && op[f] !== null) rec[f] = op[f];
};
// title and favicon of a tab or an item
const setPage = (rec, op) => {
  if (op.title != null) rec.title = text(op.title, MAX_TITLE);
  if (op.favicon != null) rec.favicon = favicon(op.favicon);
};
const maxPos = (recs) => recs.reduce((m, r) => Math.max(m, r.pos), -1);

// Applies operations to a copy of the state (optimistic local view of pending operations).
export function applyOps(state, ops, now = Date.now()) {
  const s = copy(state);
  const tab = (id) => (s.tabs[id] ? (s.tabs[id] = { ...s.tabs[id] }) : null);
  const item = (id) => (s.items[id] ? (s.items[id] = { ...s.items[id] }) : null);
  for (const op of ops) {
    if (op.op !== 'tabs.order' && !ID.test(op.id ?? '')) continue;
    switch (op.op) {
      case 'tab.put': {
        let t = tab(op.id);
        if (t?.closed || (!t && op.url == null) || (op.url != null && !isSyncableUrl(op.url))) break;
        if (op.url != null && isIgnored(s, op.url)) { // no new tab on an ignored site; one navigating there leaves the session
          if (t) Object.assign(t, { closed: now, updated: now });
          break;
        }
        if (!t) t = s.tabs[op.id] = { id: op.id, url: '', title: '', favicon: '', win: '', pinned: false, snapshot: null, wantSnapshot: 0, closed: 0, created: now, pos: maxPos(Object.values(s.tabs)) + 1 };
        if (op.url != null) {
          if (t.url && op.url !== t.url) Object.assign(t, { snapshot: null, wantSnapshot: 0 });
          t.url = op.url;
        }
        setPage(t, op);
        if (op.win != null && (op.win === '' || ID.test(op.win))) t.win = op.win;
        set(t, op, ['pinned', 'pos']);
        t.updated = now;
        break;
      }
      case 'tab.close': { const t = tab(op.id); if (t && !t.closed) Object.assign(t, { closed: now, updated: now }); break; }
      case 'tab.restore': { const t = tab(op.id); if (t?.closed && !isIgnored(s, t.url)) Object.assign(t, { closed: 0, updated: now }); break; }
      case 'tab.recapture': { const t = tab(op.id); if (t && !t.closed) Object.assign(t, { wantSnapshot: now, updated: now }); break; }
      case 'tabs.order':
        op.ids.forEach((id, i) => { const t = tab(id); if (t) t.pos = i; });
        break;
      case 'window.put':
        s.windows[op.id] = { id: op.id, name: '', pos: Object.keys(s.windows).length, ...s.windows[op.id] };
        if (op.name != null) s.windows[op.id].name = text(op.name, MAX_NAME);
        set(s.windows[op.id], op, ['pos']);
        break;
      case 'group.put': {
        const name = op.name != null ? text(op.name, MAX_NAME) : '';
        let g = s.groups[op.id];
        if (g?.deleted) break;
        if (!g) {
          if (!name) break;
          g = { id: op.id, name: '', onlineOnly: false, rss: false, deleted: 0, created: now, pos: maxPos(Object.values(s.groups)) + 1 };
        }
        g = s.groups[op.id] = { ...g };
        if (name) g.name = name;
        set(g, op, ['pos']);
        if (op.onlineOnly != null) g.onlineOnly = Boolean(op.onlineOnly);
        if (op.rss != null) {
          g.rss = Boolean(op.rss);
          for (const other of Object.values(s.groups)) { // only one group is the RSS group
            if (g.rss && other.id !== g.id && other.rss) s.groups[other.id] = { ...other, rss: false, updated: now };
          }
        }
        g.updated = now;
        break;
      }
      case 'group.delete': {
        const g = s.groups[op.id];
        if (!g || g.deleted) break;
        s.groups[op.id] = { ...g, deleted: now, updated: now };
        for (const it of Object.values(s.items)) {
          if (it.group === op.id && !it.deleted) s.items[it.id] = { ...it, deleted: now, updated: now };
        }
        break;
      }
      case 'item.put': {
        let it = item(op.id);
        const group = op.group ?? it?.group;
        if (!s.groups[group] || s.groups[group].deleted || it?.deleted) break;
        if ((!it && op.url == null) || (op.url != null && !isSyncableUrl(op.url))) break;
        const inGroup = () => Object.values(s.items).filter((i) => i.group === group);
        if (!it) it = s.items[op.id] = { id: op.id, group, url: '', title: '', favicon: '', snapshot: null, wantSnapshot: 0, deleted: 0, created: now, pos: maxPos(inGroup()) + 1 };
        if (op.url != null) {
          if (it.url && op.url !== it.url) it.snapshot = null;
          it.url = op.url;
        }
        if (it.group !== group && op.pos == null) it.pos = maxPos(inGroup()) + 1;
        it.group = group;
        setPage(it, op);
        set(it, op, ['pos']);
        it.updated = now;
        break;
      }
      case 'item.delete': { const it = item(op.id); if (it && !it.deleted) Object.assign(it, { deleted: now, updated: now }); break; }
      case 'item.recapture': { const it = item(op.id); if (it && !it.deleted) Object.assign(it, { wantSnapshot: now, updated: now }); break; }
      case 'feed.put': {
        let f = s.feeds[op.id];
        if (f?.deleted || (!f && op.url == null) || (op.url != null && !isSyncableUrl(op.url))) break;
        if (!f) f = { id: op.id, url: '', name: '', title: '', site: '', fetched: 0, error: '', deleted: 0, created: now, pos: maxPos(Object.values(s.feeds)) + 1 };
        f = s.feeds[op.id] = { ...f };
        if (op.name != null) f.name = text(op.name, MAX_NAME);
        set(f, op, ['url', 'pos']);
        f.updated = now;
        break;
      }
      case 'feed.delete': { const f = s.feeds[op.id]; if (f && !f.deleted) s.feeds[op.id] = { ...f, deleted: now, updated: now }; break; }
      case 'site.ignore': {
        if (op.url == null || !isSyncableUrl(op.url)) break;
        if (!isIgnored(s, op.url)) {
          if (s.ignored[op.id]) break;
          s.ignored[op.id] = { id: op.id, host: hostOf(op.url), deleted: 0, created: now, updated: now };
        }
        for (const t of Object.values(s.tabs)) {
          if (!t.closed && isIgnored(s, t.url)) s.tabs[t.id] = { ...t, closed: now, updated: now };
        }
        break;
      }
      case 'dial.put': {
        let d = s.dials[op.id];
        if (d?.deleted || (!d && op.url == null) || (op.url != null && !isSyncableUrl(op.url))) break;
        if (!d) d = { id: op.id, url: '', title: '', icon: '', deleted: 0, created: now, pos: maxPos(dials(s)) + 1 };
        d = s.dials[op.id] = { ...d };
        set(d, op, ['url', 'pos']);
        if (op.title != null) d.title = text(op.title, MAX_TITLE);
        if (op.icon != null) d.icon = favicon(op.icon);
        d.updated = now;
        break;
      }
      case 'dial.delete': { const d = s.dials[op.id]; if (d && !d.deleted) s.dials[op.id] = { ...d, deleted: now, updated: now }; break; }
      case 'site.unignore': { const ig = s.ignored[op.id]; if (ig && !ig.deleted) s.ignored[op.id] = { ...ig, deleted: now, updated: now }; break; }
      case 'entry.state': {
        const e = s.entries[op.id];
        if (e && ENTRY_STATES.includes(op.state) && e.state !== op.state) s.entries[op.id] = { ...e, state: op.state, updated: now };
        break;
      }
    }
  }
  return s;
}

const byPos = (a, b) => a.pos - b.pos || a.created - b.created;

export function openTabs(state) {
  return Object.values(state.tabs).filter((t) => !t.closed).sort(byPos);
}

// Open tabs in sections: one section per desktop device (the device that created the tab's window, named by devices:
// device id → name, else "Desktop"), in the order of its first window, then tabs from the phone (no known window) last.
// Returns [{id, name, tabs}]; devices without tabs are left out.
export function tabSections(state, devices = {}) {
  const phone = { id: '', name: 'From phone', tabs: [] };
  const sections = new Map();
  const deviceOf = new Map(); // window id → section key
  for (const w of Object.values(state.windows).sort(byPos)) {
    const key = 'device:' + (w.by || '');
    if (!sections.has(key)) sections.set(key, { id: w.by || '', name: devices[w.by] || 'Desktop', tabs: [] });
    deviceOf.set(w.id, key);
  }
  for (const t of openTabs(state)) (sections.get(deviceOf.get(t.win)) || phone).tabs.push(t);
  return [...sections.values(), phone].filter((s) => s.tabs.length);
}

export function recentlyClosed(state, limit = 100) {
  return Object.values(state.tabs).filter((t) => t.closed).sort((a, b) => b.closed - a.closed).slice(0, limit);
}

export function groups(state) {
  return Object.values(state.groups).filter((g) => !g.deleted).sort(byPos);
}

// The group RSS entries are saved to (group.put rss), or null when none is chosen.
export function rssGroup(state) {
  return groups(state).find((g) => g.rss) || null;
}

export function groupItems(state, groupId) {
  return Object.values(state.items).filter((i) => i.group === groupId && !i.deleted).sort(byPos);
}

// Every item of a group that keeps its pages offline (the default) gets a snapshot (an offline copy of its page);
// a tab, or an item of an online-only group, only when saving it offline was asked for (tab.recapture /
// item.recapture set wantSnapshot; a tab navigating elsewhere clears it). The same rule as page.wants in
// internal/store/devices.go.
const live = (page) => !page.deleted && !page.closed;
const isTab = (page) => page.group === undefined; // items always have a group

// Whether a tab is saved offline (asked for, or it has a snapshot).
export const savedOffline = (tab) => Boolean(tab.wantSnapshot || tab.snapshot);

// Whether a tab or an item is kept offline: a tab saved offline, an item of a group keeping its pages offline,
// an item of an online-only group saved offline on request.
export function keptOffline(state, page) {
  if (isTab(page)) return savedOffline(page);
  return !state.groups[page.group]?.onlineOnly || Boolean(page.wantSnapshot);
}

// Whether a tab or an item needs a (new) snapshot: kept offline without one, or a capture asked for after the last snapshot.
export function needsSnapshot(state, page) {
  if (!live(page)) return false;
  if (!page.snapshot) return keptOffline(state, page);
  return (page.wantSnapshot || 0) > page.snapshot.captured;
}

// Whether the desktop extension should capture a tab or an item: it needs a snapshot, or it is kept offline
// with only the server's copy (fetched without the browser's logins and scripts).
export function needsCapture(state, page) {
  return needsSnapshot(state, page) || (live(page) && keptOffline(state, page) && page.snapshot?.source === 'server');
}

// Everything kept offline: the open tabs saved offline and the live items kept offline.
export function pages(state) {
  return [...openTabs(state).filter(savedOffline), ...Object.values(state.items).filter((it) => !it.deleted && keptOffline(state, it))];
}

// The speed dial tiles of the desktop new tab page, in order.
export function dials(state) {
  return Object.values(state.dials || {}).filter((d) => !d.deleted).sort(byPos);
}

// The position that puts a tile before the tile beforeId (null: at the end) among the other tiles (dial.put pos).
export function dialPos(state, id, beforeId) {
  const list = dials(state).filter((d) => d.id !== id);
  const i = beforeId ? list.findIndex((d) => d.id === beforeId) : -1;
  if (i < 0) return list.length ? list[list.length - 1].pos + 1 : 0;
  return i === 0 ? list[0].pos - 1 : (list[i - 1].pos + list[i].pos) / 2;
}

export const ENTRY_STATES = ['new', 'added', 'dismissed'];

export function feeds(state) {
  return Object.values(state.feeds).filter((f) => !f.deleted).sort(byPos);
}

// The name shown for a feed: set by the user, from the feed document, or the domain.
export function feedName(feed) {
  return feed.name || feed.title || domain(feed.url);
}

const newestFirst = (a, b) => (b.published || b.created) - (a.published || a.created) || b.created - a.created;
const liveFeed = (state, e) => state.feeds[e.feed] && !state.feeds[e.feed].deleted;

// New entries of live feeds (of one feed when feedId is given), newest first.
export function newEntries(state, feedId = null) {
  return Object.values(state.entries)
    .filter((e) => e.state === 'new' && liveFeed(state, e) && (!feedId || e.feed === feedId))
    .sort(newestFirst);
}

// Entries that were added or dismissed, the most recently handled first.
export function doneEntries(state, limit = 100) {
  return Object.values(state.entries)
    .filter((e) => e.state !== 'new' && liveFeed(state, e))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, limit);
}

export function domain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

// The URL shared to the app: the url field, or the first URL in the text (Android Chrome puts it there).
export function sharedUrl(params) {
  const url = (params.get('url') || '').trim();
  if (isSyncableUrl(url)) return url;
  const match = (params.get('text') || '').match(/https?:\/\/[^\s<>"]+/i);
  return match ? match[0] : null;
}
