// Reader of a snapshot of a tab or an item: the stored page in a sandboxed frame (no scripts, links open in the browser).

import { h, openUrl } from '../dom.js';
import { snapshotUrl } from '../offline.js';

export const readerView = {
  mount(main, ctx, id) {
    const state = ctx.view();
    const it = state.tabs[id] || state.items[id];
    const home = state.tabs[id] ? '#/tabs' : it ? `#/group/${it.group}` : '#/groups';
    const back = () => (history.length > 1 ? history.back() : (location.hash = home));
    if (!it || !it.snapshot) {
      main.append(h('p', { class: 'empty' }, 'There is no snapshot of this page. ', h('a', { href: home }, 'Back')));
      return;
    }
    this.el = h('div', { class: 'reader' },
      h('div', { class: 'toolbar' },
        h('button', { class: 'icon', 'aria-label': 'Back', onclick: back }, '←'),
        h('h2', {}, it.title || it.url),
        h('button', { class: 'icon', 'aria-label': 'Open the original page', title: 'Open the original page', onclick: () => openUrl(it.url) }, '↗')),
      // allow-same-origin only lets the service worker answer the request (offline); scripts never run
      // (no allow-scripts) and the response's CSP sandbox makes the document's origin opaque anyway.
      h('iframe', { src: snapshotUrl(id), title: it.title || it.url, sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox', referrerPolicy: 'no-referrer' }));
    document.body.append(this.el);
    // The reader covers the app: what is behind it gets no focus and is hidden from assistive technologies.
    this.behind = [...document.querySelectorAll('body > header, body > main, body > nav')].filter((el) => !el.inert);
    for (const el of this.behind) el.inert = true;
    this.el.querySelector('button').focus();
  },
  update() {},
  unmount() {
    for (const el of this.behind || []) el.inert = false;
    this.behind = null;
    this.el?.remove();
    this.el = null;
  },
};
