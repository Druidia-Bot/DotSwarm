import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-swarm-test-'));
const { attentionReason } = await import('../src/attention.mjs');
const { Swarm } = await import('../src/swarm.mjs');
const { SwarmManager } = await import('../src/swarm-manager.mjs');
const { summarize } = await import('../src/swarm-record.mjs');
const { DshClient } = await import('../src/dsh-client.mjs');
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-dsh.mjs');

const fakeLaunch = (mode) => ({ swarm, patchFile }) => {
  assert.ok(fs.existsSync(patchFile), 'per-swarm patch written');
  assert.match(fs.readFileSync(patchFile, 'utf8'), /serverName: findings/);
  return new DshClient({
    command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
    env: { ...process.env, FAKE_DSH_MODE: mode }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
  });
};

test('start, observe, steer, result, stop against the fake runtime', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({
    objective: 'Make hello.txt', workspace, max_agents: 2,
    acceptance_criteria: ['hello.txt exists'], plan: '1. create file',
  });
  assert.match(swarm.id, /^sw-/);
  assert.ok(fs.existsSync(path.join(swarm.dir, 'lead-prompt.md')));
  assert.match(fs.readFileSync(path.join(swarm.dir, 'lead-prompt.md'), 'utf8'), /at most 2 teammates/);

  const deadline = Date.now() + 5000;
  while (swarm.phase !== 'idle' && Date.now() < deadline) await swarm.waitForChange(500);
  const status = swarm.status();
  assert.equal(status.phase, 'idle');
  assert.equal(status.reportReady, true);
  assert.deepEqual(status.tasks.counts, { pending: 0, in_progress: 0, completed: 1 });
  assert.equal(status.roster.find((r) => r.name === 'worker').phase, 'finished', 'a teammate that ended its work is finished, and still reachable');
  assert.equal(status.messages, 1);
  assert.deepEqual(swarm.inspect('mail'), [{ id: 'c3', from: 'worker', to: 'lead', preview: 'finished task-1' }]);
  assert.equal(status.toolErrors[0].code, 'ENOENT');
  assert.equal(status.cost.swarmTokens.input, 600);
  assert.equal(status.cost.byMember.worker.input, 100);
  assert.equal(status.cost.swarmTokens.cacheRead, 300);
  assert.equal(status.cost.byMember.worker.cacheRead, 300);
  assert.equal(status.cost.cacheHitPct, 33.3);
  assert.equal(status.cost.estimatedUsd, undefined);
  process.env.DOTSWARM_PRICE_INPUT_PER_M = '100';
  process.env.DOTSWARM_PRICE_OUTPUT_PER_M = '200';
  assert.equal(swarm.cost().estimatedUsd, 0.08, 'input 600 and output 100; cached reads unpriced');
  assert.match(swarm.cost().note, /DOTSWARM_PRICE_CACHE_READ_PER_M/);
  process.env.DOTSWARM_PRICE_CACHE_READ_PER_M = '10';
  assert.equal(swarm.cost().estimatedUsd, 0.083, 'plus 300 cached reads at 10');
  assert.doesNotMatch(swarm.cost().note, /DOTSWARM_PRICE_CACHE_READ_PER_M/);
  for (const k of ['INPUT', 'OUTPUT', 'CACHE_READ']) delete process.env[`DOTSWARM_PRICE_${k}_PER_M`];
  assert.deepEqual(status.openQuestions, []);
  swarm.findings.append({ author: 'lead', type: 'question', scope: 'coordinator', message: 'may I edit wrangler.jsonc?' });
  assert.equal(swarm.status().openQuestions[0].message, 'may I edit wrangler.jsonc?');
  assert.equal(swarm.status({ sinceFinding: 'F-001' }).findings.new.length, 0);
  assert.equal(swarm.status({ sinceFinding: 'F-000' }).findings.new.length, 1);
  assert.equal(swarm.status().findings.latestId, 'F-001');
  assert.equal(status.teammatesOverBudget, undefined);
  swarm.spec.maxAgents = 0;
  assert.deepEqual(swarm.status().teammatesOverBudget, { budget: 0, spawned: 1 }, 'a Lead past its teammate budget is reported');
  swarm.spec.maxAgents = 2;

  const result = await swarm.result();
  assert.equal(result.complete, true);
  assert.equal(result.report.summary, 'All done.');
  assert.match(result.report.changes, /hello\.txt/);

  const member = swarm.inspect('member:worker');
  assert.equal(member.messages[0].text, 'worker done');
  assert.deepEqual(member.recentTools, ['read', 'send_message']);
  assert.throws(() => swarm.inspect('member:nobody'), /unknown member/);
  assert.equal(swarm.inspect('events', 5).length, 5);

  const steered = await swarm.steer('also add a newline');
  assert.equal(steered.findingId, 'F-002');
  assert.equal(swarm.phase, 'running');
  const steerDeadline = Date.now() + 5000;
  while (swarm.phase !== 'idle' && Date.now() < steerDeadline) await swarm.waitForChange(500);
  assert.match((await swarm.result()).report.summary, /Steered/);
  assert.equal(swarm.inspect('prompts').length, 2);
  assert.deepEqual(swarm.status().steers, { sent: 1, read: 1 });
  assert.equal(swarm.status().permissionMode, 'danger-full-access');
  assert.equal(swarm.inspect('findings')[1].type, 'steer');
  const task = await swarm.addTask({ subject: 'Fix wrangler config', description: 'set the var', writeScopes: ['wrangler.jsonc'] });
  assert.equal(task.findingId, 'F-003');
  assert.match(swarm.inspect('findings')[2].message, /^TASK REQUEST[\s\S]*Subject: Fix wrangler config[\s\S]*Write scopes: wrangler\.jsonc/);
  await assert.rejects(swarm.addTask({ subject: '', description: 'x' }), /required/);
  const benign = swarm.status();
  assert.ok(!benign.toolErrors.some((e) => e.code === 'FS_NOT_OBSERVED'));

  assert.equal(manager.list()[0].swarmId, swarm.id);
  const stopped = await swarm.stop();
  assert.equal(stopped.phase, 'stopped');
  await assert.rejects(swarm.steer('x'), /cannot be steered/);
});

test('a runtime that dies during start reports failed with stderr', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('exit-early') });
  await assert.rejects(manager.start({ objective: 'x', workspace }), /boot failure/);
  assert.equal(manager.list().find((s) => s.workspace === workspace).phase, 'failed');
});

test('a Lead turn that ends in a provider error reports the error and wakes failed, and a steer retries', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('turn-error') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'failed');
  // The wake comes on turn/end; the session reports idle just after it.
  const idleBy = Date.now() + 5000;
  while (swarm.phase !== 'idle' && Date.now() < idleBy) await swarm.waitForChange(500);
  const status = swarm.status();
  assert.equal(status.phase, 'idle');
  assert.equal(status.error, 'Lead turn 1 ended in an error: DeepSeek API error (HTTP 400) (INVALID_REQUEST, 400, request req-1)');
  const result = await swarm.result();
  assert.equal(result.complete, false);
  assert.match(result.error, /HTTP 400/);

  // The runtime is still up: a steer starts a new Lead turn, which clears the error when it succeeds.
  await swarm.steer('the model is fixed; start again');
  const deadline = Date.now() + 5000;
  while ((swarm.phase !== 'idle' || swarm.problem) && Date.now() < deadline) await swarm.waitForChange(500);
  assert.equal(swarm.status().error, undefined);
  assert.equal((await swarm.result()).complete, true);
});

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-repo-'));
  const run = (args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  run(['init', '-q']);
  run(['config', 'user.email', 't@example.com']);
  run(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  return dir;
}

test('isolation defaults to a worktree for git repos, and swarms persist, detach, and resume', async (t) => {
  const repo = tempGitRepo();
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: repo }).isolate, true);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir() }).isolate, false);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: repo, isolate: false }).isolate, false);

  const first = await manager.start({ objective: 'Build it', workspace: repo, max_agents: 1 });
  assert.equal(first.branch, `swarm/${first.id}`);
  assert.notEqual(first.workspace, repo);
  assert.ok(fs.existsSync(path.join(first.workspace, 'README.md')), 'worktree checked out');
  const deadline = Date.now() + 5000;
  while (first.phase !== 'idle' && Date.now() < deadline) await first.waitForChange(500);
  assert.equal((await first.result()).branch, first.branch);
  await first.stop();
  const saved = JSON.parse(fs.readFileSync(path.join(first.dir, 'state.json'), 'utf8'));
  assert.equal(saved.phase, 'stopped');
  assert.equal(saved.branch, first.branch);

  // A later server process sees the clean stop as stopped...
  const later = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => later.shutdownAll());
  assert.equal(later.get(first.id).phase, 'stopped');
  assert.equal(saved.owner.pid, process.pid, 'state.json records the owning server process');
  // ...a swarm another live server process owns as owned-elsewhere, which cannot be resumed here...
  const liveOwner = { pid: process.ppid, heartbeatAt: new Date().toISOString() };
  fs.writeFileSync(path.join(first.dir, 'state.json'), JSON.stringify({ ...saved, phase: 'running', owner: liveOwner }));
  const second = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => second.shutdownAll());
  assert.equal(second.list().find((s) => s.swarmId === first.id).phase, 'owned-elsewhere');
  assert.match(second.get(first.id).status().ownedElsewhere, new RegExp(`pid ${process.ppid}`));
  await assert.rejects(second.resume(first.id), /still running in another DotSwarm server process/);
  await assert.rejects(second.get(first.id).steer('x'), /another DotSwarm server process/);
  await assert.rejects(second.get(first.id).result(), /another DotSwarm server process .*; collect its result from the session that started it/);
  // ...and reads it as detached once that owner's heartbeat goes stale.
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  fs.writeFileSync(path.join(first.dir, 'state.json'), JSON.stringify({ ...saved, phase: 'running', owner: { ...liveOwner, heartbeatAt: stale } }));
  assert.equal(second.get(first.id).phase, 'detached');
  // A swarm whose owner died mid-run is detached, replayed from its log. Our own pid in the
  // record means a previous process that happened to have it, so it reads as gone too.
  fs.writeFileSync(path.join(first.dir, 'state.json'), JSON.stringify({ ...saved, phase: 'running' }));
  const crashed = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => crashed.shutdownAll());
  const detached = crashed.get(first.id);
  assert.equal(detached.phase, 'detached');
  assert.match(detached.status().detached, /swarm_resume/);
  assert.deepEqual(detached.status().tasks.counts, { pending: 0, in_progress: 0, completed: 1 });
  assert.equal(detached.inspect('member:worker').messages[0].text, 'worker done');
  await assert.rejects(detached.steer('x'), /detached/);

  const resumed = await crashed.resume(first.id, { instruction: 'verify task-1 then finish', mode: 'refactor', design: true });
  assert.notEqual(resumed.id, first.id);
  assert.equal(resumed.spec.mode, 'refactor');
  assert.equal(resumed.spec.design, true);
  assert.equal(resumed.spec.model, 'deepseek-flash');
  assert.equal(resumed.resumed.kind, 'seeded', 'a different mode needs a Lead briefed for it');
  assert.match(resumed.resumed.why, /mode changed/);
  assert.notEqual(resumed.rootSessionId, first.rootSessionId);
  assert.ok(fs.existsSync(path.join(resumed.dir, 'screens')));
  assert.equal(resumed.status().mode, 'refactor');
  assert.equal(resumed.status().design, true);
  assert.equal(resumed.workspace, first.workspace, 'reuses the existing worktree');
  assert.equal(resumed.branch, first.branch);
  assert.equal(resumed.spec.isolate, false);
  const prompt = fs.readFileSync(path.join(resumed.dir, 'lead-prompt.md'), 'utf8');
  assert.match(prompt, new RegExp(`RESUMING PREVIOUS SWARM ${first.id}`));
  assert.match(prompt, /task-1 \[completed, was worker\] Explore/);
  assert.match(prompt, /verify task-1 then finish/);
  assert.match(prompt, /PREVIOUS LEAD'S LAST MESSAGE/);
  assert.match(prompt, /REFACTOR MODE/);
  assert.match(prompt, /UX AND DESIGN ITERATION/);
  assert.equal(resumed.findings.readAll().length, first.findings.readAll().length, 'ledger carried over');
  assert.equal(crashed.list().find((s) => s.swarmId === resumed.id).resumedFrom, first.id);
  await assert.rejects(crashed.resume(resumed.id), /still running/);
  const d2 = Date.now() + 5000;
  while (resumed.phase !== 'idle' && Date.now() < d2) await resumed.waitForChange(500);
  assert.equal(resumed.status().resumedFrom, first.id);
  await resumed.stop();
});

test('resume reopens the Lead session when the job is unchanged, and seeds a new Lead when it cannot', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const first = await manager.start({ objective: 'Build it', workspace, max_agents: 2 });
  assert.equal(await first.waitForAttention(5000), 'idle');
  assert.equal(first.resumed, null);

  const again = await manager.resume(first.id, { instruction: 'now add tests', maxAgents: 3 });
  assert.deepEqual(again.resumed, { kind: 'reattached' });
  assert.equal(again.rootSessionId, first.rootSessionId, 'the same Lead session');
  assert.equal(first.phase, 'stopped', 'the finished swarm gave up its runtime first');
  const prompt = fs.readFileSync(path.join(again.dir, 'lead-prompt.md'), 'utf8');
  assert.match(prompt, /^\[Coordinator steer\] RESUMING/);
  assert.match(prompt, /now add tests/);
  assert.match(prompt, /budget is 3 teammates/);
  assert.doesNotMatch(prompt, /TEAM PROTOCOL/, 'a reopened Lead already has its brief');
  // The runtime does not replay history; the board and the roster are carried over.
  assert.deepEqual(again.status().tasks.counts, { pending: 0, in_progress: 0, completed: 1 });
  assert.equal(again.status().roster.find((r) => r.name === 'worker').phase, 'finished');
  assert.equal(again.findings.readAll().length, first.findings.readAll().length);
  assert.equal(await again.waitForAttention(5000), 'idle');
  assert.match((await again.result()).report.summary, /Steered and done/);
  assert.deepEqual(again.inspect('prompts').map((p) => p.kind), ['resume']);
  await again.stop();

  // A later process replays the reopened swarm from its own log, board included, and can reopen it again.
  const later = new SwarmManager({ launch: fakeLaunch('no-resume') });
  t.after(() => later.shutdownAll());
  const replayed = later.get(again.id);
  assert.equal(replayed.rootSessionId, first.rootSessionId);
  assert.deepEqual(replayed.status().tasks.counts, { pending: 0, in_progress: 0, completed: 1 });
  // This runtime refuses the session: a new Lead starts from the record instead.
  const seeded = await later.resume(again.id, { instruction: 'carry on' });
  assert.equal(seeded.resumed.kind, 'seeded');
  assert.match(seeded.resumed.why, /could not be reopened \(session\/resume failed: session ".*" not found\)/);
  assert.equal(seeded.rootSessionId, `swarm-${seeded.id}`);
  assert.match(fs.readFileSync(path.join(seeded.dir, 'lead-prompt.md'), 'utf8'), new RegExp(`RESUMING PREVIOUS SWARM ${again.id}`));
  assert.equal(await seeded.waitForAttention(5000), 'idle');
  await seeded.stop();
  assert.equal(new SwarmManager({ launch: fakeLaunch('normal') }).get(seeded.id).rootSessionId, `swarm-${seeded.id}`, 'the fallback session is what a later process replays');
});

test('idle means the Lead and its teammates have all stopped', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('slow-teammate') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  const phases = [];
  swarm.state.on('change', () => phases.push(`${swarm.phase}:${swarm.state.rootStatus}`));
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  assert.ok(phases.includes('running:idle'), 'the Lead went quiet while its teammate worked, and the swarm stayed running');
  assert.equal(swarm.status().reportReady, true);

  // A runtime without session/wait decides from the events alone.
  const old = new SwarmManager({ launch: fakeLaunch('no-wait') });
  t.after(() => old.shutdownAll());
  const plain = await old.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await plain.waitForAttention(5000), 'idle');
});

test('a member\'s questions reach the coordinator and its answers go straight back', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('ask') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'question');
  const open = swarm.status().openQuestions;
  assert.deepEqual(open.map((q) => [q.id, q.author, q.blocking]), [['F-001', 'worker', true], ['F-002', 'worker', true]]);
  assert.match(open[0].message, /^Database: Which database\?\nOptions \(choose one\): Postgres \(managed\) \| SQLite\n.*swarm_answer/);
  assert.equal(swarm.phase, 'running', 'the team is stopped on the question, not finished');

  await assert.rejects(swarm.answer('F-001', { selected: ['Mongo'] }), /must name options of F-001: Postgres \| SQLite/);
  await assert.rejects(swarm.answer('F-001', { selected: ['Postgres', 'SQLite'] }), /takes one option/);
  await assert.rejects(swarm.answer('F-002', {}), /answer F-002 with text/);
  await assert.rejects(swarm.answer('F-077', { text: 'x' }), /not an open question/);
  const one = await swarm.answer('F-001', { selected: ['postgres'] });
  assert.deepEqual(one.stillWaitingOn, ['F-002']);
  assert.deepEqual(swarm.status().openQuestions.map((q) => q.id), ['F-002']);
  const two = await swarm.answer('F-002', { text: 'Atlas' });
  assert.deepEqual(two, { answered: 'F-002', via: 'runtime' });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  assert.equal((await swarm.result()).report.summary, 'Asked: {"answers":[{"id":"db","selected":["Postgres"]},{"id":"name","selected":[],"custom":"Atlas"}]}');
  assert.deepEqual(swarm.status().openQuestions, []);

  // A question recorded in the ledger is answered with a steer to the Lead.
  const asked = swarm.findings.append({ author: 'lead', type: 'question', scope: 'coordinator', message: 'may I edit wrangler.jsonc?' });
  const answered = await swarm.answer(asked.id, { text: 'yes' });
  assert.equal(answered.via, 'steer');
  assert.match(swarm.inspect('findings').at(-1).message, new RegExp(`^Answer to ${asked.id}: yes$`));
  assert.deepEqual(swarm.openQuestions(), [], 'the steer names the question, which closes it');
});

test('a question a member is stopped on stays open and wakes a wait that starts after it', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('ask') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  const deadline = Date.now() + 5000;
  while (swarm.questions.waiting.size < 2 && Date.now() < deadline) await swarm.waitForChange(500);

  // Asked before the wait began, and nobody has been shown it.
  assert.equal(await swarm.waitForAttention(300), 'question');
  assert.equal(await swarm.waitForAttention(300, { sinceFinding: 'F-000' }), 'question');
  assert.equal(await swarm.waitForAttention(300, { sinceFinding: 'F-001' }), 'question', 'the second question is still news');
  assert.equal(await swarm.waitForAttention(300, { sinceFinding: 'F-002' }), 'timeout', 'a caller who has seen both is not woken again');

  // Only an answer closes it: a decision that names it does not.
  swarm.findings.append({ author: 'lead', type: 'decision', scope: 'csv', message: 'Write the file as UTF-8, closes F-001' });
  assert.deepEqual(swarm.openQuestions().map((q) => [q.id, q.blocking]), [['F-001', true], ['F-002', true]]);
  await swarm.answer('F-001', { selected: ['Postgres'] });
  await swarm.answer('F-002', { text: 'Atlas' });
  assert.deepEqual(swarm.openQuestions(), []);
  assert.equal(await swarm.waitForAttention(5000), 'idle');

  // A question that stops nobody does not wake every call that comes without a marker.
  swarm.phase = 'running';
  swarm.findings.append({ author: 'lead', type: 'result', scope: 'notes', message: 'F-001 to F-050 checked' });
  const later = swarm.findings.append({ author: 'lead', type: 'question', scope: 'coordinator', message: 'which port?' });
  assert.equal(await swarm.waitForAttention(300), 'timeout');
  assert.deepEqual(swarm.openQuestions().map((q) => q.id), [later.id], 'an entry cannot answer a question asked after it');
});

test('a question a member is stopped on is listed however many newer items are open', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('ask') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'question');
  for (let i = 0; i < 4; i += 1) swarm.findings.append({ author: 'lead', type: 'question', scope: 'coordinator', message: `question ${i}` });
  assert.deepEqual(swarm.openQuestions(3).map((q) => [q.id, q.blocking]), [['F-001', true], ['F-002', true], ['F-004', undefined], ['F-005', undefined], ['F-006', undefined]]);
});

test('a sandboxed member asks before stepping outside, and the coordinator decides', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('approval') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1, permission_mode: 'workspace-write' });
  assert.equal(await swarm.waitForAttention(5000), 'question');
  const [request] = swarm.status().openQuestions;
  assert.match(request.message, /^Approval: worker asks to run pwsh outside the workspace-write sandbox\. Reason given: npm install needs the network/);
  assert.equal(request.blocking, true);
  await assert.rejects(swarm.answer(request.id, { text: 'sure' }), /pass decision allow or reject/);
  assert.equal((await swarm.answer(request.id, { decision: 'allow' })).outcome, 'allowed-once');
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  assert.equal((await swarm.result()).report.summary, 'Approval: {"outcome":"allowed-once"}');
});

test('spec validation', () => {
  const manager = new SwarmManager();
  assert.throws(() => manager.normalizeSpec({ workspace: os.tmpdir() }), /objective is required/);
  assert.throws(() => manager.normalizeSpec({ objective: 'x', workspace: path.join(os.tmpdir(), 'nope-' + Date.now()) }), /does not exist/);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), max_agents: 99 }).maxAgents, 7);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), permission_mode: 'read-only' }).permissionMode, 'read-only');
  assert.throws(() => manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), permission_mode: 'bogus' }), /permission_mode must be one of/);
  assert.throws(() => manager.normalizeSpec({ objective: 'x' }), /workspace is required/);
  assert.throws(() => manager.normalizeSpec({ objective: 'x', workspace: 'relative/dir' }), /workspace is required/);
  const plain = manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir() });
  assert.equal(plain.maxAgents, 1);
  assert.equal(plain.design, false);
  assert.equal(plain.mode, 'build');
  assert.equal(plain.model, 'deepseek-flash');
  const design = manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), design: true });
  assert.equal(design.model, 'deepseek-flash', 'the default model reads images, so design swarms keep it');
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), design: true, model: 'deepseek-v4-pro' }).model, 'deepseek-v4-pro');
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), mode: 'refactor' }).mode, 'refactor');
  assert.throws(() => manager.normalizeSpec({ objective: 'x', workspace: os.tmpdir(), mode: 'nonsense' }), /mode must be one of/);
});

test('attentionReason holds routine progress and wakes on what needs the coordinator', () => {
  const base = { phase: 'running', error: null, newFindings: [], openQuestionIds: [], knownQuestionIds: [], toolErrorCount: 0, knownToolErrorCount: 0 };
  const f = (type, scope = 'pages/home') => ({ type, scope });
  assert.equal(attentionReason(base), null);
  assert.equal(attentionReason({ ...base, newFindings: [f('discovery'), f('result'), f('decision'), f('warning'), f('warning')] }), null);
  assert.equal(attentionReason({ ...base, newFindings: [f('decision', 'step7/plan')] }), 'plan');
  assert.equal(attentionReason({ ...base, newFindings: [f('warning'), f('warning'), f('warning')] }), 'warnings');
  assert.equal(attentionReason({ ...base, newFindings: [f('failure')] }), 'failure');
  assert.equal(attentionReason({ ...base, openQuestionIds: ['F-004'], knownQuestionIds: ['F-004'] }), null);
  assert.equal(attentionReason({ ...base, openQuestionIds: ['F-004', 'F-009'], knownQuestionIds: ['F-004'] }), 'question');
  assert.equal(attentionReason({ ...base, toolErrorCount: 3, knownToolErrorCount: 1 }), null);
  assert.equal(attentionReason({ ...base, toolErrorCount: 4, knownToolErrorCount: 1 }), 'tool-errors');
  assert.equal(attentionReason({ ...base, phase: 'idle' }), 'idle');
  assert.equal(attentionReason({ ...base, phase: 'stopped' }), 'stopped');
  assert.equal(attentionReason({ ...base, phase: 'detached' }), 'detached');
  assert.equal(attentionReason({ ...base, phase: 'owned-elsewhere' }), 'owned-elsewhere');
  assert.equal(attentionReason({ ...base, error: 'runtime exited' }), 'failed');
});

test('waitForAttention sleeps through routine findings and wakes on a failure or the end of the run', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'Make hello.txt', workspace, max_agents: 1, acceptance_criteria: ['hello.txt exists'] });
  assert.equal(await swarm.waitForAttention(5000), 'idle');

  const since = swarm.findings.lastId() ?? 'F-000';
  swarm.phase = 'running';
  swarm.findings.append({ author: 'lead', type: 'discovery', scope: 'notes', message: 'routine' });
  assert.equal(await swarm.waitForAttention(200, { sinceFinding: since }), 'timeout');
  const status = swarm.status({ sinceFinding: since });
  assert.deepEqual(status.findings.newByType, { discovery: 1 });

  setTimeout(() => swarm.findings.append({ author: 'reviewer', type: 'failure', scope: 'a11y', message: 'broken' }), 100);
  const started = Date.now();
  assert.equal(await swarm.waitForAttention(10_000, { sinceFinding: since }), 'failure');
  assert.ok(Date.now() - started < 5000, 'failure found by the poll, not the deadline');
});

test('swarm_result carries a compact ledger, risky files first, and writes a handoff', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'Make hello.txt', workspace, max_agents: 1, acceptance_criteria: ['hello.txt exists'] });
  await swarm.waitForAttention(5000);
  swarm.findings.append({ author: 'reviewer', type: 'failure', scope: 'gate', message: 'release gate exits 0 when blocked' });
  const fixed = swarm.findings.append({ author: 'reviewer', type: 'warning', scope: 'copy', message: 'too long' });
  swarm.findings.append({ author: 'lead', type: 'result', scope: 'copy', message: `Trimmed; resolves ${fixed.id}` });
  await swarm.steer('Owner confirmed: insured and bonded.');
  const result = await swarm.result();
  assert.equal(result.ledger.open.length, 1);
  assert.match(result.ledger.open[0], /release gate/);
  assert.equal(result.ledger.addressedCount, 1);
  assert.equal(result.findings, undefined, 'the full ledger is not returned');
  const handoff = fs.readFileSync(result.handoff, 'utf8');
  for (const needle of ['# Handoff:', 'Make hello.txt', 'insured and bonded', 'release gate exits 0', 'All done.']) {
    assert.ok(handoff.includes(needle), `handoff includes ${needle}`);
  }
});

test('brief and verify swarms work in place; a brief swarm reports its brief', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace }).isolate, true);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace, mode: 'verify' }).isolate, false);
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace, mode: 'brief', brief_words: 50 }).briefWords, 1000);

  const swarm = await manager.start({ objective: 'Brief the sources', workspace, mode: 'brief', max_agents: 1 });
  assert.equal(swarm.branch, null, 'no worktree for a brief swarm');
  assert.match(fs.readFileSync(path.join(swarm.dir, 'lead-prompt.md'), 'utf8'), /BRIEF MODE/);
  await swarm.waitForAttention(5000);
  assert.equal((await swarm.result()).brief.missing, true);
  fs.writeFileSync(swarm.briefPath, 'one two three four');
  const { brief } = await swarm.result();
  assert.equal(brief.words, 4);
  assert.equal(brief.overBudget, false);
  assert.equal(brief.text, 'one two three four', 'a finished brief comes back inline');
  fs.writeFileSync(swarm.briefPath, 'word '.repeat(swarm.spec.briefWords * 2));
  assert.equal((await swarm.result()).brief.text, undefined, 'an oversized brief is not inlined');
  assert.match(fs.readFileSync(path.join(swarm.dir, 'handoff.md'), 'utf8'), /Brief: .*brief\.md \(read this instead of the sources\)/);
  // A finished brief stays inline when the runtime goes away after the Lead finished.
  fs.writeFileSync(swarm.briefPath, 'one two three four');
  await swarm.client.close();
  const exited = await swarm.result();
  assert.equal(exited.complete, true);
  assert.equal(exited.brief.text, 'one two three four');
});

test('a design swarm result lists its final screenshots', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'Verify the site', workspace, mode: 'verify', design: true, max_agents: 1 });
  await swarm.waitForAttention(5000);
  const screens = path.join(swarm.dir, 'screens');
  for (const f of ['home-390-final.png', 'home-390-v1.png', 'service-deep-1440-final.png']) fs.writeFileSync(path.join(screens, f), '');
  const { screenshots } = await swarm.result();
  assert.equal(screenshots.length, 2);
  assert.ok(screenshots.every((p) => p.endsWith('-final.png')));
  assert.match(fs.readFileSync(path.join(swarm.dir, 'lead-prompt.md'), 'utf8'), /<screen>-<viewport>-final.png/);
});

test('owner questions come back complete, numbered, and only from this run', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'Stage 2', workspace, max_agents: 1 });
  await swarm.waitForAttention(5000);
  // A question left in the ledger by an earlier stage does not count.
  fs.appendFileSync(swarm.findings.file, JSON.stringify({ id: 'F-900', time: '2000-01-01T00:00:00.000Z', author: 'lead', type: 'question', scope: 'owner', message: 'Old stage question' }) + '\n');
  const long = `Information needed: ${'x'.repeat(1500)}`;
  swarm.findings.append({ author: 'lead', type: 'question', scope: 'owner', message: 'Approval: Do you approve the visual direction?' });
  swarm.findings.append({ author: 'lead', type: 'question', scope: 'coordinator', message: 'Which folder holds the logo?' });
  swarm.findings.append({ author: 'lead', type: 'question', scope: 'owner/images', message: long });
  const result = await swarm.result();
  assert.deepEqual(result.ownerQuestions.map((q) => q.n), [1, 2]);
  assert.equal(result.ownerQuestions[0].text, 'Approval: Do you approve the visual direction?');
  assert.equal(result.ownerQuestions[1].text, long, 'long questions are not cut at 500 characters');
  assert.ok(result.openQuestions.every((q) => !q.includes('visual direction')), 'owner questions stay out of the coordinator list');
  assert.ok(result.openQuestions.some((q) => q.includes('logo')));
  assert.match(fs.readFileSync(result.handoff, 'utf8'), /Questions for the owner[\s\S]*1\. Approval: Do you approve/);
});

test('old swarms on disk are not replayed at startup or by listing, only when one is asked for', async () => {
  const { swarmsDir } = await import('../src/config.mjs');
  const id = 'sw-990101000000-aaaa';
  const dir = path.join(swarmsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ objective: 'An old job', workspace: os.tmpdir(), mode: 'build', model: 'deepseek-flash', maxAgents: 1 }));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ phase: 'stopped', startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:01:00.000Z' }));
  fs.writeFileSync(path.join(dir, 'events.jsonl'), '');
  fs.mkdirSync(path.join(swarmsDir(), 'not-a-swarm'), { recursive: true });

  const manager = new SwarmManager();
  assert.equal(manager.swarms.size, 0, 'nothing is read when the server starts');
  const rows = manager.list({ limit: 200 });
  assert.deepEqual(rows.find((r) => r.swarmId === id), { swarmId: id, phase: 'stopped', workspace: os.tmpdir(), elapsedSeconds: 60, objective: 'An old job' });
  assert.equal(manager.swarms.size, 0, 'listing reads saved state, not logs');
  assert.equal(manager.list({ limit: 1 }).length, 1);
  assert.equal(manager.list({ limit: 1 })[0].swarmId, id, 'the newest swarm is kept when the list is cut');
  assert.equal(manager.get(id).phase, 'stopped');
  assert.equal(manager.swarms.size, 1);
  assert.throws(() => manager.get('sw-000000000000-zzzz'), /unknown swarm .*most recent: .*sw-990101000000-aaaa/);
  assert.throws(() => manager.get('../../etc'), /unknown swarm/);
});

test('stopping a swarm whose server is gone is written down, and only when someone asks for it', async () => {
  const { swarmsDir } = await import('../src/config.mjs');
  const id = 'sw-990102000000-bbbb';
  const dir = path.join(swarmsDir(), id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'spec.json'), JSON.stringify({ objective: 'x', workspace: os.tmpdir(), maxAgents: 1 }));
  const owner = { pid: 2 ** 22 + 7, heartbeatAt: new Date().toISOString() };
  const save = (phase) => fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ id, phase, owner, startedAt: '2026-01-01T00:00:00.000Z', endedAt: null }));
  save('running');
  const swarm = Swarm.fromDisk(id);
  assert.equal(swarm.phase, 'detached');
  swarm.state.apply({ method: 'session.event', params: { sessionId: 'root', event: { type: 'team/task', data: { task: { id: 'task-1', status: 'completed', ownerId: 'gone', ownerName: 'checker' } } } } });
  assert.equal(swarm.inspect('tasks')[0].owner, swarm.status().tasks.board[0].owner, 'inspect names the owner the board names');

  // A server that only looked at it says nothing about it when it closes.
  const looking = new SwarmManager();
  assert.equal(looking.get(id).phase, 'detached');
  await looking.shutdownAll();
  assert.equal(summarize(id).phase, 'detached');

  assert.equal((await swarm.stop()).phase, 'stopped');
  assert.equal(summarize(id).phase, 'stopped');
  assert.equal(Swarm.fromDisk(id).phase, 'stopped');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.ok(Date.parse(saved.endedAt) > 0);
  assert.deepEqual(saved.owner, owner, 'this process does not sign as its owner');

  // One that failed stays failed.
  save('failed');
  await Swarm.fromDisk(id).stop();
  assert.equal(summarize(id).phase, 'failed');
});

test('a continued swarm keeps its brief file, its screens folder and its word budget', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const brief = await manager.start({ objective: 'Brief the sources', workspace, mode: 'brief', brief_words: 5000, design: true });
  assert.equal(await brief.waitForAttention(5000), 'idle');
  fs.writeFileSync(brief.briefPath, 'one two three four');
  fs.writeFileSync(path.join(brief.screensDir, 'home-390-final.png'), '');
  const again = await manager.resume(brief.id, { instruction: 'finish' });
  assert.deepEqual([again.briefPath, again.screensDir, again.spec.briefWords], [brief.briefPath, brief.screensDir, 5000]);
  assert.equal(await again.waitForAttention(5000), 'idle');
  const result = await again.result();
  assert.equal(result.brief.text, 'one two three four', 'the brief the Lead already wrote is found');
  assert.equal(result.screenshots.length, 1);

  const build = await manager.start({ objective: 'Build it', workspace, isolate: false });
  assert.equal(await build.waitForAttention(5000), 'idle');
  const briefed = await manager.resume(build.id, { mode: 'brief' });
  assert.equal(briefed.spec.briefWords, 12_000);
  assert.equal(briefed.briefPath, path.join(briefed.dir, 'brief.md'), 'a build swarm had no brief to continue');

  // Nor does a brief from further back come through a swarm that was not a brief swarm.
  const built = await manager.resume(again.id, { mode: 'build', design: false });
  assert.equal(await built.waitForAttention(5000), 'idle');
  const fresh = await manager.resume(built.id, { mode: 'brief', design: true });
  assert.deepEqual([fresh.briefPath, fresh.screensDir], [path.join(fresh.dir, 'brief.md'), path.join(fresh.dir, 'screens')]);
});

test('a token budget is enforced by stopping the runtime, after the Lead was told to wrap up', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace }).tokenBudget, undefined, 'no cap unless one is asked for');
  assert.equal(manager.normalizeSpec({ objective: 'x', workspace, token_budget: 0, max_minutes: 0 }).maxMinutes, undefined);

  // The teammate's turn takes the team to 420 of 500 tokens, and the Lead's report to 1,000.
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1, token_budget: 500, max_minutes: 30 });
  const prompt = fs.readFileSync(path.join(swarm.dir, 'lead-prompt.md'), 'utf8');
  assert.match(prompt, /LIMITS\nThis swarm is stopped at 500 tokens across all members \(prompt, cached prompt, and output\) or 30 minutes of work, whichever comes first\./);
  assert.equal(await swarm.waitForAttention(5000), 'stopped');
  assert.equal(swarm.phase, 'stopped');
  assert.equal(swarm.limitHit.kind, 'tokens');
  assert.equal(swarm.tokensUsed(), 1000);
  const status = swarm.status();
  assert.equal(status.stoppedBy, 'token budget reached: 1,000 of 500 tokens');
  assert.deepEqual(status.cost.budget, { tokens: 500, usedPct: 200 });
  const ledger = swarm.findings.readAll();
  assert.deepEqual(ledger.map((f) => [f.author, f.type]), [['runtime', 'steer'], ['runtime', 'failure']]);
  assert.match(ledger[0].message, /^LIMIT: token budget nearly used: 420 of 500 tokens\. The runtime stops this swarm at the limit\./);
  assert.match(ledger[1].message, /^DotSwarm stopped this swarm: token budget reached: 1,000 of 500 tokens\..*swarm_resume continues it/);
  const result = await swarm.result();
  assert.equal(result.stoppedBy, status.stoppedBy);
  assert.match(result.ledger.open[0], /token budget reached/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(swarm.dir, 'state.json'), 'utf8')).limitHit.kind, 'tokens', 'a later process sees why it stopped');
  assert.equal(new SwarmManager().get(swarm.id).status().stoppedBy, status.stoppedBy);

  // Resuming keeps the limit unless a new one is given; the count starts from zero.
  const again = await manager.resume(swarm.id, { instruction: 'finish', tokenBudget: 5000 });
  assert.deepEqual([again.spec.tokenBudget, again.spec.maxMinutes], [5000, 30]);
  assert.match(fs.readFileSync(path.join(again.dir, 'lead-prompt.md'), 'utf8'), /This swarm is stopped at 5,000 tokens[^\n]*The count starts again from zero now\./);
  assert.equal(await again.waitForAttention(5000), 'idle');
  assert.equal(again.limitHit, null);
  assert.deepEqual(again.status().cost.budget, { tokens: 5000, usedPct: 11.6 });
  await again.stop();
  const lifted = await manager.resume(again.id, { tokenBudget: 0, maxMinutes: 0 });
  assert.deepEqual([lifted.spec.tokenBudget, lifted.spec.maxMinutes], [undefined, undefined]);
});

test('the time limit counts work, not waiting, and stops a swarm that runs past it', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('slow-teammate') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  // The fake team works for about 400 ms; a limit of 120 ms is long past when its last message arrives.
  swarm.spec.maxMinutes = 0.002;
  assert.equal(await swarm.waitForAttention(5000), 'stopped');
  assert.equal(swarm.limitHit.kind, 'time');
  assert.match(swarm.status().stoppedBy, /^time limit reached: 0 of 0\.002 minutes of work$/);

  const idle = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => idle.shutdownAll());
  const done = await idle.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await done.waitForAttention(5000), 'idle');
  const worked = done.workedMs();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(done.workedMs(), worked, 'a finished swarm is not on the clock');
});

test('a Lead that goes over its teammate ceiling is told so by the runtime, once', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  // The fake Lead always creates one teammate; a ceiling of zero puts it over.
  const manager = new SwarmManager({ launch: (context) => { context.swarm.spec.maxAgents = 0; return fakeLaunch('normal')(context); } });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace });
  while (swarm.phase !== 'idle' || swarm.steerDelivery().read < 1) await swarm.waitForChange(500);
  const steers = swarm.findings.readAll().filter((f) => f.type === 'steer');
  assert.deepEqual(steers.map((f) => [f.author, f.message]), [['runtime', 'TEAMMATE CEILING: you have created 1 teammate and the ceiling is 0. Create no more. Finish with the ones you have.']]);
  assert.deepEqual(swarm.status().teammatesOverBudget, { budget: 0, spawned: 1 });
});

test('the machine has a fixed number of runtime slots, and a halt stops everything and lets nothing start', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const control = await import('../src/control.mjs');
  const manager = new SwarmManager({ launch: fakeLaunch('hold') });
  t.after(async () => { await manager.shutdownAll(); control.clearHalt(); delete process.env.DOTSWARM_MAX_SWARMS; });
  assert.deepEqual(control.liveSlots(), [], 'earlier swarms gave their slots back');

  process.env.DOTSWARM_MAX_SWARMS = '2';
  const first = await manager.start({ objective: 'a', workspace });
  const second = await manager.start({ objective: 'b', workspace });
  assert.deepEqual(control.liveSlots(), [first.id, second.id].sort());
  await assert.rejects(manager.start({ objective: 'c', workspace }), (error) => {
    assert.equal(error.code, 'SLOTS_FULL');
    assert.match(error.message, /^2 swarm runtimes are already open on this machine and the limit is 2\. Wait for one to finish, or stop one\. To run many jobs, queue them with swarm_queue_add/);
    return true;
  });
  assert.equal(manager.swarms.size, 2, 'a refused start leaves no swarm behind');
  await second.stop();
  const third = await manager.start({ objective: 'c', workspace });
  assert.deepEqual(control.liveSlots(), [first.id, third.id].sort(), 'a stopped swarm frees its slot');

  // The halt: both running swarms stop, and nothing starts or resumes until it is lifted.
  const { halt, stopped } = await manager.haltAll('spend is out of hand');
  assert.deepEqual(stopped.sort(), [first.id, third.id].sort());
  assert.deepEqual([first.phase, first.limitHit.kind, third.phase], ['stopped', 'halt', 'stopped']);
  assert.equal(first.status().stoppedBy, 'DotSwarm was halted: spend is out of hand');
  assert.match(first.findings.readAll().at(-1).message, /Nothing starts until the halt is lifted\./);
  assert.deepEqual(control.liveSlots(), []);
  await assert.rejects(manager.start({ objective: 'd', workspace }), new RegExp(`DotSwarm is halted \\(spend is out of hand\\) since ${halt.since}`));
  await assert.rejects(manager.resume(first.id), (error) => error.code === 'HALTED');
  control.clearHalt();
  const resumed = await manager.resume(first.id, { instruction: 'carry on' });
  assert.equal(resumed.limitHit, null);
  assert.equal(await resumed.waitForAttention(5000), 'idle');

  // A halt set by another process is seen by a running swarm on its own check, within seconds.
  const fourth = await manager.start({ objective: 'e', workspace });
  control.setHalt('from another session');
  assert.equal(await fourth.waitForAttention(9000), 'stopped');
  assert.equal(fourth.status().stoppedBy, 'DotSwarm was halted: from another session');
});

test('a steer in flight when a limit stops the swarm does not revive it or mark it failed', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1, token_budget: 500 });
  assert.equal(await swarm.waitForAttention(5000), 'stopped');
  // The warning steer's prompt was acknowledged after the stop began; the runtime exits shortly after.
  const deadline = Date.now() + 5000;
  while (!swarm.client.exited && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(swarm.phase, 'stopped', 'the exit handler must not turn a limit-stopped swarm into a failure');
  assert.equal(swarm.error, null);
  assert.equal(swarm.limitHit.kind, 'tokens');
});

test('time waiting on a question does not count toward the time limit', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('ask') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  swarm.spec.maxMinutes = 0.005; // 300 ms of work; the wait below is a second
  assert.equal(await swarm.waitForAttention(5000), 'question');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await swarm.answer('F-001', { selected: ['Postgres'] });
  await swarm.answer('F-002', { text: 'Atlas' });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  assert.equal(swarm.limitHit, null, 'the wait on the coordinator was not work');
  assert.equal(swarm.status().reportReady, true);
});

test('a finished swarm does not keep accumulating work time while it sits idle', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  const idleAt = Date.now();
  await new Promise((resolve) => setTimeout(resolve, 600));
  const worked = swarm.workedMs();
  assert.ok(worked <= idleAt - Date.parse(swarm.startedAt) + 20, `workedMs ${worked} counts idle time`);
});

test('stopping a finished swarm keeps its report complete and reviewable', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  assert.equal(swarm.status().reportReady, true);
  await swarm.stop();
  assert.equal(swarm.phase, 'stopped');
  const result = await swarm.result();
  assert.equal(result.complete, true);
  assert.equal(result.review?.stage, 'reported');
  assert.ok(result.review?.revision);
  assert.equal(swarm.status().reportReady, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(swarm.dir, 'review.json'), 'utf8')).stage, undefined, 'the review is a report, not an interruption');
});

test('a halt during startup stops the swarm and fails the start, and a shutdown during startup launches nothing', async (t) => {
  const repo = tempGitRepo();
  const control = await import('../src/control.mjs');
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(async () => { await manager.shutdownAll(); control.clearHalt(); });

  // The halt arrives while the worktree is still being created, before any runtime is launched.
  const starting = manager.start({ objective: 'x', workspace: repo });
  const halted = assert.rejects(starting, (error) => error.code === 'HALTED');
  const { stopped } = await manager.haltAll('halted while starting');
  await halted;
  assert.equal(stopped.length, 1);
  const swarm = manager.swarms.get(stopped[0]);
  assert.equal(swarm.phase, 'stopped');
  assert.equal(swarm.limitHit.kind, 'halt');
  assert.equal(swarm.error, null);
  assert.deepEqual(control.liveSlots(), [], 'the slot was given back');
  control.clearHalt();

  // A coordinator shutdown racing the start must not launch a runtime after it returns.
  const closing = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => closing.shutdownAll());
  const pending = closing.start({ objective: 'y', workspace: repo });
  const rejected = assert.rejects(pending);
  await closing.shutdownAll();
  await rejected;
  const refused = [...closing.swarms.values()][0];
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(refused.phase, 'stopped');
  assert.equal(refused.error, null);
  assert.equal(refused.alive, false, 'no runtime was launched after shutdown');
  assert.equal(refused.client, null);
});

test('a halt arriving just before the start prompt is acknowledged still stops the start', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const control = await import('../src/control.mjs');
  let release;
  const manager = new SwarmManager({ launch: (context) => {
    const client = fakeLaunch('normal')(context);
    const prompt = client.prompt.bind(client);
    let first = true;
    client.prompt = async (sessionId, text) => {
      const messageId = await prompt(sessionId, text);
      if (!first) return messageId;
      first = false;
      await new Promise((resolve) => { release = resolve; });
      return messageId;
    };
    return client;
  }});
  t.after(async () => { await manager.shutdownAll(); control.clearHalt(); });
  const starting = manager.start({ objective: 'x', workspace });
  const halted = assert.rejects(starting, (error) => error.code === 'HALTED');
  const deadline = Date.now() + 5000;
  while (!release && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const swarm = manager.swarms.get([...manager.swarms.keys()][0]);
  assert.equal(swarm.phase, 'starting');
  const { stopped } = await manager.haltAll('halted before prompt ack');
  assert.deepEqual(stopped, [swarm.id]);
  release();
  await halted;
  assert.equal(swarm.phase, 'stopped', 'the start tail must not revive a halted swarm');
  assert.equal(swarm.error, null);
  assert.equal(swarm.limitHit.kind, 'halt');
  assert.equal(swarm.alive, false);
});

test('a limit that is reached is not preceded by a warning steer when another limit is also nearly used', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace, max_agents: 1, token_budget: 500 });
  swarm.workedMs(); // the 420-token teammate message is the first check, about 20 ms later
  swarm.spec.maxMinutes = 0.0001;
  assert.equal(await swarm.waitForAttention(5000), 'stopped');
  assert.equal(swarm.limitHit.kind, 'time');
  assert.deepEqual(swarm.findings.readAll().filter((f) => f.type === 'steer'), [], 'the swarm was stopped, not told to wrap up');
});

test('a start that fails before launching its runtime gives its slot back', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-home-'));
  const previousHome = process.env.DOTSWARM_HOME;
  process.env.DOTSWARM_HOME = home;
  const control = await import('../src/control.mjs');
  try {
    // The swarm directory cannot be created, so the failure happens after #admit took a slot.
    fs.writeFileSync(path.join(home, 'swarms'), 'not a directory');
    const manager = new SwarmManager({ launch: fakeLaunch('normal') });
    await assert.rejects(manager.start({ objective: 'x', workspace: os.tmpdir() }), /ENOTDIR|not a directory/i);
    assert.deepEqual(control.liveSlots(), [], 'the refused start released its slot');
  } finally {
    process.env.DOTSWARM_HOME = previousHome;
  }
});

test('a halt stops a swarm whose Lead had already finished without costing it its report', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const control = await import('../src/control.mjs');
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(async () => { await manager.shutdownAll(); control.clearHalt(); });
  const swarm = await manager.start({ objective: 'Make hello.txt', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  await manager.haltAll('stop everything');
  assert.deepEqual([swarm.phase, swarm.limitHit.kind, swarm.reportReady], ['stopped', 'halt', true]);
  const result = await swarm.result();
  assert.equal(result.complete, true, 'the finished work is still a complete, reviewable result');
  assert.equal(result.review.stage, 'reported');

  // A swarm halted in the middle of its work has no report to trust.
  control.clearHalt();
  const busy = new SwarmManager({ launch: fakeLaunch('hold') });
  t.after(() => busy.shutdownAll());
  const working = await busy.start({ objective: 'x', workspace });
  await busy.haltAll('again');
  assert.deepEqual([working.phase, working.reportReady, (await working.result()).complete], ['stopped', false, false]);
});

test('a subagent beside the team reads the ledger, records under its own name, and can wake the Lead', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch: fakeLaunch('normal') });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'Make hello.txt', workspace, max_agents: 1 });
  assert.equal(await swarm.waitForAttention(5000), 'idle');
  swarm.findings.append({ author: 'lead', type: 'discovery', scope: 'src', message: 'tokens live in theme.css' });
  assert.deepEqual(await swarm.ledger(), { latestId: 'F-001', entries: ['F-001 [discovery] (src) by lead: tokens live in theme.css'] });

  const noted = await swarm.ledger({ author: 'dotswarm-reviewer', type: 'warning', scope: 'src', message: 'hello.txt has no trailing newline' });
  assert.deepEqual(noted, { recorded: 'F-002', latestId: 'F-002' });
  assert.equal(swarm.phase, 'idle', 'recording wakes nobody');
  assert.deepEqual((await swarm.ledger({ since: 'F-001' })).entries, ['F-002 [warning] (src) by dotswarm-reviewer: hello.txt has no trailing newline']);
  assert.deepEqual((await swarm.ledger({ type: 'discovery' })).entries.length, 1);

  // A question reaches the coordinator the way a team member's does.
  await swarm.ledger({ author: 'dotswarm-designer', type: 'question', scope: 'coordinator', message: 'Which brand colour?' });
  assert.deepEqual(swarm.status().openQuestions.map((q) => [q.id, q.author]), [['F-003', 'dotswarm-designer']]);

  // It signs with its own name and never steers.
  const entry = { type: 'warning', scope: 'src', message: 'x' };
  await assert.rejects(swarm.ledger(entry), /author is required/);
  await assert.rejects(swarm.ledger({ ...entry, author: 'Lead' }), /belongs to the team/);
  await assert.rejects(swarm.ledger({ ...entry, author: 'worker' }), /belongs to the team/);
  await assert.rejects(swarm.ledger({ ...entry, author: 'dotswarm-writer', type: 'steer' }), /Only the coordinator steers/);
  await assert.rejects(swarm.ledger({ ...entry, author: 'dotswarm-writer', type: 'note' }), /type must be one of/);
  assert.equal(swarm.findings.readAll().length, 3, 'a refused entry is not recorded');

  // to_lead is a message to the Lead: its next turn, named as coming from the specialist.
  const sent = await swarm.ledger({ author: 'dotswarm-designer', type: 'decision', scope: 'design', message: 'Use the tokens in theme.css', toLead: true });
  assert.deepEqual([sent.recorded, sent.delivered, swarm.phase], ['F-004', true, 'running']);
  assert.equal(await swarm.waitForAttention(5000, { sinceFinding: 'F-004' }), 'idle');
  const prompt = swarm.inspect('prompts').at(-1);
  assert.equal(prompt.kind, 'message');
  assert.match(prompt.text, /^\[Message from dotswarm-designer, a specialist working beside your team for the coordinator\] \(F-004\)\nUse the tokens in theme\.css/);
  assert.deepEqual(swarm.status().steers, { sent: 0, read: 0 }, 'a message is not a steer');
  assert.equal(swarm.reportReady, true);

  // Once the runtime is gone the entry is still recorded, and any server process on the machine reads it.
  await swarm.stop();
  const late = await swarm.ledger({ author: 'dotswarm-reviewer', type: 'failure', scope: 'src', message: 'hello.txt is empty', toLead: true });
  assert.deepEqual([late.recorded, late.delivered], ['F-005', false]);
  assert.match(late.note, /not woken: swarm sw-\S+ is stopped/);
  const elsewhere = new SwarmManager({ launch: fakeLaunch('normal') }).get(swarm.id);
  assert.deepEqual((await elsewhere.ledger({ since: 'F-004' })).entries, ['F-005 [failure] (src) by dotswarm-reviewer: hello.txt is empty']);
  assert.equal((await elsewhere.ledger({ author: 'dotswarm-reviewer', type: 'result', scope: 'src', message: 'F-005 withdrawn' })).recorded, 'F-006');
});
