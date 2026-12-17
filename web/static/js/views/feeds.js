// Feeds: list with their state, add, rename, refresh, delete, OPML export (OPML import is in Settings).

import { choose, confirm, formatDate, h, openDialog, openUrl, prompt, toast } from '../dom.js';
import { opmlDocument } from '../opml.js';
import { domain, feedName, feeds, isSyncableUrl, newEntries, uuid } from '../shared/model.js';
import { refresh } from './rss.js';

export const feedsView = {
  mount(main, ctx) {
    this.list = h('div');
    this.export = h('button', { onclick: () => exportOpml(ctx) }, 'Export OPML');
    main.append(
      h('div', { class: 'toolbar' }, h('h2', {}, 'Feeds'), this.export,
        h('button', { class: 'primary', onclick: () => addFeed(ctx) }, 'Add feed')),
      this.list);
    this.update(ctx);
  },

  update(ctx) {
    const state = ctx.view();
    const list = feeds(state);
    const counts = {};
    for (const e of newEntries(state)) counts[e.feed] = (counts[e.feed] || 0) + 1;
    this.export.hidden = !list.length;
    this.list.replaceChildren(list.length
      ? h('ul', { class: 'list', 'aria-label': 'Feeds' }, list.map((f) => h('li', { class: 'row', 'data-id': f.id },
        h('a', { class: 'main', href: `#/rss/${f.id}` },
          h('span', { class: 'text' },
            h('span', { class: 'title' }, feedName(f)),
            h('span', { class: 'sub' }, [domain(f.site || f.url), `${counts[f.id] || 0} new`, f.fetched ? `checked ${formatDate(f.fetched)}` : 'not checked yet'].join(' · ')),
            f.error && h('span', { class: 'sub error' }, f.error))),
        h('button', { class: 'icon', 'aria-label': `Actions for ${feedName(f)}`, title: 'Actions', onclick: () => feedMenu(ctx, f) }, '⋮'))))
      : h('p', { class: 'empty' }, 'No feeds yet. Add the address of an RSS or Atom feed, or import an OPML file from another reader in Settings.'));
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

// Downloads the feeds as an OPML file for another reader.
function exportOpml(ctx) {
  const doc = opmlDocument(feeds(ctx.view()).map((f) => ({ url: f.url, name: feedName(f), site: f.site })));
  const url = URL.createObjectURL(new Blob([doc], { type: 'text/x-opml' }));
  h('a', { href: url, download: 'capsa-feeds.opml' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
