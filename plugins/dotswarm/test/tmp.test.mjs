import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

test('every test makes its temp directories with tempDir, which removes them', () => {
  const here = new URL('./', import.meta.url);
  const direct = /mkdtemp(Sync)?\(\s*path\.join\(\s*os\.tmpdir\(\)/;
  assert.match(fs.readFileSync(new URL('tmp.mjs', here), 'utf8'), direct, 'the pattern still recognises a direct call');
  const offenders = fs.readdirSync(here).filter((f) => f.endsWith('.test.mjs') && direct.test(fs.readFileSync(new URL(f, here), 'utf8')));
  assert.deepEqual(offenders, []);
});
