import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { device, login, main, pages, swipe, unique } from './helpers.js';

let web;
test.beforeAll(async () => { web = await pages(); });
test.afterAll(async () => { await web.close(); });

const nav = (page) => page.locator('#nav');

test('switching between Tabs, Bookmarks and RSS changes the navigation', async ({ page }) => {
  const areas = page.getByRole('navigation', { name: 'Areas' });
  await login(page);
  await expect(nav(page)).toBeHidden(); // Tabs is a single page: no bottom navigation
  await expect(areas.getByRole('link', { name: 'Tabs' })).toHaveAttribute('aria-current', 'page');
  await areas.getByRole('link', { name: 'RSS' }).click();
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Tabs' })).toBeHidden();
  await page.getByRole('banner').getByRole('link', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeVisible(); // Settings, common to all areas, keeps the navigation
  await expect(areas.locator('a.active')).toHaveCount(0);
  await expect(nav(page).getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await areas.getByRole('link', { name: 'Bookmarks' }).click();
  await expect(page).toHaveURL(/#\/groups$/);
  await expect(nav(page).getByRole('link', { name: 'Feeds' })).toBeHidden();
  await expect(nav(page).getByRole('link', { name: 'Tabs' })).toBeHidden();
  await areas.getByRole('link', { name: 'Tabs' }).click();
  await expect(page).toHaveURL(/#\/tabs$/);
  await expect(nav(page)).toBeHidden();
});

test('add a feed, refresh, save entries to the RSS group (picked at the first save, changed in Settings), dismiss with undo', async ({ page }) => {
  const desk = await device();
  // no RSS group chosen yet
  const rss = (await desk.state()).groups.filter((g) => g.rss && !g.deleted);
  if (rss.length) await desk.ops(...rss.map((g) => ({ op: 'group.put', id: g.id, rss: false })));
  const group = unique('Reading');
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
  // the feed filter: hidden until its button opens it, closed again by picking a feed
  const chips = page.getByRole('navigation', { name: 'Feeds' });
  const filter = page.getByRole('button', { name: 'Filter by feed' });
  // the heading always counts the shown entries
  await expect(main(page).getByRole('heading', { name: `Feed ${name}.xml 3`, exact: true })).toBeVisible();
  await expect(chips).toBeHidden();
  await filter.click();
  await expect(filter).toHaveAttribute('aria-expanded', 'true');
  await expect(chips.getByRole('link', { name: `Feed ${name}.xml 3` })).toHaveAttribute('aria-current', 'page');
  await chips.getByRole('link', { name: /^All \d+$/ }).click();
  await expect(page).toHaveURL(/#\/rss$/);
  await expect(chips).toBeHidden();
  await expect(main(page).getByRole('heading', { name: /^New \d+$/ })).toBeVisible();
  await filter.click();
  await chips.getByRole('link', { name: `Feed ${name}.xml 3` }).click();
  const entries = main(page).getByRole('list', { name: 'New entries' });
  await expect(entries.getByRole('listitem')).toHaveCount(3);
  await expect(entries).toContainText(`About Entry 1 ${name}`);

  // only Save and Dismiss, no adding to tabs
  await expect(entries.getByRole('button', { name: /to tabs$/ })).toHaveCount(0);
  // the first save asks for the group (here a new one), which becomes the RSS group
  await page.getByRole('button', { name: `Save Entry 1 ${name} to a group` }).click();
  const picker = page.getByRole('dialog');
  await expect(picker.getByRole('heading', { name: 'Save RSS entries to group' })).toBeVisible();
  await picker.getByLabel('New group name').fill(group);
  await picker.getByRole('button', { name: 'Create' }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(2);
  // the toast names what Undo would bring back
  await expect(page.locator('.toast', { hasText: `Saved to ${group} • Entry 1 ${name}` })).toBeVisible();
  await expect.poll(async () => (await desk.state()).entries.find((e) => e.url === items[0].link).state).toBe('added');

  // next saves: to the RSS group at once, no group to pick
  await page.getByRole('button', { name: `Save Entry 2 ${name} to ${group}` }).click();
  await expect(entries.getByRole('listitem')).toHaveCount(1);
  let groupId;
  await expect.poll(async () => {
    const st = await desk.state();
    groupId = st.groups.find((g) => g.name === group && g.rss && !g.deleted)?.id;
    return st.items.filter((i) => i.group === groupId && !i.deleted).map((i) => i.url);
  }).toEqual([items[0].link, items[1].link]);

  // dismiss and undo
  await page.getByRole('button', { name: `Dismiss Entry 3 ${name}` }).click();
  await expect(main(page).getByText('No new entries.')).toBeVisible();
  await page.locator('.toast', { hasText: `Dismissed • Entry 3 ${name}` }).getByRole('button', { name: 'Undo' }).click();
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

  // the RSS group is an ordinary group, it can be renamed and deleted
  await page.goto(`/#/group/${groupId}`);
  await expect(main(page).getByRole('list', { name: group })).toContainText(`Entry 2 ${name}`);
  await main(page).getByRole('button', { name: 'Group actions' }).click();
  const menu = page.getByRole('dialog');
  await expect(menu.getByRole('button', { name: 'Rename' })).toBeVisible();
  await expect(menu.getByRole('button', { name: 'Delete group' })).toBeVisible();
  await page.keyboard.press('Escape');

  // Settings: another group, or none (picked at the next save)
  const other = unique('Later');
  await desk.ops({ op: 'group.put', id: unique('g'), name: other });
  await page.goto('/#/settings');
  const select = main(page).getByLabel('Save entries to group');
  await expect(select).toHaveValue(groupId);
  await select.selectOption({ label: other });
  await expect.poll(async () => (await desk.state()).groups.filter((g) => g.rss && !g.deleted).map((g) => g.name)).toEqual([other]);
  await page.goto('/#/rss');
  await expect(page.getByRole('button', { name: `Save Entry 4 ${name} to ${other}` })).toBeVisible();
  await page.goto('/#/settings');
  await select.selectOption({ label: 'Choose when saving' });
  await expect.poll(async () => (await desk.state()).groups.some((g) => g.rss && !g.deleted)).toBe(false);
});

test('the feed filter wraps on desktop, stays one swipeable row on touch', async ({ page, browser }) => {
  const desk = await device();
  for (let i = 0; i < 6; i++) await desk.ops({ op: 'feed.put', id: unique('wrap'), url: web.feed(unique(`wrap-${i}`), []) });
  const rowsOfChips = async (p) => {
    await p.getByRole('button', { name: 'Filter by feed' }).click();
    const links = p.getByRole('navigation', { name: 'Feeds' }).getByRole('link');
    await expect(links.first()).toBeVisible();
    return links.evaluateAll((all) => new Set(all.map((a) => a.getBoundingClientRect().top)).size);
  };
  await page.setViewportSize({ width: 400, height: 800 });
  await login(page, '#/rss');
  expect(await rowsOfChips(page)).toBeGreaterThan(1);

  const touch = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 400, height: 800 } });
  const phone = await touch.newPage();
  await login(phone, '#/rss');
  expect(await rowsOfChips(phone)).toBe(1);
  await touch.close();
});

test('entries show preview images; Save saves to the RSS group, Dismiss dismisses, a swipe does nothing', async ({ page }) => {
  const desk = await device();
  const name = unique('swipe');
  const items = [1, 2].map((i) => ({ title: `Swiped ${i} ${name}`, link: web.page(`${name}-${i}`) }));
  items[0].image = web.image;
  items[1].title += ' with a title long enough to wrap'.repeat(8);
  const feed = unique('feed');
  const group = unique('g');
  await desk.ops({ op: 'feed.put', id: feed, url: web.feed(name, items) }, { op: 'group.put', id: group, name: 'Swiped', rss: true });
  await login(page, `#/rss/${feed}`);
  await page.getByRole('button', { name: 'Refresh' }).click();
  const rows = main(page).getByRole('list', { name: 'New entries' }).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  const row = (i) => rows.filter({ hasText: items[i].title });
  await expect(row(0).locator('img.preview')).toHaveAttribute('src', web.image);
  await expect.poll(() => row(0).locator('img.preview').evaluate((img) => img.naturalWidth)).toBe(1);
  await expect(row(1).locator('img.preview')).toHaveCount(0);
  // every entry is as tall, with or without an image, a short or a long title
  expect(new Set(await rows.evaluateAll((all) => all.map((r) => r.clientHeight))).size).toBe(1);

  // a swipe either way does nothing
  await swipe(row(1), 0.6);
  await swipe(row(1), -0.6);
  await expect(rows).toHaveCount(2);

  // Dismiss: dismissed, with undo
  await row(1).getByRole('button', { name: `Dismiss ${items[1].title}` }).click();
  await expect(rows).toHaveCount(1);
  await expect.poll(async () => (await desk.state()).entries.find((e) => e.url === items[1].link).state).toBe('dismissed');
  const dismissed = page.locator('.toast', { hasText: `Dismissed • ${items[1].title}` });
  await expect(dismissed).toBeVisible();
  // a long title is shortened to one line, the Undo button stays
  await expect(dismissed.getByRole('button', { name: 'Undo' })).toBeVisible();
  expect(await dismissed.locator('.text').evaluate((el) => el.scrollWidth > el.clientWidth && el.clientHeight < 2 * parseFloat(getComputedStyle(el).fontSize))).toBe(true);

  // Save: saved to the RSS group
  await row(0).getByRole('button', { name: /^Save / }).click();
  await expect(main(page).getByText('No new entries.')).toBeVisible();
  await expect(page.locator('.toast', { hasText: 'Saved to Swiped' })).toBeVisible();
  await expect.poll(async () => (await desk.state()).items.some((i) => i.group === group && i.url === items[0].link && !i.deleted)).toBe(true);
});

test('Refresh is enabled once online when the app opens on RSS', async ({ page }) => {
  const desk = await device();
  await desk.ops({ op: 'feed.put', id: unique('feed'), url: web.feed(unique('open'), []) });
  await login(page, '#/rss');
  await page.reload();
  await expect(page.locator('#status')).toHaveText(/Online/);
  await expect(main(page).getByRole('button', { name: 'Refresh' })).toBeEnabled();
});

test('import OPML in Settings, export it in Feeds, rename and delete a feed', async ({ page }) => {
  const a = unique('opa');
  const b = unique('opb');
  const opml = `<?xml version="1.0"?><opml version="2.0"><body><outline text="Folder">` +
    `<outline type="rss" text="First &amp; one" xmlUrl="${web.feed(a, [])}"/>` +
    `<outline type="rss" title="Second" xmlUrl="${web.feed(b, [])}"/></outline></body></opml>`;
  await login(page, '#/settings');
  await expect(main(page).getByRole('button', { name: 'Import OPML' })).toBeVisible();
  await page.getByLabel('OPML file').setInputFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
  await expect(page.getByText('2 feeds imported')).toBeVisible();
  await page.getByLabel('OPML file').setInputFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(opml) });
  await expect(page.getByText('All feeds of the file are already there.')).toBeVisible();

  await page.goto('/#/feeds');
  await expect(main(page).getByRole('button', { name: 'Import OPML' })).toHaveCount(0);
  const list = main(page).getByRole('list', { name: 'Feeds' });
  await expect(list).toContainText('First & one');
  await expect(list).toContainText('Second');

  const download = page.waitForEvent('download');
  await main(page).getByRole('button', { name: 'Export OPML' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('capsa-feeds.opml');
  const exported = await readFile(await file.path(), 'utf8');
  expect(exported).toContain(`text="First &amp; one" title="First &amp; one" xmlUrl="${web.feed(a, [])}"`);
  expect(exported).toContain(`xmlUrl="${web.feed(b, [])}"`);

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
