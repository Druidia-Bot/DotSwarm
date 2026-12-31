import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-test-'));
for (const name of ['DOTSWARM_MAX_SWARMS', 'DOTSWARM_TOKEN_BUDGET', 'DOTSWARM_MAX_MINUTES']) delete process.env[name];
const { review } = await import('../src/outcomes.mjs');
function acceptPatches(runner) {
  for (const { result } of runner.queue.read().jobs) {
    if (result?.patch) review({ swarm_id: result.swarmId, stage: 'accepted', revision: result.revision, evidence: 'Fixture verified', resolution: 'Fixture findings checked' });
  }
}
const { SwarmManager } = await import('../src/swarm-manager.mjs');
const { DshClient } = await import('../src/dsh-client.mjs');
const { QueueManager, QueueRunner, normalizeQueue } = await import('../src/queue-runner.mjs');
const { JobQueue } = await import('../src/queue.mjs');
const control = await import('../src/control.mjs');
const { LIMITS, queuesDir } = await import('../src/config.mjs');
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-dsh.mjs');

/** A launch that runs the fake runtime in the mode `pick(n)` gives for the nth runtime started. */
const launcher = (pick) => {
  let started = 0;
  return ({ swarm, patchFile }) => new DshClient({
    command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
    env: { ...process.env, FAKE_DSH_MODE: pick(++started) }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
  });
};

function fleet(t, pick = () => 'normal', options = {}) {
  const swarms = new SwarmManager({ launch: launcher(pick) });
  const queues = new QueueManager(swarms, { tickMs: 100, retryDelayMs: 20, ...options });
  t.after(async () => {
    queues.shutdownAll();
    await swarms.shutdownAll();
    control.clearHalt();
    control.clearProviderHold();
  });
  return { swarms, queues };
}

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-repo-'));
  const run = (args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' }).toString();
  run(['init', '-q']);
  run(['config', 'user.email', 't@example.com']);
  run(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  return { dir, run };
}

const job = (runner, id) => runner.queue.read().jobs.find((j) => j.id === id);
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await sleep(20);
  }
  return false;
}

test('a queue fans jobs out to swarms a few at a time and merges their patches into one checkout', async (t) => {
  const { dir, run } = tempGitRepo();
  const { swarms, queues } = fleet(t);
  const { runner, jobIds } = queues.create({
    workspace: dir, concurrency: 2, context: 'Follow the pattern in README.md.', acceptance_criteria: ['the file exists'],
    jobs: [1, 2, 3, 4, 5].map((n) => ({ objective: `FAKE_WRITE pages/p${n}.txt page-${n}`, write_scopes: [`pages/p${n}.txt`], acceptance_criteria: [`p${n} is right`] })),
  });
  assert.deepEqual(jobIds, ['j-001', 'j-002', 'j-003', 'j-004', 'j-005']);
  let peak = 0;
  runner.on('change', () => { peak = Math.max(peak, runner.running.size); });

  assert.equal(await runner.waitForAttention(30_000), 'drained');
  assert.equal(peak, 2, 'never more than the queue\'s concurrency at once');
  const status = runner.status({ sinceSeq: 0 });
  assert.equal(status.state, 'drained');
  assert.deepEqual(status.counts, { pending: 0, running: 0, done: 5, failed: 0, cancelled: 0 });
  assert.deepEqual([status.running, status.questions, status.latestSeq, status.unmerged], [[], [], 5, 5]);
  assert.equal(status.finished.length, 5);
  const row = status.finished.find((r) => r.job === 'j-003');
  assert.deepEqual([row.state, row.title, row.summary, row.changedFiles], ['done', 'FAKE_WRITE pages/p3.txt page-3', 'All done.', 1]);
  assert.equal(status.cost.tokens.input, 5 * 600, 'what every job spent adds up');
  assert.deepEqual(runner.status({ sinceSeq: 5 }).finished, [], 'a finished job is reported once');
  assert.equal(runner.status().finished.length, 5);

  // Each job ran as its own swarm in its own worktree, briefed as one of several, and was stopped when done.
  const first = swarms.get(job(runner, 'j-001').result.swarmId);
  assert.equal(first.phase, 'stopped');
  assert.equal(first.status().job, `${runner.queue.id}/j-001`);
  assert.match(first.branch, /^swarm\/sw-/);
  const prompt = fs.readFileSync(path.join(first.dir, 'lead-prompt.md'), 'utf8');
  assert.match(prompt, new RegExp(`PARALLEL JOB\\nThis swarm is job j-001 of queue ${runner.queue.id}`));
  assert.match(prompt, /Write only inside: pages\/p1\.txt\./);
  assert.match(prompt, /LIMITS\nThis swarm is stopped at 200,000,000 tokens[^\n]* or 120 minutes of work/);
  assert.match(prompt, /- the file exists\n- p1 is right/);
  assert.match(prompt, /Follow the pattern in README\.md\./);
  assert.deepEqual(control.liveSlots(), [], 'no runtime is left open');
  assert.ok(!fs.existsSync(path.join(dir, 'pages')), 'the checkout is untouched until the merge');

  assert.equal((await runner.merge()).conflicts.filter((c) => c.status === 'review').length, 5);
  assert.ok(!fs.existsSync(path.join(dir, 'pages')));
  acceptPatches(runner);
  const merged = await runner.merge();
  assert.deepEqual(merged, { applied: jobIds, conflicts: [], nothingToApply: [] });
  for (const n of [1, 2, 3, 4, 5]) assert.equal(read(dir, `pages/p${n}.txt`), `page-${n}\n`);
  assert.equal(run(['branch', '--list', 'swarm/*']).trim(), '', 'applied jobs leave no worktree or branch behind');
  assert.equal(run(['log', '--oneline']).trim().split('\n').length, 1, 'nothing was committed');
  assert.equal(runner.status().unmerged, 0);
  assert.deepEqual(await runner.merge(), { applied: [], conflicts: [], nothingToApply: [] }, 'merging twice applies nothing twice');

  // More jobs can join, and the queue can be closed.
  assert.deepEqual(queues.add(runner.queue.id, [{ objective: 'FAKE_WRITE pages/p6.txt page-6' }]).jobIds, ['j-006']);
  assert.equal(await runner.waitForAttention(30_000, { sinceSeq: 5 }), 'drained');
  const stopped = await runner.stop({ removeWorktrees: 'all' });
  assert.deepEqual([stopped.state, stopped.counts.done, stopped.worktreesClearedForJobs], ['stopped', 6, 6]);
  assert.equal(run(['branch', '--list', 'swarm/*']).trim(), '');
  assert.throws(() => queues.add(runner.queue.id, [{ objective: 'late' }]), /is stopped/);
  assert.deepEqual(queues.list()[0].state, 'stopped');
});

test('a patch that no longer fits leaves the checkout alone, and the job is redone on top of what was merged', async (t) => {
  const { dir } = tempGitRepo();
  const { queues } = fleet(t);
  const { runner } = queues.create({ workspace: dir, jobs: [{ objective: 'FAKE_WRITE shared.txt from-a' }, { objective: 'FAKE_WRITE shared.txt from-b' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');

  acceptPatches(runner);
  const merged = await runner.merge();
  assert.deepEqual(merged.applied, ['j-001']);
  assert.deepEqual(merged.conflicts.map((c) => [c.job, c.status]), [['j-002', 'conflict']]);
  assert.match(merged.conflicts[0].detail, /shared\.txt/);
  assert.match(merged.hint, /redo_conflicts true/);
  assert.equal(read(dir, 'shared.txt'), 'from-a\n', 'the patch that did not fit changed nothing');
  assert.equal(runner.status().unmerged, 1);

  // Redo: the job starts over in a fresh worktree cut from the checkout as merged.
  const before = job(runner, 'j-002').result.swarmId;
  const again = await runner.merge({ redoConflicts: true });
  assert.deepEqual(again.redone, ['j-002']);
  assert.equal(await runner.waitForAttention(30_000, { sinceSeq: runner.status().latestSeq }), 'drained');
  const redone = job(runner, 'j-002');
  assert.notEqual(redone.result.swarmId, before);
  assert.deepEqual(redone.superseded, [before]);
  acceptPatches(runner);
  assert.deepEqual((await runner.merge()).applied, ['j-002']);
  assert.equal(read(dir, 'shared.txt'), 'from-b\n');
});

test('a job whose swarm dies is put back and continued in its worktree; one that keeps dying fails for good', async (t) => {
  const { dir } = tempGitRepo();
  // The first runtime crashes mid-turn and the second never boots; the rest are healthy.
  const { swarms, queues } = fleet(t, (n) => (n === 1 ? 'die-mid-turn' : 'normal'));
  const { runner } = queues.create({ workspace: dir, concurrency: 1, jobs: [{ objective: 'FAKE_WRITE a.txt a' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  const done = job(runner, 'j-001');
  assert.deepEqual([done.state, done.attempts, done.swarms.length], ['done', 2, 2]);
  const [crashed, continued] = done.swarms.map((id) => swarms.get(id));
  assert.equal(crashed.phase, 'failed');
  assert.match(crashed.error, /runtime exited \(code 7\)/);
  assert.deepEqual(continued.resumed, { kind: 'reattached' }, 'the retry reopened the same Lead session');
  assert.equal(continued.workspace, crashed.workspace, 'in the same worktree, so the work on disk is kept');
  assert.match(fs.readFileSync(path.join(continued.dir, 'lead-prompt.md'), 'utf8'), /An earlier attempt at this job stopped before it finished \(runtime exited/);
  acceptPatches(runner);
  assert.deepEqual((await runner.merge()).applied, ['j-001']);

  const { queues: doomed } = fleet(t, () => 'exit-early');
  const { runner: failing } = doomed.create({ workspace: dir, max_attempts: 2, jobs: [{ objective: 'never boots' }, { objective: 'FAKE_WRITE b.txt b' }] });
  assert.equal(await failing.waitForAttention(30_000, { sinceSeq: 0 }), 'job-failed');
  assert.equal(await failing.waitForAttention(30_000, { sinceSeq: 0 }), 'job-failed', 'it keeps saying so until the cursor moves past it');
  while (failing.status().state !== 'drained') await failing.waitForAttention(30_000, { sinceSeq: failing.status().latestSeq });
  const status = failing.status({ sinceSeq: 0 });
  assert.deepEqual(status.counts, { pending: 0, running: 0, done: 0, failed: 2, cancelled: 0 });
  assert.deepEqual(status.finished.filter((r) => r.state === 'failed').map((r) => r.job).sort(), ['j-001', 'j-002']);
  assert.deepEqual([status.finished[0].state, status.finished[0].attempts], ['failed', 2]);
  assert.match(status.finished[0].error, /boot failure/);
  assert.deepEqual(control.liveSlots(), []);
});

test('a Lead that stops without its report is sent back to finish, and a job over its token limit is not retried', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { queues } = fleet(t, (n) => (n === 1 ? 'no-report' : 'normal'));
  const { runner } = queues.create({ workspace, concurrency: 1, jobs: [{ objective: 'x' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  const done = job(runner, 'j-001');
  assert.deepEqual([done.state, done.attempts, done.result.summary], ['done', 2, 'Steered and done.']);
  assert.deepEqual((await runner.merge()).nothingToApply, ['j-001'], 'a job that ran in place has nothing to merge');

  const { swarms, queues: capped } = fleet(t);
  const { runner: tight } = capped.create({ workspace, max_attempts: 3, token_budget: 500, jobs: [{ objective: 'spends too much' }] });
  assert.equal(tight.queue.read().settings.tokenBudget, 500);
  assert.equal(await tight.waitForAttention(30_000, { sinceSeq: 0 }), 'job-failed', 'a queue whose last job failed says so before it says drained');
  assert.equal(await tight.waitForAttention(30_000, { sinceSeq: tight.status().latestSeq }), 'drained');
  assert.deepEqual(tight.status().finished.filter((r) => r.state === 'failed').map((r) => r.job), ['j-001']);
  const failed = job(tight, 'j-001');
  assert.deepEqual([failed.state, failed.attempts], ['failed', 1]);
  assert.match(failed.lastError, /token budget reached: 1,000 of 500 tokens/);
  assert.equal(failed.tokens.input + failed.tokens.output + failed.tokens.cacheRead, 1000, 'what it spent is on the record');
  assert.equal(swarms.get(failed.swarms[0]).limitHit.kind, 'tokens');
});

test('an empty balance pauses the queue instead of burning its jobs\' attempts', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { queues } = fleet(t, () => 'quota');
  const { runner } = queues.create({ workspace, concurrency: 2, jobs: [{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }] });
  assert.equal(await runner.waitForAttention(30_000), 'provider-quota');
  // Let the swarms that had already started come back.
  while (runner.running.size) await new Promise((resolve) => runner.once('change', resolve));
  const status = runner.status();
  assert.equal(status.state, 'running');
  assert.deepEqual(status.counts, { pending: 3, running: 0, done: 0, failed: 0, cancelled: 0 });
  assert.match(status.providerHold, /^The DeepSeek account is out of balance: no job starts before /);
  const jobs = runner.queue.read().jobs;
  for (const j of jobs) assert.equal(j.attempts, 0, 'the provider being empty is not the job\'s failure');
  for (const j of jobs.slice(0, 2)) assert.match(j.lastError, /Insufficient Balance \(QUOTA, 402/);
  assert.equal(jobs[2].swarms.length, 0, 'the third never started');
  assert.equal(control.providerHold().kind, 'quota');
  runner.kick();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(runner.running.size, 0, 'nothing starts while the hold is on');
  assert.equal((await runner.stop()).counts.cancelled, 3);
  assert.deepEqual(runner.status({ sinceSeq: 0 }).finished.map((r) => [r.job, r.state]), [['j-001', 'cancelled'], ['j-002', 'cancelled'], ['j-003', 'cancelled']]);
});

test('a queue wait returns at once while a member of a running job is stopped on a question', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { queues } = fleet(t, () => 'ask');
  const { runner } = queues.create({ workspace, jobs: [{ objective: 'x' }] });
  assert.ok(await until(() => runner.status().questions.length === 2), 'both questions are open before the wait starts');
  assert.equal(await runner.waitForAttention(300), 'question');
});

test('a rate limit one swarm reports slows every queue down', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { queues } = fleet(t, () => 'rate-limit');
  const { runner } = queues.create({ workspace, concurrency: 4, jobs: [{ objective: 'a' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained', 'the harness retried and the job finished');
  const hold = control.providerHold();
  assert.deepEqual([hold.kind, hold.level], ['rate-limit', 1]);
  assert.equal(control.throttled(4, hold), 2);
  assert.match(runner.status().providerHold, /^DeepSeek is rate limiting: .* at 2 at a time/);
});

test('a queue whose server process died is taken over: its interrupted jobs go back in and finish', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  // As the dead process left it: one job leased by a driver that no longer exists, one not started.
  const queue = JobQueue.create({ workspace, ...normalizeQueue({ workspace }) });
  queue.add([{ objective: 'was running' }, { objective: 'not started' }]);
  queue.lease('99999999:dead', { limit: 1 });
  const data = queue.read();
  data.driver = { owner: '99999999:dead', pid: 2 ** 22 + 7, heartbeatAt: new Date().toISOString() };
  fs.writeFileSync(queue.file, JSON.stringify(data));

  const { queues } = fleet(t);
  assert.match(queues.list().find((q) => q.queueId === queue.id).state, /^not running/);
  const runner = queues.get(queue.id);
  assert.equal(runner.readOnly, false);
  assert.equal(queues.get(queue.id), runner, 'one runner per queue');
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  const jobs = runner.queue.read().jobs;
  assert.deepEqual(jobs.map((j) => [j.state, j.attempts]), [['done', 2], ['done', 1]], 'the interrupted attempt counted');
  assert.equal(runner.queue.read().driver.owner, runner.owner);

  // A queue another live server process drives is read from here, not run.
  const elsewhere = JobQueue.create({ workspace, ...normalizeQueue({ workspace }) });
  elsewhere.add([{ objective: 'theirs' }]);
  const theirs = elsewhere.read();
  theirs.driver = { owner: `${process.ppid}:live`, pid: process.ppid, heartbeatAt: new Date().toISOString() };
  fs.writeFileSync(elsewhere.file, JSON.stringify(theirs));
  const watching = queues.get(elsewhere.id);
  assert.equal(watching.readOnly, true);
  assert.equal(watching.status().state, 'driven-elsewhere');
  assert.match(watching.status().drivenElsewhere, new RegExp(`pid ${process.ppid}`));
  await assert.rejects(watching.merge(), /run by another DotSwarm server process/);
  await assert.rejects(watching.stop(), /run by another DotSwarm server process/);
  assert.equal(elsewhere.read().jobs[0].state, 'pending', 'and its jobs are left to that process');
  assert.throws(() => queues.get('q-000000000000-nope'), /unknown queue q-000000000000-nope; most recent: /);
  assert.ok(fs.existsSync(path.join(queuesDir(), queue.id, 'queue.json')));
});

test('a halt stops every running job at no cost in attempts, and the queue carries on when it is lifted', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { swarms, queues } = fleet(t, () => 'hold');
  const { runner } = queues.create({ workspace, concurrency: 2, jobs: [{ objective: 'a' }, { objective: 'b' }, { objective: 'c' }] });
  while ([...runner.running.values()].filter((run) => run.swarm).length < 2) await new Promise((resolve) => runner.once('change', resolve));
  assert.deepEqual(runner.status().running.map((r) => [r.job, r.phase, r.attempt]), [['j-001', 'running', 1], ['j-002', 'running', 1]]);

  const { stopped } = await swarms.haltAll('spend is out of hand');
  assert.equal(stopped.length, 2);
  assert.equal(await runner.waitForAttention(30_000), 'halted');
  while (runner.running.size) await new Promise((resolve) => runner.once('change', resolve));
  const halted = runner.status();
  assert.deepEqual([halted.state, halted.counts.pending], ['halted', 3]);
  assert.match(halted.halted, /DotSwarm is halted \(spend is out of hand\)/);
  for (const j of runner.queue.read().jobs) assert.equal(j.attempts, 0);
  await assert.rejects(swarms.start({ objective: 'x', workspace }), /DotSwarm is halted \(spend is out of hand\)/);
  assert.deepEqual(control.liveSlots(), []);

  control.clearHalt();
  runner.kick();
  while ([...runner.running.values()].filter((run) => run.swarm).length < 2) await new Promise((resolve) => runner.once('change', resolve));
  assert.equal(runner.status().state, 'running');
  // The interrupted jobs continue the sessions they had.
  assert.ok(runner.status().running.every((r) => swarms.get(r.swarmId).spec.resume), 'each continues its earlier attempt');
  const closed = await runner.stop();
  assert.deepEqual(closed.stoppedJobs, ['j-001', 'j-002']);
  assert.deepEqual(closed.counts, { pending: 0, running: 0, done: 0, failed: 0, cancelled: 3 });
});

test('a job whose result cannot be collected still stops its swarm and releases the machine slot', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { swarms, queues } = fleet(t);
  const { runner } = queues.create({ workspace, concurrency: 1, max_attempts: 1, jobs: [{ objective: 'x' }] });
  let patched = false;
  runner.on('change', () => {
    if (patched) return;
    for (const run of runner.running.values()) {
      if (!run.swarm) continue;
      patched = true;
      run.swarm.result = async () => { throw new Error('handoff write failed'); };
    }
  });
  assert.equal(await runner.waitForAttention(30_000), 'job-failed');
  const failed = job(runner, 'j-001');
  assert.deepEqual([failed.state, failed.attempts], ['failed', 1]);
  assert.match(failed.lastError, /collecting the result failed: handoff write failed/);
  assert.equal(swarms.get(failed.swarms[0]).phase, 'stopped', 'its runtime is ended even though its result could not be read');
  assert.deepEqual(control.liveSlots(), [], 'its runtime slot is released');
});

test('a job whose start fails while another job is stopping is cancelled, not left pending in a stopped queue', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const swarms = new SwarmManager({ launch: ({ swarm, patchFile }) => {
    const second = swarm.spec.objective === 'second';
    const client = new DshClient({
      command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
      env: { ...process.env, FAKE_DSH_MODE: second ? 'exit-early' : 'hold' }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
    });
    if (second) {
      const initialize = client.initialize.bind(client);
      client.initialize = async (params) => { await sleep(600); return initialize(params); };
    } else {
      const close = client.close.bind(client);
      client.close = async (...args) => { await sleep(900); return close(...args); };
    }
    return client;
  } });
  const queues = new QueueManager(swarms, { tickMs: 100, retryDelayMs: 20 });
  t.after(async () => { queues.shutdownAll(); await swarms.shutdownAll(); control.clearHalt(); control.clearProviderHold(); });
  const { runner } = queues.create({ workspace, concurrency: 2, max_attempts: 3, jobs: [{ objective: 'first' }, { objective: 'second' }] });
  assert.ok(await until(() => runner.running.get('j-001')?.swarm && runner.running.has('j-002')), 'both jobs are in flight');
  const closed = await runner.stop();
  assert.deepEqual([closed.state, closed.counts.pending, closed.counts.cancelled], ['stopped', 0, 2]);
  assert.equal(job(runner, 'j-002').state, 'cancelled', 'a start that failed during stop does not go back to pending');
});

test('stopping with removeWorktrees removes the worktree of a job whose start is still in progress', async (t) => {
  const { dir, run } = tempGitRepo();
  const swarms = new SwarmManager({ launch: ({ swarm, patchFile }) => {
    const client = new DshClient({
      command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
      env: { ...process.env, FAKE_DSH_MODE: swarm.spec.objective === 'second' ? 'exit-early' : 'normal' }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
    });
    const initialize = client.initialize.bind(client);
    client.initialize = async (params) => { await sleep(600); return initialize(params); };
    return client;
  } });
  const queues = new QueueManager(swarms, { tickMs: 100, retryDelayMs: 20 });
  t.after(async () => { queues.shutdownAll(); await swarms.shutdownAll(); control.clearHalt(); control.clearProviderHold(); });
  const { runner } = queues.create({ workspace: dir, concurrency: 2, jobs: [{ objective: 'first' }, { objective: 'second' }] });
  assert.ok(await until(() => run(['branch', '--list', 'swarm/*']).trim().split('\n').filter(Boolean).length === 2), 'both worktrees exist before stop');
  const closed = await runner.stop({ removeWorktrees: 'all' });
  assert.deepEqual([closed.state, closed.counts.cancelled], ['stopped', 2]);
  assert.ok(await until(() => run(['branch', '--list', 'swarm/*']).trim() === ''), 'no branch is left behind by a start that resolved after stop');
  assert.equal(run(['worktree', 'list']).trim().split('\n').length, 1, 'only the checkout remains');
});

test('a runner that steps aside hands its leased jobs back instead of leaving them leased', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { queues } = fleet(t, () => 'hold', { beatMs: 50 });
  const { runner } = queues.create({ workspace, concurrency: 1, jobs: [{ objective: 'a' }] });
  assert.ok(await until(() => runner.running.get('j-001')?.swarm), 'the job started');
  // Another live driver has taken the queue over; this runner learns it on its next heartbeat.
  const data = runner.queue.read();
  data.driver = { owner: 'another-driver:1', pid: process.pid, heartbeatAt: new Date().toISOString() };
  fs.writeFileSync(runner.queue.file, JSON.stringify(data));
  assert.ok(await until(() => runner.readOnly), 'the runner stepped aside');
  const handed = job(runner, 'j-001');
  assert.deepEqual([handed.state, handed.attempts, handed.lease], ['pending', 0, undefined], 'the lease goes back at no cost in attempts');
  assert.equal(runner.running.size, 0);
});

test('a lease whose release failed goes back instead of being renewed forever by the heartbeat', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const swarms = new SwarmManager({ launch: ({ swarm, patchFile }) => {
    const client = new DshClient({
      command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
      env: { ...process.env, FAKE_DSH_MODE: 'exit-early' }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
    });
    const initialize = client.initialize.bind(client);
    client.initialize = async (params) => { await sleep(100); return initialize(params); };
    return client;
  } });
  const queues = new QueueManager(swarms, { tickMs: 100, retryDelayMs: 20 });
  t.after(async () => { queues.shutdownAll(); await swarms.shutdownAll(); control.clearHalt(); control.clearProviderHold(); });
  const { runner } = queues.create({ workspace, max_attempts: 2, jobs: [{ objective: 'never boots' }] });
  let failOnce = true;
  const release = runner.queue.release.bind(runner.queue);
  runner.queue.release = (...args) => {
    if (failOnce) { failOnce = false; throw new Error('queue file is busy'); }
    return release(...args);
  };
  assert.ok(await until(() => job(runner, 'j-001').state === 'failed', 5000), 'the job is tried again and fails for good instead of staying leased');
  const failed = job(runner, 'j-001');
  assert.deepEqual([failed.state, failed.attempts, failed.lease], ['failed', 2, undefined]);
  assert.deepEqual(control.liveSlots(), []);
});

test('queue settings are validated and capped', () => {
  const workspace = os.tmpdir();
  const plain = normalizeQueue({ workspace });
  assert.deepEqual([plain.concurrency, plain.maxAttempts, plain.settings.mode, plain.settings.maxAgents], [LIMITS.queueConcurrency, LIMITS.queueMaxAttempts, 'build', 1]);
  assert.deepEqual([plain.settings.tokenBudget, plain.settings.maxMinutes], [LIMITS.jobTokenBudget, LIMITS.jobMaxMinutes], 'queue jobs are capped unless told otherwise');
  assert.deepEqual([normalizeQueue({ workspace, token_budget: 0, max_minutes: 0 }).settings.tokenBudget, normalizeQueue({ workspace, max_minutes: 0 }).settings.maxMinutes], [0, 0]);
  assert.equal(normalizeQueue({ workspace, concurrency: 500 }).concurrency, 8, 'no more at once than the machine allows');
  assert.equal(normalizeQueue({ workspace, max_attempts: 99 }).maxAttempts, 5);
  assert.throws(() => normalizeQueue({ workspace, mode: 'nonsense' }), /mode must be one of/);
  assert.throws(() => normalizeQueue({ workspace, permission_mode: 'bogus' }), /permission_mode must be one of/);
  assert.throws(() => normalizeQueue({}), /workspace is required/);
  assert.throws(() => normalizeQueue({ workspace: 'relative/dir' }), /workspace is required/);
  assert.throws(() => normalizeQueue({ workspace: path.join(os.tmpdir(), `nope-${Date.now()}`) }), /does not exist/);
  const queues = new QueueManager(new SwarmManager());
  assert.throws(() => queues.create({ workspace, jobs: [] }), /jobs is required/);
  assert.throws(() => queues.create({ workspace, jobs: [{ objective: ' ' }] }), /jobs\[0\]\.objective is required/);
});

test('a running job whose swarm is stopped by hand is cancelled and reported, not retried', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-runner-ws-'));
  const { swarms, queues } = fleet(t, () => 'hold');
  const { runner } = queues.create({ workspace, concurrency: 1, jobs: [{ objective: 'stopped by hand' }, { objective: 'next' }] });
  assert.ok(await until(() => runner.running.get('j-001')?.swarm), 'the job started');
  const swarmId = runner.running.get('j-001').swarm.id;
  assert.equal(job(runner, 'j-001').swarms[0], swarmId, 'the swarm is on the job from the moment it exists');
  await swarms.get(swarmId).stop();
  assert.equal(await runner.waitForAttention(30_000, { sinceSeq: 0 }), 'job-failed');
  const row = runner.status({ sinceSeq: 0 }).finished[0];
  assert.deepEqual([row.job, row.state, row.error, row.attempts], ['j-001', 'cancelled', 'its swarm was stopped before it finished', 1]);
  assert.ok(await until(() => runner.running.get('j-002')?.swarm), 'the queue moved on to the next job');
  await runner.stop();
});

test('a job whose changes could not be collected is not treated as having none, and keeps its worktree', async (t) => {
  const { dir, run } = tempGitRepo();
  const { queues } = fleet(t);
  const { runner } = queues.create({ workspace: dir, jobs: [{ objective: 'FAKE_WRITE a.txt a' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  // As if taking the diff had failed when the job finished.
  const data = runner.queue.read();
  delete data.jobs[0].result.patch;
  data.jobs[0].result.gitError = 'fatal: unable to read tree';
  fs.writeFileSync(runner.queue.file, JSON.stringify(data));
  const merged = await runner.merge();
  assert.deepEqual([merged.applied, merged.nothingToApply, merged.conflicts.map((c) => [c.job, c.status])], [[], [], [['j-001', 'error']]]);
  assert.match(merged.conflicts[0].detail, /could not be collected \(fatal: unable to read tree\); nothing was applied, and its worktree is left as it is/);
  assert.match(run(['branch', '--list', 'swarm/*']), /swarm\/sw-/, 'the work is still in its worktree');
  assert.equal((await runner.merge({ redoConflicts: true })).redone, undefined, 'only a patch that did not fit is redone');
  const stopped = await runner.stop({ removeWorktrees: 'merged' });
  assert.equal(stopped.worktreesClearedForJobs, 0);
  assert.match(run(['branch', '--list', 'swarm/*']), /swarm\/sw-/);
});

test('the coordinator can reach every review in a large drained queue', () => {
  const queue = JobQueue.create({ workspace: process.env.DOTSWARM_HOME });
  queue.add(Array.from({ length: 43 }, (_, i) => ({ objective: String(i) })));
  for (const j of queue.lease('test', { limit: 43 })) {
    queue.complete(j.id, 'test', { swarmId: 'sw-' + j.id, summary: 'ready' });
  }
  const runner = new QueueRunner(queue, null, { readOnly: true });
  const seen = [];
  let sinceSeq = 0;
  for (const n of [20, 20, 3]) {
    const page = runner.status({ sinceSeq });
    assert.equal(page.finished.length, n);
    seen.push(...page.finished.map((j) => j.swarmId));
    sinceSeq = page.latestSeq;
  }
  assert.equal(new Set(seen).size, 43);
  assert.equal(sinceSeq, 43);
});

test('an isolated job cannot get approval for paths outside its subdirectory', async (t) => {
  const { dir, run } = tempGitRepo();
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'index.txt'), 'seed');
  run(['add', '.']);
  run(['commit', '-qm', 'package']);
  const { queues } = fleet(t);
  const { runner } = queues.create({ workspace: path.join(dir, 'pkg'), jobs: [
    { objective: 'FAKE_WRITE ../wrong.txt wrong', write_scopes: ['.'] },
  ] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  assert.deepEqual(runner.status().finished[0].outsideScope, ['wrong.txt']);
  assert.throws(() => acceptPatches(runner), /out-of-scope/);
  assert.equal((await runner.merge({ redoConflicts: true })).conflicts[0].status, 'error');
  assert.ok(!fs.existsSync(path.join(dir, 'wrong.txt')));
  await runner.stop({ removeWorktrees: 'all' });
});

test('stale or rejected work cannot trigger an automatic conflict retry', async (t) => {
  const { dir } = tempGitRepo();
  const { queues } = fleet(t);
  const { runner } = queues.create({ workspace: dir, jobs: [
    { objective: 'FAKE_WRITE a.txt first', write_scopes: [' a.txt '] },
    { objective: 'FAKE_WRITE b.txt second' },
  ] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  acceptPatches(runner);
  const [a, b] = runner.queue.read().jobs;
  fs.appendFileSync(a.result.patch, 'tampered');
  review({ swarm_id: b.result.swarmId, revision: b.result.revision, stage: 'changes_requested', evidence: 'Wrong text' });
  const merged = await runner.merge({ redoConflicts: true });
  assert.equal(merged.redone, undefined);
  assert.deepEqual(merged.conflicts.map((c) => c.status), ['error', 'error']);
  assert.match(merged.conflicts[0].detail, /changed/);
  assert.match(merged.conflicts[1].detail, /corrected/);
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(dir, 'b.txt')));
  await runner.stop({ removeWorktrees: 'all' });
});

test('a runtime closing during result collection leaves a reviewable job', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-exit-test-'));
  const { queues, swarms } = fleet(t);
  const start = swarms.start.bind(swarms);
  swarms.start = async (...args) => {
    const swarm = await start(...args);
    const result = swarm.result.bind(swarm);
    swarm.result = async () => {
      await swarm.client.close();
      return result();
    };
    return swarm;
  };
  const { runner } = queues.create({ workspace, max_attempts: 1, jobs: [{ objective: 'check' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  const { result, attempts } = job(runner, 'j-001');
  assert.equal(attempts, 1);
  assert.equal(review({ swarm_id: result.swarmId }).revision, result.revision);
  assert.ok(result.revision);
});

test('stopping a finished job\'s swarm during result collection does not lose the job', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-stop-test-'));
  const { queues, swarms } = fleet(t);
  const start = swarms.start.bind(swarms);
  swarms.start = async (...args) => {
    const swarm = await start(...args);
    const result = swarm.result.bind(swarm);
    swarm.result = async () => {
      // The coordinator stops the finished swarm just as the queue begins collecting its report.
      await swarm.stop();
      return result();
    };
    return swarm;
  };
  const { runner } = queues.create({ workspace, max_attempts: 1, jobs: [{ objective: 'check' }] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  const { state, attempts, result } = job(runner, 'j-001');
  assert.deepEqual([state, attempts], ['done', 1]);
  assert.equal(review({ swarm_id: result.swarmId }).revision, result.revision);
});

test('a patch whose target no longer fits the checkout is a conflict and is redone', async (t) => {
  const { dir, run } = tempGitRepo();
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'base\n');
  fs.writeFileSync(path.join(dir, 'legacy'), 'old\n');
  run(['add', '.']);
  run(['commit', '-qm', 'targets']);
  const { queues } = fleet(t);
  const { runner } = queues.create({ workspace: dir, jobs: [
    { objective: 'FAKE_WRITE shared.txt from-a' },
    { objective: 'FAKE_WRITE legacy new' },
  ] });
  assert.equal(await runner.waitForAttention(30_000), 'drained');
  acceptPatches(runner);
  // Another merged job removed shared.txt, and something replaced legacy with a directory.
  fs.rmSync(path.join(dir, 'shared.txt'));
  fs.rmSync(path.join(dir, 'legacy'));
  fs.mkdirSync(path.join(dir, 'legacy'));
  fs.writeFileSync(path.join(dir, 'legacy', 'child'), 'c\n');
  const merged = await runner.merge({ redoConflicts: true });
  assert.deepEqual(merged.conflicts.map((c) => [c.job, c.status]), [['j-001', 'conflict'], ['j-002', 'conflict']]);
  assert.match(merged.conflicts[0].detail, /No such file or directory/);
  assert.match(merged.conflicts[1].detail, /wrong type/);
  assert.deepEqual(merged.redone, ['j-001', 'j-002']);
  await runner.stop({ removeWorktrees: 'all' });
});

test('hybrid dispatch isolates the approved edits and keeps specialist context on the host', async (t) => {
  const { dispatch } = await import('../src/hybrid.mjs');
  const { dir } = tempGitRepo();
  const { queues, swarms } = fleet(t);
  const tasks = [
    { id: 'copy', kind: 'writing', objective: 'Host-only wording', context: 'private style guide', write_scopes: ['copy.md'] },
    { id: 'logic', kind: 'build', objective: 'FAKE_WRITE src/auth.js ok', write_scopes: ['src'] },
    { id: 'cleanup', kind: 'refactor', objective: 'FAKE_WRITE lib.js new', write_scopes: ['lib.js'] },
  ];
  const options = { queues, codex: false, requireRuntime() {} };
  const batch = await dispatch({ workspace: dir, tasks, concurrency: 2, token_budget: 1000000, max_minutes: 4 }, options);
  assert.deepEqual(batch.launched, [{ id: 'logic', job: 'j-001' }, { id: 'cleanup', job: 'j-002' }]);
  assert.equal(batch.host[0].agent, 'dotswarm:dotswarm-writer');
  assert.match(batch.host[0].assignment, /private style guide/);
  assert.throws(() => queues.add(batch.queueId, [{ objective: 'unaudited' }]), /swarm_dispatch/);
  const runner = queues.get(batch.queueId);
  assert.equal(await runner.waitForAttention(30000), 'drained');
  const [a, b] = runner.queue.read().jobs;
  const first = swarms.get(a.result.swarmId);
  assert.equal(first.spec.mode, 'build');
  assert.equal(swarms.get(b.result.swarmId).spec.mode, 'refactor');
  assert.equal(first.spec.tokenBudget, 1000000);
  assert.equal(first.spec.maxMinutes, 4);
  assert.ok(first.branch);
  assert.doesNotMatch(read(first.dir, 'lead-prompt.md'), /private style guide|Host-only wording/);
  const key = { swarm_id: first.id, revision: a.result.revision };
  const report = review(key);
  assert.equal(report.evidence.hybrid.taskId, 'logic');
  assert.equal(a.hybrid.independent, false);
  assert.equal(report.evidence.hybrid.independent, true, 'an actual sensitive file escalates a broader declared path');
  const decision = { ...key, stage: 'accepted', evidence: 'checked file' };
  assert.throws(() => review(decision), /independent_evidence/);
  assert.throws(() => review({ ...decision, stage: 'verified', independent_evidence: ' ' }), /independent_evidence/);
  assert.equal((await runner.merge()).applied.length, 0);
  assert.equal(review({ ...decision, independent_evidence: 'Separate reproduction on the reviewed patch' }).stage, 'accepted');
  assert.deepEqual((await runner.merge()).applied, ['j-001']);
  assert.equal(read(dir, 'src/auth.js'), 'ok\n');
  assert.ok(!fs.existsSync(path.join(dir, 'lib.js')));
  await runner.stop({ removeWorktrees: 'all' });
});

test('read-only brief jobs return their brief for the server to save, within the word budget of the queue', async (t) => {
  const { queues, swarms } = fleet(t);
  const { dir: workspace } = tempGitRepo();
  const { runner } = queues.create({ workspace, mode: 'brief', permission_mode: 'read-only', brief_words: 4000, jobs: [{ objective: 'Review the code' }] });
  assert.equal(await runner.waitForAttention(30000), 'drained');
  const [job] = runner.queue.read().jobs;
  const swarm = swarms.get(job.result.swarmId);
  assert.equal(swarm.spec.briefWords, 4000);
  assert.match(read(swarm.dir, 'lead-prompt.md'), /at most 4000 words/);
  assert.ok(job.result.brief.endsWith('/brief.md'));
  assert.equal(read(swarm.dir, 'brief.md'), '### Findings\nVerified from README.md:1.\n');
  await runner.stop();
});

test('hybrid verification and briefs run read-only alongside a native review', async (t) => {
  const { dispatch } = await import('../src/hybrid.mjs');
  const { queues, swarms } = fleet(t);
  const { dir: workspace } = tempGitRepo();
  fs.writeFileSync(path.join(workspace, 'existing.txt'), 'user edit');
  const batch = await dispatch({ workspace, tasks: [
    { id: 'qa', kind: 'verify', objective: 'Inspect the project', read_only: true },
    { id: 'brief', kind: 'brief', objective: 'Read the sources' },
    { id: 'judge', kind: 'review', objective: 'Independent review' },
  ] }, { queues, codex: true, requireRuntime() {} });
  assert.equal(batch.host[0].agent, 'dotswarm-reviewer');
  const runner = queues.get(batch.queueId);
  assert.equal(await runner.waitForAttention(30000), 'drained');
  const jobs = runner.queue.read().jobs;
  assert.equal(jobs.length, 2);
  const brief = swarms.get(jobs[1].result.swarmId);
  assert.equal(brief.spec.permissionMode, 'read-only');
  assert.equal(jobs[1].result.changedFiles, undefined, 'existing edits are not attributed to the reader');
  assert.equal(read(workspace, 'existing.txt'), 'user edit');
  assert.equal(read(brief.dir, 'brief.md'), '### Findings\nVerified from README.md:1.\n');
  assert.equal(fs.existsSync(path.join(workspace, 'brief.md')), false);
  assert.ok(review({ swarm_id: brief.id }).evidence.briefHash);
  const swarm = swarms.get(jobs[0].result.swarmId);
  assert.equal(swarm.spec.permissionMode, 'read-only');
  assert.equal(swarm.spec.mode, 'verify');
  assert.match(read(swarm.dir, 'lead-prompt.md'), /Read only. Do not change/);
  await runner.stop();
});
