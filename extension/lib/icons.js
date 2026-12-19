// Large icons of a page for the speed dial tiles (pure, unit tested in tests/js/icons.test.js).

const MIN_SIZE = 48; // a tile shows its icon at 48 px

// The largest size of a sizes attribute ("16x16 32x32" → 32; "any" → Infinity; 0 when none).
function maxSize(sizes) {
  if (/\bany\b/i.test(sizes)) return Infinity;
  return Math.max(0, ...[...sizes.matchAll(/(\d+)x(\d+)/gi)].map((m) => Math.min(+m[1], +m[2])));
}

// The value of an attribute of an HTML tag (null when it has none).
function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/&amp;/g, '&') : null;
}

// The icon URLs to try for a page, best first: the icons its HTML (fetched from pageUrl, after redirects) declares
// that are large enough (SVG, apple-touch-icon, sized icons), then /apple-touch-icon.png of the site (often there
// without being declared), then the smaller declared icons.
export function iconCandidates(html, pageUrl) {
  const found = [];
  for (const [tag] of html.matchAll(/<link\s[^>]*>/gi)) {
    const rel = (attr(tag, 'rel') || '').toLowerCase().split(/\s+/);
    const href = attr(tag, 'href');
    if (!href) continue;
    const sizes = attr(tag, 'sizes') || '';
    let size;
    if (rel.includes('apple-touch-icon') || rel.includes('apple-touch-icon-precomposed')) {
      size = maxSize(sizes) || 180;
    } else if (rel.includes('icon')) {
      const svg = attr(tag, 'type') === 'image/svg+xml' || /\.svg(\?|#|$)/i.test(href);
      size = svg ? Infinity : maxSize(sizes) || 16; // an icon without sizes is usually favicon.ico
    } else {
      continue;
    }
    let url;
    try {
      url = new URL(href, pageUrl).href;
    } catch {
      continue;
    }
    if (/^https?:/i.test(url) || url.startsWith('data:image/')) found.push({ url, size });
  }
  found.sort((a, b) => b.size - a.size);
  const touch = { url: new URL('/apple-touch-icon.png', pageUrl).href, size: MIN_SIZE };
  const list = [...found.filter((f) => f.size >= MIN_SIZE), touch, ...found.filter((f) => f.size < MIN_SIZE)];
  return [...new Set(list.map((f) => f.url))];
}
