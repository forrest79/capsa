import { test } from 'node:test';
import assert from 'node:assert/strict';
import { iconCandidates } from '../../extension/lib/icons.js';

test('iconCandidates: large declared icons first, then /apple-touch-icon.png, then small ones', () => {
  const html = `<html><head>
    <link rel="stylesheet" href="/style.css">
    <link rel="icon" href="/favicon.ico">
    <link rel="shortcut icon" type="image/png" sizes="16x16 32x32" href="icons/32.png">
    <LINK REL='apple-touch-icon' HREF='/touch.png?v=1&amp;x=2'>
    <link rel="icon" sizes="192x192" href="https://cdn.example/192.png">
    <link rel="mask-icon" href="/mask.svg">
    <link rel="icon" href="javascript:alert(1)">
  </head></html>`;
  assert.deepEqual(iconCandidates(html, 'https://a.example/app/page'), [
    'https://cdn.example/192.png',
    'https://a.example/touch.png?v=1&x=2',
    'https://a.example/apple-touch-icon.png',
    'https://a.example/app/icons/32.png',
    'https://a.example/favicon.ico',
  ]);
});

test('iconCandidates: an SVG icon is the best; a page without icons gets /apple-touch-icon.png', () => {
  assert.deepEqual(iconCandidates('<link rel="apple-touch-icon" sizes="180x180" href="/t.png"><link rel="icon" href="/i.svg">', 'https://b.example/'),
    ['https://b.example/i.svg', 'https://b.example/t.png', 'https://b.example/apple-touch-icon.png']);
  assert.deepEqual(iconCandidates('<link rel="icon" type="image/svg+xml" href="/logo">', 'https://b.example/'),
    ['https://b.example/logo', 'https://b.example/apple-touch-icon.png']);
  assert.deepEqual(iconCandidates('<p>no icons</p>', 'https://c.example/x'), ['https://c.example/apple-touch-icon.png']);
  assert.deepEqual(iconCandidates('<link rel="apple-touch-icon" href="/apple-touch-icon.png">', 'https://c.example/'), ['https://c.example/apple-touch-icon.png']);
});
