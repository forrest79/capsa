// Renders the PNG icons from the SVGs with Playwright's Chromium: node scripts/icons.mjs
import { chromium } from '@playwright/test';
import { readFileSync } from 'node:fs';

const dir = new URL('../web/static/icons/', import.meta.url);
const browser = await chromium.launch();
const page = await browser.newPage();
for (const [svg, png, size] of [['icon.svg', 'icon-192.png', 192], ['icon.svg', 'icon-512.png', 512], ['icon-maskable.svg', 'icon-maskable-512.png', 512]]) {
  await page.setViewportSize({ width: size, height: size });
  const data = readFileSync(new URL(svg, dir)).toString('base64');
  await page.setContent(`<style>html,body{margin:0;background:transparent}</style><img src="data:image/svg+xml;base64,${data}" width="${size}" height="${size}">`);
  await page.screenshot({ path: new URL(png, dir).pathname, omitBackground: true });
}
await browser.close();
