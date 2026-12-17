import { expect, test } from '@playwright/test';
import { controlled, device, login, main, pages, swipe, unique } from './helpers.js';

test('tabs from the desktop appear by device and live', async ({ page }) => {
  const name = unique('Desktop');
  const desk = await device(name);
  const [win, win2] = [unique('w'), unique('w')];
  const [a, a2] = [unique('a'), unique('a')];
  await desk.ops(
    { op: 'window.put', id: win },
    { op: 'window.put', id: win2 },
    { op: 'tab.put', id: a, url: `https://${a}.example/`, title: `Title ${a}`, win },
    { op: 'tab.put', id: a2, url: `https://${a2}.example/`, title: `Title ${a2}`, win: win2 },
  );
  await login(page);
  // both windows of the device in one section named by the device
  const section = main(page).getByRole('list', { name });
  await expect(section.getByRole('link', { name: new RegExp(`Title ${a2}`) })).toBeVisible();
  await expect(main(page).getByRole('list', { name })).toHaveCount(1);
  await expect(section.getByRole('link', { name: new RegExp(`Title ${a}`) })).toBeVisible();
  await expect(section.getByRole('link', { name: new RegExp(`Title ${a}`) })).toHaveAttribute('href', `https://${a}.example/`);

  // a change on the desktop arrives without reload (WebSocket)
  const b = unique('b');
  await desk.ops({ op: 'tab.put', id: b, url: `https://${b}.example/`, title: `Title ${b}`, win });
  await expect(section.getByRole('link', { name: new RegExp(`Title ${b}`) })).toBeVisible();
  await desk.ops({ op: 'tab.close', id: b });
  await expect(section.getByRole('link', { name: new RegExp(`Title ${b}`) })).toHaveCount(0);
});

test('swipe a tab either way to close it', async ({ page }) => {
  const desk = await device();
  const [a, b] = [unique('a'), unique('b')];
  await desk.ops({ op: 'tab.put', id: a, url: `https://${a}.example/`, title: `Swipe ${a}` },
    { op: 'tab.put', id: b, url: `https://${b}.example/`, title: `Swipe ${b}` });
  await login(page);
  const row = (id) => main(page).locator(`li[data-id="${id}"]`);
  // a swipe on a row that is just being rendered again does nothing: swipe until the row is gone
  const swipeAway = (id, fraction) => expect(async () => {
    await swipe(row(id), fraction);
    await expect(row(id)).toHaveCount(0, { timeout: 500 });
  }).toPass();
  await swipeAway(a, 0.6);
  await swipeAway(b, -0.6);
  await expect.poll(async () => (await desk.state()).tabs.filter((t) => (t.id === a || t.id === b) && t.closed).length).toBe(2);
});

test('close a tab, undo, recently removed, restore', async ({ page }) => {
  const desk = await device();
  const a = unique('a');
  await desk.ops({ op: 'tab.put', id: a, url: `https://${a}.example/`, title: `Close ${a}` });
  await login(page);
  await page.getByRole('button', { name: `Close Close ${a}` }).click();
  await expect(main(page).getByRole('list', { name: 'From phone' }).getByText(`Close ${a}`)).toHaveCount(0);
  await expect.poll(async () => (await desk.tab(a)).closed).toBeGreaterThan(0);

  await page.locator('.toast', { hasText: `Tab closed • Close ${a}` }).getByRole('button', { name: 'Undo' }).click();
  await expect(main(page).getByRole('list', { name: 'From phone' }).getByText(`Close ${a}`)).toBeVisible();
  await expect.poll(async () => (await desk.tab(a)).closed).toBe(0);

  await desk.ops({ op: 'tab.close', id: a });
  await page.getByText(/Recently removed/).click();
  const row = main(page).locator('details li', { hasText: `Close ${a}` });
  await row.getByRole('button', { name: 'Restore' }).click();
  await expect.poll(async () => (await desk.tab(a)).closed).toBe(0);
});

test('ignore a site from the tab menu: its tabs leave, undo, remove it in Settings', async ({ page }) => {
  const desk = await device();
  const site = unique('mail');
  const [a, b, other] = [unique('a'), unique('b'), unique('other')];
  await desk.ops(
    { op: 'tab.put', id: a, url: `https://${site}.example/inbox`, title: `Mail ${a}` },
    { op: 'tab.put', id: b, url: `https://${site}.example/sent`, title: `Mail ${b}` },
    { op: 'tab.put', id: other, url: `https://${other}.example/`, title: `Other ${other}` },
  );
  await login(page);
  const list = main(page).getByRole('list', { name: 'From phone' });
  await page.getByRole('button', { name: `More actions for Mail ${a}` }).click();
  await page.getByRole('button', { name: 'Ignore this site' }).click();
  // every tab of the site leaves, other sites stay
  await expect(list.getByText(`Mail ${a}`)).toHaveCount(0);
  await expect(list.getByText(`Mail ${b}`)).toHaveCount(0);
  await expect(list.getByText(`Other ${other}`)).toBeVisible();

  // undo brings the tabs back (right away: the toast is gone after 5 s)
  await page.locator('.toast', { hasText: `${site}.example is ignored` }).getByRole('button', { name: 'Undo' }).click();
  await expect(list.getByText(`Mail ${a}`)).toBeVisible();
  await expect(list.getByText(`Mail ${b}`)).toBeVisible();
  await expect.poll(async () => (await desk.state()).ignored.filter((ig) => ig.host === `${site}.example` && !ig.deleted).length).toBe(0);

  // ignored again: stored on the server, its tabs removed
  await page.getByRole('button', { name: `More actions for Mail ${a}` }).click();
  await page.getByRole('button', { name: 'Ignore this site' }).click();
  await expect(list.getByText(`Mail ${a}`)).toHaveCount(0);
  await expect.poll(async () => (await desk.state()).ignored.filter((ig) => ig.host === `${site}.example` && !ig.deleted).length).toBe(1);
  await expect.poll(async () => (await desk.tab(b)).closed).toBeGreaterThan(0);
  // no new tab of the site; removed ones cannot be restored
  expect((await desk.ops({ op: 'tab.put', id: unique('n'), url: `https://${site}.example/new` })).skipped).toBe(1);
  await page.getByText(/Recently removed/).click();
  const removed = main(page).locator('details li', { hasText: `Mail ${a}` });
  await expect(removed).toContainText('ignored site');
  await expect(removed.getByRole('button', { name: 'Restore' })).toHaveCount(0);

  // removed in Settings: the site's tabs are synchronized again
  await page.locator('#settings').click();
  const ignored = main(page).getByRole('list', { name: 'Ignored sites' });
  await expect(ignored.getByText(`${site}.example`)).toBeVisible();
  await page.getByRole('button', { name: `Synchronize ${site}.example again` }).click();
  await expect(ignored.getByText(`${site}.example`)).toHaveCount(0);
  await expect.poll(async () => (await desk.state()).ignored.filter((ig) => ig.host === `${site}.example` && !ig.deleted).length).toBe(0);
  expect((await desk.ops({ op: 'tab.put', id: unique('n'), url: `https://${site}.example/new` })).skipped).toBe(0);
});

test('filter, add a URL', async ({ page }) => {
  const desk = await device();
  const a = unique('filter');
  await desk.ops({ op: 'tab.put', id: a, url: `https://${a}.example/`, title: `Needle ${a}` });
  await login(page);
  await page.getByRole('searchbox', { name: 'Filter tabs' }).fill(a);
  await expect(main(page).getByRole('link')).toHaveCount(1);
  await page.getByRole('searchbox', { name: 'Filter tabs' }).fill('');

  const host = unique('added');
  await page.getByRole('button', { name: 'Add a page' }).click();
  await page.getByLabel('URL').fill(`${host}.example/page`);
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(main(page).getByRole('link', { name: new RegExp(host) })).toBeVisible();
  await expect.poll(async () => (await desk.state()).tabs.find((t) => t.url === `https://${host}.example/page`)?.win).toBe('');
});

test('select tabs, save them to a new group and close them', async ({ page }) => {
  const desk = await device();
  const ids = [unique('s1'), unique('s2')];
  await desk.ops(...ids.map((id) => ({ op: 'tab.put', id, url: `https://${id}.example/`, title: `Sel ${id}` })));
  await login(page);
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  for (const id of ids) await page.getByRole('checkbox', { name: `Select Sel ${id}` }).check();
  await expect(page.getByText('2 selected')).toBeVisible();
  await page.getByRole('button', { name: 'Save to group' }).click();
  const group = unique('Group');
  await page.getByLabel('New group name').fill(group);
  await page.getByLabel('Close the tabs').check();
  await page.getByRole('button', { name: 'Create' }).click();

  await expect.poll(async () => {
    const st = await desk.state();
    const g = st.groups.find((x) => x.name === group);
    return g && st.items.filter((i) => i.group === g.id).map((i) => i.title).sort();
  }).toEqual(ids.map((id) => `Sel ${id}`).sort());
  for (const id of ids) await expect.poll(async () => (await desk.tab(id)).closed).toBeGreaterThan(0);

  await page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'Bookmarks' }).click();
  await main(page).getByRole('link', { name: new RegExp(group) }).click();
  await expect(main(page).getByRole('list', { name: group }).getByRole('listitem')).toHaveCount(2);
});

test('a tab saved offline: the server saves a copy, readable offline; closing removes it from the device', async ({ page, context }) => {
  const web = await pages();
  const desk = await device();
  const a = unique('ta');
  await desk.ops({ op: 'tab.put', id: a, url: web.page(a), title: `Copied ${a}` });
  await login(page);
  await controlled(page);
  // tabs are not saved until asked for
  await page.waitForTimeout(1000);
  expect((await desk.tab(a)).snapshot).toBe(null);
  await page.getByRole('button', { name: `More actions for Copied ${a}` }).click();
  await page.getByRole('button', { name: 'Save offline' }).click();
  await expect(page.getByText('The page will be saved offline.')).toBeVisible();
  await expect.poll(async () => (await desk.tab(a)).snapshot?.source, { timeout: 15_000 }).toBe('server');
  const read = main(page).getByRole('link', { name: `Read Copied ${a} offline` });
  await expect(read).toBeVisible();
  const cached = () => page.evaluate(async () => (await (await caches.open('capsa-snapshots')).keys()).map((r) => new URL(r.url).pathname));
  await expect.poll(cached).toContain(`/api/snapshots/${a}`);
  await page.goto('/#/settings');
  await expect(main(page).getByText(/Offline: \d+ of \d+ on this device/)).toBeVisible();
  await page.goto('/#/tabs');

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#status')).toHaveText(/Offline/);
  await read.click();
  await expect(page.frameLocator('.reader iframe').getByRole('heading', { name: `Content of ${a}` })).toBeVisible();
  await page.getByRole('button', { name: 'Back' }).click();
  await context.setOffline(false);

  // capture again from the menu: a new server copy
  const captured = (await desk.tab(a)).snapshot.captured;
  await page.getByRole('button', { name: `More actions for Copied ${a}` }).click();
  await page.getByRole('button', { name: 'Capture again' }).click();
  await expect.poll(async () => (await desk.tab(a)).snapshot.captured).toBeGreaterThan(captured);

  await desk.ops({ op: 'tab.close', id: a });
  await expect.poll(cached).not.toContain(`/api/snapshots/${a}`);
  await web.close();
});
