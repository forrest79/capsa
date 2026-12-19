import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faviconOf, matchTabs, missingFor, missingSections, missingTabs, normalizeUrl, sameOrder, tabUpdate } from '../../extension/lib/mirror.js';

const L = (id, windowId, url) => ({ id, windowId, url });
const R = (id, url, win = '') => ({ id, url, win });

test('normalizeUrl strips the fragment', () => {
  assert.equal(normalizeUrl('https://a.cz/x#y'), 'https://a.cz/x');
  assert.equal(normalizeUrl('https://a.cz/'), 'https://a.cz/');
});

test('matchTabs maps windows and tabs', () => {
  const local = [
    L(1, 10, 'https://a.cz/'), L(2, 10, 'https://b.cz/#top'), L(3, 10, 'https://dup.cz/'),
    L(4, 20, 'https://c.cz/'), L(5, 20, 'https://dup.cz/'), L(6, 20, 'https://new.cz/'),
  ];
  const remote = [
    R('rdup1', 'https://dup.cz/', 'W1'), R('ra', 'https://a.cz/', 'W1'), R('rb', 'https://b.cz/', 'W1'),
    R('rdup2', 'https://dup.cz/', 'W2'), R('rc', 'https://c.cz/', 'W2'),
    R('rphone', 'https://phone.cz/', ''), R('rgone', 'https://gone.cz/', 'W3'),
  ];
  const m = matchTabs(local, remote);
  assert.deepEqual([...m.windows], [[10, 'W1'], [20, 'W2']]);
  assert.deepEqual([...m.pairs], [[1, 'ra'], [2, 'rb'], [3, 'rdup1'], [4, 'rc'], [5, 'rdup2']]);
  assert.deepEqual(m.unmatchedLocal.map((t) => t.id), [6]);
  assert.deepEqual(m.unmatchedRemote.map((r) => r.id), ['rphone', 'rgone']);
});

test('matchTabs: a tab moved to another window is still matched; windows map one to one', () => {
  const local = [L(1, 10, 'https://a.cz/'), L(2, 10, 'https://b.cz/'), L(3, 20, 'https://a.cz/')];
  const remote = [R('ra', 'https://a.cz/', 'W1'), R('rb', 'https://b.cz/', 'W1'), R('rx', 'https://x.cz/', 'W2'), R('ra2', 'https://a.cz/', '')];
  const m = matchTabs(local, remote);
  assert.deepEqual([...m.windows], [[10, 'W1']]);
  assert.deepEqual([...m.pairs], [[1, 'ra'], [2, 'rb'], [3, 'ra2']]);
});

test('matchTabs with nothing on one side', () => {
  assert.equal(matchTabs([], [R('r', 'https://a.cz/')]).unmatchedRemote.length, 1);
  assert.equal(matchTabs([L(1, 1, 'https://a.cz/')], []).unmatchedLocal.length, 1);
});

test('faviconOf', () => {
  assert.equal(faviconOf({ favIconUrl: 'https://a.cz/f.ico' }), 'https://a.cz/f.ico');
  assert.equal(faviconOf({ favIconUrl: 'data:image/png;base64,AA' }), 'data:image/png;base64,AA');
  assert.equal(faviconOf({ favIconUrl: 'chrome://favicon/x' }), '');
  assert.equal(faviconOf({ favIconUrl: 'data:image/png;base64,' + 'A'.repeat(20000) }), '');
  assert.equal(faviconOf({}), '');
});

test('tabUpdate', () => {
  const local = { url: 'https://a.cz/', title: 'A', favicon: '', win: 'W', pinned: false, titleKnown: true };
  assert.deepEqual(tabUpdate('id', undefined, local), { op: 'tab.put', id: 'id', url: 'https://a.cz/', favicon: '', win: 'W', pinned: false, title: 'A' });
  const rec = { url: 'https://a.cz/', title: 'A', favicon: '', win: 'W', pinned: false };
  assert.equal(tabUpdate('id', rec, local), null);
  assert.deepEqual(tabUpdate('id', rec, { ...local, url: 'https://b.cz/', title: 'B' }), { op: 'tab.put', id: 'id', url: 'https://b.cz/', title: 'B' });
  // a title that is not known yet (loading, discarded) is not sent
  assert.equal(tabUpdate('id', rec, { ...local, title: 'https://a.cz/', titleKnown: false }), null);
  assert.deepEqual(tabUpdate('id', undefined, { ...local, titleKnown: false, title: '' }).title, '');
});

test('sameOrder', () => {
  assert.ok(sameOrder(['a', 'b'], ['a', 'b']));
  assert.ok(!sameOrder(['a', 'b'], ['b', 'a']));
  assert.ok(!sameOrder(['a'], ['a', 'b']));
});

test('missingTabs: open server tabs without a local tab, pinned ones only when included', () => {
  const open = [
    { id: 'a', url: 'https://a.cz/' }, { id: 'b', url: 'https://b.cz/' },
    { id: 'p', url: 'https://p.cz/', pinned: true }, { id: 'c', url: 'https://c.cz/' },
  ];
  assert.deepEqual(missingTabs(open, new Set(['b']), false).map((r) => r.id), ['a', 'c']);
  assert.deepEqual(missingTabs(open, new Set(['b']), true).map((r) => r.id), ['a', 'p', 'c']);
  assert.deepEqual(missingTabs(open, new Set(['a', 'b', 'c']), false), []);
});

test('missingFor: the same URL (without the fragment), preferably of the same window', () => {
  const missing = [R('x1', 'https://x.cz/', 'W1'), R('x2', 'https://x.cz/#top', 'W2'), R('y', 'https://y.cz/', 'W2')];
  assert.equal(missingFor(missing, 'https://x.cz/#a', 'W2').id, 'x2');
  assert.equal(missingFor(missing, 'https://x.cz/', 'W3').id, 'x1');
  assert.equal(missingFor(missing, 'https://z.cz/', 'W1'), undefined);
});

test('missingSections lists the tabs not open here per device, the phone last', () => {
  const tab = (id, win, pos) => ({ id, url: `https://${id}.cz/`, win, pos, created: 1, closed: 0 });
  const state = {
    windows: { w1: { id: 'w1', pos: 0, by: 'here' }, w2: { id: 'w2', pos: 1, by: 'laptop' } },
    tabs: {},
  };
  const missing = [tab('p', '', 0), tab('b', 'w2', 2), tab('a', 'w2', 1)];
  assert.deepEqual(missingSections(state, missing, { laptop: 'Laptop' }).map((s) => [s.name, s.tabs.map((t) => t.id)]),
    [['Laptop', ['a', 'b']], ['From phone', ['p']]]);
  assert.deepEqual(missingSections(state, [], {}), []);
});
