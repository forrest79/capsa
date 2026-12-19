// Context menu "Save to group ▸ (groups…, New group…)" and "Add to speed dial" on pages and links.

import { groups } from '../shared/model.js';
import { faviconOf } from './mirror.js';

let signature = null;

export function updateMenus(engine) {
  const list = engine.sync ? groups(engine.sync.view()) : [];
  const next = JSON.stringify(list.map((g) => [g.id, g.name]));
  if (next === signature) return;
  signature = next;
  chrome.contextMenus.removeAll(() => {
    if (!engine.sync) return;
    const contexts = ['page', 'link'];
    chrome.contextMenus.create({ id: 'save', title: 'Save to group', contexts });
    for (const g of list) chrome.contextMenus.create({ id: 'group:' + g.id, parentId: 'save', title: g.name, contexts });
    if (list.length) chrome.contextMenus.create({ id: 'sep', parentId: 'save', type: 'separator', contexts });
    chrome.contextMenus.create({ id: 'new', parentId: 'save', title: 'New group…', contexts });
    chrome.contextMenus.create({ id: 'dial', title: 'Add to speed dial', contexts });
  });
}

export async function onMenuClicked(engine, info, tab) {
  if (!engine.sync) return;
  const isLink = Boolean(info.linkUrl);
  const page = {
    url: isLink ? info.linkUrl : info.pageUrl,
    title: isLink ? (info.selectionText || info.linkUrl) : (tab?.title || info.pageUrl),
    favicon: isLink ? '' : faviconOf(tab || {}),
    tabId: isLink || !tab ? null : tab.id,
  };
  if (info.menuItemId === 'dial') {
    await engine.addDial({ url: page.url, title: isLink ? (info.selectionText || '') : page.title });
    return;
  }
  if (info.menuItemId === 'new') {
    // The popup asks for the group name.
    await chrome.storage.session.set({ pendingSave: page });
    await chrome.action.openPopup().catch(() => {});
    return;
  }
  const groupId = String(info.menuItemId).replace(/^group:/, '');
  await engine.saveUrl({ ...page, groupId });
}
