import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { outsideScope, plan, scopes, sensitivePath } from '../src/planning.mjs';
import { dispatch } from '../src/hybrid.mjs';
import { ROOT } from '../src/config.mjs';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-routing-'));
process.env.DOTSWARM_HOME = workspace;
const missing = { codex: true, requireRuntime: () => { throw new Error('Missing provider key'); } };

function tempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-dispatch-repo-'));
  const run = (args) => execFileSync('git', args, { cwd: dir, windowsHide: true, stdio: 'pipe' });
  run(['init', '-q']);
  run(['config', 'user.email', 't@example.com']);
  run(['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'init']);
  return dir;
}

test('decisions stay with the session and independent reviews use the current host', () => {
  const tasks = [{ id: 'a', kind: 'architecture' }, { id: 'b', kind: 'review' },
    { id: 'c', kind: 'brief' }, { id: 'd', kind: 'verify', read_only: true, high_risk: true }];
  const result = plan({ workspace, tasks }, false);
  assert.equal(result.waves.length, 1);
  const [a, b, c, d] = result.waves[0];
  assert.equal(a.executor, 'coordinator');
  assert.equal(b.executor, 'dotswarm:dotswarm-reviewer');
  assert.equal(c.mode, 'brief');
  assert.equal(d.mode, 'verify');
  assert.equal(d.reviewer, 'dotswarm:dotswarm-reviewer');
  assert.equal(plan({ workspace, tasks }).waves[0][1].executor, 'dotswarm-reviewer');
});

test('a high-risk native assignment retains host-specific review instructions without a key', async () => {
  const tasks = [{ id: 'signin', kind: 'design', objective: 'Sketch a form', write_scopes: ['auth.js'] }];
  const batch = await dispatch({ workspace, tasks }, { ...missing, codex: false });
  assert.equal(batch.host[0].agent, 'dotswarm:dotswarm-designer');
  assert.equal(batch.host[0].independentReview.agent, 'dotswarm:dotswarm-reviewer');
  assert.deepEqual(batch.launched, []);
});

test('missing provider leaves host assignments available and clearly marks pending work', async () => {
  const tasks = [{ id: 'a', kind: 'decision', objective: 'Choose direction' },
    { id: 'b', kind: 'brief', objective: 'Read sources' }];
  const result = await dispatch({ workspace, tasks }, missing);
  assert.equal(result.host[0].action, 'coordinate');
  assert.equal(result.queueId, undefined);
  assert.deepEqual(result.pending, ['b']);
  assert.match(result.blocked, /Missing provider/);
  assert.deepEqual(result.launched, []);
});

test('dispatch refuses scope and dependency mistakes before attempting provider work', async () => {
  let starts = 0;
  const run = (tasks, extra) => dispatch({ workspace, tasks, ...extra }, { codex: true, requireRuntime() { starts++; } });
  const a = { id: 'a', kind: 'build', objective: 'Implement', write_scopes: ['src'] };
  await assert.rejects(() => run([a, { ...a, id: 'b', write_scopes: ['src/file'] }]), /one ready wave/);
  await assert.rejects(() => run([a, { ...a, id: 'b', after: ['a'] }]), /one ready wave/);
  await assert.rejects(() => run([{ ...a, specialist: 'writer' }]), /Conflicting/);
  await assert.rejects(() => run([{ ...a, write_scopes: [] }]), /write_scopes/);
  await assert.rejects(() => run([{ ...a, kind: 'review' }]), /read-only/);
  await assert.rejects(() => run([a], { permission_mode: 'read-only' }), /conflicts/);
  await assert.rejects(() => run([a], { max_minutes: 'zero' }), /max_minutes/);
  await assert.rejects(() => run([{ ...a, read_only: 'false' }]), /boolean/);
  await assert.rejects(() => run([{ ...a, kind: 'unknown' }]), /Unknown task/);
  assert.equal(starts, 0);
  assert.match((await run([a])).blocked, /git checkout/);
});

test('native reviewer instructions match, with a restricted tool set on both hosts', () => {
  const read = (ext) => fs.readFileSync(path.join(ROOT, 'agents', 'dotswarm-reviewer.' + ext), 'utf8').replaceAll('\r\n', '\n');
  const md = read('md');
  const toml = read('toml');
  assert.equal(md.split('\n---\n')[1].trim(), toml.split('"""')[1].trim());
  // Read-only, plus the one tool that lets it use a team's ledger.
  assert.match(md, /^tools: Read, Grep, Glob, mcp__plugin_dotswarm_dotswarm__swarm_ledger$/m);
  assert.match(toml, /^sandbox_mode = "read-only"$/m);
});

test('readers do not overlap writers when planning waves', () => {
  const tasks = [
    { id: 'audit', kind: 'review' },
    { id: 'build', kind: 'build', write_scopes: ['src/feature.js'] },
  ];
  assert.deepEqual(plan({ workspace, tasks }).waves.map((w) => w.map((t) => t.id)), [['audit', 'build']]);
  assert.deepEqual(plan({ workspace, tasks: tasks.slice().reverse() }).waves.map((w) => w.map((t) => t.id).sort()), [['audit', 'build']]);
});

test('dispatch runs a provider edit beside a read-only host assignment instead of refusing the group', async () => {
  const created = [];
  const queues = { create(input, opts) {
    created.push({ input, opts });
    return { runner: { queue: { id: 'q-hybrid' } }, jobIds: input.jobs.map((_, i) => 'j-00' + (i + 1)) };
  } };
  const repo = tempGitRepo();
  const tasks = [
    { id: 'audit', kind: 'review', objective: 'Audit error handling' },
    { id: 'build', kind: 'build', objective: 'Add the help page', write_scopes: ['src/help.js'] },
  ];
  const batch = await dispatch({ workspace: repo, tasks }, { codex: true, queues, requireRuntime() {} });
  assert.deepEqual(batch.launched, [{ id: 'build', job: 'j-001' }]);
  assert.deepEqual(batch.host.map((h) => [h.id, h.agent]), [['audit', 'dotswarm-reviewer']]);
  assert.equal(batch.blocked, undefined);
  assert.equal(created.length, 1);
  assert.equal(created[0].opts.hybrid, true);
  assert.deepEqual(created[0].input.jobs.map((j) => j.hybrid), [{ taskId: 'build', mode: 'build', readOnly: false, independent: false }]);
});

test('an explicit after dependency still orders a reader behind the edit it must see', () => {
  const tasks = [
    { id: 'build', kind: 'build', write_scopes: ['src/a.js'] },
    { id: 'audit', kind: 'review', after: ['build'] },
  ];
  assert.deepEqual(plan({ workspace, tasks }).waves.map((w) => w.map((t) => t.id)), [['build'], ['audit']]);
});

test('glob scopes cover dotfiles like directory scopes do', () => {
  assert.deepEqual(outsideScope(['src/.env', 'src/.gitignore', 'src/nested/.hidden', 'src/a.js'], ['src/**']), []);
  assert.deepEqual(outsideScope(['src/.env', 'src/nested/.hidden'], ['src']), []);
  assert.deepEqual(outsideScope(['src-other/a.js', 'src/.env'], ['src/**']), ['src-other/a.js']);
  assert.deepEqual(outsideScope(['pkg/Src/.Env'], ['SRC/**'], 'pkg/', true), []);
});

test('./ normalizes to the workspace root like the directory scope it names', () => {
  assert.deepEqual(scopes(['./', '.', './src/']), ['.', '.', 'src']);
  assert.deepEqual(outsideScope(['a.js', 'src/b.js'], ['./']), []);
  const { waves } = plan({ workspace, tasks: [{ id: 'root', write_scopes: ['./'] }] });
  assert.deepEqual(waves[0].map((t) => t.id), ['root']);
});

test('sensitive paths cover tokens beside globs, parentheses and Windows separators', async () => {
  for (const p of ['src/*auth*', 'app/(auth)/login/page.tsx', 'src\\auth.js', 'src/sessions/a.js',
    'src/deployments/prod.yaml', 'src/schemas/user.sql', 'src/password.ts']) {
    assert.equal(sensitivePath(p), true, p);
  }
  for (const p of ['src/author.js', 'src/environment.js']) assert.equal(sensitivePath(p), false, p);
  const { waves } = plan({ workspace, tasks: [
    { id: 'glob', kind: 'design', write_scopes: ['src/*auth*'] },
    { id: 'route', kind: 'design', write_scopes: ['app/(auth)/login/page.tsx'] },
  ] });
  assert.deepEqual(waves.map((w) => w.map((t) => t.id)), [['glob', 'route']]);
  assert.ok(waves[0][0].review && waves[0][1].review);
  const batch = await dispatch({ workspace, tasks: [{ id: 'glob', kind: 'design', objective: 'Build sign-in', write_scopes: ['src/*auth*'] }] },
    { ...missing, codex: true });
  assert.ok(batch.host[0].independentReview);
});

test('dispatch validates queue options and uses the planner host naming defaults on host-only groups', async () => {
  const options = { queues: {}, requireRuntime: () => { throw new Error('Missing provider key'); } };
  const decision = [{ id: 'a', kind: 'decision', objective: 'Choose direction' }];
  await assert.rejects(() => dispatch({ workspace, tasks: decision, permission_mode: 'bogus' }, options), /permission_mode/);
  await assert.rejects(() => dispatch({ workspace, tasks: decision, max_minutes: 'zero' }, options), /max_minutes/);
  assert.deepEqual((await dispatch({ workspace, tasks: decision, max_minutes: 0 }, options)).host.map((h) => h.id), ['a']);
  const design = [{ id: 'signin', kind: 'design', objective: 'Sketch a form', write_scopes: ['auth.js'], high_risk: true }];
  const batch = await dispatch({ workspace, tasks: design }, options);
  assert.equal(batch.host[0].agent, 'dotswarm-designer');
  assert.equal(batch.host[0].independentReview.agent, 'dotswarm-reviewer');
});

test('bracketed directory names are literal in a scope, a review task is not reviewed by itself, and a blocker is always named', async () => {
  assert.deepEqual(outsideScope(['app/products/[id]/page.tsx', 'app/products/[id]/.env', 'app/other/page.tsx'], ['app/products/[id]/*']), ['app/other/page.tsx']);
  assert.deepEqual(outsideScope(['src/a.js', 'src/b.ts'], ['src/[ab].js']), ['src/b.ts'], 'a character class still works');
  const [[check, edit]] = plan({ workspace: os.tmpdir(), tasks: [{ id: 'check', kind: 'review', high_risk: true }, { id: 'edit', write_scopes: ['src'], high_risk: true }] }, true).waves;
  assert.deepEqual([check.executor, check.review, check.reviewer], ['dotswarm-reviewer', undefined, undefined]);
  assert.equal(edit.reviewer, 'dotswarm-reviewer');
  const blocked = await dispatch({ workspace: os.tmpdir(), tasks: [{ id: 'read', kind: 'verify', read_only: true, objective: 'look' }] }, { queues: {}, requireRuntime: () => { throw 'no key'; } });
  assert.deepEqual([blocked.blocked, blocked.pending], ['no key', ['read']]);
});
