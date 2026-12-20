// New tab page: the speed dial (synchronized tiles: add, edit, delete, drag to reorder), the tabs not open in this
// browser per device (a click opens one in this tab), the groups with their pages (both deleted one by one), a link to the web app.

import { iconCandidates } from './lib/icons.js';
import { $, h, send, svgIcon } from './lib/page.js';
import { dialPos, domain, isSyncableUrl } from './shared/model.js';

let data = null;
let editing = null; // the tile in the dialog (null: a new one)
let dragged = null; // id of the tile being dragged
const thisTab = chrome.tabs.getCurrent();
const openGroups = new Set(JSON.parse(localStorage.getItem('openGroups') || '[]'));

// The icon Chrome has for a page (the favicon permission): mostly small; a default one when the page was never visited.
const chromeFavicon = (url, size) => chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=${size}`);

// An image shown at size px from the first of srcs that loads (empty ones are skipped).
function icon(srcs, size) {
  const list = srcs.filter(Boolean);
  let i = 0;
  const img = h('img', { src: list[0], alt: '', width: size, height: size });
  img.addEventListener('error', () => {
    if (++i < list.length) img.src = list[i];
  });
  return img;
}

// The large icons of the tiles' pages (iconCandidates), found once and kept for a week: {page url: {at, urls}}.
const ICONS_KEY = 'dialIcons';
const ICONS_TTL = 7 * 24 * 3600_000;
let pageIcons = null; // loaded at the first render
const looking = new Set();

// Finds the icons of the tiles' pages not known yet (the extension may fetch any page); re-renders when it found some.
async function findIcons() {
  const now = Date.now();
  const missing = data.dials.filter((d) => !d.icon && !looking.has(d.url) && !(pageIcons[d.url]?.at > now - ICONS_TTL));
  if (!missing.length) return;
  await Promise.all(missing.map(async ({ url }) => {
    looking.add(url);
    try {
      const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(10_000) });
      pageIcons[url] = { at: now, urls: iconCandidates(res.ok ? await res.text() : '', res.url || url) };
    } catch {
      // offline or unreachable: tried again on the next new tab
    }
  }));
  const live = new Set(data.dials.map((d) => d.url)); // forget pages no longer on the speed dial
  pageIcons = Object.fromEntries(Object.entries(pageIcons).filter(([url]) => live.has(url)));
  await chrome.storage.local.set({ [ICONS_KEY]: pageIcons });
  missing.forEach(({ url }) => looking.delete(url));
  if (!dragged) renderDials();
}

// The "open in new tabs" icon of Open all buttons.
const openAllIcon = () => svgIcon('M14 4h6v6M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5');

const plainClick = (e) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

async function render() {
  if (dragged) return; // re-rendered when the drag ends
  data = await send({ type: 'newTab' });
  $('setup').hidden = data.configured;
  $('content').hidden = !data.configured;
  $('app').hidden = !data.server;
  $('add-dial').hidden = !data.configured;
  if (data.server) $('app').href = data.server + '/';

  const st = $('status');
  if (!data.configured) {
    st.className = 'status';
    st.textContent = 'Not connected';
  } else if (data.paused) {
    st.className = 'status';
    st.textContent = 'Paused';
  } else {
    st.className = 'status ' + (data.status?.online ? 'online' : 'offline');
    st.textContent = data.status?.online ? 'Online' : 'Offline';
    st.title = data.status?.error || '';
  }
  if (!data.configured) return;
  if (!pageIcons) pageIcons = (await chrome.storage.local.get(ICONS_KEY))[ICONS_KEY] || {};
  renderDials();
  renderSections();
  renderGroups();
  findIcons();
}

// ---- speed dial

function renderDials() {
  // tiles per row (Options), else as many as fit
  $('dials').style.gridTemplateColumns = data.dialColumns > 0 ? `repeat(${data.dialColumns}, minmax(0, 1fr))` : '';
  $('dials').replaceChildren(...(data.dials.length ? data.dials.map(tile)
    : [h('p', { class: 'muted empty' }, 'Add pages to the speed dial with + at the top, or with “Add to speed dial” in the menu of a page or a link.')]));
}

function tile(d) {
  const name = d.title || domain(d.url);
  return h('div', {
    class: 'tile', draggable: true, 'data-id': d.id,
    ondragstart: (e) => {
      dragged = d.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/uri-list', d.url);
      e.currentTarget.classList.add('dragging');
    },
    ondragend: () => {
      dragged = null;
      render();
    },
    // the left half: before this tile, the right half: before the next one
    ...dropTarget((e) => (after(e) ? nextTile(d.id) : d.id), (e) => (after(e) ? 'drop-after' : 'drop-before'), d.id),
  },
  h('a', { href: d.url, title: d.url, draggable: false },
    h('span', { class: 'tile-icon' }, icon([d.icon, ...(pageIcons[d.url]?.urls || []), chromeFavicon(d.url, 64)], 48)),
    h('span', { class: 'tile-title' }, name)),
  h('button', { class: 'tile-edit', title: 'Edit or move', 'aria-label': `Edit ${name}`, onclick: () => openDialog(d) }, '✎'));
}

const after = (e) => e.clientX > e.currentTarget.getBoundingClientRect().left + e.currentTarget.offsetWidth / 2;
const nextTile = (id) => data.dials[data.dials.findIndex((d) => d.id === id) + 1]?.id ?? null;
const clearMarks = () => document.querySelectorAll('.drop-before, .drop-after').forEach((el) => el.classList.remove('drop-before', 'drop-after'));

// Drag and drop handlers of a tile another one can be dropped on: beforeOf(event) is the tile it goes before
// (null: last), markOf(event) the class marking where it lands; not on the dragged tile itself (self).
function dropTarget(beforeOf, markOf, self) {
  const mark = (e) => {
    clearMarks();
    const cls = markOf(e);
    if (cls) e.currentTarget.classList.add(cls);
  };
  return {
    ondragover: (e) => {
      if (!dragged || dragged === self) return;
      e.preventDefault();
      mark(e);
    },
    ondragleave: (e) => e.currentTarget.classList.remove('drop-before', 'drop-after'),
    ondrop: (e) => {
      e.preventDefault();
      clearMarks();
      const id = dragged;
      dragged = null;
      moveTile(id, beforeOf(e));
    },
  };
}

// Moves a tile before the tile beforeId (null: last).
async function moveTile(id, beforeId) {
  if (!id || beforeId === id || beforeId === nextTile(id)) return; // the same place
  const state = { dials: Object.fromEntries(data.dials.map((d) => [d.id, d])) };
  await send({ type: 'dialPut', dial: { id, pos: dialPos(state, id, beforeId) } });
  await render();
}

// Move left / Move right in the edit dialog (it stays open).
async function moveBy(step) {
  const i = data.dials.findIndex((d) => d.id === editing?.id);
  if (i < 0) return;
  if (step < 0 && i > 0) await moveTile(editing.id, data.dials[i - 1].id);
  if (step > 0 && i < data.dials.length - 1) await moveTile(editing.id, data.dials[i + 2]?.id ?? null);
  updateMoveButtons();
}

function updateMoveButtons() {
  const i = data.dials.findIndex((d) => d.id === editing?.id);
  $('dial-move').hidden = i < 0;
  $('dial-left').disabled = i <= 0;
  $('dial-right').disabled = i < 0 || i === data.dials.length - 1;
}

function openDialog(d) {
  editing = d;
  const form = $('dial-form').elements; // (form.title would be the form's own title)
  $('dial-title').textContent = d ? 'Edit speed dial' : 'Add to speed dial';
  form.url.value = d?.url || '';
  form.title.value = d?.title || '';
  form.icon.value = d?.icon || '';
  $('dial-delete').hidden = !d;
  $('dial-error').textContent = '';
  updateMoveButtons();
  $('dial-dialog').showModal();
}

// "example.com" means https://example.com.
const withScheme = (url) => (url && !/^[a-z][a-z0-9+.-]*:/i.test(url) ? 'https://' + url : url);

$('dial-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target.elements;
  const url = withScheme(form.url.value.trim());
  const iconUrl = withScheme(form.icon.value.trim());
  const error = $('dial-error');
  if (!isSyncableUrl(url)) {
    error.textContent = 'Enter the address of a web page (https://…).';
    return;
  }
  if (iconUrl && !isSyncableUrl(iconUrl) && !iconUrl.startsWith('data:image/')) {
    error.textContent = 'Enter the address of an image, or leave the icon empty.';
    return;
  }
  try {
    await send({ type: 'dialPut', dial: { id: editing?.id, url, title: form.title.value.trim(), icon: iconUrl } });
  } catch (err) {
    error.textContent = err.message;
    return;
  }
  $('dial-dialog').close();
  render();
});
$('dial-delete').addEventListener('click', async () => {
  await send({ type: 'dialDelete', id: editing.id });
  $('dial-dialog').close();
  render();
});
$('dial-cancel').addEventListener('click', () => $('dial-dialog').close());
$('dial-left').addEventListener('click', () => moveBy(-1));
$('dial-right').addEventListener('click', () => moveBy(1));

// ---- other tabs and groups

function pageLink(page, onclick) {
  return h('a', { class: 'page', href: page.url, title: page.url, onclick },
    icon([page.favicon, chromeFavicon(page.url, 32)], 16), h('span', { class: 'name' }, page.title || page.url));
}

// A row of a list: the page's link and a delete button (shown on hover) sending msg.
function pageRow(page, onclick, msg, title) {
  return h('li', {}, pageLink(page, onclick),
    h('button', {
      class: 'icon delete', title, 'aria-label': `Delete ${page.title || page.url}`,
      onclick: () => send(msg).then(render),
    }, svgIcon('M6 6l12 12M18 6L6 18')));
}

function renderSections() {
  $('sections').replaceChildren(...(data.sections.length ? data.sections.map((s) => h('div', { class: 'device' },
    h('h3', {}, h('span', { class: 'name' }, s.name, ` · ${s.tabs.length}`),
      h('button', {
        class: 'icon', title: 'Open all tabs of this device here', 'aria-label': `Open all tabs of ${s.name}`,
        onclick: () => send({ type: 'openTabs', ids: s.tabs.map((t) => t.id) }),
      }, openAllIcon())),
    h('ul', {}, s.tabs.map((t) => pageRow(t, (e) => openHere(e, t), { type: 'deleteTab', id: t.id }, 'Remove from the session')))))
    : [h('p', { class: 'muted' }, 'No tabs open elsewhere.')]));
}

// A tab not open here is opened in this tab (with a modifier the browser opens a new tab, which takes it over by its URL).
async function openHere(e, t) {
  if (!plainClick(e)) return;
  e.preventDefault();
  await send({ type: 'openHere', id: t.id, tabId: (await thisTab).id });
}

function renderGroups() {
  $('groups').replaceChildren(...(data.groups.length ? data.groups.map((g) => {
    const details = h('details', {
      class: 'group', open: openGroups.has(g.id),
      ontoggle: () => {
        if (details.open) openGroups.add(g.id);
        else openGroups.delete(g.id);
        localStorage.setItem('openGroups', JSON.stringify([...openGroups]));
      },
    },
    h('summary', {}, h('span', { class: 'name' }, g.name, h('span', { class: 'muted' }, ` · ${g.items.length}`)),
      g.items.length ? h('button', {
        class: 'icon', title: 'Open all pages in new tabs', 'aria-label': `Open all pages of ${g.name}`,
        onclick: (e) => {
          e.preventDefault(); // not a toggle
          send({ type: 'openGroup', id: g.id });
        },
      }, openAllIcon()) : null),
    h('ul', {}, g.items.map((it) => pageRow(it, undefined, { type: 'deleteItem', id: it.id }, 'Delete from the group'))));
    return details;
  }) : [h('p', { class: 'muted' }, 'No groups yet.')]));
}

$('add-dial').addEventListener('click', () => openDialog(null));
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'changed') render();
});

render();
