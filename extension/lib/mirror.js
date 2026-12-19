// Pure functions of tab mirroring (no chrome.* calls), unit tested in tests/js/mirror.test.js.

import { isSyncableUrl, tabSections } from '../shared/model.js';

// URLs are matched without the #fragment (pages change it while they are used).
export function normalizeUrl(url) {
  const i = (url || '').indexOf('#');
  return i < 0 ? url : url.slice(0, i);
}

// Pairs local tabs ([{id, windowId, url}] in browser order) with open server tabs ([{id, url, win}] in server order).
//
// Local windows are first mapped to server windows (each to the one sharing most URLs with it, one to one),
// then tabs are matched by URL within their mapped window, then anywhere.
// Returns {pairs: Map(localId → syncId), windows: Map(windowId → win), unmatchedLocal, unmatchedRemote}.
export function matchTabs(local, remote) {
  const remoteUrls = new Map(); // win → Map(url → count)
  for (const r of remote) {
    if (!r.win) continue;
    const urls = remoteUrls.get(r.win) || new Map();
    urls.set(normalizeUrl(r.url), (urls.get(normalizeUrl(r.url)) || 0) + 1);
    remoteUrls.set(r.win, urls);
  }
  const scores = [];
  const localWindows = [...new Set(local.map((t) => t.windowId))];
  for (const windowId of localWindows) {
    for (const [win, urls] of remoteUrls) {
      const left = new Map(urls);
      let score = 0;
      for (const t of local.filter((x) => x.windowId === windowId)) {
        const n = left.get(normalizeUrl(t.url));
        if (n) {
          score++;
          left.set(normalizeUrl(t.url), n - 1);
        }
      }
      if (score) scores.push({ windowId, win, score });
    }
  }
  scores.sort((a, b) => b.score - a.score);
  const windows = new Map();
  const usedWins = new Set();
  for (const s of scores) {
    if (windows.has(s.windowId) || usedWins.has(s.win)) continue;
    windows.set(s.windowId, s.win);
    usedWins.add(s.win);
  }

  const pairs = new Map();
  const used = new Set();
  const take = (t, sameWindow) => {
    const url = normalizeUrl(t.url);
    const r = remote.find((x) => !used.has(x.id) && normalizeUrl(x.url) === url && (!sameWindow || x.win === windows.get(t.windowId)));
    if (r) {
      used.add(r.id);
      pairs.set(t.id, r.id);
    }
  };
  for (const t of local) if (windows.has(t.windowId)) take(t, true);
  for (const t of local) if (!pairs.has(t.id)) take(t, false);

  return {
    pairs,
    windows,
    unmatchedLocal: local.filter((t) => !pairs.has(t.id)),
    unmatchedRemote: remote.filter((r) => !used.has(r.id)),
  };
}

// Open server tabs ([{id, url, win, pinned}]) that are not open in this browser (linked: the synced ids of its tabs).
export function missingTabs(open, linked, includePinned) {
  return open.filter((r) => !linked.has(r.id) && (includePinned || !r.pinned));
}

// The tabs not open here (missingTabs) in sections per device, the phone's last (tabSections): the new tab page's list.
export function missingSections(state, missing, devices) {
  return tabSections({ ...state, tabs: Object.fromEntries(missing.map((t) => [t.id, t])) }, devices);
}

// The missing server tab a new local tab shows (the same URL), preferably one of its window; undefined when none.
export function missingFor(missing, url, win) {
  const same = missing.filter((r) => normalizeUrl(r.url) === normalizeUrl(url));
  return same.find((r) => r.win === win) || same[0];
}

// The favicon worth sending: http(s) or a small data:image URL.
export function faviconOf(tab) {
  const f = tab.favIconUrl || '';
  if (isSyncableUrl(f)) return f;
  if (f.startsWith('data:image/') && f.length <= 16 * 1024) return f;
  return '';
}

// The tab.put operation that brings the server record up to date with a local tab, or null when nothing changed.
// rec: the server record (undefined for a new tab); local: {url, title, favicon, win, pinned, titleKnown}.
// The title is sent only when known (a discarded or loading tab shows its URL instead).
export function tabUpdate(syncId, rec, local) {
  const op = { op: 'tab.put', id: syncId };
  let changed = !rec;
  for (const f of ['url', 'favicon', 'win', 'pinned']) {
    if (!rec || rec[f] !== local[f]) {
      op[f] = local[f];
      changed = true;
    }
  }
  if (local.titleKnown && local.title && (!rec || rec.title !== local.title)) {
    op.title = local.title;
    changed = true;
  } else if (!rec) {
    op.title = local.title || '';
  }
  return changed ? op : null;
}

// Whether two lists of ids have the same order.
export function sameOrder(a, b) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}
