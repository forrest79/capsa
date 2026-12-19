// Export files of all data (GET /api/export, POST /api/import): reading one, and saying what it holds.

const KINDS = ['tabs', 'groups', 'items', 'feeds', 'entries', 'ignored', 'dials'];

// The export file in text, or null when it is not one.
export function parseExport(text) {
  try {
    const data = JSON.parse(text);
    return data?.format === 'capsa' ? data : null;
  } catch {
    return null;
  }
}

// The number of records of each kind in an export file ({tabs, groups, items, feeds, entries, ignored, dials}).
export function exportCounts(data) {
  return Object.fromEntries(KINDS.map((k) => [k, Array.isArray(data[k]) ? data[k].length : 0]));
}

// "3 tabs, 1 group with 5 pages, 2 feeds with 40 entries, 1 ignored site, 4 speed dials" of the counts.
export function countsText(n) {
  const count = (c, one, many) => `${c || 0} ${c === 1 ? one : many}`;
  return [count(n.tabs, 'tab', 'tabs'),
    `${count(n.groups, 'group', 'groups')} with ${count(n.items, 'page', 'pages')}`,
    `${count(n.feeds, 'feed', 'feeds')} with ${count(n.entries, 'entry', 'entries')}`,
    count(n.ignored, 'ignored site', 'ignored sites'),
    count(n.dials, 'speed dial', 'speed dials')].join(', ');
}
