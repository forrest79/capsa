import { expect, test } from '@playwright/test';
import { controlled, device, login, main, mhtml, pages, unique } from './helpers.js';

test('create, rename, open as tabs, remove an item, delete a group', async ({ page }) => {
  const desk = await device();
  await login(page, '#/groups');
  const name = unique('G');
  await page.getByRole('button', { name: 'New group' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(main(page).getByRole('heading', { name })).toBeVisible();
  await expect.poll(async () => (await desk.state()).groups.find((x) => x.name === name)?.id).toBeTruthy();
  const st = await desk.state();
  const gid = st.groups.find((x) => x.name === name).id;
  const i1 = unique('i1');
  await desk.ops({ op: 'item.put', id: i1, group: gid, url: `https://${i1}.example/`, title: `Item ${i1}` });
  await expect(main(page).getByRole('link', { name: `Item ${i1}` })).toBeVisible();

  await page.getByRole('button', { name: 'Group actions' }).click();
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('dialog').getByLabel('Name', { exact: true }).fill(name + ' renamed');
  await page.getByRole('button', { name: 'Rename' }).click();
  await expect(main(page).getByRole('heading', { name: name + ' renamed' })).toBeVisible();

  await page.getByRole('button', { name: 'Group actions' }).click();
  await page.getByRole('button', { name: 'Open all as tabs' }).click();
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === `https://${i1}.example/` && !t.closed && t.win === '')).toBe(true);

  await page.getByRole('button', { name: `Actions for Item ${i1}` }).click();
  await page.getByRole('button', { name: 'Remove from group' }).click();
  await expect(main(page).getByText('No pages in this group.')).toBeVisible();
  await expect(main(page)).not.toContainText('false');
  await expect(main(page).getByText('0 pages')).toHaveCount(0);
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(main(page).getByRole('link', { name: `Item ${i1}` })).toBeVisible();

  await page.getByRole('button', { name: 'Group actions' }).click();
  await page.getByRole('button', { name: 'Delete group' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/#\/groups$/);
  await expect.poll(async () => (await desk.state()).groups.find((x) => x.id === gid).deleted).toBeGreaterThan(0);
});

test('move a page to another group (existing or new), with undo', async ({ page }) => {
  const desk = await device();
  const a = unique('ga');
  const b = unique('gb');
  const it = unique('mi');
  await desk.ops(
    { op: 'group.put', id: a, name: `From ${a}` },
    { op: 'group.put', id: b, name: `To ${b}` },
    { op: 'item.put', id: it, group: a, url: `https://${it}.example/`, title: `Page ${it}` },
  );
  await desk.api.put(`/api/snapshots/${it}`, { data: mhtml('<p>kept</p>') });
  await login(page, `#/group/${a}`);
  await expect(main(page).locator(`li[data-id="${it}"]`)).toBeVisible();

  await page.getByRole('button', { name: `Actions for Page ${it}` }).click();
  await page.getByRole('button', { name: 'Move to group' }).click();
  // the group the page is in is not offered
  await expect(page.getByRole('dialog').getByRole('button', { name: `From ${a}` })).toHaveCount(0);
  await page.getByRole('dialog').getByRole('button', { name: `To ${b}` }).click();
  await expect(main(page).getByText('No pages in this group.')).toBeVisible();
  await expect(page.getByText(`Moved to To ${b}`)).toBeVisible();
  await expect.poll(async () => (await desk.state()).items.find((x) => x.id === it)?.group).toBe(b);
  expect((await desk.state()).items.find((x) => x.id === it).snapshot).toBeTruthy();

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(main(page).locator(`li[data-id="${it}"]`)).toBeVisible();
  await expect.poll(async () => (await desk.state()).items.find((x) => x.id === it)?.group).toBe(a);

  // into a new group
  const fresh = unique('New');
  await page.getByRole('button', { name: `Actions for Page ${it}` }).click();
  await page.getByRole('button', { name: 'Move to group' }).click();
  await page.getByRole('dialog').getByLabel('New group name').fill(fresh);
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(main(page).getByText('No pages in this group.')).toBeVisible();
  await expect.poll(async () => {
    const st = await desk.state();
    return st.groups.find((g) => g.id === st.items.find((x) => x.id === it)?.group)?.name;
  }).toBe(fresh);
});

test('pages in groups: snapshots are downloaded and readable offline', async ({ page, context }) => {
  const desk = await device();
  const gid = unique('og');
  const item = unique('oi');
  const other = unique('ow');
  await desk.ops(
    { op: 'group.put', id: gid, name: `Offline ${gid}` },
    { op: 'item.put', id: item, group: gid, url: `https://${item}.example/`, title: `Article ${item}` },
    { op: 'item.put', id: other, group: gid, url: `https://${other}.example/`, title: `Waiting ${other}` },
  );
  const res = await desk.api.put(`/api/snapshots/${item}`, { data: mhtml(`<h1>Saved text ${item}</h1><script>document.title='x'</script>`) });
  expect(res.ok()).toBe(true);

  await login(page, `#/group/${gid}`);
  await controlled(page);
  await expect(main(page).getByText('Offline: 1 of 2 on this device · 1 waiting for capture')).toBeVisible();
  // the extension would capture it; here the desktop uploads it
  await desk.api.put(`/api/snapshots/${other}`, { data: mhtml('<p>second</p>') });
  await expect(main(page).getByText('Offline: 2 of 2 on this device')).toBeVisible();
  await page.goto('/#/groups');
  await expect(main(page).getByRole('link', { name: new RegExp(`Offline ${gid}`) })).toContainText('✓ Offline');
  await page.goto(`/#/group/${gid}`);

  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#status')).toHaveText(/Offline/);
  await page.getByRole('link', { name: `Read Article ${item} offline` }).click();
  const frame = page.frameLocator('.reader iframe');
  await expect(frame.getByRole('heading', { name: `Saved text ${item}` })).toBeVisible();
  // the app behind the reader is inert, the focus is in the reader
  await expect(page.locator('#main')).toHaveJSProperty('inert', true);
  await expect(page.getByRole('button', { name: 'Back' })).toBeFocused();
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(main(page).getByRole('heading', { name: `Offline ${gid}` })).toBeVisible();
  await expect(page.locator('#main')).toHaveJSProperty('inert', false);

  // a removed page is removed from the device
  await context.setOffline(false);
  const cached = () => page.evaluate(async () => (await (await caches.open('capsa-snapshots')).keys()).map((r) => new URL(r.url).pathname));
  await expect.poll(cached).toContain(`/api/snapshots/${other}`);
  await desk.ops({ op: 'item.delete', id: other });
  await expect.poll(cached).not.toContain(`/api/snapshots/${other}`);
  expect(await cached()).toContain(`/api/snapshots/${item}`);
});

test('changes made offline are sent when back online', async ({ page, context }) => {
  const desk = await device();
  const a = unique('off');
  await desk.ops({ op: 'tab.put', id: a, url: `https://${a}.example/`, title: `Offline ${a}` });
  await login(page);
  await controlled(page);
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator('#status')).toHaveText(/Offline/);
  await page.getByRole('button', { name: `Close Offline ${a}` }).click();
  await expect(page.locator('#status')).toHaveText(/1 pending/);
  expect((await desk.tab(a)).closed).toBe(0);
  await context.setOffline(false);
  await expect.poll(async () => (await desk.tab(a)).closed).toBeGreaterThan(0);
  await expect(page.locator('#status')).toHaveText('Online');
});

test('the server saves a copy of every page in a group without the extension', async ({ page }) => {
  const web = await pages();
  const desk = await device();
  const gid = unique('sg');
  const item = unique('si');
  await desk.ops(
    { op: 'group.put', id: gid, name: `Server ${gid}` },
    { op: 'item.put', id: item, group: gid, url: web.page(item), title: `Server page ${item}` },
  );
  await login(page, `#/group/${gid}`);
  await expect(main(page).getByText("Offline: 1 of 1 on this device · 1 as the server's copy")).toBeVisible();
  await expect(main(page).locator(`li[data-id="${item}"]`)).toContainText("server copy");
  await page.getByRole('link', { name: `Read Server page ${item} offline` }).click();
  const heading = page.frameLocator('.reader iframe').getByRole('heading', { name: `Content of ${item}` });
  await expect(heading).toBeVisible();
  await expect(heading).toHaveCSS('color', 'rgb(200, 0, 0)'); // the stylesheet is inlined, the script removed
  const snapshot = (await desk.state()).items.find((i) => i.id === item).snapshot;
  expect(snapshot.source).toBe('server');

  // capture again: a new server copy
  await page.getByRole('button', { name: 'Back' }).click();
  await page.getByRole('button', { name: `Actions for Server page ${item}` }).click();
  await page.getByRole('button', { name: 'Capture again' }).click();
  await expect(page.getByText('The page will be captured again.')).toBeVisible();
  await expect.poll(async () => (await desk.state()).items.find((i) => i.id === item).snapshot.captured).toBeGreaterThan(snapshot.captured);
  await web.close();
});

test('an online-only group keeps a page offline only when it is saved offline', async ({ page }) => {
  const web = await pages();
  const desk = await device();
  const gid = unique('og');
  const a = unique('oa');
  const b = unique('ob');
  await login(page, '#/groups');
  await desk.ops(
    { op: 'group.put', id: gid, name: `Online ${gid}` },
    { op: 'item.put', id: a, group: gid, url: web.page(a), title: `Page ${a}` },
    { op: 'item.put', id: b, group: gid, url: web.page(b), title: `Page ${b}` },
  );
  await page.goto(`/#/group/${gid}`);
  await expect(main(page).getByText(/Offline: 2 of 2 on this device/)).toBeVisible();

  // turning it off: no page is kept offline, the group list says so
  await page.getByRole('button', { name: 'Group actions' }).click();
  await page.getByRole('button', { name: 'Online only (do not keep pages offline)' }).click();
  await expect(main(page).getByText('Online only: pages are kept offline only when saved offline')).toBeVisible();
  await expect.poll(async () => (await desk.state()).groups.find((g) => g.id === gid).onlineOnly).toBe(true);
  const cached = () => page.evaluate(async (ids) => (await (await caches.open('capsa-snapshots')).keys())
    .map((r) => new URL(r.url).pathname.split('/').pop()).filter((id) => ids.includes(id)), [a, b]);
  await expect.poll(cached).toEqual([]);
  await page.goto('/#/groups');
  await expect(main(page).getByRole('link', { name: new RegExp(`Online ${gid}`) })).toContainText('Online only');

  // one page saved offline on request
  await page.goto(`/#/group/${gid}`);
  await page.getByRole('button', { name: `Actions for Page ${a}` }).click();
  await page.getByRole('button', { name: 'Save offline' }).click();
  await expect(page.getByText('The page will be saved offline.')).toBeVisible();
  await expect.poll(async () => (await desk.state()).items.find((i) => i.id === a).wantSnapshot).toBeGreaterThan(0);
  await expect(main(page).getByText(/Online only: .* · Offline: 1 of 1 on this device/)).toBeVisible();
  await expect(main(page).locator(`li[data-id="${a}"]`)).toContainText('saved offline');
  await expect(main(page).locator(`li[data-id="${b}"]`)).not.toContainText('offline');
  await expect.poll(cached).toEqual([a]);

  // and kept offline again, with undo
  await page.getByRole('button', { name: 'Group actions' }).click();
  await page.getByRole('button', { name: 'Keep pages offline' }).click();
  await expect(main(page).getByText(/^Offline: 2 of 2 on this device/)).toBeVisible();
  await page.getByRole('status').filter({ hasText: /^Pages are kept offlineUndo$/ }).getByRole('button', { name: 'Undo' }).click();
  await expect(main(page).getByText(/^Online only: /)).toBeVisible();
  await web.close();
});
