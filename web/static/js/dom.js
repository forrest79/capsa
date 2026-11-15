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

// Short notification; action = {label, run} adds a button (e.g. Undo).
export function toast(message, { kind = 'info', action = null, ms = 5000 } = {}) {
  const el = h('div', { class: 'toast ' + kind, role: 'status' }, h('span', {}, message),
    action && h('button', { onclick: () => { el.remove(); action.run(); } }, action.label));
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

// The favicon of a page, or its first letter when there is none or it does not load.
export function favicon(rec) {
  const letter = () => h('span', { class: 'favicon', 'aria-hidden': 'true' }, (domain(rec.url)[0] || '?').toUpperCase());
  if (!rec.favicon) return letter();
  const img = h('img', { class: 'favicon', src: rec.favicon, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' });
  img.addEventListener('error', () => img.replaceWith(letter()), { once: true });
  return img;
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
