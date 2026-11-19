// RSS: new entries of the feeds (all, or one feed), refresh, add to tabs / save to a group (swipe left does one of
// them, chosen per device) / dismiss (or swipe right); recently handled entries at the bottom.

import { formatDate, h, icon, swipeRow, toast } from '../dom.js';
import { doneEntries, feedName, feeds, newEntries, uuid } from '../shared/model.js';
import { pickGroup } from './pick.js';

let els = null;
let refreshing = false;

// The action of a swipe left on an entry, chosen per device in Settings: 'tabs' (default) or 'group'.
export const swipeLeft = {
  key: 'capsa-rss-swipe',

  get() {
    try {
      return localStorage.getItem(this.key) === 'group' ? 'group' : 'tabs';
    } catch {
      return 'tabs';
    }
  },

  set(action) {
    try {
      if (action === 'group') localStorage.setItem(this.key, action);
      else localStorage.removeItem(this.key);
    } catch {
      // Storage not available: the default stays.
    }
  },
};

export const rssView = {
  mount(main, ctx, feedId) {
    els = {
      refresh: h('button', { class: 'primary', onclick: () => refresh(ctx, this.feedId ? [this.feedId] : []) }, 'Refresh'),
      dismissAll: h('button', { onclick: () => dismissAll(ctx, this.feedId) }, 'Dismiss all'),
      chips: h('div', { class: 'chips', role: 'navigation', 'aria-label': 'Feeds' }),
      list: h('div'),
      done: h('div'),
    };
    main.append(h('div', { class: 'toolbar' }, h('h2', {}, 'New'), els.dismissAll, els.refresh), els.chips, els.list, els.done);
    this.update(ctx, feedId);
  },

  update(ctx, feedId) {
    this.feedId = feedId || null;
    const state = ctx.view();
    const list = feeds(state);
    const entries = newEntries(state, this.feedId);
    const all = newEntries(state);
    const count = (id) => all.filter((e) => e.feed === id).length;

    els.refresh.disabled = refreshing || !ctx.sync.online || !list.length;
    els.refresh.textContent = refreshing ? 'Refreshing…' : 'Refresh';
    els.dismissAll.disabled = !entries.length;
    els.chips.hidden = list.length < 2;
    els.chips.replaceChildren(
      chip('#/rss', 'All', all.length, !this.feedId),
      ...list.map((f) => chip(`#/rss/${f.id}`, feedName(f), count(f.id), f.id === this.feedId)));

    let empty = 'No new entries. Refresh to check the feeds.';
    if (!list.length) empty = 'No feeds yet. Add them in Feeds.';
    els.list.replaceChildren(entries.length
      ? h('ul', { class: 'list', 'aria-label': 'New entries' }, entries.map((e) => entryRow(ctx, state, e)))
      : h('p', { class: 'empty' }, empty));

    const done = doneEntries(state);
    els.done.replaceChildren(done.length ? h('details', { class: 'closed' },
      h('summary', {}, `Done (${done.length})`),
      h('ul', { class: 'list' }, done.map((e) => doneRow(ctx, state, e)))) : '');
  },

  unmount() {
    els = null;
  },
};

function chip(href, label, n, active) {
  return h('a', { class: 'chip' + (active ? ' active' : ''), href, 'aria-current': active ? 'page' : null }, label, h('span', { class: 'count' }, String(n)));
}

function entryRow(ctx, state, e) {
  const title = e.title || e.url;
  const feed = state.feeds[e.feed];
  const row = h('li', { class: 'row entry', 'data-id': e.id },
    h('a', { class: 'main', href: e.url, target: '_blank', rel: 'noopener' },
      h('span', { class: 'text' },
        h('span', { class: 'title' }, title),
        h('span', { class: 'sub' }, [feed ? feedName(feed) : '', formatDate(e.published || e.created)].filter(Boolean).join(' · ')),
        e.summary && h('span', { class: 'summary' }, e.summary)),
      e.image && preview(e.image)),
    h('div', { class: 'entry-actions' },
      h('button', { 'aria-label': `Add ${title} to tabs`, onclick: () => addToTabs(ctx, e) }, icon('plus'), 'Tabs'),
      h('button', { 'aria-label': `Save ${title} to a group`, onclick: () => saveToGroup(ctx, e) }, icon('save'), 'Save'),
      h('button', { 'aria-label': `Dismiss ${title}`, onclick: () => dismiss(ctx, [e]) }, icon('close'), 'Dismiss')));
  swipeRow(row, {
    left: swipeLeft.get() === 'group'
      ? { label: 'Save', kind: 'accent', run: () => saveToGroup(ctx, e) }
      : { label: '+ Tabs', kind: 'accent', run: () => addToTabs(ctx, e) },
    right: { label: 'Dismiss', kind: 'danger', run: () => dismiss(ctx, [e]) },
  });
  return row;
}

// The entry's preview image, removed when it does not load (offline, or gone).
function preview(src) {
  const img = h('img', { class: 'preview', src, alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
  img.addEventListener('error', () => img.remove(), { once: true });
  return img;
}

function doneRow(ctx, state, e) {
  const feed = state.feeds[e.feed];
  return h('li', { class: 'row' },
    h('a', { class: 'main', href: e.url, target: '_blank', rel: 'noopener' },
      h('span', { class: 'text' },
        h('span', { class: 'title' }, e.title || e.url),
        h('span', { class: 'sub' }, [e.state === 'added' ? 'Added' : 'Dismissed', feed ? feedName(feed) : ''].filter(Boolean).join(' · ')))),
    h('button', { 'aria-label': `Mark ${e.title || e.url} as new`, onclick: () => ctx.enqueue({ op: 'entry.state', id: e.id, state: 'new' }) }, 'New'));
}

const stateOps = (entries, state) => entries.map((e) => ({ op: 'entry.state', id: e.id, state }));

async function addToTabs(ctx, e) {
  const id = uuid();
  // saved offline right away: picked to be read later, maybe without a connection
  await ctx.enqueue({ op: 'tab.put', id, url: e.url, title: e.title, win: '' }, { op: 'tab.recapture', id }, ...stateOps([e], 'added'));
  toast('Added to tabs', { action: { label: 'Undo', run: () => ctx.enqueue({ op: 'tab.close', id }, ...stateOps([e], 'new')) } });
}

async function saveToGroup(ctx, e) {
  const picked = await pickGroup(ctx);
  if (!picked) return false;
  const id = uuid();
  await ctx.enqueue({ op: 'item.put', id, group: picked.group, url: e.url, title: e.title }, ...stateOps([e], 'added'));
  toast('Saved', { action: { label: 'Undo', run: () => ctx.enqueue({ op: 'item.delete', id }, ...stateOps([e], 'new')) } });
  return true;
}

async function dismiss(ctx, entries) {
  await ctx.enqueue(...stateOps(entries, 'dismissed'));
  toast(entries.length === 1 ? 'Dismissed' : `${entries.length} dismissed`, { action: { label: 'Undo', run: () => ctx.enqueue(...stateOps(entries, 'new')) } });
}

function dismissAll(ctx, feedId) {
  const entries = newEntries(ctx.view(), feedId);
  if (entries.length) dismiss(ctx, entries);
}

// Fetches feeds on the server (all when ids is empty) and reports the result.
export async function refresh(ctx, ids) {
  if (refreshing) return;
  refreshing = true;
  ctx.render();
  try {
    await ctx.sync.flush(); // new feeds must reach the server first
    const res = await ctx.client.request('POST', '/api/feeds/refresh', { ids });
    await ctx.sync.pull();
    const failed = Object.keys(res.errors || {}).length;
    toast((res.added === 1 ? '1 new entry' : `${res.added} new entries`) + (failed ? ` · ${failed} ${failed === 1 ? 'feed' : 'feeds'} failed` : ''),
      { kind: failed ? 'error' : 'info' });
  } catch (err) {
    toast(err.status === 0 ? 'Refresh needs a connection.' : err.message, { kind: 'error' });
  } finally {
    refreshing = false;
    ctx.render();
  }
}
