// Renders the PNG icons from the SVGs with Playwright's Chromium: node scripts/icons.mjs
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const dir = new URL('../web/static/icons/', import.meta.url);
const ext = new URL('../extension/icons/', import.meta.url);
const browser = await chromium.launch();
const page = await browser.newPage();
const icons = [['icon.svg', new URL('icon-192.png', dir), 192], ['icon.svg', new URL('icon-512.png', dir), 512], ['icon-maskable.svg', new URL('icon-maskable-512.png', dir), 512]];
for (const size of [16, 32, 48, 128]) icons.push(['icon.svg', new URL(`icon-${size}.png`, ext), size]);
for (const [svg, png, size] of icons) {
  await page.setViewportSize({ width: size, height: size });
  const data = readFileSync(new URL(svg, dir)).toString('base64');
  await page.setContent(`<style>html,body{margin:0;background:transparent}</style><img src="data:image/svg+xml;base64,${data}" width="${size}" height="${size}">`);
  await page.screenshot({ path: png.pathname, omitBackground: true });
}
await browser.close();
