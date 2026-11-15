// History (with the PostgreSQL archive): search everything that was ever a tab, a page in a group, a group,
// a feed or an entry; the latest version of each is shown. Online only.

import { choose, favicon, formatDate, h, openUrl, toast } from '../dom.js';
import { domain, uuid } from '../shared/model.js';
import { pickGroup, saveOps } from './pick.js';

const KINDS = [['', 'Everything'], ['tab', 'Tabs'], ['item', 'Pages in groups'], ['group', 'Groups'], ['feed', 'Feeds'], ['entry', 'Feed entries']];
const KIND_LABEL = { tab: 'Tab', item: 'Page', group: 'Group', feed: 'Feed', entry: 'Feed entry' };

let query = '';
let kind = '';
let els = null;
let results = [];
let next = '';
let request = 0; // the latest search; older responses are dropped

export const historyView = {
  mount(main, ctx) {
    const input = h('input', { type: 'search', placeholder: 'Search history', value: query, 'aria-label': 'Search history',
      oninput: () => { query = input.value; clearTimeout(this.timer); this.timer = setTimeout(() => search(ctx), 300); } });
    const select = h('select', { 'aria-label': 'Kind', onchange: () => { kind = select.value; search(ctx); } },
      KINDS.map(([value, label]) => h('option', { value, selected: value === kind }, label)));
    els = { list: h('div'), more: h('div') };
    main.append(h('div', { class: 'toolbar' }, input, select), els.list, els.more);
    search(ctx);
  },

  update(ctx) {
    render(ctx);
  },

  unmount() {
    clearTimeout(this.timer);
    els = null;
  },
};

async function search(ctx, cursor = '') {
  const id = ++request;
  const params = new URLSearchParams({ q: query.trim(), kind, cursor });
  try {
    const res = await ctx.client.request('GET', `/api/history?${params}`);
    if (id !== request || !els) return;
    results = cursor ? [...results, ...res.versions] : res.versions;
    next = res.next;
    render(ctx);
  } catch (err) {
    if (id !== request || !els) return;
    results = [];
    next = '';
    els.list.replaceChildren(h('p', { class: 'empty' }, err.status === 0 ? 'History is available online.' : err.message));
    els.more.replaceChildren();
  }
}

function render(ctx) {
  if (!els) return;
  els.list.replaceChildren(results.length
    ? h('ul', { class: 'list', 'aria-label': 'History' }, results.map((v) => row(ctx, v)))
    : h('p', { class: 'empty' }, query.trim() ? 'Nothing found.' : 'The history is empty.'));
  els.more.replaceChildren(next ? h('p', { class: 'center' }, h('button', { onclick: () => search(ctx, next) }, 'Load more')) : '');
}

// What became of a record: open or closed, deleted, in which group, the state of an entry.
function stateText(ctx, kind, r) {
  switch (kind) {
    case 'tab': return r.closed ? 'closed' : 'open';
    case 'item': {
      if (r.deleted) return 'deleted';
      const g = ctx.view().groups[r.group];
      return g && !g.deleted ? `in ${g.name}` : 'in a deleted group';
    }
    case 'entry': return r.state;
    default: return r.deleted ? 'deleted' : '';
  }
}

function row(ctx, v) {
  const r = v.record;
  const title = r.title || r.name || r.url || v.id;
  const sub = [KIND_LABEL[v.kind] || v.kind, stateText(ctx, v.kind, r), r.url && domain(r.url), formatDate(v.at)].filter(Boolean).join(' · ');
  const text = h('span', { class: 'text' }, h('span', { class: 'title' }, title), h('span', { class: 'sub' }, sub));
  return h('li', { class: 'row', 'data-id': v.id },
    r.url ? h('a', { class: 'main', href: r.url, target: '_blank', rel: 'noopener' }, favicon(r), text) : h('span', { class: 'main' }, favicon(r), text),
    r.url && h('button', { class: 'icon', 'aria-label': `Actions for ${title}`, title: 'Actions', onclick: () => menu(ctx, r, title) }, '⋮'));
}

async function menu(ctx, r, title) {
  const action = await choose(title, [
    { label: 'Open', value: 'open' },
    { label: 'Send to tabs', value: 'tab' },
    { label: 'Save to group…', value: 'save' },
    { label: 'Copy link', value: 'copy' },
  ]);
  const page = { url: r.url, title: r.title || r.name || '', favicon: r.favicon || '' };
  switch (action) {
    case 'open': openUrl(r.url); break;
    case 'tab':
      await ctx.enqueue({ op: 'tab.put', id: uuid(), ...page, win: '' });
      toast('Sent to tabs');
      break;
    case 'save': {
      const picked = await pickGroup(ctx);
      if (picked) {
        await ctx.enqueue(...saveOps(picked.group, [page]));
        toast('Saved');
      }
      break;
    }
    case 'copy': navigator.clipboard?.writeText(r.url).then(() => toast('Link copied'), () => {}); break;
  }
}
