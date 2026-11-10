// Share target: a page shared from another app (Chrome → Share → Bookmarks) is added to the tabs or saved to a group.

import { h, toast } from '../dom.js';
import { domain, sharedUrl, uuid } from '../shared/model.js';
import { pickGroup, saveOps } from './pick.js';

export const shareView = {
  mount(main, ctx) {
    const params = new URLSearchParams(location.search);
    const url = sharedUrl(params);
    const done = (message) => {
      if (message) toast(message);
      history.replaceState(null, '', '/#/tabs');
      ctx.render();
    };
    if (!url) {
      main.append(h('div', { class: 'card' }, h('h3', {}, 'Nothing to add'), h('p', {}, 'The shared content does not contain a web address.'),
        h('button', { onclick: () => done() }, 'OK')));
      return;
    }
    const title = (params.get('title') || '').trim() || domain(url);
    const page = { url, title, favicon: '' };
    main.append(h('section', { class: 'card' },
      h('h3', {}, title),
      h('p', { class: 'muted' }, url),
      h('div', { class: 'toolbar' },
        h('button', { class: 'primary', onclick: async () => {
          await ctx.enqueue({ op: 'tab.put', id: uuid(), url, title, win: '' });
          done('Added to tabs');
        } }, 'Add to tabs'),
        h('button', { onclick: async () => {
          const picked = await pickGroup(ctx);
          if (!picked) return;
          await ctx.enqueue(...saveOps(picked.group, [page]));
          done('Saved to the group');
        } }, 'Save to group…'),
        h('button', { onclick: () => done() }, 'Cancel'))));
  },
  update() {},
};
