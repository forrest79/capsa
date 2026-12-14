// One group: its pages (with their offline copies), actions.

import { choose, confirm, favicon, h, openUrl, prompt, toast } from '../dom.js';
import { RSS_GROUP, domain, groupItems, keptOffline, uuid } from '../shared/model.js';
import { itemCount } from './groups.js';
import { pickGroup } from './pick.js';

export const groupView = {
  mount(main, ctx, id) {
    this.el = h('div');
    main.append(this.el);
    this.update(ctx, id);
  },

  update(ctx, id) {
    const state = ctx.view();
    const g = state.groups[id];
    if (!g || g.deleted) {
      this.el.replaceChildren(h('p', { class: 'empty' }, 'The group does not exist. ', h('a', { href: '#/groups' }, 'All groups')));
      return;
    }
    const items = groupItems(state, id);
    const kept = items.filter((it) => keptOffline(state, it));
    this.el.replaceChildren(...[
      h('div', { class: 'toolbar' },
        h('a', { href: '#/groups', class: 'button', 'aria-label': 'All groups' }, '←'),
        h('h2', {}, g.name),
        h('button', { class: 'icon', 'aria-label': 'Group actions', title: 'Group actions', onclick: () => groupMenu(ctx, g, items) }, '⋮')),
      items.length > 0 && h('p', { class: 'muted offline-status' }, groupOfflineText(g, ctx.offline.status(kept))),
      items.length
        ? h('ul', { class: 'list', 'aria-label': g.name }, items.map((it) => itemRow(ctx, g, it, keptOffline(state, it))))
        : h('p', { class: 'empty' }, 'No pages in this group.'),
      items.length > 0 && h('p', { class: 'muted' }, itemCount(items.length)),
    ].filter(Boolean));
  },
};

// Offline copies of the pages of a group kept offline: all of them, or in an online-only group those saved offline on request.
function groupOfflineText(g, st) {
  if (!g.onlineOnly) return offlineText(st);
  return 'Online only: pages are kept offline only when saved offline' + (st.items ? ` · ${offlineText(st)}` : '');
}

// Offline copies of a list of pages (offline.js status).
export function offlineText(st) {
  const parts = [`Offline: ${st.downloaded} of ${st.items} on this device`];
  if (st.waiting) parts.push(`${st.waiting} waiting for capture`);
  if (st.server) parts.push(`${st.server} as the server's copy`);
  return parts.join(' · ');
}

function itemRow(ctx, g, it, kept) {
  const readable = ctx.offline.readable(it);
  return h('li', { class: 'row', 'data-id': it.id },
    h('a', { class: 'main', href: it.url, target: '_blank', rel: 'noopener' },
      favicon(it),
      h('span', { class: 'text' }, h('span', { class: 'title' }, it.title || it.url), h('span', { class: 'sub' }, domain(it.url) + itemState(g, it, kept)))),
    readable && h('a', { class: 'button', href: `#/read/${it.id}`, 'aria-label': `Read ${it.title || it.url} offline`, title: 'Read the snapshot' }, '📄'),
    h('button', { class: 'icon', 'aria-label': `Actions for ${it.title || it.url}`, title: 'Actions', onclick: () => itemMenu(ctx, it, kept) }, '⋮'));
}

// The offline state shown under an item: in an online-only group whether it is saved offline, the server's copy.
function itemState(g, it, kept) {
  if (g.onlineOnly && kept && !it.snapshot) return ' · saving offline…';
  const parts = [];
  if (g.onlineOnly && kept) parts.push('saved offline');
  if (kept && it.snapshot?.source === 'server') parts.push('server copy');
  return parts.map((p) => ' · ' + p).join('');
}

async function itemMenu(ctx, it, kept) {
  const action = await choose(it.title || domain(it.url), [
    { label: 'Open', value: 'open' },
    it.snapshot && { label: 'Read the snapshot', value: 'read' },
    { label: 'Send to tabs', value: 'tab' },
    { label: 'Move to group', value: 'move' },
    { label: !kept ? 'Save offline' : it.snapshot ? 'Capture again' : 'Capture', value: 'capture' },
    { label: 'Remove from group', value: 'remove', danger: true },
  ].filter(Boolean));
  switch (action) {
    case 'open': openUrl(it.url); break;
    case 'read': location.hash = `#/read/${it.id}`; break;
    case 'tab':
      await ctx.enqueue(tabOp(it));
      toast('Sent to tabs');
      break;
    case 'move': {
      const picked = await pickGroup(ctx, { title: 'Move to group', exclude: it.group });
      if (!picked) break;
      await ctx.enqueue({ op: 'item.put', id: it.id, group: picked.group });
      const name = ctx.view().groups[picked.group]?.name;
      toast(`Moved to ${name}`, { action: { label: 'Undo', run: () => ctx.enqueue({ op: 'item.put', id: it.id, group: it.group, pos: it.pos }) } });
      break;
    }
    case 'capture':
      await ctx.enqueue({ op: 'item.recapture', id: it.id });
      toast(kept ? 'The page will be captured again.' : 'The page will be saved offline.');
      break;
    case 'remove':
      await ctx.enqueue({ op: 'item.delete', id: it.id });
      toast('Removed', { action: { label: 'Undo', run: () => ctx.enqueue({ op: 'item.put', id: uuid(), group: it.group, url: it.url, title: it.title, favicon: it.favicon, pos: it.pos }) } });
      break;
  }
}

const tabOp = (it) => ({ op: 'tab.put', id: uuid(), url: it.url, title: it.title, favicon: it.favicon, win: '' });

async function groupMenu(ctx, g, items) {
  const builtIn = g.id === RSS_GROUP; // cannot be renamed or deleted
  const action = await choose(g.name, [
    { label: 'Open all as tabs', value: 'open' },
    g.onlineOnly ? { label: 'Keep pages offline', value: 'offline' } : { label: 'Online only (do not keep pages offline)', value: 'online' },
    !builtIn && { label: 'Rename', value: 'rename' },
    !builtIn && { label: 'Delete group', value: 'delete', danger: true },
  ].filter(Boolean));
  if (action === 'open' && items.length) {
    await ctx.enqueue(...items.map(tabOp));
    toast(`${items.length} tabs opened`);
  }
  if (action === 'offline' || action === 'online') {
    const onlineOnly = action === 'online';
    await ctx.enqueue({ op: 'group.put', id: g.id, onlineOnly });
    toast(onlineOnly ? 'Pages are kept offline only when saved offline' : 'Pages are kept offline',
      { action: { label: 'Undo', run: () => ctx.enqueue({ op: 'group.put', id: g.id, onlineOnly: !onlineOnly }) } });
  }
  if (action === 'rename') {
    const name = await prompt('Rename group', 'Name', g.name, { ok: 'Rename' });
    if (name) await ctx.enqueue({ op: 'group.put', id: g.id, name });
  }
  if (action === 'delete' && await confirm('Delete group', `Delete “${g.name}” with ${itemCount(items.length)}?`)) {
    await ctx.enqueue({ op: 'group.delete', id: g.id });
    location.hash = '#/groups';
  }
}
