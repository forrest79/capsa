// New tab page: the speed dial (synchronized tiles: add, edit, delete, drag to reorder), the tabs not open in this
// browser per device (a click opens one in this tab), the groups with their pages, a link to the web app.

import { $, h, send } from './lib/page.js';
import { dialPos, domain, isSyncableUrl } from './shared/model.js';

let data = null;
let editing = null; // the tile in the dialog (null: a new one)
let dragged = null; // id of the tile being dragged
const thisTab = chrome.tabs.getCurrent();
const openGroups = new Set(JSON.parse(localStorage.getItem('openGroups') || '[]'));

// The icon Chrome has for a page (the favicon permission): a default one when the page was never visited.
const chromeFavicon = (url, size) => chrome.runtime.getURL(`/_favicon/?pageUrl=${encodeURIComponent(url)}&size=${size}`);

// An icon from src, else (empty or failing) Chrome's icon of the page.
function icon(src, url, size) {
  const fallback = chromeFavicon(url, size);
  const img = h('img', { src: src || fallback, alt: '', width: size, height: size });
  img.addEventListener('error', () => {
    if (img.src !== fallback) img.src = fallback;
  });
  return img;
}

const plainClick = (e) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

async function render() {
  if (dragged) return; // re-rendered when the drag ends
  data = await send({ type: 'newTab' });
  $('setup').hidden = data.configured;
  $('content').hidden = !data.configured;
  $('app').hidden = !data.server;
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
  renderDials();
  renderSections();
  renderGroups();
}

// ---- speed dial

function renderDials() {
  $('dials').replaceChildren(...data.dials.map(tile),
    h('button', { class: 'tile add', title: 'Add a page to the speed dial', onclick: () => openDialog(null) },
      h('span', { class: 'tile-icon' }, '+'), h('span', { class: 'tile-title' }, 'Add')));
}

function tile(d) {
  const name = d.title || domain(d.url);
  return h('div', {
    class: 'tile', draggable: true, 'data-id': d.id,
    ondragstart: (e) => {
      dragged = d.id;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/uri-list', d.url);
    },
    ondragend: () => {
      dragged = null;
      render();
    },
    ondragover: (e) => {
      if (dragged && dragged !== d.id) e.preventDefault();
    },
    ondrop: (e) => {
      e.preventDefault();
      drop(d.id, e.clientX > e.currentTarget.getBoundingClientRect().left + e.currentTarget.offsetWidth / 2);
    },
  },
  h('a', { href: d.url, title: d.url, draggable: false },
    h('span', { class: 'tile-icon' }, icon(d.icon, d.url, 64)),
    h('span', { class: 'tile-title' }, name)),
  h('button', { class: 'tile-edit', title: 'Edit', 'aria-label': `Edit ${name}`, onclick: () => openDialog(d) }, '✎'));
}

// Moves the dragged tile before the tile target (after it when after is set).
async function drop(target, after) {
  const id = dragged;
  dragged = null;
  const others = data.dials.map((d) => d.id).filter((x) => x !== id);
  const at = others.indexOf(target) + (after ? 1 : 0);
  if (!id || at === data.dials.findIndex((d) => d.id === id)) return; // the same place
  const state = { dials: Object.fromEntries(data.dials.map((d) => [d.id, d])) };
  await send({ type: 'dialPut', dial: { id, pos: dialPos(state, id, others[at] ?? null) } });
  render();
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

// ---- other tabs and groups

function pageLink(page, onclick) {
  return h('a', { class: 'page', href: page.url, title: page.url, onclick },
    icon(page.favicon, page.url, 16), h('span', { class: 'name' }, page.title || page.url));
}

function renderSections() {
  $('sections').replaceChildren(...(data.sections.length ? data.sections.map((s) => h('div', { class: 'device' },
    h('h3', {}, s.name, h('span', { class: 'muted' }, ` · ${s.tabs.length}`)),
    h('ul', {}, s.tabs.map((t) => h('li', {}, pageLink(t, (e) => openHere(e, t)))))))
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
    h('summary', {}, h('span', { class: 'name' }, g.name), h('span', { class: 'muted' }, String(g.items.length)),
      g.items.length ? h('button', {
        class: 'link', title: 'Open all pages in new tabs', 'aria-label': `Open all pages of ${g.name}`,
        onclick: (e) => {
          e.preventDefault(); // not a toggle
          send({ type: 'openGroup', id: g.id });
        },
      }, 'Open all') : null),
    h('ul', {}, g.items.map((it) => h('li', {}, pageLink(it)))));
    return details;
  }) : [h('p', { class: 'muted' }, 'No groups yet.')]));
}

$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'changed') render();
});

render();
