import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const dirs = [];

// Runs once every test in the importing file and its t.after hooks are done, so swarms are shut
// down by then. On Windows a child that just exited can hold files briefly, hence the retries.
after(() => {
  const errors = [];
  for (const dir of dirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, `temp directories left behind: ${errors.map((e) => e.message).join('; ')}`);
});

// A fresh directory under the OS temp directory, removed when the test file finishes.
export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
