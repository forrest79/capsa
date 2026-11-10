import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

// The extension cannot load modules from the server; it has copies (make shared).
test('the extension has current copies of the shared modules', () => {
  const web = new URL('../../web/static/js/shared/', import.meta.url);
  const ext = new URL('../../extension/shared/', import.meta.url);
  assert.deepEqual(readdirSync(ext).sort(), readdirSync(web).sort());
  for (const file of readdirSync(web)) {
    assert.equal(readFileSync(new URL(file, ext), 'utf8'), readFileSync(new URL(file, web), 'utf8'), `${file} differs: run make shared`);
  }
});
