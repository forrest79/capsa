// The synchronized state and the operations on it, shared by the web app and the extension
// (the extension has a copy in extension/shared, kept identical by a test).
//
// state = {rev, tabs: {id: tab}, windows: {id: window}, groups: {id: group}, items: {id: item}, feeds: {id: feed}, entries: {id: entry}}
// The server is authoritative; pending operations (the outbox) are applied on top of its state
// with the same rules as the server (internal/store/ops.go), so the UI is updated immediately.

export const emptyState = () => ({ rev: 0, tabs: {}, windows: {}, groups: {}, items: {}, feeds: {}, entries: {} });

// The built-in group of pages saved from RSS entries (internal/store/ops.go RSSGroup): created by its first
// group.put (any name), always named RSS_GROUP_NAME, never deleted.
export const RSS_GROUP = 'rss';
export const RSS_GROUP_NAME = 'RSS';

const KINDS = ['tabs', 'windows', 'groups', 'items', 'feeds', 'entries'];

// A copy of the state whose record maps can be changed.
const copy = (state) => {
  const next = { rev: state.rev };
  for (const kind of KINDS) next[kind] = { ...state[kind] };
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

export function isSyncableUrl(url) {
  return /^https?:\/\/[^/]/i.test(url || '');
}

const set = (rec, op, fields) => {
  for (const f of fields) if (op[f] !== undefined && op[f] !== null) rec[f] = op[f];
};
const maxPos = (recs) => recs.reduce((m, r) => Math.max(m, r.pos), -1);

// Applies operations to a copy of the state (optimistic local view of pending operations).
export function applyOps(state, ops, now = Date.now()) {
  const s = copy(state);
  const tab = (id) => (s.tabs[id] ? (s.tabs[id] = { ...s.tabs[id] }) : null);
  const item = (id) => (s.items[id] ? (s.items[id] = { ...s.items[id] }) : null);
  for (const op of ops) {
    switch (op.op) {
      case 'tab.put': {
        let t = tab(op.id);
        if (t?.closed) break;
        if (!t) {
          if (!isSyncableUrl(op.url)) break;
          t = s.tabs[op.id] = { id: op.id, url: '', title: '', favicon: '', win: '', pinned: false, snapshot: null, wantSnapshot: 0, closed: 0, created: now, pos: maxPos(Object.values(s.tabs)) + 1 };
        }
        if (op.url && t.url && op.url !== t.url) Object.assign(t, { snapshot: null, wantSnapshot: 0 });
        set(t, op, ['url', 'title', 'favicon', 'win', 'pinned', 'pos']);
        t.updated = now;
        break;
      }
      case 'tab.close': { const t = tab(op.id); if (t && !t.closed) t.closed = now; break; }
      case 'tab.restore': { const t = tab(op.id); if (t) t.closed = 0; break; }
      case 'tab.recapture': { const t = tab(op.id); if (t && !t.closed) t.wantSnapshot = now; break; }
      case 'tabs.order':
        op.ids.forEach((id, i) => { const t = tab(id); if (t) t.pos = i; });
        break;
      case 'window.put':
        s.windows[op.id] = { id: op.id, name: '', pos: Object.keys(s.windows).length, ...s.windows[op.id] };
        set(s.windows[op.id], op, ['name', 'pos']);
        break;
      case 'group.put': {
        const name = op.id === RSS_GROUP ? RSS_GROUP_NAME : op.name?.trim(); // the RSS group cannot be renamed
        let g = s.groups[op.id];
        if (g?.deleted) break;
        if (!g) {
          if (!name) break;
          g = { id: op.id, name: '', deleted: 0, created: now, pos: maxPos(Object.values(s.groups)) + 1 };
        }
        g = s.groups[op.id] = { ...g };
        if (name) g.name = name;
        set(g, op, ['pos']);
        g.updated = now;
        break;
      }
      case 'group.delete': {
        const g = s.groups[op.id];
        if (!g || g.deleted || op.id === RSS_GROUP) break;
        s.groups[op.id] = { ...g, deleted: now };
        for (const it of Object.values(s.items)) {
          if (it.group === op.id && !it.deleted) s.items[it.id] = { ...it, deleted: now };
        }
        break;
      }
      case 'item.put': {
        let it = item(op.id);
        const group = op.group ?? it?.group;
        if (!s.groups[group] || s.groups[group].deleted || it?.deleted) break;
        const inGroup = () => Object.values(s.items).filter((i) => i.group === group);
        if (!it) {
          if (!isSyncableUrl(op.url)) break;
          it = s.items[op.id] = { id: op.id, group, url: '', title: '', favicon: '', snapshot: null, wantSnapshot: 0, deleted: 0, created: now, pos: maxPos(inGroup()) + 1 };
        }
        if (op.url && it.url && op.url !== it.url) it.snapshot = null;
        if (it.group !== group && op.pos === undefined) it.pos = maxPos(inGroup()) + 1;
        it.group = group;
        set(it, op, ['url', 'title', 'favicon', 'pos']);
        it.updated = now;
        break;
      }
      case 'item.delete': { const it = item(op.id); if (it && !it.deleted) it.deleted = now; break; }
      case 'item.recapture': { const it = item(op.id); if (it && !it.deleted) it.wantSnapshot = now; break; }
      case 'feed.put': {
        let f = s.feeds[op.id];
        if (f?.deleted) break;
        if (!f) {
          if (!isSyncableUrl(op.url)) break;
          f = { id: op.id, url: '', name: '', title: '', site: '', fetched: 0, error: '', deleted: 0, created: now, pos: maxPos(Object.values(s.feeds)) + 1 };
        }
        if (op.url !== undefined && !isSyncableUrl(op.url)) break;
        f = s.feeds[op.id] = { ...f };
        if (typeof op.name === 'string') f.name = op.name.trim();
        set(f, op, ['url', 'pos']);
        f.updated = now;
        break;
      }
      case 'feed.delete': { const f = s.feeds[op.id]; if (f && !f.deleted) s.feeds[op.id] = { ...f, deleted: now }; break; }
      case 'entry.state': {
        const e = s.entries[op.id];
        if (e && ENTRY_STATES.includes(op.state)) s.entries[op.id] = { ...e, state: op.state, updated: now };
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

// Open tabs in sections: tabs from the phone (no known window) first, then windows by position.
// Returns [{id, name, tabs}]; windows without tabs are left out.
export function tabSections(state) {
  const sections = new Map();
  const windows = Object.values(state.windows).sort(byPos);
  sections.set('', { id: '', name: 'From phone', tabs: [] });
  windows.forEach((w, i) => sections.set(w.id, { id: w.id, name: w.name || `Window ${i + 1}`, tabs: [] }));
  for (const t of openTabs(state)) (sections.get(t.win) || sections.get('')).tabs.push(t);
  return [...sections.values()].filter((s) => s.tabs.length);
}

export function recentlyClosed(state, limit = 100) {
  return Object.values(state.tabs).filter((t) => t.closed).sort((a, b) => b.closed - a.closed).slice(0, limit);
}

export function groups(state) {
  return Object.values(state.groups).filter((g) => !g.deleted).sort(byPos);
}

export function groupItems(state, groupId) {
  return Object.values(state.items).filter((i) => i.group === groupId && !i.deleted).sort(byPos);
}

// Every item gets a snapshot (an offline copy of its page); a tab only when saving it offline was asked for
// (tab.recapture sets wantSnapshot; navigating elsewhere clears it).
const live = (page) => !page.deleted && !page.closed;
const isTab = (page) => page.group === undefined; // items always have a group

// Whether a tab or an item needs a (new) snapshot: an item without one, a tab saved offline without one,
// or a capture asked for after the last snapshot.
export function needsSnapshot(page) {
  if (!live(page)) return false;
  if (!page.snapshot) return !isTab(page) || Boolean(page.wantSnapshot);
  return (page.wantSnapshot || 0) > page.snapshot.captured;
}

// Whether the desktop extension should capture a tab or an item: it needs a snapshot, or it has only
// the server's copy (fetched without the browser's logins and scripts).
export function needsCapture(page) {
  return needsSnapshot(page) || (live(page) && page.snapshot?.source === 'server');
}

// Whether a tab is saved offline (asked for, or it has a snapshot).
export const savedOffline = (tab) => Boolean(tab.wantSnapshot || tab.snapshot);

// Everything kept offline: the open tabs saved offline and the items.
export function pages(state) {
  return [...openTabs(state).filter(savedOffline), ...Object.values(state.items).filter((it) => !it.deleted)];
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
