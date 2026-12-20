import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { digest, invalidateReview, recordInterruption, recordResult, review, withAcceptedPatch } from '../src/outcomes.mjs';
import { outsideScope, plan } from '../src/planning.mjs';
import { parseReport } from '../src/prompt.mjs';

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-outcomes-'));
process.env.DOTSWARM_HOME = workspace;
const project = () => fs.mkdtempSync(path.join(workspace, 'project-'));
let n = 0;
function run(dir, extra = {}) {
  const id = 'sw-test-' + ++n;
  const folder = path.join(workspace, 'swarms', id);
  fs.mkdirSync(folder, { recursive: true });
  const patch = path.join(folder, 'changes.patch');
  fs.writeFileSync(patch, 'first');
  const swarm = { id, spec: { workspace: dir, mode: 'build' }, prompts: [{}],
    cost: () => result.cost, elapsedSeconds: () => 10,
    state: { roster: () => [{}] }, steerDelivery: () => ({ sent: 0 }) };
  const result = { cost: { swarmTokens: { input: 5, output: 2, cacheRead: 0 }, estimatedUsd: 0.3 },
    elapsedSeconds: 10, git: { patch }, ledger: { open: [] }, openQuestions: [], report: { unresolved: 'None' }, ...extra };
  const { revision } = recordResult(swarm, result);
  return { swarm, result, job: { swarmId: id, revision, patch }, args: { swarm_id: id, revision, evidence: 'Compared the patch with requirements' } };
}

test('a report requires all five nonempty unique headings', () => {
  const valid = '## Summary\nok\n## Changes\nnone\n## Verification\nrun\n## Unresolved\nNone\n## Handoff\nok';
  assert.ok(parseReport(valid));
  const quoted = 'none\n```md\n## Summary\nsample\n```';
  assert.equal(parseReport(valid.replace('none', quoted)).changes, quoted);
  assert.equal(parseReport('~~~md\n' + valid + '\n~~~'), null);
  for (const text of ['## Changes\nstill working', valid.replace('run', ' '), valid + '\n## Summary\nagain', valid.replace('Verification', 'Changes')]) {
    assert.equal(parseReport(text), null);
  }
});

test('approval applies to the exact artifact, survives rereading, and is invalidated by a new result', () => {
  const { args, job, swarm, result } = run(project());
  const apply = () => withAcceptedPatch(job, (bytes) => bytes.toString());
  assert.equal(review({ swarm_id: swarm.id }).stage, 'reported');
  assert.throws(() => review({ ...args, stage: 'accepted', evidence: ' ' }), /evidence/);
  review({ ...args, stage: 'verified' });
  assert.throws(apply, /acceptance/);
  review({ ...args, stage: 'accepted' });
  assert.equal(recordResult(swarm, result).stage, 'accepted');
  assert.equal(apply(), 'first');
  fs.writeFileSync(job.patch, 'second');
  assert.throws(apply, /changed/);
  assert.throws(() => review({ ...args, stage: 'accepted' }), /changed/);
  assert.equal(recordResult(swarm, result).stage, 'reported');
  assert.throws(() => review({ ...args, stage: 'accepted' }), /revision/);
  assert.throws(() => review({ swarm_id: '../secret' }), /invalid/);
});

test('checks issues, scope, and missing brief before approval', () => {
  const { args } = run(project(), { openQuestions: ['owner'] });
  assert.throws(() => review({ ...args, stage: 'accepted' }), /resolution/);
  review({ ...args, stage: 'accepted', resolution: 'Owner answered' });
  const bad = run(project(), { git: { outsideScope: ['secrets.txt'] } });
  assert.throws(() => review({ ...bad.args, stage: 'verified' }), /scope/);
  bad.swarm.spec.mode = 'brief';
  delete bad.result.git;
  const { revision } = recordResult(bad.swarm, bad.result);
  assert.throws(() => review({ ...bad.args, revision, stage: 'accepted' }), /missing/);
  assert.deepEqual(outsideScope(['pkg/Src/a.js'], [' ./src/ '], 'pkg/', true), []);
  assert.deepEqual(outsideScope(['pkg/Src/a.js'], ['src/'], 'pkg/', false), ['pkg/Src/a.js']);
  assert.deepEqual(outsideScope(['pkg/src/a.js', 'pkg/src-other', 'outside'], ['src/**'], 'pkg/'), ['pkg/src-other', 'outside']);
});

test('project learning counts runs once and includes rework in attention per acceptance', () => {
  const dir = project();
  for (let i = 0; i < 2; i++) {
    const { args } = run(dir);
    review({ ...args, stage: 'changes_requested', lesson: 'Check redirects', reason: 'missing-check', attention_minutes: 2 });
  }
  const { args } = run(dir);
  review({ ...args, stage: 'accepted', attention_minutes: 1 });
  const { history, advice } = plan({ workspace: dir });
  assert.equal(history.runs, 3);
  assert.equal(history.accepted, 1);
  assert.equal(history.perAccepted.attentionMinutes, 5);
  assert.equal(history.perAccepted.totalUsd, null);
  assert.deepEqual(history.lessons, ['Check redirects']);
  assert.match(advice.join(' '), /acceptance command/);
  assert.equal(plan({ workspace: dir, mode: 'verify' }).history.runs, 0);
  assert.equal(plan({ workspace: project() }).history.runs, 0);
});

test('planning isolates overlap and dependencies and rejects unknown or cyclic prerequisites', () => {
  const tasks = [{ id: 'A', write_scopes: ['lib/**'] }, { id: 'B', write_scopes: ['lib/a'] },
    { id: 'C', write_scopes: ['app'], specialist: 'designer' }, { id: 'D', after: ['B'], high_risk: true }];
  const { waves } = plan({ workspace, tasks });
  assert.deepEqual(waves.map((w) => w.map((t) => t.id)), [['A', 'C'], ['B'], ['D']]);
  assert.equal(waves[0][1].route, 'designer');
  assert.ok(waves[2][0].review);
  assert.throws(() => plan({ workspace, tasks: [{ id: 'x', after: ['x'] }] }), /cycle/);
  assert.throws(() => plan({ workspace, tasks: [{ id: 'x', after: ['y'] }] }), /Unknown/);
  assert.throws(() => plan({ workspace, tasks: [{ id: 'x', write_scopes: ['../y'] }] }), /relative/);
});

test('interrupted runs retain cumulative supervision totals and can be costed without a verdict', () => {
  const dir = project();
  const { args, swarm, result } = run(dir);
  swarm.startedAt = new Date().toISOString();
  review({ ...args, stage: 'accepted', attention_minutes: 4 });
  invalidateReview(swarm);
  assert.throws(() => review({ ...args, stage: 'accepted' }), /superseded/);
  swarm.prompts.push({});
  result.cost.swarmTokens.input += 100;
  const next = recordResult(swarm, result);
  assert.equal(next.stage, 'reported');
  assert.equal(review({ swarm_id: swarm.id }).attentionMinutes, 4);
  assert.equal(plan({ workspace: dir }).history.strategies[0].medianTokens, 107);
  invalidateReview(swarm);
  recordInterruption(swarm);
  const { stage, revision } = review({ swarm_id: swarm.id });
  assert.equal(stage, 'interrupted');
  assert.throws(() => review({ ...args, revision, stage: 'accepted' }), /interrupted/);
  review({ swarm_id: swarm.id, revision, attention_minutes: 6 });
  const other = run(dir);
  review({ ...other.args, stage: 'accepted', attention_minutes: 2 });
  const history = plan({ workspace: dir }).history;
  assert.equal(history.perAccepted.attentionMinutes, 8);
  assert.equal(history.strategies[0].medianTokens, 57);
  assert.equal(history.strategies[0].acceptedMedianTokens, 7);
  assert.equal(history.strategies[0].interrupted, 1);
});

test('invalid workspaces are rejected and malformed history does not prevent planning', () => {
  const dir = project();
  const file = path.join(dir, 'file');
  assert.throws(() => plan({ workspace: file }), /workspace/);
  fs.writeFileSync(file, 'test');
  assert.throws(() => plan({ workspace: file }), /workspace/);
  run(dir);
  const real = fs.realpathSync(dir);
  const key = digest(process.platform === 'win32' ? real.toLowerCase() : real);
  fs.writeFileSync(path.join(workspace, 'experience', key + '.json'), '[null,{}]');
  assert.equal(plan({ workspace: dir }).history.runs, 0);
});

test('a requested correction survives steering and acceptance in project trends', () => {
  const dir = project();
  const { args, swarm, result } = run(dir);
  review({ ...args, stage: 'changes_requested', reason: 'scope', lesson: 'Preserve the shared index.' });
  for (const stage of ['verified', 'accepted']) {
    assert.throws(() => review({ ...args, stage }), /fresh revision/);
  }
  invalidateReview(swarm);
  swarm.prompts.push({});
  const { revision } = recordResult(swarm, result);
  review({ ...args, stage: 'accepted', revision });
  const { history } = plan({ workspace: dir });
  assert.equal(history.strategies[0].changesRequested, 1);
  assert.equal(history.accepted, 1);
  assert.deepEqual(history.lessons, ['Preserve the shared index.']);
});

test('an unknown swarm is refused plainly, a merged job keeps its verdict when collected again, and independent evidence given once stands', () => {
  assert.throws(() => review({ swarm_id: 'sw-never-ran' }), /^Error: No saved report\./);
  assert.throws(() => withAcceptedPatch({ swarmId: 'sw-never-ran', revision: 'x' }, () => {}), /^Error: Missing or stale review\./);

  const { args, job, swarm, result } = run(project());
  review({ ...args, stage: 'accepted' });
  // After the merge the worktree is gone, so collecting the result again cannot take a diff.
  const again = recordResult(swarm, { ...result, git: { error: 'The isolated workspace is missing or unreadable' } });
  assert.deepEqual([again.revision, again.stage], [job.revision, 'accepted']);
  assert.equal(review({ swarm_id: swarm.id }).evidence.patch, job.patch, 'the reviewed evidence is still the record');
  // A result whose diff never could be taken is still recorded as such.
  const broken = run(project(), { git: { error: 'fatal: bad object' } });
  assert.equal(review({ swarm_id: broken.swarm.id }).evidence.gitError, 'fatal: bad object');

  const risky = run(project());
  risky.swarm.spec.parallel = { hybrid: { taskId: 'payment', independent: true } };
  const high = { ...risky.args, revision: recordResult(risky.swarm, risky.result).revision };
  assert.throws(() => review({ ...high, stage: 'verified' }), /independent_evidence/);
  review({ ...high, stage: 'verified', independent_evidence: 'The reviewer reproduced the declined payment.' });
  review({ ...high, stage: 'accepted' });
  assert.equal(review({ swarm_id: risky.swarm.id }).decision.independentEvidence, 'The reviewer reproduced the declined payment.');
});

test('a reviewed artifact that has been deleted is refused as changed, not with a file error', () => {
  const { args, job } = run(project());
  review({ ...args, stage: 'accepted' });
  fs.rmSync(job.patch);
  assert.throws(() => withAcceptedPatch(job, () => {}), /^Error: Patch changed after review\.$/);
  assert.throws(() => review({ ...args, stage: 'verified' }), /^Error: Artifact changed\. Collect and review a fresh result\.$/);
});
