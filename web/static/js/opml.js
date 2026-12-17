// OPML (feed list export of feed readers) → [{url, name}], and the feeds → an OPML document for other readers. A small attribute parser, so it runs without a DOM
// (also in the unit tests); nested outlines (folders) are flattened.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function attributes(tag) {
  const attrs = {};
  for (const m of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[m[1].toLowerCase()] = decode(m[2] ?? m[3]);
  return attrs;
}

// Returns the feeds of an OPML document; outlines without an http(s) xmlUrl are skipped, duplicates removed.
export function opmlFeeds(text) {
  const feeds = [];
  const seen = new Set();
  for (const m of text.matchAll(/<outline\b([^>]*)>/gi)) {
    const a = attributes(m[1]);
    const url = (a.xmlurl || '').trim();
    if (!/^https?:\/\/[^/]/i.test(url) || seen.has(url)) continue;
    seen.add(url);
    feeds.push({ url, name: (a.title || a.text || '').trim() });
  }
  return feeds;
}

function escape(s) {
  return String(s).replace(/[&<>"]/g, (c) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[c]};`);
}

// Returns an OPML 2.0 document of the feeds ([{url, name, site?}]), one flat outline per feed.
export function opmlDocument(feeds, date = new Date()) {
  const outlines = feeds.map((f) => `    <outline type="rss" text="${escape(f.name)}" title="${escape(f.name)}" xmlUrl="${escape(f.url)}"` +
    (f.site ? ` htmlUrl="${escape(f.site)}"` : '') + '/>\n').join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head>
    <title>Capsa feeds</title>
    <dateCreated>${date.toUTCString()}</dateCreated>
  </head>
  <body>
${outlines}  </body>
</opml>
`;
}
