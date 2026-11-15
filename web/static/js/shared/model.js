// The synchronized state and the operations on it, shared by the web app and the extension
// (the extension has a copy in extension/shared, kept identical by a test).
//
// state = {rev, tabs: {id: tab}, windows: {id: window}, groups: {id: group}, items: {id: item}}
// The server is authoritative; pending operations (the outbox) are applied on top of its state
// with the same rules as the server (internal/store/ops.go), so the UI is updated immediately.

export const emptyState = () => ({ rev: 0, tabs: {}, windows: {}, groups: {}, items: {} });

const KINDS = ['tabs', 'windows', 'groups', 'items'];

// Merges changes from the server (GET /api/changes) into a state and returns the new state.
export function applyChanges(state, changes) {
  const next = changes.reset ? emptyState() : {
    rev: state.rev, tabs: { ...state.tabs }, windows: { ...state.windows }, groups: { ...state.groups }, items: { ...state.items },
  };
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
  const s = {
    rev: state.rev, tabs: { ...state.tabs }, windows: { ...state.windows }, groups: { ...state.groups }, items: { ...state.items },
  };
  const tab = (id) => (s.tabs[id] ? (s.tabs[id] = { ...s.tabs[id] }) : null);
  const item = (id) => (s.items[id] ? (s.items[id] = { ...s.items[id] }) : null);
  for (const op of ops) {
    switch (op.op) {
      case 'tab.put': {
        let t = tab(op.id);
        if (t?.closed) break;
        if (!t) {
          if (!isSyncableUrl(op.url)) break;
          t = s.tabs[op.id] = { id: op.id, url: '', title: '', favicon: '', win: '', pinned: false, closed: 0, created: now, pos: maxPos(Object.values(s.tabs)) + 1 };
        }
        set(t, op, ['url', 'title', 'favicon', 'win', 'pinned', 'pos']);
        t.updated = now;
        break;
      }
      case 'tab.close': { const t = tab(op.id); if (t && !t.closed) t.closed = now; break; }
      case 'tab.restore': { const t = tab(op.id); if (t) t.closed = 0; break; }
      case 'tabs.order':
        op.ids.forEach((id, i) => { const t = tab(id); if (t) t.pos = i; });
        break;
      case 'window.put':
        s.windows[op.id] = { id: op.id, name: '', pos: Object.keys(s.windows).length, ...s.windows[op.id] };
        set(s.windows[op.id], op, ['name', 'pos']);
        break;
      case 'group.put': {
        let g = s.groups[op.id];
        if (g?.deleted) break;
        if (!g) {
          if (!op.name?.trim()) break;
          g = { id: op.id, name: '', offline: false, deleted: 0, created: now, pos: maxPos(Object.values(s.groups)) + 1 };
        }
        g = s.groups[op.id] = { ...g };
        if (op.name?.trim()) g.name = op.name.trim();
        set(g, op, ['pos', 'offline']);
        g.updated = now;
        break;
      }
      case 'group.delete': {
        const g = s.groups[op.id];
        if (!g || g.deleted) break;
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

// Whether an item needs a (new) snapshot: it is in an offline group and has none, or a recapture was asked for.
export function needsSnapshot(state, item) {
  if (item.deleted) return false;
  if (item.wantSnapshot && (!item.snapshot || item.wantSnapshot > item.snapshot.captured)) return true;
  return !item.snapshot && Boolean(state.groups[item.group]?.offline);
}

// Whether the desktop extension should capture an item: it needs a snapshot, or it has only the server's copy
// (fetched without the browser's logins and scripts) and is in an offline group or a recapture was asked for.
export function needsCapture(state, item) {
  if (needsSnapshot(state, item)) return true;
  return !item.deleted && item.snapshot?.source === 'server' &&
    (Boolean(item.wantSnapshot) || Boolean(state.groups[item.group]?.offline));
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
