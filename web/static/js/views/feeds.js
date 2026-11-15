// Feeds: list with their state, add, rename, refresh, delete, OPML import.

import { choose, confirm, formatDate, h, openDialog, openUrl, prompt, toast } from '../dom.js';
import { domain, feedName, feeds, isSyncableUrl, newEntries, uuid } from '../shared/model.js';
import { opmlFeeds } from '../opml.js';
import { refresh } from './rss.js';

export const feedsView = {
  mount(main, ctx) {
    this.list = h('div');
    const file = h('input', { type: 'file', accept: '.opml,.xml,text/xml,text/x-opml,application/xml', hidden: true, 'aria-label': 'OPML file',
      onchange: () => { if (file.files[0]) importOpml(ctx, file.files[0]); file.value = ''; } });
    main.append(
      h('div', { class: 'toolbar' }, h('h2', {}, 'Feeds'),
        h('button', { onclick: () => file.click() }, 'Import OPML'),
        h('button', { class: 'primary', onclick: () => addFeed(ctx) }, 'Add feed')),
      file, this.list);
    this.update(ctx);
  },

  update(ctx) {
    const state = ctx.view();
    const list = feeds(state);
    const counts = {};
    for (const e of newEntries(state)) counts[e.feed] = (counts[e.feed] || 0) + 1;
    this.list.replaceChildren(list.length
      ? h('ul', { class: 'list', 'aria-label': 'Feeds' }, list.map((f) => h('li', { class: 'row', 'data-id': f.id },
        h('a', { class: 'main', href: `#/rss/${f.id}` },
          h('span', { class: 'text' },
            h('span', { class: 'title' }, feedName(f)),
            h('span', { class: 'sub' }, [domain(f.site || f.url), `${counts[f.id] || 0} new`, f.fetched ? `checked ${formatDate(f.fetched)}` : 'not checked yet'].join(' · ')),
            f.error && h('span', { class: 'sub error' }, f.error))),
        h('button', { class: 'icon', 'aria-label': `Actions for ${feedName(f)}`, title: 'Actions', onclick: () => feedMenu(ctx, f) }, '⋮'))))
      : h('p', { class: 'empty' }, 'No feeds yet. Add the address of an RSS or Atom feed, or import an OPML file from another reader.'));
  },
};

async function addFeed(ctx) {
  const result = await openDialog((close) => {
    const url = h('input', { name: 'url', inputmode: 'url', required: true, autocomplete: 'off' });
    const name = h('input', { name: 'name', autocomplete: 'off', placeholder: 'From the feed' });
    return h('form', { onsubmit: (e) => { e.preventDefault(); close({ url: url.value.trim(), name: name.value.trim() }); } },
      h('h2', {}, 'Add feed'),
      h('label', {}, 'Feed URL', url),
      h('label', {}, 'Name (optional)', name),
      h('div', { class: 'buttons' },
        h('button', { type: 'button', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary' }, 'Add')));
  });
  if (!result?.url) return;
  let url = result.url;
  if (!/^[a-z]+:/i.test(url)) url = 'https://' + url;
  if (!isSyncableUrl(url)) {
    toast('Only http(s) feeds can be added.', { kind: 'error' });
    return;
  }
  if (feeds(ctx.view()).some((f) => f.url === url)) {
    toast('The feed is already there.', { kind: 'error' });
    return;
  }
  const id = uuid();
  await ctx.enqueue({ op: 'feed.put', id, url, name: result.name });
  if (ctx.sync.online) refresh(ctx, [id]);
}

async function feedMenu(ctx, f) {
  const action = await choose(feedName(f), [
    { label: 'Show new entries', value: 'show' },
    { label: 'Refresh', value: 'refresh' },
    f.site && { label: 'Open the site', value: 'site' },
    { label: 'Rename', value: 'rename' },
    { label: 'Copy feed URL', value: 'copy' },
    { label: 'Delete feed', value: 'delete', danger: true },
  ].filter(Boolean));
  switch (action) {
    case 'show': location.hash = `#/rss/${f.id}`; break;
    case 'refresh': refresh(ctx, [f.id]); break;
    case 'site': openUrl(f.site); break;
    case 'copy': navigator.clipboard?.writeText(f.url).then(() => toast('Feed URL copied'), () => {}); break;
    case 'rename': {
      const name = await prompt('Rename feed', 'Name', feedName(f), { ok: 'Rename' });
      if (name !== null) await ctx.enqueue({ op: 'feed.put', id: f.id, name });
      break;
    }
    case 'delete':
      if (await confirm('Delete feed', `Delete “${feedName(f)}” and its entries?`)) await ctx.enqueue({ op: 'feed.delete', id: f.id });
      break;
  }
}

async function importOpml(ctx, file) {
  const found = opmlFeeds(await file.text());
  const known = new Set(feeds(ctx.view()).map((f) => f.url));
  const add = found.filter((f) => !known.has(f.url));
  if (!add.length) {
    toast(found.length ? 'All feeds of the file are already there.' : 'No feeds found in the file.', { kind: found.length ? 'info' : 'error' });
    return;
  }
  await ctx.enqueue(...add.map((f) => ({ op: 'feed.put', id: uuid(), url: f.url, name: f.name })));
  toast(add.length === 1 ? '1 feed imported' : `${add.length} feeds imported`);
  if (ctx.sync.online) refresh(ctx, []);
}
