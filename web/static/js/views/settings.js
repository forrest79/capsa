// Settings: devices (revoke), theme, ignored sites (remove), RSS (the group entries are saved to, OPML import and export),
// data (export and import of everything as JSON), offline copies and storage on this device, logout.

import { confirm, formatSize, h, toast } from '../dom.js';
import { feedName, feeds, groups, ignoredSites, pages, rssGroup, uuid } from '../shared/model.js';
import { opmlDocument, opmlFeeds } from '../opml.js';
import { countsText, exportCounts, parseExport } from '../transfer.js';
import { offlineText } from './group.js';
import { refresh } from './rss.js';

export const settingsView = {
  mount(main, ctx) {
    this.devices = h('div', {}, h('p', { class: 'muted' }, 'Loading…'));
    this.offline = h('p', { class: 'muted' });
    this.storage = h('p', { class: 'muted' });
    this.ignored = h('div');
    this.rssGroup = h('select', { onchange: () => setRssGroup(ctx, this.rssGroup.value) });
    this.opmlExport = h('button', { onclick: () => exportOpml(ctx) }, 'Export OPML');
    main.append(
      h('div', { class: 'toolbar' }, h('h2', {}, 'Settings')),
      h('section', { class: 'card' }, h('h3', {}, 'Devices'), this.devices),
      h('section', { class: 'card' }, h('h3', {}, 'Appearance'), themeButtons()),
      h('section', { class: 'card' }, h('h3', {}, 'Ignored sites'), this.ignored),
      h('section', { class: 'card' }, h('h3', {}, 'RSS'),
        h('label', { class: 'field' }, 'Save entries to group', this.rssGroup), opmlButtons(ctx, this.opmlExport)),
      h('section', { class: 'card' }, h('h3', {}, 'Data'),
        h('p', { class: 'muted' }, 'All tabs, groups with their pages, feeds with their entries, ignored sites and the speed dial as one JSON file. Offline copies are not included: they are made again after an import.'),
        dataButtons(ctx)),
      h('section', { class: 'card' }, h('h3', {}, 'This device'), this.offline, this.storage,
        h('button', { onclick: async () => { if (await confirm('Log out', 'Log out and remove the data stored on this device?', 'Log out')) ctx.logout(); } }, 'Log out')),
      h('p', { class: 'muted' }, 'Version ', document.querySelector('meta[name="app-version"]')?.content || ''));
    this.loadDevices(ctx);
    this.update(ctx);
  },

  async update(ctx) {
    const sites = ignoredSites(ctx.view());
    this.ignored.replaceChildren(sites.length
      ? h('ul', { class: 'list', 'aria-label': 'Ignored sites' }, sites.map((ig) => h('li', { class: 'row' },
        h('span', { class: 'text' }, h('span', { class: 'title' }, ig.host)),
        h('button', { 'aria-label': `Synchronize ${ig.host} again`, onclick: () => ctx.enqueue({ op: 'site.unignore', id: ig.id }) }, 'Remove'))))
      : h('p', { class: 'muted' }, 'Tabs of an ignored site are not synchronized. Ignore a site from a tab’s ⋮ menu.'));
    const current = rssGroup(ctx.view());
    this.rssGroup.replaceChildren(h('option', { value: '' }, 'Choose when saving'),
      ...groups(ctx.view()).map((g) => h('option', { value: g.id }, g.name)));
    this.rssGroup.value = current?.id || '';
    this.opmlExport.hidden = !feeds(ctx.view()).length;
    // every page kept offline (in groups that keep them, saved offline on request) is downloaded for reading offline
    this.offline.textContent = offlineText(ctx.offline.status(pages(ctx.view()))) + ' (pages kept offline in groups and tabs saved offline)';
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

// Saves RSS entries to the group (none: the group is chosen at the next save).
function setRssGroup(ctx, id) {
  const current = rssGroup(ctx.view());
  if (id) ctx.enqueue({ op: 'group.put', id, rss: true });
  else if (current) ctx.enqueue({ op: 'group.put', id: current.id, rss: false });
}

// Imports the feeds of an OPML file from another reader; exports all feeds as one (the button is shown only with feeds).
function opmlButtons(ctx, exportButton) {
  const file = h('input', { type: 'file', accept: '.opml,.xml,text/xml,text/x-opml,application/xml', hidden: true, 'aria-label': 'OPML file',
    onchange: () => { if (file.files[0]) importOpml(ctx, file.files[0]); file.value = ''; } });
  return h('div', { class: 'toolbar' }, file, h('button', { onclick: () => file.click() }, 'Import OPML'), exportButton);
}

// Downloads the feeds as an OPML file for another reader.
function exportOpml(ctx) {
  const doc = opmlDocument(feeds(ctx.view()).map((f) => ({ url: f.url, name: feedName(f), site: f.site })));
  const url = URL.createObjectURL(new Blob([doc], { type: 'text/x-opml' }));
  h('a', { href: url, download: 'capsa-feeds.opml' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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

// Export of all data to a JSON file, and import of such a file (optionally replacing all current data).
function dataButtons(ctx) {
  const replace = h('input', { type: 'checkbox', name: 'replace' });
  const file = h('input', { type: 'file', accept: '.json,application/json', hidden: true, 'aria-label': 'Export file',
    onchange: () => { if (file.files[0]) importData(ctx, file.files[0], replace.checked); file.value = ''; } });
  return h('div', {},
    h('div', { class: 'toolbar' },
      h('button', { onclick: () => exportData(ctx) }, 'Export data'),
      file, h('button', { onclick: () => file.click() }, 'Import data')),
    h('label', { class: 'switch' }, replace, 'Delete all current data before importing'));
}

async function exportData(ctx) {
  let res;
  try {
    res = await ctx.client.request('GET', '/api/export', undefined, { raw: true });
  } catch (e) {
    toast(e.status === 0 ? 'Export needs a connection.' : e.message, { kind: 'error' });
    return;
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || 'capsa.json';
  const url = URL.createObjectURL(await res.blob());
  h('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importData(ctx, file, replace) {
  const data = parseExport(await file.text());
  if (!data) {
    toast('Not a Capsa export file.', { kind: 'error' });
    return;
  }
  const summary = countsText(exportCounts(data));
  const ok = replace
    ? await confirm('Replace all data', `Delete all current tabs, groups, feeds, ignored sites and speed dials, then import ${summary}? Desktop browsers close their tabs that are not in the file.`, 'Delete and import')
    : await confirm('Import data', `Import ${summary}? What is already here stays.`, 'Import');
  if (!ok) return;
  await ctx.sync.flush(); // pending changes go first, so they do not come after the import
  let result;
  try {
    result = await ctx.client.request('POST', `/api/import${replace ? '?replace=1' : ''}`, data);
  } catch (e) {
    toast(e.status === 0 ? 'Import needs a connection.' : e.message, { kind: 'error' });
    return;
  }
  ctx.sync.flush();
  const n = result.imported;
  toast(`Imported ${countsText(n)}` + (n.skipped ? ` (${n.skipped} skipped: already here or invalid)` : ''), { ms: 8000 });
}

// Theme of this device (js/theme.js): System follows the device's light/dark setting.
function themeButtons() {
  const buttons = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].map(([value, label]) =>
    h('button', { type: 'button', value, onclick: () => { window.capsaTheme.set(value); pressed(); } }, label));
  const pressed = () => {
    for (const b of buttons) b.setAttribute('aria-pressed', String(b.value === window.capsaTheme.get()));
  };
  pressed();
  return h('div', { class: 'segmented', role: 'group', 'aria-label': 'Theme' }, ...buttons);
}
