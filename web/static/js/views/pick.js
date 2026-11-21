// Dialog: choose a group (or create one) to save pages to.

import { h, openDialog } from '../dom.js';
import { groups, uuid } from '../shared/model.js';

// Resolves with {group, close} or null. closeOption: label of a "close after saving" checkbox (omitted when null);
// exclude: id of a group not offered (the one the pages are in). A new group is created (enqueued) before resolving.
export async function pickGroup(ctx, { title = 'Save to group', closeOption = null, exclude = null } = {}) {
  const list = groups(ctx.view()).filter((g) => g.id !== exclude);
  const result = await openDialog((close) => {
    const name = h('input', { name: 'name', placeholder: 'New group', autocomplete: 'off', 'aria-label': 'New group name' });
    const closeBox = closeOption && h('input', { type: 'checkbox', name: 'close' });
    const done = (group) => close({ group, close: Boolean(closeBox?.checked) });
    return h('form', { onsubmit: (e) => { e.preventDefault(); if (name.value.trim()) done({ name: name.value.trim() }); } },
      h('h2', {}, title),
      list.length ? h('div', { class: 'choices' }, list.map((g) => h('button', { type: 'button', onclick: () => done({ id: g.id }) }, g.name))) : null,
      h('div', { class: 'toolbar' }, name, h('button', { class: 'primary' }, 'Create')),
      closeBox && h('label', { class: 'switch' }, closeBox, closeOption),
      h('div', { class: 'buttons' }, h('button', { type: 'button', onclick: () => close(null) }, 'Cancel')));
  });
  if (!result) return null;
  let id = result.group.id;
  if (!id) {
    id = uuid();
    await ctx.enqueue({ op: 'group.put', id, name: result.group.name });
  }
  return { group: id, close: result.close };
}

// Operations that save pages ({url, title, favicon}) into a group.
export function saveOps(group, pages) {
  return pages.map((p) => ({ op: 'item.put', id: uuid(), group, url: p.url, title: p.title, favicon: p.favicon }));
}
