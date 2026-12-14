// Popup: status, the current tab (save offline, delete), tabs not open in this browser (open, delete), save tabs to
// a group, groups (open, captured pages), recently removed tabs, pause.

const $ = (id) => document.getElementById(id);
const send = async (msg) => {
  const res = await chrome.runtime.sendMessage(msg);
  if (res?.error) throw new Error(res.error);
  return res;
};

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el) el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

let summary = null;

async function render() {
  summary = await send({ type: 'summary' });
  const { configured, status, config } = summary;
  $('setup').hidden = configured;
  $('main').hidden = !configured || Boolean(summary.pendingSave);
  $('pending').hidden = !configured || !summary.pendingSave;

  const st = $('status');
  if (!configured) {
    st.className = 'status';
    st.textContent = 'Not connected';
  } else if (config.paused) {
    st.className = 'status';
    st.textContent = 'Paused';
  } else {
    st.className = 'status ' + (status?.online ? 'online' : 'offline');
    st.textContent = `${status?.online ? 'Online' : 'Offline'} · ${summary.tabs} tabs${status?.pending ? ` · ${status.pending} pending` : ''}`;
    st.title = status?.error || '';
  }
  if (!configured) return;

  if (summary.pendingSave) {
    $('pending-title').textContent = summary.pendingSave.title || summary.pendingSave.url;
    $('pending-name').focus();
    return;
  }

  // the active tab: saved offline only on request (pages in groups are, unless the group is online only)
  const cur = summary.current;
  $('offline-section').hidden = !cur;
  if (cur) {
    $('offline-state').textContent = cur.captured ? 'Saved offline' : cur.saved ? 'Saving offline…' : 'Not saved offline';
    $('save-offline').textContent = cur.captured ? 'Capture again' : 'Save offline';
    $('save-offline').hidden = cur.saved && !cur.captured;
  }

  const { missing } = summary;
  $('missing-section').hidden = !missing.length;
  $('missing-title').textContent = `Not open in this browser (${missing.length})`;
  $('missing').replaceChildren(...missing.map((t) => h('li', {},
    h('span', { class: 'name', title: t.url }, t.title || t.url),
    h('button', { title: 'Open in this browser', 'aria-label': `Open ${t.title || t.url}`, onclick: () => send({ type: 'openMissing', id: t.id }).then(render) }, 'Open'),
    h('button', { title: 'Remove from the session', 'aria-label': `Delete ${t.title || t.url}`, onclick: () => send({ type: 'deleteTab', id: t.id }).then(render) }, 'Delete'))));

  $('selected-label').textContent = `Selected (${summary.highlighted})`;
  const select = $('group');
  const previous = select.value;
  select.replaceChildren(
    ...summary.groups.map((g) => h('option', { value: g.id }, g.name)),
    h('option', { value: '' }, 'New group…'));
  select.value = summary.groups.some((g) => g.id === previous) ? previous : (summary.groups[0]?.id || '');
  $('new-group-row').hidden = select.value !== '';
  $('paused').checked = config.paused;

  $('groups').replaceChildren(...(summary.groups.length ? summary.groups.map((g) => h('li', {},
    h('span', { class: 'name', title: g.name }, g.name, h('span', { class: 'muted' }, ` · ${g.count}`,
      g.onlineOnly ? ' · online only' : '',
      g.kept ? ` · ${g.captured}/${g.kept} captured${g.failed ? `, ${g.failed} failed` : ''}` : '')),
    h('button', { title: 'Open the pages in this window', onclick: () => send({ type: 'openGroup', id: g.id }) }, 'Open'),
    h('button', { title: 'Open the pages in a new window', 'aria-label': `Open ${g.name} in a new window`, onclick: () => send({ type: 'openGroup', id: g.id, newWindow: true }) }, '⧉')))
    : [h('li', { class: 'muted' }, 'No groups yet.')]));

  $('closed-section').hidden = !summary.closed.length;
  $('closed').replaceChildren(...summary.closed.map((t) => h('li', {},
    h('span', { class: 'name', title: t.url }, t.title || t.url),
    h('button', { onclick: () => send({ type: 'restore', id: t.id }).then(render) }, 'Restore'))));
}

$('group').addEventListener('change', () => {
  $('new-group-row').hidden = $('group').value !== '';
});

$('save-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const result = $('save-result');
  result.className = 'error';
  result.textContent = '';
  const groupId = $('group').value;
  if (!groupId && !$('new-group').value.trim()) {
    result.textContent = 'Enter a name for the new group.';
    return;
  }
  try {
    const res = await send({
      type: 'saveTabs',
      scope: new FormData(e.target).get('scope'),
      groupId: groupId || null,
      newGroup: $('new-group').value,
      close: $('close').checked,
    });
    result.className = 'ok';
    result.textContent = res.saved === 1 ? 'Saved.' : `${res.saved} pages saved.`;
    $('new-group').value = '';
    render();
  } catch (err) {
    result.textContent = err.message;
  }
});

$('save-offline').addEventListener('click', async () => {
  try {
    await send({ type: 'saveTabOffline' });
  } catch (err) {
    $('offline-state').textContent = err.message;
    return;
  }
  render();
});

$('delete-current').addEventListener('click', () => send({ type: 'deleteCurrentTab' }).then(render));
$('open-missing').addEventListener('click', () => send({ type: 'openMissing' }).then(render));

$('pending-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await send({ type: 'saveUrl', ...summary.pendingSave, groupId: null, newGroup: $('pending-name').value.trim() });
  window.close();
});
$('pending-cancel').addEventListener('click', async () => {
  await send({ type: 'cancelPending' });
  render();
});

$('paused').addEventListener('change', (e) => send({ type: 'settings', settings: { paused: e.target.checked } }).then(render));
$('open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('web-app').addEventListener('click', () => chrome.tabs.create({ url: summary.config.server + '/' }));

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'changed') render();
});

render();
