import { expect, test } from '@playwright/test';
import { device, login, main, unique } from './helpers.js';

test('installable: manifest with share target and icons', async ({ page, request }) => {
  await page.goto('/');
  const manifest = await (await request.get('/manifest.webmanifest')).json();
  expect(manifest.name).toBe('Test Bookmarks');
  expect(manifest.display).toBe('standalone');
  expect(manifest.share_target.action).toBe('/share');
  for (const icon of manifest.icons) expect((await request.get(icon.src)).ok(), icon.src).toBe(true);
});

test('wrong password', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Username').fill('test');
  await page.getByLabel('Password').fill('wrong');
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page.getByRole('alert')).toHaveText('invalid username or password');
});

test('share target: add to tabs, or save to a group', async ({ page }) => {
  const desk = await device();
  await login(page);
  const a = unique('shared');
  await page.goto(`/share?title=${encodeURIComponent('Shared page')}&text=${encodeURIComponent(`Look https://${a}.example/x`)}`);
  await expect(main(page).getByText(`https://${a}.example/x`)).toBeVisible();
  await page.getByRole('button', { name: 'Add to tabs' }).click();
  await expect(page).toHaveURL(/\/#\/tabs$/);
  await expect(main(page).getByRole('link', { name: /Shared page/ })).toBeVisible();
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${a}.example/x`)).toBe(true);

  const gname = unique('ShareGroup');
  await desk.ops({ op: 'group.put', id: unique('sg'), name: gname });
  const b = unique('shared2');
  await page.goto(`/share?url=${encodeURIComponent(`https://${b}.example/`)}`);
  await page.getByRole('button', { name: 'Save to group…' }).click();
  await page.getByRole('button', { name: gname }).click();
  await expect.poll(async () => (await desk.state()).items.some((i) => i.url === `https://${b}.example/`)).toBe(true);

  await page.goto('/share?text=nothing');
  await expect(main(page).getByText('Nothing to add')).toBeVisible();
});

test('settings: devices, revoke, logout', async ({ page }) => {
  const other = await device(unique('Other desktop'));
  await login(page, '#/settings');
  await expect(main(page).getByText('Test phone (this device)').first()).toBeVisible();
  const row = main(page).getByRole('listitem').filter({ hasText: other.info.name });
  await row.getByRole('button', { name: 'Revoke' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toHaveCount(0);
  expect((await other.api.get('/api/status')).status()).toBe(401);

  await page.getByRole('button', { name: 'Log out' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Log out' }).click();
  await expect(page.getByLabel('Username')).toBeVisible();
});
