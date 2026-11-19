// The list of groups.

import { h, prompt } from '../dom.js';
import { groupItems, groups, uuid } from '../shared/model.js';

export const groupsView = {
  mount(main, ctx) {
    this.list = h('div');
    main.append(
      h('div', { class: 'toolbar' }, h('h2', {}, 'Groups'), h('button', { onclick: () => newGroup(ctx) }, 'New group')),
      this.list);
    this.update(ctx);
  },

  update(ctx) {
    const state = ctx.view();
    const list = groups(state);
    this.list.replaceChildren(list.length
      ? h('ul', { class: 'list' }, list.map((g) => h('li', { class: 'row' },
        h('a', { class: 'main', href: `#/group/${g.id}` },
          h('span', { class: 'text' }, h('span', { class: 'title' }, g.name), h('span', { class: 'sub' }, itemCount(groupItems(state, g.id).length))),
          offlineBadge(ctx.offline.status(groupItems(state, g.id)))))))
      : h('p', { class: 'empty' }, 'No groups yet. Save tabs into a group from the tab list or the browser extension.'));
  },
};

export function itemCount(n) {
  return n === 1 ? '1 page' : `${n} pages`;
}

// Offline state of a group: all downloaded / n of m / waiting for a capture (nothing for an empty group).
export function offlineBadge(st) {
  if (!st.items) return null;
  if (st.downloaded === st.items) return h('span', { class: 'badge ok' }, '✓ Offline');
  if (st.waiting) return h('span', { class: 'badge warn' }, `${st.waiting} to capture`);
  return h('span', { class: 'badge warn' }, `${st.downloaded} of ${st.items} offline`);
}

export async function newGroup(ctx) {
  const name = await prompt('New group', 'Name', '', { ok: 'Create' });
  if (!name) return null;
  const id = uuid();
  await ctx.enqueue({ op: 'group.put', id, name });
  location.hash = `#/group/${id}`;
  return id;
}
