import { expect, test } from '@playwright/test';
import { device, login, main, pages, swipe, unique } from './helpers.js';

let web;
test.beforeAll(async () => { web = await pages(); });
test.afterAll(async () => { await web.close(); });

const nav = (page) => page.locator('#nav');

test('switching between Bookmarks and RSS changes the navigation', async ({ page }) => {
  await login(page);
  await expect(nav(page).getByRole('link', { name: 'Tabs' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeHidden();
  await page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'RSS' }).click();
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Tabs' })).toBeHidden();
  await nav(page).getByRole('link', { name: 'Settings' }).click();
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeVisible(); // Settings keeps the area
  await page.getByRole('navigation', { name: 'Areas' }).getByRole('link', { name: 'Bookmarks' }).click();
  await expect(nav(page).getByRole('link', { name: 'Groups' })).toBeVisible();
});

test('add a feed, refresh, add entries to tabs and a group, dismiss with undo', async ({ page }) => {
  const desk = await device();
  const name = unique('feed');
  const items = [1, 2, 3, 4].map((i) => ({ title: `Entry ${i} ${name}`, link: web.page(`${name}-${i}`) }));
  const url = web.feed(name, items.slice(0, 3));
  await desk.ops({ op: 'feed.put', id: unique('other'), url: web.feed(unique('other'), []) }); // chips show with 2+ feeds
  await login(page, '#/feeds');
  await page.getByRole('button', { name: 'Add feed' }).click();
  await page.getByRole('dialog').getByLabel('Feed URL').fill(url);
  await page.getByRole('dialog').getByRole('button', { name: 'Add' }).click();
  await expect(page.getByText('3 new entries')).toBeVisible(); // refreshed at once
  const row = main(page).getByRole('list', { name: 'Feeds' }).getByRole('listitem').filter({ hasText: `Feed ${name}` });
  await expect(row).toContainText('3 new');

  await row.getByRole('link').click();
  await expect(page).toHaveURL(/#\/rss\//);
  const chips = page.getByRole('navigation', { name: 'Feeds' });
  await expect(chips.getByRole('link', { name: `Feed ${name}.xml 3` })).toHaveAttribute('aria-current', 'page');
  await chips.getByRole('link', { name: /^All \d+$/ }).click();
  await expect(page).toHaveURL(/#\/rss$/);
  await chips.getByRole('link', { name: `Feed ${name}.xml 3` }).click();
  const entries = main(page).getByRole('list', { name: 'New entries' });
  await expect(entries.getByRole('listitem')).toHaveCount(3);
  await expect(entries).toContainText(`About Entry 1 ${name}`);

  // add to tabs: a tab from the phone, saved offline, the entry is done
  await page.getByRole('button', { name: `Add Entry 1 ${name} to tabs` }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(2);
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === items[0].link && !t.closed && t.win === '' && t.wantSnapshot > 0)).toBe(true);
  await expect.poll(async () => (await desk.state()).entries.find((e) => e.url === items[0].link).state).toBe('added');

  // save to a new group
  await page.getByRole('button', { name: `Save Entry 2 ${name} to a group` }).click();
  const group = unique('G');
  await page.getByRole('dialog').getByLabel('New group name').fill(group);
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(1);
  await expect.poll(async () => {
    const st = await desk.state();
    const g = st.groups.find((x) => x.name === group);
    return g && st.items.some((i) => i.group === g.id && i.url === items[1].link);
  }).toBe(true);

  // dismiss and undo
  await page.getByRole('button', { name: `Dismiss Entry 3 ${name}` }).click();
  await expect(main(page).getByText('No new entries.')).toBeVisible();
  await page.locator('.toast', { hasText: 'Dismissed' }).getByRole('button', { name: 'Undo' }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(1);

  // a new item in the feed; refresh adds only it
  web.feed(name, items);
  await page.getByRole('button', { name: 'Refresh' }).click();
  await expect(page.getByText('1 new entry')).toBeVisible();
  await expect(entries.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Dismiss all' }).click();
  await expect(main(page).getByText('No new entries.')).toBeVisible();

  // done entries can be set back to new
  await main(page).getByText(/^Done \(\d+\)$/).click();
  await page.getByRole('button', { name: `Mark Entry 4 ${name} as new` }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(1);
});

test('entries show preview images; swipe left adds to tabs (or saves to a group, set in Settings), swipe right dismisses', async ({ page }) => {
  const desk = await device();
  const name = unique('swipe');
  const items = [1, 2, 3].map((i) => ({ title: `Swiped ${i} ${name}`, link: web.page(`${name}-${i}`) }));
  items[0].image = web.image;
  const feed = unique('feed');
  await desk.ops({ op: 'feed.put', id: feed, url: web.feed(name, items) });
  await login(page, `#/rss/${feed}`);
  await page.getByRole('button', { name: 'Refresh' }).click();
  const rows = main(page).getByRole('list', { name: 'New entries' }).getByRole('listitem');
  await expect(rows).toHaveCount(3);
  const row = (i) => rows.filter({ hasText: items[i].title });
  await expect(row(0).locator('img.preview')).toHaveAttribute('src', web.image);
  await expect.poll(() => row(0).locator('img.preview').evaluate((img) => img.naturalWidth)).toBe(1);
  await expect(row(1).locator('img.preview')).toHaveCount(0);

  // a short swipe does nothing
  await swipe(row(1), 0.2);
  await expect(rows).toHaveCount(3);

  // swipe right: dismissed, with undo
  await swipe(row(1), 0.6);
  await expect(rows).toHaveCount(2);
  await expect.poll(async () => (await desk.state()).entries.find((e) => e.url === items[1].link).state).toBe('dismissed');
  await expect(page.locator('.toast', { hasText: 'Dismissed' })).toBeVisible();

  // swipe left by default: added to tabs
  await swipe(row(2), -0.6);
  await expect(rows).toHaveCount(1);
  await expect(page.locator('.toast', { hasText: 'Added to tabs' })).toBeVisible();
  await expect.poll(async () => (await desk.state()).tabs.some((t) => t.url === items[2].link && !t.closed && t.win === '' && t.wantSnapshot > 0)).toBe(true);

  // in Settings, swipe left can save to a group instead (kept on this device)
  await page.goto('/#/settings');
  const setting = main(page).getByLabel('Swipe left');
  await expect(setting).toHaveValue('tabs');
  await setting.selectOption('group');
  await page.reload();
  await expect(main(page).getByLabel('Swipe left')).toHaveValue('group');
  await page.goto(`/#/rss/${feed}`);
  await expect(rows).toHaveCount(1);

  // swipe left: the group picker; cancelling slides the row back
  await swipe(row(0), -0.6);
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(row(0)).toHaveCSS('transform', 'none');
  await expect(rows).toHaveCount(1);
  await swipe(row(0), -0.6);
  const group = unique('G');
  await page.getByRole('dialog').getByLabel('New group name').fill(group);
  await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click();
  await expect(main(page).getByText('No new entries.')).toBeVisible();
  await expect.poll(async () => {
    const st = await desk.state();
    const g = st.groups.find((x) => x.name === group);
    return g && st.items.some((i) => i.group === g.id && i.url === items[0].link);
  }).toBe(true);
});

test('Refresh is enabled once online when the app opens on RSS', async ({ page }) => {
  const desk = await device();
  await desk.ops({ op: 'feed.put', id: unique('feed'), url: web.feed(unique('open'), []) });
  await login(page, '#/rss');
  await page.reload();
  await expect(page.locator('#status')).toHaveText(/Online/);
  await expect(main(page).getByRole('button', { name: 'Refresh' })).toBeEnabled();
});

test('import OPML, rename and delete a feed', async ({ page }) => {
  const a = unique('opa');
  const b = unique('opb');
  const opml = `<?xml version="1.0"?><opml version="2.0"><body><outline text="Folder">` +
    `<outline type="rss" text="First &amp; one" xmlUrl="${web.feed(a, [])}"/>` +
    `<outline type="rss" title="Second" xmlUrl="${web.feed(b, [])}"/></outline></body></opml>`;
  await login(page, '#/feeds');
  await page.getByLabel('OPML file').setInputFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
  await expect(page.getByText('2 feeds imported')).toBeVisible();
  const list = main(page).getByRole('list', { name: 'Feeds' });
  await expect(list).toContainText('First & one');
  await expect(list).toContainText('Second');
  await page.getByLabel('OPML file').setInputFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
  await expect(page.getByText('All feeds of the file are already there.')).toBeVisible();

  await page.getByRole('button', { name: 'Actions for Second' }).click();
  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByRole('dialog').getByLabel('Name').fill(`Renamed ${b}`);
  await page.getByRole('dialog').getByRole('button', { name: 'Rename' }).click();
  await expect(list).toContainText(`Renamed ${b}`);

  await page.getByRole('button', { name: `Actions for Renamed ${b}` }).click();
  await page.getByRole('button', { name: 'Delete feed' }).click();
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(list).not.toContainText(`Renamed ${b}`);
});
