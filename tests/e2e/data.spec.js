import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { device, login, main, unique } from './helpers.js';

const exportFile = (data) => ({ name: 'capsa.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ format: 'capsa', version: 1, ...data })) });

test('import data into the current data, after confirming', async ({ page }) => {
  const desk = await device();
  const g = unique('ig');
  const it = unique('ii');
  const t = unique('it');
  const file = exportFile({
    tabs: [{ id: t, url: `https://${t}.example/`, title: `Tab ${t}` }],
    groups: [{ id: g, name: `Imported ${g}` }],
    items: [{ id: it, group: g, url: `https://${it}.example/`, title: `Page ${it}` }],
  });
  await login(page, '#/settings');

  await page.getByLabel('Export file').setInputFiles(file);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Import 1 tab, 1 group with 1 page, 0 feeds with 0 entries, 0 ignored sites, 0 speed dials?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  expect((await desk.state()).groups.some((x) => x.id === g)).toBe(false);

  await page.getByLabel('Export file').setInputFiles(file);
  await dialog.getByRole('button', { name: 'Import' }).click();
  await expect(page.locator('.toast', { hasText: 'Imported 1 tab, 1 group with 1 page' })).toBeVisible();
  const st = await desk.state();
  expect(st.items.find((x) => x.id === it)?.group).toBe(g);
  expect(st.tabs.find((x) => x.id === t)?.closed).toBe(0);
  await page.goto(`/#/group/${g}`);
  await expect(main(page).getByRole('link', { name: `Page ${it}` })).toBeVisible();

  await page.goto('/#/settings');
  await page.getByLabel('Export file').setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"other"}') });
  await expect(page.getByText('Not a Capsa export file.')).toBeVisible();
});

test('export all data and import it back, deleting what was added since', async ({ page }) => {
  const desk = await device();
  const g = unique('eg');
  await desk.ops({ op: 'group.put', id: g, name: `Exported ${g}` });
  await login(page, '#/settings');

  const download = page.waitForEvent('download');
  await main(page).getByRole('button', { name: 'Export data' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^capsa-\d{4}-\d{2}-\d{2}\.json$/);
  const data = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(data.format).toBe('capsa');
  expect(data.groups.some((x) => x.id === g)).toBe(true);

  const later = unique('later');
  await desk.ops({ op: 'group.put', id: later, name: `Later ${later}` });
  await page.getByLabel('Delete all current data before importing').check();
  await page.getByLabel('Export file').setInputFiles(await file.path());
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Delete all current tabs, groups, feeds, ignored sites and speed dials, then import');
  await dialog.getByRole('button', { name: 'Delete and import' }).click();
  await expect(page.locator('.toast', { hasText: /^Imported / })).toBeVisible();
  const st = await desk.state();
  expect(st.groups.find((x) => x.id === later).deleted).toBeGreaterThan(0);
  expect(st.groups.find((x) => x.id === g).deleted).toBe(0);
});
