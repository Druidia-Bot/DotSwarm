import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-control-test-'));
delete process.env.DOTSWARM_MAX_SWARMS;
const { ROOT, controlDir, limitOf, maxSwarms } = await import('../src/config.mjs');
const control = await import('../src/control.mjs');
const lock = await import('../src/lock.mjs');

test('the halt switch is a file any process can set, read, and clear', () => {
  assert.equal(control.readHalt(), null);
  const halt = control.setHalt('spend is out of hand');
  assert.equal(halt.reason, 'spend is out of hand');
  assert.equal(control.readHalt().since, halt.since);
  assert.ok(fs.existsSync(path.join(controlDir(), 'halt.json')));
  assert.equal(control.clearHalt().reason, 'spend is out of hand');
  assert.equal(control.readHalt(), null);
  assert.equal(control.clearHalt(), null);
});

test('runtime slots cap what is open on the machine, and slots of dead processes do not count', () => {
  assert.equal(maxSwarms(), 8);
  process.env.DOTSWARM_MAX_SWARMS = '2';
  try {
    assert.deepEqual(control.acquireSlot('sw-a'), { ok: true });
    assert.deepEqual(control.acquireSlot('sw-b'), { ok: true });
    assert.deepEqual(control.acquireSlot('sw-a'), { ok: true }, 'taking a slot twice is the same slot');
    assert.deepEqual(control.acquireSlot('sw-c'), { ok: false, limit: 2, live: ['sw-a', 'sw-b'] });
    control.releaseSlot('sw-a');
    assert.deepEqual(control.acquireSlot('sw-c'), { ok: true });
    assert.deepEqual(control.liveSlots(), ['sw-b', 'sw-c']);

    // A slot left by a process that is gone, one whose heartbeat went stale, and one carrying our own
    // pid that this process never took are all cleared rather than counted.
    const slots = path.join(controlDir(), 'slots');
    fs.writeFileSync(path.join(slots, 'sw-dead.json'), JSON.stringify({ pid: 2 ** 22 + 7, heartbeatAt: new Date().toISOString() }));
    fs.writeFileSync(path.join(slots, 'sw-stale.json'), JSON.stringify({ pid: process.ppid, heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString() }));
    fs.writeFileSync(path.join(slots, 'sw-reused-pid.json'), JSON.stringify({ pid: process.pid, heartbeatAt: new Date().toISOString() }));
    assert.deepEqual(control.liveSlots(), ['sw-b', 'sw-c']);
    assert.deepEqual(fs.readdirSync(slots).sort(), ['sw-b.json', 'sw-c.json']);
    // Another live server process's slot does count.
    fs.writeFileSync(path.join(slots, 'sw-other.json'), JSON.stringify({ pid: process.ppid, heartbeatAt: new Date().toISOString() }));
    control.releaseSlot('sw-b');
    assert.deepEqual(control.acquireSlot('sw-d'), { ok: false, limit: 2, live: ['sw-c', 'sw-other'] });
    fs.rmSync(path.join(slots, 'sw-other.json'));
    control.releaseSlot('sw-c');
    assert.deepEqual(control.liveSlots(), []);
  } finally {
    delete process.env.DOTSWARM_MAX_SWARMS;
  }
});

test('a provider that pushes back holds new work, and concurrency recovers only after a quiet spell', () => {
  const t0 = Date.parse('2026-12-18T12:00:00.000Z');
  const at = (seconds) => t0 + seconds * 1000;
  assert.equal(control.providerHold(t0), null);
  assert.equal(control.noteProviderTrouble('something-else', t0), null);

  const first = control.noteProviderTrouble('rate-limit', t0);
  assert.deepEqual([first.kind, first.level, first.until], ['rate-limit', 1, new Date(at(20)).toISOString()]);
  assert.equal(control.providerHold(at(5)).active, true);
  // Every running swarm reports the same incident; it is one hold, not one per report.
  assert.equal(control.noteProviderTrouble('rate-limit', at(5)).until, first.until);
  assert.deepEqual(control.providerHold(at(30)), { kind: 'rate-limit', until: first.until, level: 1, active: false });
  assert.equal(control.throttled(8, control.providerHold(at(30))), 4);

  // Pushed back again soon after: a longer hold and fewer at a time.
  const second = control.noteProviderTrouble('rate-limit', at(60));
  assert.deepEqual([second.level, second.until], [2, new Date(at(100)).toISOString()]);
  assert.equal(control.throttled(8, control.providerHold(at(70))), 2);
  assert.equal(control.throttled(1, control.providerHold(at(70))), 1, 'never below one');

  // An empty balance overrides a rate-limit hold and waits much longer.
  const quota = control.noteProviderTrouble('quota', at(70));
  assert.equal(quota.kind, 'quota');
  assert.ok(Date.parse(quota.until) - at(70) >= 10 * 60_000);
  assert.equal(control.noteProviderTrouble('rate-limit', at(80)).kind, 'quota', 'a rate limit during a quota hold changes nothing');

  // Quiet for ten minutes after the hold ended: back to full concurrency.
  const quiet = Date.parse(quota.until) + 10 * 60_000 + 1;
  assert.equal(control.providerHold(quiet), null);
  assert.equal(control.throttled(8, control.providerHold(quiet)), 8);
  assert.equal(control.noteProviderTrouble('rate-limit', quiet).level, 1);
  control.clearProviderHold();
  assert.equal(control.providerHold(quiet), null);
});

test('a limit comes from the caller, then the user\'s environment, then the built-in default', () => {
  delete process.env.DOTSWARM_TOKEN_BUDGET;
  assert.equal(limitOf(undefined, 'DOTSWARM_TOKEN_BUDGET'), null);
  assert.equal(limitOf(undefined, 'DOTSWARM_TOKEN_BUDGET', 200), 200);
  assert.equal(limitOf(50, 'DOTSWARM_TOKEN_BUDGET', 200), 50);
  assert.equal(limitOf(0, 'DOTSWARM_TOKEN_BUDGET', 200), null, 'zero from the caller lifts the limit');
  process.env.DOTSWARM_TOKEN_BUDGET = '1000';
  try {
    assert.equal(limitOf(undefined, 'DOTSWARM_TOKEN_BUDGET', 200), 1000);
    assert.equal(limitOf(50, 'DOTSWARM_TOKEN_BUDGET', 200), 50);
    assert.equal(limitOf(0, 'DOTSWARM_TOKEN_BUDGET', 200), null);
  } finally {
    delete process.env.DOTSWARM_TOKEN_BUDGET;
  }
});

test('a lock taken over after going stale is not released by its previous holder', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-lock-test-'));
  const file = path.join(dir, 'ledger.jsonl');
  const lockFile = `${file}.lock`;
  const marker = path.join(dir, 'marker');
  const childFile = path.join(dir, 'holder.mjs');
  const lockUrl = pathToFileURL(path.join(ROOT, 'src', 'lock.mjs')).href;
  fs.writeFileSync(childFile, `import fs from 'node:fs';
const { withLock, sleepSync } = await import(${JSON.stringify(lockUrl)});
const [file, marker] = process.argv.slice(2);
try {
  withLock(file, () => {
    fs.writeFileSync(marker + '.held', '');
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(marker + '.release') && Date.now() < deadline) sleepSync(5);
    throw new Error('holder failed on purpose');
  }, { staleMs: 100, waitMs: 5000, strict: true });
  fs.writeFileSync(marker + '.done', 'returned');
} catch (error) {
  fs.writeFileSync(marker + '.done', 'thrown: ' + error.message);
}
`);
  const child = spawn(process.execPath, [childFile, file, marker], { stdio: 'inherit' });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`holder exited ${code ?? signal}`))));
  });
  exited.catch(() => {});
  try {
    const ready = Date.now() + 5000;
    while (!fs.existsSync(`${marker}.held`) && Date.now() < ready) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(fs.existsSync(`${marker}.held`), 'the first holder took the lock');
    while (Date.now() - fs.statSync(lockFile).mtimeMs <= 130) await new Promise((resolve) => setTimeout(resolve, 10));
    let lockStillHeld = false;
    const result = lock.withLock(file, () => {
      fs.writeFileSync(`${marker}.release`, '');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(`${marker}.done`) && Date.now() < deadline) lock.sleepSync(5);
      // The old holder has finished (and thrown) by now; its release must not remove this lock.
      lockStillHeld = fs.existsSync(lockFile);
      return 'new holder';
    }, { staleMs: 100, waitMs: 5000, strict: true });
    await exited;
    assert.equal(result, 'new holder');
    assert.equal(fs.readFileSync(`${marker}.done`, 'utf8'), 'thrown: holder failed on purpose');
    assert.equal(lockStillHeld, true, 'the previous holder released the new holder\'s lock');
    assert.equal(fs.existsSync(lockFile), false, 'the new holder releases its own lock');
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a live slot is not deleted by a status read while its heartbeat is renewed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-slot-race-'));
  const marker = path.join(dir, 'marker');
  const childFile = path.join(dir, 'renewer.mjs');
  const id = `sw-live-${process.pid}`;
  const slotFile = path.join(controlDir(), 'slots', `${id}.json`);
  const controlUrl = pathToFileURL(path.join(ROOT, 'src', 'control.mjs')).href;
  fs.writeFileSync(childFile, `import fs from 'node:fs';
const { acquireSlot, releaseSlot, renewSlot } = await import(${JSON.stringify(controlUrl)});
const [id, marker] = process.argv.slice(2);
const slot = acquireSlot(id);
if (!slot.ok) { fs.writeFileSync(marker + '.error', JSON.stringify(slot)); process.exit(2); }
fs.writeFileSync(marker + '.ready', '');
const end = Date.now() + 3000;
while (Date.now() < end) renewSlot(id);
releaseSlot(id);
fs.writeFileSync(marker + '.done', '');
`);
  const child = spawn(process.execPath, [childFile, id, marker], { stdio: 'inherit' });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => (code === 0 ? resolve() : reject(new Error(`renewer exited ${code ?? signal}`))));
  });
  exited.catch(() => {});
  try {
    const ready = Date.now() + 5000;
    while (!fs.existsSync(`${marker}.ready`) && !fs.existsSync(`${marker}.error`) && Date.now() < ready) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(!fs.existsSync(`${marker}.error`), 'the child took the slot');
    assert.ok(fs.existsSync(`${marker}.ready`), 'the child started renewing the slot');
    let checks = 0;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      checks += 1;
      assert.ok(control.liveSlots().includes(id), `the live slot vanished after ${checks} status reads`);
      assert.ok(fs.existsSync(slotFile), `the live slot file was deleted after ${checks} status reads`);
    }
    assert.ok(checks > 0, 'the status reader ran');
    await exited;
    assert.equal(control.liveSlots().includes(id), false, 'the slot is gone once its owner released it');
  } finally {
    child.kill();
    fs.rmSync(slotFile, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
