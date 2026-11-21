// Small DOM helpers. Text is always inserted as text nodes, never as HTML.

import { domain } from './shared/model.js';

// h('a', {href: '#', class: 'x', onclick: fn}, 'text', child, [children]) creates an element.
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else if (key in el && key !== 'list') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  el.append(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const dialog = () => document.getElementById('dialog');

// Opens the dialog with content built by build(close); resolves with the value passed to close (null = cancelled).
export function openDialog(build) {
  const d = dialog();
  return new Promise((resolve) => {
    let result = null;
    const close = (value) => {
      result = value;
      d.close();
    };
    d.replaceChildren(build(close));
    d.addEventListener('close', () => resolve(result), { once: true });
    d.showModal();
    d.querySelector('input')?.focus();
  });
}

// Asks for text; resolves with the trimmed value or null.
export function prompt(title, label, value = '', { inputmode = 'text', ok = 'OK' } = {}) {
  return openDialog((close) => {
    const input = h('input', { name: 'value', value, inputmode, required: true, autocomplete: 'off', 'aria-label': label });
    return h('form', { onsubmit: (e) => { e.preventDefault(); close(input.value.trim() || null); } },
      h('h2', {}, title),
      h('label', {}, label, input),
      h('div', { class: 'buttons' },
        h('button', { type: 'button', onclick: () => close(null) }, 'Cancel'),
        h('button', { class: 'primary' }, ok)));
  });
}

export function confirm(title, message, label = 'Delete') {
  return openDialog((close) => h('form', { onsubmit: (e) => { e.preventDefault(); close(true); } },
    h('h2', {}, title),
    h('p', {}, message),
    h('div', { class: 'buttons' },
      h('button', { type: 'button', onclick: () => close(null) }, 'Cancel'),
      h('button', { class: 'danger' }, label)))).then(Boolean);
}

// A list of choices; resolves with the chosen value or null.
export function choose(title, choices) {
  return openDialog((close) => h('form', { onsubmit: (e) => e.preventDefault() },
    h('h2', {}, title),
    h('div', { class: 'choices' }, choices.map((c) => h('button', { type: 'button', class: c.danger ? 'danger' : '', onclick: () => close(c.value) }, c.label))),
    h('div', { class: 'buttons' }, h('button', { type: 'button', onclick: () => close(null) }, 'Cancel'))));
}

// Short notification; detail = what it is about (e.g. a title), shortened to one line after a bullet;
// action = {label, run} adds a button (e.g. Undo).
export function toast(message, { kind = 'info', detail = '', action = null, ms = 5000 } = {}) {
  const text = detail ? h('span', { class: 'text' }, message, ' • ', h('span', { class: 'detail' }, detail)) : h('span', {}, message);
  const el = h('div', { class: 'toast ' + kind, role: 'status' }, text,
    action && h('button', { onclick: () => { el.remove(); action.run(); } }, action.label));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// The favicon of a page, or its first letter when there is none or it does not load.
export function favicon(rec) {
  const letter = () => h('span', { class: 'favicon', 'aria-hidden': 'true' }, (domain(rec.url || '')[0] || '?').toUpperCase());
  if (!rec.favicon) return letter();
  const img = h('img', { class: 'favicon', src: rec.favicon, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' });
  img.addEventListener('error', () => img.replaceWith(letter()), { once: true });
  return img;
}

const ICONS = {
  plus: 'M12 5v14M5 12h14',
  save: 'M6 3h12v18l-6-4-6 4z',
  close: 'M6 6l12 12M18 6 6 18',
  filter: 'M4 5h16l-6 7.5V19l-4-2v-4.5z',
};

// A stroked 24×24 icon (ICONS), decorative: the button around it carries the name.
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'icon');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', ICONS[name]);
  svg.append(path);
  return svg;
}

// Horizontal touch swipe of a row: past a third of its width it slides out and the action of that direction runs
// (actions = {left, right}: {label, kind: 'danger'|'accent', run}); the label shows in the uncovered space.
// When run resolves to false (e.g. a cancelled dialog), the row slides back.
export function swipeRow(row, actions) {
  let start = null;
  let suppressClick = 0; // the click that follows a swipe must not open the page
  const dir = (dx) => (dx < 0 ? 'left' : 'right');
  const reset = () => {
    row.style.transform = '';
    delete row.dataset.swipe;
  };
  row.addEventListener('click', (e) => {
    if (Date.now() < suppressClick) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, { capture: true });
  row.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    start = { x: e.clientX, y: e.clientY, dx: 0, active: false };
  });
  row.addEventListener('pointermove', (e) => {
    if (!start) return;
    const dx = e.clientX - start.x;
    if (!start.active && Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(e.clientY - start.y)) start.active = true;
    if (!start.active) return;
    const action = actions[dir(dx)];
    start.dx = action ? dx : 0;
    row.style.transform = `translateX(${start.dx}px)`;
    if (action) {
      row.dataset.swipe = dir(dx);
      row.dataset.swipeLabel = action.label;
      row.dataset.swipeKind = action.kind;
    }
  });
  const end = async () => {
    if (!start) return;
    const { dx, active } = start;
    start = null;
    if (active) suppressClick = Date.now() + 500;
    if (!active || Math.abs(dx) <= row.offsetWidth / 3) {
      reset();
      return;
    }
    row.style.transform = `translateX(${Math.sign(dx) * row.offsetWidth}px)`;
    if (await actions[dir(dx)].run() === false) reset();
  };
  row.addEventListener('pointerup', end);
  row.addEventListener('pointercancel', end);
}

// Opens a page in the browser (from the installed app: in Chrome).
export function openUrl(url) {
  window.open(url, '_blank', 'noopener');
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// A time: today's as hours and minutes, older as a date.
export function formatDate(ms) {
  const d = new Date(ms);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString();
}
