import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countsText, exportCounts, parseExport } from '../../web/static/js/transfer.js';

test('parseExport accepts Capsa export files only', () => {
  assert.deepEqual(parseExport('{"format":"capsa","version":1,"tabs":[]}'), { format: 'capsa', version: 1, tabs: [] });
  assert.equal(parseExport('{"format":"other"}'), null);
  assert.equal(parseExport('null'), null);
  assert.equal(parseExport('<opml/>'), null);
});

test('exportCounts counts the records of each kind', () => {
  assert.deepEqual(exportCounts({ tabs: [{}, {}], groups: [{}], items: 'x', entries: [] }),
    { tabs: 2, groups: 1, items: 0, feeds: 0, entries: 0, ignored: 0, dials: 0 });
});

test('countsText says what an export holds', () => {
  assert.equal(countsText({ tabs: 3, groups: 1, items: 5, feeds: 2, entries: 1, ignored: 1, dials: 4 }),
    '3 tabs, 1 group with 5 pages, 2 feeds with 1 entry, 1 ignored site, 4 speed dials');
  assert.equal(countsText({}), '0 tabs, 0 groups with 0 pages, 0 feeds with 0 entries, 0 ignored sites, 0 speed dials');
});
