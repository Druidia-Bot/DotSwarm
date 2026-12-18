// A lock file beside the file it guards, and an atomic JSON write, for state that several
// processes on this machine read and write: the findings ledger, the job queues, the control files.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';

const sleepCell = new Int32Array(new SharedArrayBuffer(4));

export function sleepSync(ms) {
  Atomics.wait(sleepCell, 0, 0, ms);
}

/**
 * Run fn while holding <file>.lock. A lock nobody released (a killed process) is taken over once
 * it is stale. When the lock cannot be had in time fn runs anyway, which suits an append where
 * losing the row is worse than a duplicate id; `strict` waits past the stale limit and throws
 * instead, which suits a read-modify-write that must not lose an update.
 */
export function withLock(file, fn, { staleMs = 10_000, strict = false, waitMs = strict ? staleMs + 2000 : 4000 } = {}) {
  const lock = `${file}.lock`;
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + waitMs;
  let held = false;
  while (!held) {
    try {
      fs.writeFileSync(lock, token, { flag: 'wx' });
      held = true;
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) { fs.rmSync(lock, { force: true }); continue; }
      } catch { /* released between the two calls */ }
      if (Date.now() > deadline) {
        if (strict) throw new Error(`could not lock ${file}: another process has held it for ${waitMs}ms`);
        break;
      }
      sleepSync(5 + Math.floor(Math.random() * 15));
    }
  }
  try {
    return fn();
  } finally {
    // The lock may have been taken over while this holder was slow or stalled; only release our own.
    if (held) try { if (fs.readFileSync(lock, 'utf8') === token) fs.rmSync(lock, { force: true }); } catch { /* best effort */ }
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * Write JSON beside the file and rename it into place, so a reader never sees it half written.
 * On Windows the rename fails while another process has the file open. That usually passes in
 * milliseconds, but a reader in a tight loop can hold it longer, so the rename is retried for up
 * to a second and a half before giving up.
 */
export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  const deadline = Date.now() + 1500;
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (Date.now() > deadline || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
        throw error;
      }
      sleepSync(Math.min(50, 5 * (attempt + 1)));
    }
  }
}
