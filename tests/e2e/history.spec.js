import { expect, test } from '@playwright/test';
import { device, login, main, unique } from './helpers.js';

test.skip(!process.env.CAPSA_TEST_POSTGRES, 'CAPSA_TEST_POSTGRES is not set');

test('history: closed tabs and deleted pages are found and can be sent to tabs again', async ({ page }) => {
  const desk = await device();
  const t = unique('hist');
  const g = unique('hg');
  await desk.ops(
    { op: 'tab.put', id: t, url: `https://${t}.example/`, title: `Old tab ${t}` },
    { op: 'group.put', id: g, name: `Group ${g}` },
    { op: 'item.put', id: `${g}-i`, group: g, url: `https://${g}.example/`, title: `Old page ${g}` },
  );
  await desk.ops({ op: 'tab.close', id: t }, { op: 'item.delete', id: `${g}-i` });

  await login(page);
  await expect(page.locator('#nav')).toBeHidden(); // Tabs has a single page
  await page.getByRole('link', { name: 'History' }).click(); // the clock icon in the top bar
  await expect(page.locator('#history')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'Tabs' })).not.toHaveAttribute('aria-current', 'page');
  const search = page.getByLabel('Search history');
  const list = main(page).getByRole('list', { name: 'History' });
  await search.fill(t);
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText(`Old tab ${t}`);
  await expect(list).toContainText('Tab · closed');

  await search.fill(g);
  await expect(list.getByRole('listitem')).toHaveCount(2); // the group and its page
  await page.getByLabel('Kind').selectOption('item');
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect(list).toContainText('Page · deleted');

  await page.getByRole('button', { name: `Actions for Old page ${g}` }).click();
  await page.getByRole('button', { name: 'Send to tabs' }).click();
  await expect.poll(async () => (await desk.state()).tabs.some((x) => x.url === `https://${g}.example/` && !x.closed)).toBe(true);
});

