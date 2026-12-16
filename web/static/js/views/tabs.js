// The synchronized open tabs: sections per desktop device, filter, close (swipe or ×, with undo),
// save offline on request (⋮, then 📄 reads the copy), ignore a site (⋮: its tabs are never synchronized), select mode (close / save to group), add a URL, recently removed.

import { choose, favicon, h, openUrl, prompt, swipeRow, toast } from '../dom.js';
import { domain, hostOf, isIgnored, isSyncableUrl, recentlyClosed, savedOffline, tabSections, uuid } from '../shared/model.js';
import { pickGroup, saveOps } from './pick.js';

let filter = '';
let selecting = false;
const selected = new Set();
let els = null;

export const tabsView = {
  mount(main, ctx) {
    const input = h('input', { type: 'search', placeholder: 'Filter tabs', value: filter, 'aria-label': 'Filter tabs',
      oninput: () => { filter = input.value; this.update(ctx); } });
    els = {
      select: h('button', { onclick: () => { selecting = !selecting; selected.clear(); this.update(ctx); } }, 'Select'),
      list: h('div'),
      bar: h('div', { class: 'selectbar', hidden: true }),
      fab: h('button', { class: 'fab primary', 'aria-label': 'Add a page', title: 'Add a page', onclick: () => addUrl(ctx) }, '+'),
    };
    main.append(h('div', { class: 'toolbar' }, input, els.select), els.list, els.bar, els.fab);
    this.update(ctx);
  },

  update(ctx) {
    const state = ctx.view();
    const q = filter.trim().toLowerCase();
    const match = (t) => !q || t.title.toLowerCase().includes(q) || t.url.toLowerCase().includes(q);
    ctx.knowDevices(Object.values(state.windows).map((w) => w.by));
    const sections = tabSections(state, ctx.devices).map((s) => ({ ...s, tabs: s.tabs.filter(match) })).filter((s) => s.tabs.length);
    for (const id of selected) if (!state.tabs[id] || state.tabs[id].closed) selected.delete(id);

    const closed = recentlyClosed(state).filter(match);
    els.list.replaceChildren(...[
      sections.length ? sections.map((s) => h('section', { class: 'section' },
        h('div', { class: 'section-head' }, h('span', {}, s.name), h('span', { class: 'count' }, `${s.tabs.length}`)),
        h('ul', { class: 'list', 'aria-label': s.name }, s.tabs.map((t) => tabRow(ctx, t)))))
        : h('p', { class: 'empty' }, q ? 'No matching tabs.' : 'No open tabs. Share a page to this app or open tabs on the desktop.'),
      closed.length ? h('details', { class: 'closed', open: Boolean(q) },
        h('summary', {}, `Recently removed (${closed.length})`),
        h('ul', { class: 'list' }, closed.map((t) => closedRow(ctx, t)))) : null,
    ].flat().filter(Boolean));

    els.select.textContent = selecting ? 'Done' : 'Select';
    els.fab.hidden = selecting;
    els.bar.hidden = !selecting;
    els.bar.replaceChildren(
      h('span', { class: 'count' }, `${selected.size} selected`),
      h('button', { disabled: !selected.size, onclick: () => saveSelected(ctx) }, 'Save to group'),
      h('button', { class: 'danger', disabled: !selected.size, onclick: () => closeTabs(ctx, [...selected]) }, 'Close'));
  },

  unmount() {
    selecting = false;
    selected.clear();
  },
};

function tabRow(ctx, t) {
  const main = h('a', { class: 'main', href: t.url, target: '_blank', rel: 'noopener',
    onclick: (e) => {
      if (!selecting) return;
      e.preventDefault();
      toggle(ctx, t.id);
    } },
  favicon(t), h('span', { class: 'text' }, h('span', { class: 'title' }, t.title || t.url),
    h('span', { class: 'sub' }, domain(t.url) + (savedOffline(t) && !t.snapshot ? ' · saving offline…' : ''))));
  const row = h('li', { class: 'row' + (selected.has(t.id) ? ' selected' : ''), 'data-id': t.id },
    selecting && h('input', { type: 'checkbox', checked: selected.has(t.id), 'aria-label': `Select ${t.title || t.url}`, onchange: () => toggle(ctx, t.id) }),
    main,
    !selecting && ctx.offline.readable(t) &&
      h('a', { class: 'button', href: `#/read/${t.id}`, 'aria-label': `Read ${t.title || t.url} offline`, title: 'Read the snapshot' }, '📄'),
    !selecting && h('button', { class: 'icon', 'aria-label': `More actions for ${t.title || t.url}`, title: 'More', onclick: () => tabMenu(ctx, t) }, '⋮'),
    !selecting && h('button', { class: 'icon', 'aria-label': `Close ${t.title || t.url}`, title: 'Close', onclick: () => closeTabs(ctx, [t.id]) }, '✕'));
  if (!selecting) {
    const close = { label: 'Close', kind: 'danger', run: () => closeTabs(ctx, [t.id]) };
    swipeRow(row, { left: close, right: close });
  }
  return row;
}

// A tab of an ignored site cannot be restored (until the site is removed from the ignored sites in Settings).
function closedRow(ctx, t) {
  const ignored = isIgnored(ctx.view(), t.url);
  return h('li', { class: 'row' },
    h('a', { class: 'main', href: t.url, target: '_blank', rel: 'noopener' },
      favicon(t), h('span', { class: 'text' }, h('span', { class: 'title' }, t.title || t.url),
        h('span', { class: 'sub' }, domain(t.url) + (ignored ? ' · ignored site' : '')))),
    !ignored && h('button', { onclick: () => ctx.enqueue({ op: 'tab.restore', id: t.id }) }, 'Restore'));
}

function toggle(ctx, id) {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
  tabsView.update(ctx);
}

async function tabMenu(ctx, t) {
  const action = await choose(t.title || domain(t.url), [
    { label: 'Open', value: 'open' },
    t.snapshot && { label: 'Read the snapshot', value: 'read' },
    { label: 'Save to group…', value: 'save' },
    { label: 'Copy link', value: 'copy' },
    { label: t.snapshot ? 'Capture again' : 'Save offline', value: 'capture' },
    { label: 'Ignore this site', value: 'ignore' },
    { label: 'Close', value: 'close', danger: true },
  ].filter(Boolean));
  if (action === 'open') openUrl(t.url);
  if (action === 'read') location.hash = `#/read/${t.id}`;
  if (action === 'capture') {
    await ctx.enqueue({ op: 'tab.recapture', id: t.id });
    toast(t.snapshot ? 'The page will be captured again.' : 'The page will be saved offline.');
  }
  if (action === 'save') saveTabs(ctx, [t.id]);
  if (action === 'copy') navigator.clipboard?.writeText(t.url).then(() => toast('Link copied'), () => {});
  if (action === 'close') closeTabs(ctx, [t.id]);
  if (action === 'ignore') ignoreSite(ctx, t);
}

// Tabs of the site are never synchronized any more: its open tabs are removed (desktops keep them open, only
// unlinked) and no new ones are added. Undone here, or in Settings.
async function ignoreSite(ctx, t) {
  const host = hostOf(t.url);
  const closed = Object.values(ctx.view().tabs).filter((o) => !o.closed && hostOf(o.url) === host).map((o) => o.id);
  const id = uuid();
  await ctx.enqueue({ op: 'site.ignore', id, url: t.url });
  toast(`${host} is ignored`, {
    detail: 'Its tabs are not synchronized any more.',
    action: { label: 'Undo', run: () => ctx.enqueue({ op: 'site.unignore', id }, ...closed.map((c) => ({ op: 'tab.restore', id: c }))) },
  });
}

export async function closeTabs(ctx, ids) {
  const first = ctx.view().tabs[ids[0]];
  await ctx.enqueue(...ids.map((id) => ({ op: 'tab.close', id })));
  selected.clear();
  selecting = false;
  ctx.render();
  toast(ids.length === 1 ? 'Tab closed' : `${ids.length} tabs closed`, {
    detail: ids.length === 1 && first ? first.title || first.url : '',
    action: { label: 'Undo', run: () => ctx.enqueue(...ids.map((id) => ({ op: 'tab.restore', id }))) },
  });
}

function saveSelected(ctx) {
  return saveTabs(ctx, [...selected]);
}

async function saveTabs(ctx, ids) {
  const picked = await pickGroup(ctx, { closeOption: ids.length === 1 ? 'Close the tab' : 'Close the tabs' });
  if (!picked) return;
  const state = ctx.view();
  await ctx.enqueue(...saveOps(picked.group, ids.map((id) => state.tabs[id])));
  if (picked.close) {
    await closeTabs(ctx, ids);
  } else {
    selected.clear();
    selecting = false;
    ctx.render();
    toast(ids.length === 1 ? 'Saved' : `${ids.length} pages saved`);
  }
}

async function addUrl(ctx) {
  let url = await prompt('Add a page', 'URL', '', { inputmode: 'url', ok: 'Add' });
  if (!url) return;
  if (!/^[a-z]+:/i.test(url)) url = 'https://' + url;
  if (!isSyncableUrl(url)) {
    toast('Only http(s) pages can be added.', { kind: 'error' });
    return;
  }
  await ctx.enqueue({ op: 'tab.put', id: uuid(), url, title: domain(url), win: '' });
}
