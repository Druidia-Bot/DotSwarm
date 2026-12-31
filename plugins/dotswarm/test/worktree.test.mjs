import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-worktree-test-'));
const { SwarmManager } = await import('../src/swarm-manager.mjs');
const { DshClient } = await import('../src/dsh-client.mjs');
const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-dsh.mjs');

const launch = ({ swarm, patchFile }) => new DshClient({
  command: process.execPath, args: [fake, '--profile', 'swarm', '--patch', patchFile], cwd: swarm.workspace,
  env: { ...process.env, FAKE_DSH_MODE: 'normal' }, initializeTimeoutMs: 10_000, requestTimeoutMs: 5000,
});

async function untilIdle(swarm) {
  const deadline = Date.now() + 5000;
  while (swarm.phase !== 'idle' && Date.now() < deadline) await swarm.waitForChange(300);
  assert.equal(swarm.phase, 'idle');
}

function tempGitRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-repo-')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' }).toString().trim();
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'test');
  fs.mkdirSync(path.join(dir, 'site'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  fs.writeFileSync(path.join(dir, 'site', 'old.txt'), 'old\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored/\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  return { dir, git };
}

test('a worktree starts from the checkout as it stands, and the team\'s work comes back as one patch', async (t) => {
  const { dir, git } = tempGitRepo();
  // What the coordinator wrote and did not commit: a new file, an edit, a deletion, and something ignored.
  fs.writeFileSync(path.join(dir, 'site', 'first-instance.txt'), 'the pattern\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\nedited by the coordinator\n');
  fs.rmSync(path.join(dir, 'site', 'old.txt'));
  fs.mkdirSync(path.join(dir, 'ignored'));
  fs.writeFileSync(path.join(dir, 'ignored', 'big.bin'), 'x');

  const manager = new SwarmManager({ launch });
  t.after(() => manager.shutdownAll());
  // The workspace is a folder below the repository root; it stays below it in the worktree.
  const swarm = await manager.start({ objective: 'repeat the pattern', workspace: path.join(dir, 'site') });
  assert.equal(swarm.branch, `swarm/${swarm.id}`);
  assert.equal(path.basename(swarm.workspace), 'site');
  const worktree = path.dirname(swarm.workspace);
  assert.equal(swarm.carried, 3);
  assert.equal(fs.readFileSync(path.join(swarm.workspace, 'first-instance.txt'), 'utf8'), 'the pattern\n');
  assert.match(fs.readFileSync(path.join(worktree, 'README.md'), 'utf8'), /edited by the coordinator/);
  assert.ok(!fs.existsSync(path.join(swarm.workspace, 'old.txt')), 'a deletion is carried over');
  assert.ok(!fs.existsSync(path.join(worktree, 'ignored')), 'ignored files stay behind');
  assert.equal(git('status', '--porcelain', '--untracked-files=all').split('\n').length, 3, 'the checkout itself is untouched');
  await untilIdle(swarm);

  // Before the team changes anything, there is nothing to apply: the carried work is the baseline.
  const empty = await swarm.result();
  assert.equal(empty.git.changedFiles, 0);
  assert.equal(empty.git.patch, undefined);

  // The team adds a file, edits the first instance, and commits nothing.
  fs.writeFileSync(path.join(swarm.workspace, 'second.txt'), 'built by the team\n');
  fs.appendFileSync(path.join(swarm.workspace, 'first-instance.txt'), 'and extended\n');
  fs.writeFileSync(path.join(worktree, 'package.json'), '{}\n');
  const result = await swarm.result();
  assert.equal(result.git.changedFiles, 3);
  assert.match(result.git.diffStat, /second\.txt/, 'new files show in the diff stat');
  assert.deepEqual(result.readFirst, ['package.json']);
  assert.ok(fs.existsSync(result.git.patch));
  assert.match(result.git.apply, /^git -C ".+" apply --whitespace=nowarn ".+changes\.patch"$/);

  // The command applies the team's work, and only the team's work, onto the uncommitted checkout.
  execFileSync(result.git.apply, { shell: true, stdio: 'pipe' });
  assert.equal(fs.readFileSync(path.join(dir, 'site', 'second.txt'), 'utf8').replace(/\r\n/g, '\n'), 'built by the team\n');
  assert.equal(fs.readFileSync(path.join(dir, 'site', 'first-instance.txt'), 'utf8').replace(/\r\n/g, '\n'), 'the pattern\nand extended\n');
  assert.match(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), /edited by the coordinator/);

  // Stopping with remove_worktree deletes the worktree and the branch; a plain stop keeps both.
  const kept = await swarm.stop();
  assert.equal(kept.worktree, undefined);
  assert.ok(fs.existsSync(worktree));
  const removed = await swarm.stop({ removeWorktree: true });
  assert.equal(removed.worktree, 'removed');
  assert.ok(!fs.existsSync(worktree));
  assert.equal(git('branch', '--list', 'swarm/*'), '');
  assert.equal((await swarm.stop({ removeWorktree: true })).worktree, 'already removed');
  await assert.rejects(manager.resume(swarm.id), /no longer exists/);
});

test('a finished swarm that is still idle can be resumed; its runtime is stopped first', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch });
  t.after(() => manager.shutdownAll());
  const first = await manager.start({ objective: 'build', workspace });
  await assert.rejects(manager.resume(first.id), /still running/, 'a team mid-turn is steered, not resumed');
  await untilIdle(first);
  const next = await manager.resume(first.id, { mode: 'refactor', instruction: '1. rename x' });
  assert.equal(first.phase, 'stopped');
  assert.equal(first.alive, false);
  assert.equal(next.spec.mode, 'refactor');
  assert.equal(next.spec.resume.fromSwarmId, first.id);
});

test('a question closes when a later result, decision, or steer names it', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace });
  await untilIdle(swarm);
  const add = (type, scope, message) => swarm.findings.append({ author: 'lead', type, scope, message });
  const q1 = add('question', 'coordinator', 'may I edit wrangler.jsonc?');
  const q2 = add('question', 'coordinator', 'which port?');
  const note = add('warning', 'coordinator', 'the deploy key is missing');
  assert.deepEqual(swarm.openQuestions().map((q) => q.id), [q1.id, q2.id, note.id]);
  add('result', 'coordinator', `${q1.id} answered: yes, edited`);
  assert.deepEqual(swarm.openQuestions().map((q) => q.id), [q2.id, note.id], 'the answer is not itself an open item');
  await swarm.steer(`${q2.id}: use 8787`);
  assert.deepEqual(swarm.openQuestions().map((q) => q.id), [note.id]);
  add('decision', 'deploy', `${note.id}: deploy is out of scope for this run`);
  assert.deepEqual(swarm.status().openQuestions, []);
});

test('a runtime that exits after the Lead finished is stopped, not failed, and records no error', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch });
  const swarm = await manager.start({ objective: 'x', workspace });
  await untilIdle(swarm);
  await swarm.client.close();
  assert.equal(swarm.phase, 'stopped');
  assert.equal(swarm.error, null);
  const result = await swarm.result();
  assert.equal(result.error, undefined);
  assert.equal(result.complete, true);
  assert.equal(result.review.stage, 'reported');
  // state.json is replaced whole, never rewritten in place, so no reader sees half of it.
  assert.deepEqual(fs.readdirSync(swarm.dir).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(swarm.dir, 'state.json'), 'utf8')).phase, 'stopped');
});

test('a burst of tool errors still wakes the coordinator late in a long run', async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-ws-'));
  const manager = new SwarmManager({ launch });
  t.after(() => manager.shutdownAll());
  const swarm = await manager.start({ objective: 'x', workspace });
  await untilIdle(swarm);
  const toolError = (code) => swarm.state.apply({ method: 'session.event', params: { sessionId: 'sess-worker-1', event: { type: 'tool/result', data: { error: { code, reason: 'denied' } } } } });
  // Far more errors than the recent list keeps, then a wait, then three more.
  for (let i = 0; i < 25; i += 1) toolError('EPERM');
  // The Lead is mid-turn again, as it is while teammates work.
  swarm.state.rootStatus = 'running';
  swarm.phase = 'running';
  const waiting = swarm.waitForAttention(4000);
  for (let i = 0; i < 3; i += 1) toolError('FS_NOT_OBSERVED');
  const pending = new Promise((resolve) => setTimeout(resolve, 100, 'pending'));
  assert.equal(await Promise.race([waiting, pending]), 'pending', 'the harness\'s own guards are not failures');
  for (let i = 0; i < 3; i += 1) toolError('EPERM');
  assert.equal(await waiting, 'tool-errors');
});

test('a worktree that cannot be made leaves the checkout alone, even when that is a worktree itself', async (t) => {
  const { dir, git } = tempGitRepo();
  const checkout = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-linked-')), 'mine');
  git('worktree', 'add', '-q', '-b', 'mine', checkout);
  fs.writeFileSync(path.join(checkout, 'unsaved.txt'), 'not committed\n');
  // Its message hook refuses the commit that holds the uncommitted work, after the worktree was added.
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'prepare-commit-msg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const manager = new SwarmManager({ launch });
  t.after(() => manager.shutdownAll());
  const failed = await manager.start({ objective: 'x', workspace: checkout }).then(() => null, (error) => error);
  assert.ok(failed, 'the start fails');
  const swarm = manager.get(failed.swarmId);
  assert.equal(swarm.branch, null, 'it owns no worktree');
  assert.deepEqual(await swarm.stop({ removeWorktree: true }), { phase: 'failed', worktree: 'this swarm has no worktree' });
  assert.equal(fs.readFileSync(path.join(checkout, 'unsaved.txt'), 'utf8'), 'not committed\n');
  assert.equal(git('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 2, 'the half-made one is gone');
  assert.equal(git('branch', '--list', 'swarm/*'), '');
});
