import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyChanges, applyOps, dialPos, dials, doneEntries, domain, emptyState, feedName, feeds, hostOf, ignoredSites, isIgnored, newEntries, groupItems, groups, isSyncableUrl, keptOffline, needsCapture, needsSnapshot, openTabs, pages, rssGroup, savedOffline, recentlyClosed, sharedUrl, tabSections,
} from '../../web/static/js/shared/model.js';

const tab = (id, extra = {}) => ({ id, url: `https://${id}.cz/`, title: id, favicon: '', win: '', pos: 0, pinned: false, closed: 0, created: 1, rev: 1, ...extra });

test('applyChanges merges and resets', () => {
  let s = applyChanges(emptyState(), { rev: 1, tabs: [tab('a'), tab('b')] });
  s = applyChanges(s, { rev: 2, tabs: [tab('a', { title: 'A2' })], groups: [{ id: 'g', name: 'G' }] });
  assert.equal(s.rev, 2);
  assert.equal(s.tabs.a.title, 'A2');
  assert.ok(s.tabs.b);
  assert.equal(s.groups.g.name, 'G');
  s = applyChanges(s, { rev: 9, reset: true, tabs: [tab('c')] });
  assert.deepEqual(Object.keys(s.tabs), ['c']);
  assert.deepEqual(s.groups, {});
});

test('applyOps follows the server rules', () => {
  const base = applyChanges(emptyState(), { rev: 1, tabs: [tab('a', { pos: 0 }), tab('b', { pos: 1, closed: 5 })] });
  const s = applyOps(base, [
    { op: 'tab.put', id: 'n', url: 'https://n.cz/', title: 'N' },
    { op: 'tab.put', id: 'x', url: 'chrome://newtab' },
    { op: 'tab.put', id: 'b', title: 'late update' },
    { op: 'tab.put', id: 'a', title: 'A!' },
    { op: 'tab.close', id: 'a' },
    { op: 'tabs.order', ids: ['n', 'a'] },
    { op: 'window.put', id: 'w', name: 'Work' },
  ], 100);
  assert.equal(s.tabs.n.pos, 0);
  assert.equal(s.tabs.a.pos, 1);
  assert.equal(s.tabs.a.title, 'A!');
  assert.equal(s.tabs.a.closed, 100);
  assert.equal(s.tabs.x, undefined);
  assert.equal(s.tabs.b.title, 'b');
  assert.equal(s.windows.w.name, 'Work');
  assert.equal(base.tabs.a.closed, 0, 'the input is not modified');

  const r = applyOps(s, [{ op: 'tab.restore', id: 'a' }]);
  assert.equal(r.tabs.a.closed, 0);
});

test('ignored sites: no tabs of the site, like ignored.go', () => {
  const base = applyChanges(emptyState(), { rev: 1, tabs: [
    tab('mail', { url: 'https://mail.google.com/mail/u/0/' }), tab('mail2', { url: 'https://MAIL.google.com/x' }),
    tab('docs', { url: 'https://docs.google.com/' }), tab('a'),
  ] });
  let s = applyOps(base, [{ op: 'site.ignore', id: 'ig', url: 'https://mail.google.com/mail/u/0/#inbox' }], 100);
  assert.deepEqual(s.ignored.ig, { id: 'ig', host: 'mail.google.com', deleted: 0, created: 100, updated: 100 });
  assert.equal(s.tabs.mail.closed, 100);
  assert.equal(s.tabs.mail2.closed, 100);
  assert.equal(s.tabs.docs.closed, 0);
  assert.equal(base.ignored.ig, undefined, 'the input is not modified');
  assert.ok(isIgnored(s, 'https://mail.google.com/other'));
  assert.ok(!isIgnored(s, 'https://docs.google.com/'));
  assert.ok(!isIgnored(emptyState(), 'https://mail.google.com/'));
  assert.ok(!isIgnored({ tabs: {} }, 'https://mail.google.com/'), 'an older stored state has no ignored sites');

  s = applyOps(s, [
    { op: 'site.ignore', id: 'ig2', url: 'https://mail.google.com/' }, // already ignored
    { op: 'site.ignore', id: 'ig', url: 'https://other.cz/' }, // the id is taken
    { op: 'site.ignore', id: 'bad', url: 'chrome://newtab' },
    { op: 'site.ignore', id: 'z', url: 'https://zz.cz/' },
    { op: 'tab.put', id: 'new', url: 'https://mail.google.com/' },
    { op: 'tab.put', id: 'a', url: 'https://mail.google.com/x', title: 'Mail' },
    { op: 'tab.restore', id: 'mail' },
  ], 200);
  assert.deepEqual(Object.keys(s.ignored).sort(), ['ig', 'z']);
  assert.deepEqual(ignoredSites(s).map((ig) => ig.host), ['mail.google.com', 'zz.cz']);
  assert.equal(s.tabs.new, undefined);
  assert.deepEqual([s.tabs.a.closed, s.tabs.a.url, s.tabs.a.title], [200, 'https://a.cz/', 'a']);
  assert.equal(s.tabs.mail.closed, 100);

  s = applyOps(s, [{ op: 'site.unignore', id: 'ig' }, { op: 'site.unignore', id: 'missing' }, { op: 'tab.restore', id: 'mail' }], 300);
  assert.equal(s.ignored.ig.deleted, 300);
  assert.deepEqual(ignoredSites(s).map((ig) => ig.host), ['zz.cz']);
  assert.equal(s.tabs.mail.closed, 0);
  assert.equal(applyOps(s, [{ op: 'site.unignore', id: 'ig' }], 400).ignored.ig.deleted, 300);

  assert.equal(hostOf('http://A.cz:8080/x'), 'a.cz');
  assert.equal(hostOf('nonsense'), '');
});

test('groups and items', () => {
  let s = applyOps(emptyState(), [
    { op: 'group.put', id: 'g1', name: 'One' },
    { op: 'group.put', id: 'g2', name: '  ' },
    { op: 'group.put', id: 'g3', name: 'Three' },
    { op: 'item.put', id: 'i1', group: 'g1', url: 'https://a.cz/' },
    { op: 'item.put', id: 'i2', group: 'g1', url: 'https://b.cz/' },
    { op: 'item.put', id: 'i3', group: 'missing', url: 'https://c.cz/' },
    { op: 'item.put', id: 'i4', group: 'g3', url: 'https://d.cz/' },
  ]);
  assert.deepEqual(groups(s).map((g) => g.id), ['g1', 'g3']);
  assert.deepEqual(groupItems(s, 'g1').map((i) => i.id), ['i1', 'i2']);
  assert.equal(s.items.i3, undefined);
  assert.ok(needsSnapshot(s, s.items.i4));
  s.items.i1 = { ...s.items.i1, snapshot: { captured: 10, size: 1 } };
  assert.ok(!needsSnapshot(s, s.items.i1));

  s = applyOps(s, [{ op: 'item.recapture', id: 'i1' }], 50);
  assert.ok(needsSnapshot(s, s.items.i1));
  s.items.i1 = { ...s.items.i1, snapshot: { captured: 60, size: 1 } };
  assert.ok(!needsSnapshot(s, s.items.i1));

  s = applyOps(s, [{ op: 'item.put', id: 'i2', group: 'g3' }, { op: 'item.put', id: 'i1', url: 'https://other.cz/' }]);
  assert.equal(s.items.i2.group, 'g3');
  assert.equal(s.items.i2.pos, 1);
  assert.equal(s.items.i1.snapshot, null);

  s = applyOps(s, [{ op: 'group.delete', id: 'g3' }, { op: 'item.delete', id: 'i1' }, { op: 'group.put', id: 'g3', name: 'again' }]);
  assert.deepEqual(groups(s).map((g) => g.id), ['g1']);
  assert.equal(groupItems(s, 'g1').length, 0);
  assert.ok(s.items.i4.deleted);
});

test('one group is the RSS group, an ordinary group', () => {
  let s = applyOps(emptyState(), [{ op: 'group.put', id: 'a', name: 'A', rss: true }, { op: 'group.put', id: 'b', name: 'B' }]);
  assert.equal(rssGroup(s).id, 'a');
  assert.equal(s.groups.b.rss, false);
  s = applyOps(s, [{ op: 'group.put', id: 'b', rss: true }]);
  assert.deepEqual([s.groups.a.rss, s.groups.b.rss, s.groups.b.name], [false, true, 'B']);
  s = applyOps(s, [{ op: 'group.put', id: 'b', rss: false }]);
  assert.equal(rssGroup(s), null);
  s = applyOps(s, [{ op: 'group.put', id: 'a', rss: true }, { op: 'group.put', id: 'a', name: 'Renamed' }]);
  assert.equal(rssGroup(s).name, 'Renamed');
  s = applyOps(s, [{ op: 'group.delete', id: 'a' }]);
  assert.equal(rssGroup(s), null);
});

test('tab sections and recently closed', () => {
  const s = applyChanges(emptyState(), {
    rev: 1,
    windows: [{ id: 'w2', name: '', pos: 1, by: 'laptop' }, { id: 'w1', name: 'Work', pos: 0, by: 'pc' }, { id: 'w3', name: '', pos: 2, by: 'pc' },
      { id: 'w4', name: '', pos: 3, by: 'revoked' }],
    tabs: [tab('a', { win: 'w1', pos: 2 }), tab('b', { win: 'w2', pos: 1 }), tab('c', { pos: 3 }), tab('d', { win: 'unknown', pos: 4 }),
      tab('e', { win: 'w3', pos: 1 }), tab('f', { win: 'w4', pos: 5 }), tab('x', { closed: 10 }), tab('y', { closed: 20 })],
  });
  // one section per device, in the order of its first window; tabs of all its windows together; from the phone last
  assert.deepEqual(tabSections(s, { pc: 'Chrome on Windows', laptop: 'Chrome on Linux' }).map((x) => [x.id, x.name, x.tabs.map((t) => t.id)]), [
    ['pc', 'Chrome on Windows', ['e', 'a']], ['laptop', 'Chrome on Linux', ['b']], ['revoked', 'Desktop', ['f']], ['', 'From phone', ['c', 'd']],
  ]);
  assert.deepEqual(tabSections(s).map((x) => x.name), ['Desktop', 'Desktop', 'Desktop', 'From phone']);
  assert.equal(openTabs(s).length, 6);
  assert.deepEqual(recentlyClosed(s).map((t) => t.id), ['y', 'x']);
});

test('helpers', () => {
  assert.ok(isSyncableUrl('https://a.cz/x'));
  assert.ok(isSyncableUrl('HTTP://a.cz'));
  assert.ok(!isSyncableUrl('chrome://newtab'));
  assert.ok(!isSyncableUrl('https://'));
  assert.equal(domain('https://www.example.com/x'), 'example.com');
  assert.equal(domain('not a url'), 'not a url');
  const p = (o) => new URLSearchParams(o);
  assert.equal(sharedUrl(p({ url: 'https://a.cz/' })), 'https://a.cz/');
  assert.equal(sharedUrl(p({ text: 'Look at this https://b.cz/x?y=1 nice' })), 'https://b.cz/x?y=1');
  assert.equal(sharedUrl(p({ url: '', text: 'no link' })), null);
});

test('tab snapshots: only when saved offline, dropped by navigation', () => {
  let s = applyOps(emptyState(), [
    { op: 'tab.put', id: 'a', url: 'https://a.cz/' },
    { op: 'tab.put', id: 'b', url: 'https://b.cz/' },
    { op: 'tab.close', id: 'b' },
  ], 10);
  assert.equal(s.tabs.a.snapshot, null);
  assert.ok(!needsSnapshot(s, s.tabs.a)); // not asked for
  assert.ok(!savedOffline(s.tabs.a));
  s = applyOps(s, [{ op: 'tab.recapture', id: 'a' }, { op: 'tab.recapture', id: 'b' }], 15);
  assert.ok(needsSnapshot(s, s.tabs.a));
  assert.ok(savedOffline(s.tabs.a));
  assert.equal(s.tabs.b.wantSnapshot, 0); // closed
  s.tabs.a = { ...s.tabs.a, snapshot: { captured: 20, size: 1, source: 'extension' } };
  assert.ok(!needsSnapshot(s, s.tabs.a));
  s = applyOps(s, [{ op: 'tab.recapture', id: 'a' }], 30);
  assert.ok(needsSnapshot(s, s.tabs.a));
  s = applyOps(s, [{ op: 'tab.put', id: 'a', title: 'Same page' }], 40);
  assert.ok(s.tabs.a.snapshot);
  s = applyOps(s, [{ op: 'tab.put', id: 'a', url: 'https://other.cz/' }], 50);
  assert.equal(s.tabs.a.snapshot, null);
  assert.ok(!needsSnapshot(s, s.tabs.a));
  assert.ok(!savedOffline(s.tabs.a));
});

test('pages: open tabs saved offline and items are kept offline', () => {
  const s = applyOps(emptyState(), [
    { op: 'tab.put', id: 't1', url: 'https://a.cz/' },
    { op: 'tab.recapture', id: 't1' },
    { op: 'tab.put', id: 't2', url: 'https://b.cz/' },
    { op: 'tab.recapture', id: 't2' },
    { op: 'tab.close', id: 't2' },
    { op: 'tab.put', id: 't3', url: 'https://e.cz/' },
    { op: 'group.put', id: 'g', name: 'G' },
    { op: 'item.put', id: 'i1', group: 'g', url: 'https://c.cz/' },
    { op: 'item.put', id: 'i2', group: 'g', url: 'https://d.cz/' },
    { op: 'item.delete', id: 'i2' },
  ]);
  assert.deepEqual(pages(s).map((p) => p.id), ['t1', 'i1']);
});

test('online-only groups: pages are kept offline only when saved offline', () => {
  let s = applyOps(emptyState(), [
    { op: 'group.put', id: 'g', name: 'G', onlineOnly: true },
    { op: 'group.put', id: 'o', name: 'O' },
    { op: 'item.put', id: 'i1', group: 'g', url: 'https://a.cz/' },
    { op: 'item.put', id: 'i2', group: 'g', url: 'https://b.cz/' },
    { op: 'item.put', id: 'i3', group: 'o', url: 'https://c.cz/' },
  ], 5);
  assert.equal(s.groups.g.onlineOnly, true);
  assert.equal(s.groups.o.onlineOnly, false);
  assert.ok(!keptOffline(s, s.items.i1));
  assert.ok(!needsSnapshot(s, s.items.i1));
  assert.ok(needsSnapshot(s, s.items.i3));
  assert.deepEqual(pages(s).map((p) => p.id), ['i3']);
  // a server copy from before is not replaced by the extension
  s.items.i2 = { ...s.items.i2, snapshot: { captured: 1, size: 1, source: 'server' } };
  assert.ok(!needsCapture(s, s.items.i2));

  s = applyOps(s, [{ op: 'item.recapture', id: 'i1' }, { op: 'group.put', id: 'g', name: 'Renamed' }], 10);
  assert.ok(keptOffline(s, s.items.i1));
  assert.ok(needsSnapshot(s, s.items.i1));
  assert.equal(s.groups.g.onlineOnly, true);
  assert.deepEqual(pages(s).map((p) => p.id).sort(), ['i1', 'i3']);

  s = applyOps(s, [{ op: 'group.put', id: 'g', onlineOnly: false }], 20);
  assert.ok(keptOffline(s, s.items.i2));
  assert.ok(needsCapture(s, s.items.i2));
  assert.deepEqual(pages(s).map((p) => p.id).sort(), ['i1', 'i2', 'i3']);
});

test('needsCapture: the extension replaces server snapshots', () => {
  const s = applyOps(emptyState(), [
    { op: 'group.put', id: 'g', name: 'G' },
    { op: 'item.put', id: 'srv', group: 'g', url: 'https://b.cz/' },
    { op: 'item.put', id: 'ext', group: 'g', url: 'https://c.cz/' },
    { op: 'item.put', id: 'none', group: 'g', url: 'https://d.cz/' },
    { op: 'tab.put', id: 'tab', url: 'https://e.cz/' },
    { op: 'tab.recapture', id: 'tab' },
  ], 5);
  s.items.srv = { ...s.items.srv, snapshot: { captured: 10, size: 1, source: 'server' } };
  s.items.ext = { ...s.items.ext, snapshot: { captured: 10, size: 1, source: 'extension' } };
  s.tabs.tab = { ...s.tabs.tab, snapshot: { captured: 10, size: 1, source: 'server' } };
  assert.ok(needsCapture(s, s.items.srv));
  assert.ok(!needsCapture(s, s.items.ext));
  assert.ok(needsCapture(s, s.items.none));
  assert.ok(needsCapture(s, s.tabs.tab));
  const r = applyOps(s, [{ op: 'item.recapture', id: 'ext' }], 20);
  assert.ok(needsCapture(r, r.items.ext));
  const d = applyOps(s, [{ op: 'item.delete', id: 'srv' }, { op: 'tab.close', id: 'tab' }]);
  assert.ok(!needsCapture(d, d.items.srv));
  assert.ok(!needsCapture(d, d.tabs.tab));
});

test('feeds and entries', () => {
  let s = applyOps(emptyState(), [
    { op: 'feed.put', id: 'f1', url: 'https://blog.cz/rss', name: ' Blog ' },
    { op: 'feed.put', id: 'f2', url: 'https://www.news.cz/atom' },
    { op: 'feed.put', id: 'bad', url: 'ftp://x/' },
    { op: 'feed.put', id: 'f1', url: 'nope' },
  ], 10);
  assert.deepEqual(feeds(s).map((f) => [f.id, f.pos, f.url]), [['f1', 0, 'https://blog.cz/rss'], ['f2', 1, 'https://www.news.cz/atom']]);
  assert.equal(feedName(s.feeds.f1), 'Blog');
  assert.equal(feedName(s.feeds.f2), 'news.cz');
  assert.equal(feedName({ ...s.feeds.f2, title: 'News' }), 'News');

  s = applyChanges(s, { rev: 2, entries: [
    { id: 'a', feed: 'f1', state: 'new', published: 100, created: 1, updated: 1 },
    { id: 'b', feed: 'f1', state: 'new', published: 0, created: 200, updated: 1 },
    { id: 'c', feed: 'f2', state: 'new', published: 50, created: 1, updated: 1 },
  ] });
  assert.deepEqual(newEntries(s).map((e) => e.id), ['b', 'a', 'c']);
  assert.deepEqual(newEntries(s, 'f2').map((e) => e.id), ['c']);

  s = applyOps(s, [{ op: 'entry.state', id: 'a', state: 'added' }, { op: 'entry.state', id: 'c', state: 'dismissed' }, { op: 'entry.state', id: 'b', state: 'read' }], 300);
  assert.deepEqual(newEntries(s).map((e) => e.id), ['b']);
  assert.deepEqual(doneEntries(s).map((e) => e.id), ['a', 'c']);

  s = applyOps(s, [{ op: 'feed.put', id: 'f1', name: '' }, { op: 'feed.delete', id: 'f2' }, { op: 'feed.put', id: 'f2', name: 'x' }], 400);
  assert.equal(s.feeds.f1.name, '');
  assert.deepEqual(feeds(s).map((f) => f.id), ['f1']);
  assert.equal(s.feeds.f2.name, '');
  assert.deepEqual(doneEntries(s).map((e) => e.id), ['a']); // entries of deleted feeds are hidden
});

test('opmlFeeds', async () => {
  const { opmlFeeds } = await import('../../web/static/js/opml.js');
  const feeds = opmlFeeds(`<?xml version="1.0"?><opml><body>
    <outline text="News">
      <outline type="rss" text="A &amp; B &#x10D;" xmlUrl="https://a.cz/rss?x=1&amp;y=2"/>
      <outline type='rss' title='Titled' text='ignored' xmlurl='http://b.cz/feed'></outline>
      <outline text="dup" xmlUrl="https://a.cz/rss?x=1&amp;y=2"/>
      <outline text="bad" xmlUrl="javascript:alert(1)"/>
      <outline text="no url"/>
      <outline xmlUrl="https://c.cz/&#99;" />
    </outline></body></opml>`);
  assert.deepEqual(feeds, [
    { url: 'https://a.cz/rss?x=1&y=2', name: 'A & B č' },
    { url: 'http://b.cz/feed', name: 'Titled' },
    { url: 'https://c.cz/c', name: '' },
  ]);
});

test('opmlDocument', async () => {
  const { opmlDocument, opmlFeeds } = await import('../../web/static/js/opml.js');
  const list = [
    { url: 'https://a.cz/rss?x=1&y=2', name: 'A & <B> "č"', site: 'https://a.cz/' },
    { url: 'http://b.cz/feed', name: 'B' },
  ];
  const doc = opmlDocument(list, new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
  assert.match(doc, /^<\?xml version="1.0" encoding="UTF-8"\?>\n<opml version="2.0">/);
  assert.match(doc, /<dateCreated>Fri, 02 Jan 2026 03:04:05 GMT<\/dateCreated>/);
  assert.match(doc, /text="A &amp; &lt;B&gt; &quot;č&quot;" title="A &amp; &lt;B&gt; &quot;č&quot;" xmlUrl="https:\/\/a.cz\/rss\?x=1&amp;y=2" htmlUrl="https:\/\/a.cz\/"\/>/);
  assert.doesNotMatch(doc, /xmlUrl="http:\/\/b.cz\/feed" htmlUrl/);
  assert.deepEqual(opmlFeeds(doc), list.map(({ url, name }) => ({ url, name })));
  assert.match(opmlDocument([]), /<body>\n {2}<\/body>/);
});

test('applyOps trims, limits and validates like ops.go', () => {
  const base = applyOps(emptyState(), [
    { op: 'tab.put', id: 'a', url: 'https://a.cz/', title: '  A  ', favicon: 'javascript:x', win: 'bad id!' },
    { op: 'tab.put', id: 'b', url: 'https://b.cz/', title: 'x'.repeat(1200), favicon: 'data:image/png;base64,AA', win: 'w1' },
    { op: 'tab.put', id: 'c', url: `https://c.cz/${'x'.repeat(9000)}` },
    { op: 'tab.put', id: 'bad id', url: 'https://d.cz/' },
    { op: 'window.put', id: 'w1', name: '  Work  ' },
    { op: 'group.put', id: 'g', name: ` ${'ž'.repeat(250)} ` },
    { op: 'item.put', id: 'i', group: 'g', url: 'https://i.cz/', favicon: `data:image/png;base64,${'A'.repeat(40000)}` },
    { op: 'feed.put', id: 'f', url: 'https://f.cz/feed', name: ' Feed ' },
  ], 10);
  assert.equal(base.tabs.a.title, 'A');
  assert.equal(base.tabs.a.favicon, '');
  assert.equal(base.tabs.a.win, '');
  assert.equal(base.tabs.b.title.length, 1000);
  assert.equal(base.tabs.b.favicon, 'data:image/png;base64,AA');
  assert.equal(base.tabs.b.win, 'w1');
  assert.equal(base.tabs.c, undefined, 'URL too long');
  assert.equal(base.tabs['bad id'], undefined);
  assert.equal(base.windows.w1.name, 'Work');
  assert.equal(base.groups.g.name, 'ž'.repeat(200));
  assert.equal(base.items.i.favicon, '');
  assert.equal(base.feeds.f.name, 'Feed');

  const s = applyOps(base, [
    { op: 'tab.put', id: 'a', url: 'chrome://newtab', title: 'ignored' },
    { op: 'item.put', id: 'i', url: 'ftp://i.cz/', title: 'ignored' },
    { op: 'feed.put', id: 'f', url: null, name: 'Renamed' },
    { op: 'tab.close', id: 'b' },
    { op: 'tab.recapture', id: 'a' },
    { op: 'item.recapture', id: 'i' },
  ], 20);
  assert.equal(s.tabs.a.url, 'https://a.cz/', 'an invalid URL skips the operation');
  assert.equal(s.tabs.a.title, 'A');
  assert.equal(s.items.i.title, '');
  assert.equal(s.feeds.f.name, 'Renamed', 'url: null keeps the URL');
  assert.equal(s.feeds.f.url, 'https://f.cz/feed');
  assert.equal(s.tabs.b.updated, 20);
  assert.equal(s.tabs.a.updated, 20);
  assert.equal(s.items.i.updated, 20);

  const r = applyOps(s, [{ op: 'tab.restore', id: 'a' }, { op: 'tab.restore', id: 'b' }, { op: 'item.delete', id: 'i' }], 30);
  assert.equal(r.tabs.a.updated, 20, 'restoring an open tab changes nothing');
  assert.equal(r.tabs.b.updated, 30);
  assert.equal(r.items.i.updated, 30);
});

test('speed dials: the same rules as dials.go', () => {
  let s = applyOps(emptyState(), [
    { op: 'dial.put', id: 'a', url: 'https://a.cz/', title: ' A ', icon: 'https://a.cz/i.png' },
    { op: 'dial.put', id: 'b', url: 'https://b.cz/' },
    { op: 'dial.put', id: 'c' }, // no URL
    { op: 'dial.put', id: 'd', url: 'file:///etc/passwd' },
  ], 10);
  assert.deepEqual(s.dials.a, { id: 'a', url: 'https://a.cz/', title: 'A', icon: 'https://a.cz/i.png', deleted: 0, created: 10, updated: 10, pos: 0 });
  assert.equal(s.dials.b.pos, 1);
  assert.equal(s.dials.c, undefined);
  assert.equal(s.dials.d, undefined);

  s = applyOps(s, [
    { op: 'dial.put', id: 'a', pos: 1.5, icon: 'javascript:alert(1)' },
    { op: 'dial.put', id: 'b', url: 'ftp://b.cz/' },
    { op: 'dial.delete', id: 'b' },
    { op: 'dial.put', id: 'b', title: 'Back' },
  ], 20);
  assert.equal(s.dials.a.url, 'https://a.cz/');
  assert.equal(s.dials.a.icon, '', 'an icon that is not an image URL is cleared');
  assert.equal(s.dials.b.url, 'https://b.cz/');
  assert.equal(s.dials.b.deleted, 20);
  assert.equal(s.dials.b.title, '', 'a deleted tile does not change');
  s = applyOps(s, [{ op: 'dial.put', id: 'c', url: 'https://c.cz/' }], 30);
  assert.equal(s.dials.c.pos, 2.5, 'after the live tiles');
  assert.deepEqual(dials(s).map((d) => d.id), ['a', 'c']);
  assert.deepEqual(dials({}), [], 'a state stored before speed dials');
  assert.deepEqual(applyChanges(emptyState(), { rev: 2, dials: [{ id: 'x', pos: 0 }] }).dials, { x: { id: 'x', pos: 0 } });
});

test('dialPos puts a tile before another one, or at the end', () => {
  const s = applyOps(emptyState(), ['a', 'b', 'c'].map((id) => ({ op: 'dial.put', id, url: `https://${id}.cz/` })), 1);
  assert.equal(dialPos(s, 'c', 'a'), -1, 'first');
  assert.equal(dialPos(s, 'c', 'b'), 0.5, 'between');
  assert.equal(dialPos(s, 'a', null), 3, 'at the end');
  assert.equal(dialPos(s, 'a', 'b'), 0, 'before the next one: in its place');
  assert.equal(dialPos(emptyState(), 'x', null), 0);
});
