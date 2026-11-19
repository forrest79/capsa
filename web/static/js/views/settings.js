// Settings: devices (revoke), theme, RSS swipe action, offline copies and storage on this device, logout.

import { confirm, formatSize, h, toast } from '../dom.js';
import { pages } from '../shared/model.js';
import { offlineText } from './group.js';
import { swipeLeft } from './rss.js';

export const settingsView = {
  mount(main, ctx) {
    this.devices = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
    this.offline = h('p', { class: 'muted' });
    this.storage = h('p', { class: 'muted' });
    main.append(
      h('div', { class: 'toolbar' }, h('h2', {}, 'Settings')),
      h('section', { class: 'card' }, h('h3', {}, 'Devices'), this.devices),
      h('section', { class: 'card' }, h('h3', {}, 'Appearance'), themeSelect()),
      h('section', { class: 'card' }, h('h3', {}, 'RSS'), swipeSelect()),
      h('section', { class: 'card' }, h('h3', {}, 'This device'), this.offline, this.storage,
        h('button', { onclick: async () => { if (await confirm('Log out', 'Log out and remove the data stored on this device?', 'Log out')) ctx.logout(); } }, 'Log out')),
      h('p', { class: 'muted' }, 'Version ', document.querySelector('meta[name="app-version"]')?.content || ''));
    this.loadDevices(ctx);
    this.update(ctx);
  },

  async update(ctx) {
    // every page in a group and every tab saved offline is downloaded for reading offline
    this.offline.textContent = offlineText(ctx.offline.status(pages(ctx.view()))) + ' (pages in groups and tabs saved offline)';
    const pending = ctx.sync.outbox.length;
    let usage = '';
    try {
      const est = await navigator.storage.estimate();
      usage = `Stored data: ${formatSize(est.usage || 0)}. `;
    } catch {
      // Not available.
    }
    this.storage.textContent = `${usage}Pending changes: ${pending}.`;
  },

  async loadDevices(ctx) {
    let list;
    try {
      list = await ctx.client.request('GET', '/api/devices');
    } catch {
      this.devices.replaceChildren(h('p', { class: 'muted' }, 'Devices are shown when online.'));
      return;
    }
    const date = (ms) => new Date(ms).toLocaleDateString();
    this.devices.replaceChildren(h('ul', { class: 'list' }, list.map((d) => h('li', { class: 'row' },
      h('span', { class: 'text' },
        h('span', { class: 'title' }, d.name + (d.current ? ' (this device)' : '')),
        h('span', { class: 'sub' }, `${d.kind === 'extension' ? 'Browser extension' : 'Web app'} · last seen ${date(d.lastSeen)}`)),
      !d.current && h('button', { class: 'danger', onclick: async () => {
        if (!await confirm('Revoke device', `Log out “${d.name}”?`, 'Revoke')) return;
        await ctx.client.request('DELETE', `/api/devices/${d.id}`).catch((e) => toast(e.message, { kind: 'error' }));
        this.loadDevices(ctx);
      } }, 'Revoke')))));
  },
};

// Theme of this device (js/theme.js): System follows the device's light/dark setting.
function themeSelect() {
  const select = h('select', { onchange: () => window.capsaTheme.set(select.value) },
    h('option', { value: 'system' }, 'System'),
    h('option', { value: 'light' }, 'Light'),
    h('option', { value: 'dark' }, 'Dark'));
  select.value = window.capsaTheme.get();
  return h('label', {}, 'Theme ', select);
}

// What a swipe left on an RSS entry does on this device (views/rss.js).
function swipeSelect() {
  const select = h('select', { onchange: () => swipeLeft.set(select.value) },
    h('option', { value: 'tabs' }, 'Add to tabs'),
    h('option', { value: 'group' }, 'Save to group'));
  select.value = swipeLeft.get();
  return h('label', {}, 'Swipe left ', select);
}
