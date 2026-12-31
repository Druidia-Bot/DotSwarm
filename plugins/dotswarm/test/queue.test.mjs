import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-queue-test-'));
const { JobQueue, driverAlive, jobCounts } = await import('../src/queue.mjs');

const t0 = Date.parse('2026-12-18T12:00:00.000Z');
const at = (seconds) => t0 + seconds * 1000;
const job = (queue, id) => queue.read().jobs.find((j) => j.id === id);
const make = (options = {}) => JobQueue.create({ workspace: os.tmpdir(), leaseMs: 60_000, ...options });

test('jobs are leased one attempt at a time, in order, and persist on disk', () => {
  const queue = make({ settings: { mode: 'build' }, concurrency: 3 });
  assert.match(queue.id, /^q-\d{12}-[0-9a-f]{8}$/);
  assert.deepEqual(queue.add([{ objective: 'one' }, { objective: 'two' }, { objective: 'three' }]), ['j-001', 'j-002', 'j-003']);
  assert.deepEqual(jobCounts(queue.read().jobs), { pending: 3, running: 0, done: 0, failed: 0, cancelled: 0 });

  const [first, second] = queue.lease('a', { limit: 2, now: t0 });
  assert.deepEqual([first.id, first.attempts, first.lease.owner], ['j-001', 1, 'a']);
  assert.equal(second.id, 'j-002');
  assert.deepEqual(queue.lease('b', { limit: 5, now: t0 }).map((j) => j.id), ['j-003'], 'a leased job is not handed out twice');
  assert.deepEqual(queue.lease('b', { now: t0 }), []);
  assert.deepEqual(jobCounts(queue.read().jobs), { pending: 0, running: 3, done: 0, failed: 0, cancelled: 0 });

  // Another process opening the same queue sees the same state.
  const again = JobQueue.open(queue.id);
  assert.equal(job(again, 'j-002').lease.owner, 'a');
  assert.deepEqual(JobQueue.ids(), [queue.id]);
  assert.throws(() => JobQueue.open('q-000000000000-nope'), /unknown queue/);
  assert.throws(() => new JobQueue('../../etc'), /unknown queue/);
});

test('a lease that is not renewed expires: the job goes back, and fails for good when its attempts are spent', () => {
  const queue = make({ maxAttempts: 2 });
  queue.add([{ objective: 'kept alive' }, { objective: 'abandoned' }]);
  assert.equal(queue.beat('a', { now: t0 }), null, 'nobody beats a queue they have not claimed');
  assert.equal(queue.claim('a', { now: t0 }), true);
  queue.lease('a', { limit: 1, now: t0 });
  queue.lease('gone', { limit: 1, now: t0 });

  // The live driver beats; its lease moves out, the other one does not.
  assert.deepEqual(queue.beat('a', { now: at(45) }), []);
  assert.equal(job(queue, 'j-001').lease.expiresAt, new Date(at(105)).toISOString());
  assert.deepEqual(queue.beat('a', { now: at(61) }), [{ id: 'j-002', state: 'pending' }]);
  assert.match(job(queue, 'j-002').lastError, /lease expired/);
  assert.equal(job(queue, 'j-002').attempts, 1, 'the lost attempt counts');

  // Leased and lost a second time: out of attempts, failed, and given a sequence number.
  assert.equal(queue.lease('gone', { now: at(62) })[0].attempts, 2);
  assert.deepEqual(queue.beat('a', { now: at(200) }), [{ id: 'j-002', state: 'failed' }]);
  assert.deepEqual([job(queue, 'j-002').state, job(queue, 'j-002').seq], ['failed', 1]);
  assert.deepEqual(queue.lease('a', { now: at(201) }), [], 'a failed job is not leased again');
  assert.equal(job(queue, 'j-001').state, 'leased');
});

test('a queue has one driver: a dead one is replaced and gives up its leases at once, a live one is left alone', () => {
  const queue = make();
  queue.add([{ objective: 'x' }]);
  // As a process that has since died left it: the driver record and a lease that has not expired yet.
  queue.claim('dead:1', { now: t0 });
  queue.lease('dead:1', { now: t0 });
  const data = queue.read();
  data.driver.pid = 2 ** 22 + 7;
  fs.writeFileSync(queue.file, JSON.stringify(data));

  assert.equal(queue.claim('next', { now: at(1) }), true);
  assert.equal(queue.read().driver.owner, 'next');
  const taken = job(queue, 'j-001');
  assert.deepEqual([taken.state, taken.attempts, taken.lastError], ['pending', 1, 'the process running this job went away']);
  assert.equal(queue.beat('dead:1', { now: at(2) }), null, 'the replaced driver is told it no longer drives');

  // Two sessions that both found the dead driver: the second to ask is refused, under the same lock.
  const live = queue.read();
  live.driver = { owner: 'other-session', pid: process.ppid, heartbeatAt: new Date(at(2)).toISOString() };
  fs.writeFileSync(queue.file, JSON.stringify(live));
  assert.equal(queue.claim('late', { now: at(3) }), false);
  assert.equal(queue.read().driver.owner, 'other-session');
  assert.equal(queue.claim('late', { now: at(120) }), true, 'until that one stops beating too');

  const now = Date.now();
  assert.equal(driverAlive({ pid: process.pid, heartbeatAt: new Date(now).toISOString() }, now), true);
  assert.equal(driverAlive({ pid: process.pid, heartbeatAt: new Date(now - 60_000).toISOString() }, now), false, 'a driver that stopped beating is gone');
  assert.equal(driverAlive({ pid: 2 ** 22 + 7, heartbeatAt: new Date(now).toISOString() }, now), false, 'so is one whose process is gone');
  assert.equal(driverAlive(null, now), false);
});

test('release retries with a delay, refunds an attempt the job did not cause, or ends it', () => {
  const queue = make({ maxAttempts: 2 });
  queue.add([{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }, { objective: 'd' }]);
  queue.lease('me', { limit: 4, now: t0 });

  // An ordinary failure waits out its delay, then is tried once more.
  assert.equal(queue.release('j-001', 'me', { error: 'runtime exited', delayMs: 5000, now: t0, tokens: { input: 10, output: 2, cacheRead: 100 } }), 'pending');
  assert.deepEqual(queue.lease('me', { now: at(4) }), []);
  assert.equal(queue.lease('me', { now: at(5) })[0].id, 'j-001');
  assert.equal(queue.release('j-001', 'me', { error: 'again', tokens: { input: 5, output: 1, cacheRead: 0 } }), 'failed');
  assert.deepEqual(job(queue, 'j-001').tokens, { input: 15, output: 3, cacheRead: 100 }, 'what failed attempts spent is kept');

  // No free slot, a halt, an empty balance: the job is not at fault and keeps its attempt.
  assert.equal(queue.release('j-002', 'me', { error: 'no free slot', refund: true }), 'pending');
  assert.equal(job(queue, 'j-002').attempts, 0);
  // A job stopped at its token limit is not tried again.
  assert.equal(queue.release('j-003', 'me', { error: 'token budget reached', final: true }), 'failed');
  assert.equal(job(queue, 'j-003').attempts, 1);
  // A job whose swarm was stopped by hand is cancelled, and reported like any other ending.
  assert.equal(queue.release('j-004', 'me', { cancel: true, error: 'stopped' }), 'cancelled');
  assert.ok(job(queue, 'j-004').seq > 0 && job(queue, 'j-004').endedAt);
  assert.equal(queue.release('j-004', 'me', {}), null, 'and cannot be released twice');
  assert.equal(queue.release('j-002', 'someone-else', {}), null, 'only the lease holder releases');
  assert.deepEqual(jobCounts(queue.read().jobs), { pending: 1, running: 0, done: 0, failed: 2, cancelled: 1 });
});

test('stopping a queue cancels its running jobs in the same write, so none is left leased or pending', () => {
  const queue = make();
  queue.add([{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }]);
  queue.claim('me', { now: t0 });
  queue.lease('me', { limit: 2, now: t0 });
  assert.deepEqual(queue.stop(), [{ id: 'j-001', owner: 'me' }, { id: 'j-002', owner: 'me' }], 'the caller is told which swarms to stop');
  assert.deepEqual([jobCounts(queue.read().jobs), queue.read().driver], [{ pending: 0, running: 0, done: 0, failed: 0, cancelled: 3 }, null]);
  assert.equal(job(queue, 'j-001').lastError, 'the queue was stopped while this job was running');
  assert.equal(job(queue, 'j-003').lastError, 'the queue was stopped before this job started');
  assert.deepEqual(queue.read().jobs.map((j) => j.seq), [1, 2, 3], 'each is reported once, like any other job that ended');
  assert.ok(queue.read().jobs.every((j) => Date.parse(j.endedAt) > 0 && !j.lease));

  // A swarm that fails just as the queue closes has nothing left to give back, and what it spent is still recorded.
  assert.equal(queue.release('j-001', 'me', { error: 'runtime exited', delayMs: 5000, now: t0 }), null);
  queue.noteTokens('j-001', { input: 7, output: 1, cacheRead: 20 });
  queue.handBack('me');
  assert.deepEqual([job(queue, 'j-001').state, job(queue, 'j-001').tokens], ['cancelled', { input: 7, output: 1, cacheRead: 20 }]);
  assert.deepEqual(queue.lease('me', { limit: 5, now: at(10) }), [], 'a stopped queue hands out nothing');
  assert.equal(queue.claim('me', { now: at(10) }), false, 'and has no driver');
});

test('complete is accepted from the lease holder, or from the last attempt\'s swarm if nobody took the job since', () => {
  const queue = make();
  queue.add([{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }]);
  queue.lease('me', { limit: 3, now: t0 });
  for (const id of ['j-001', 'j-002', 'j-003']) queue.setSwarm(id, 'me', `sw-${id}`);

  assert.equal(queue.complete('j-001', 'me', { swarmId: 'sw-j-001', summary: 'ok' }, { tokens: { input: 1, output: 1, cacheRead: 1 } }), true);
  assert.deepEqual([job(queue, 'j-001').state, job(queue, 'j-001').seq, job(queue, 'j-001').result.summary], ['done', 1, 'ok']);
  assert.equal(queue.complete('j-002', 'thief', { swarmId: 'sw-x' }), false);

  // The lease lapsed while the swarm was finishing; its result still counts.
  assert.equal(queue.claim('other', { now: at(120) }), true);
  assert.equal(job(queue, 'j-002').state, 'pending');
  assert.equal(queue.complete('j-002', 'me', { swarmId: 'sw-j-002', summary: 'late' }), true);
  assert.equal(job(queue, 'j-002').state, 'done');
  // But not once someone else is running the job again.
  queue.lease('other', { now: at(121) });
  assert.equal(queue.complete('j-003', 'me', { swarmId: 'sw-j-003' }), false);
});

test('complete is refused for a job with no attempt, or from a swarm superseded by redo', () => {
  const untouched = make();
  untouched.add([{ objective: 'never leased' }]);
  assert.equal(untouched.complete('j-001', 'anyone', { summary: 'no swarm behind this' }), false);
  assert.deepEqual([job(untouched, 'j-001').state, job(untouched, 'j-001').seq], ['pending', undefined]);

  const queue = make();
  queue.add([{ objective: 'a' }]);
  queue.lease('me', { now: t0 });
  queue.setSwarm('j-001', 'me', 'sw-old');
  queue.complete('j-001', 'me', { swarmId: 'sw-old', summary: 'old' }, { now: t0 });
  assert.deepEqual(queue.redo(['j-001']), ['j-001']);
  // The superseded swarm's late report must not finish the fresh job it was redone as.
  assert.equal(queue.complete('j-001', 'me', { swarmId: 'sw-old', summary: 'late' }), false);
  assert.deepEqual([job(queue, 'j-001').state, job(queue, 'j-001').fresh, job(queue, 'j-001').seq], ['pending', true, undefined]);
});

test('a finished job can be put back to be redone, and a stopped queue takes nothing more', () => {
  const queue = make();
  queue.add([{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }]);
  queue.lease('me', { limit: 2, now: t0 });
  queue.setSwarm('j-001', 'me', 'sw-1');
  queue.complete('j-001', 'me', { swarmId: 'sw-1', patch: '/p' });
  queue.setMerged('j-001', { status: 'conflict' });

  assert.deepEqual(queue.redo(['j-001', 'j-002', 'j-999']), ['j-001'], 'only finished jobs are redone');
  const redone = job(queue, 'j-001');
  assert.deepEqual([redone.state, redone.attempts, redone.fresh, redone.superseded, redone.result, redone.merged], ['pending', 0, true, ['sw-1'], undefined, undefined]);
  queue.lease('me', { now: at(1) });
  queue.setSwarm('j-001', 'me', 'sw-2');
  assert.equal(job(queue, 'j-001').fresh, undefined, 'once it has a new swarm it is an ordinary attempt again');

  // A clean shutdown hands leases back at no cost; stopping cancels what has not started.
  queue.claim('me', { now: at(2) });
  queue.handBack('me');
  assert.deepEqual([job(queue, 'j-002').state, job(queue, 'j-002').attempts, queue.read().driver], ['pending', 0, null]);
  queue.lease('me', { limit: 1, now: at(3) });
  assert.deepEqual(queue.stop().map((j) => j.id), ['j-001']);
  assert.deepEqual(jobCounts(queue.read().jobs), { pending: 0, running: 0, done: 0, failed: 0, cancelled: 3 });
  assert.deepEqual(queue.lease('me', { limit: 5, now: at(4) }), []);
  assert.throws(() => queue.add([{ objective: 'late' }]), /is stopped/);
  assert.throws(() => queue.redo(['j-001']), /is stopped/);
});
