// Project observations are bounded, local and advisory. Only the coordinator supplies lessons.
// The durable review in the swarm directory is authoritative, never the project summary.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir, swarmsDir, tokenPrices } from './config.mjs';
import { readJson, withLock, writeJsonAtomic } from './lock.mjs';

export const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const reasons = ['scope', 'incorrect', 'missing-check', 'overwork', 'blocked', 'other'];
const strict = { strict: true };
function reviewFile(id) {
  if (typeof id !== 'string' || !/^sw-[a-z0-9-]+$/i.test(id)) throw new Error('invalid swarm_id');
  return path.join(swarmsDir(), id, 'review.json');
}

function projectFile(workspace) {
  const real = fs.realpathSync(workspace);
  return path.join(dataDir(), 'experience', digest(process.platform === 'win32' ? real.toLowerCase() : real) + '.json');
}

function observations(file) {
  const rows = readJson(file);
  if (!Array.isArray(rows)) return [];
  return rows.filter((r) => r && typeof r.mode === 'string' && [r.tokens, r.seconds, r.steers].every(Number.isFinite));
}

function remember(record) {
  const { workspace, swarmId, metrics, decision } = record;
  const file = projectFile(workspace);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withLock(file, () => {
    const rows = observations(file);
    const previous = rows.find((r) => r.swarmId === swarmId);
    const row = { swarmId, ...metrics, stage: decision?.stage ?? record.stage ?? 'reported',
      requestedChanges: decision?.stage === 'changes_requested' || previous?.requestedChanges,
      reason: decision?.reason ?? previous?.reason, lesson: decision?.lesson ?? previous?.lesson,
      overheadUsd: record.overheadUsd, attentionMinutes: record.attentionMinutes };
    writeJsonAtomic(file, [row, ...rows.filter((r) => r.swarmId !== swarmId)].slice(0, 500));
  }, strict);
}

export function experience(workspace, mode) {
  const rows = observations(projectFile(workspace)).filter((r) => !mode || r.mode === mode);
  const accepted = rows.filter((r) => r.stage === 'accepted');
  const median = (values) => {
    if (!values.length) return null;
    values.sort((a, b) => a - b);
    const mid = Math.floor(values.length / 2);
    return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  };
  const groups = {};
  for (const r of rows) {
    const key = r.mode + (r.teammates ? '/team' : '/solo');
    (groups[key] ??= []).push(r);
  }
  const strategies = Object.entries(groups).map(([strategy, group]) => ({
    strategy, runs: group.length, accepted: group.filter((r) => r.stage === 'accepted').length,
    changesRequested: group.filter((r) => r.requestedChanges || r.stage === 'changes_requested').length,
    acceptedMedianTokens: median(group.filter((r) => r.stage === 'accepted').map((r) => r.tokens)),
    interrupted: group.filter((r) => r.stage === 'interrupted').length,
    medianTokens: median(group.map((r) => r.tokens)), medianSeconds: median(group.map((r) => r.seconds)),
    medianSteers: median(group.map((r) => r.steers)),
  }));
  const recurring = reasons.map((reason) => ({ reason, count: rows.filter((r) => r.reason === reason).length })).filter((r) => r.count >= 2);
  const lessons = [...new Set(rows.map((r) => r.lesson).filter(Boolean))].slice(0, 4);
  const total = (key) => rows.reduce((n, r) => n + r[key], 0);
  const perAccepted = (key) => accepted.length && rows.every((r) => Number.isFinite(r[key])) ? total(key) / accepted.length : null;
  const provider = perAccepted('providerUsd');
  const overhead = perAccepted('overheadUsd');
  return { runs: rows.length, accepted: accepted.length, strategies, recurring, lessons,
    perAccepted: { providerUsd: provider, totalUsd: provider === null || overhead === null ? null : provider + overhead,
      attentionMinutes: perAccepted('attentionMinutes') },
    basis: 'Latest 500 project results, including rework. Missing costs or attention give null. Unreviewed runs are not failures.' };
}

function measurements(swarm) {
  const cost = swarm.cost();
  const { input, output, cacheRead } = cost.swarmTokens;
  const prices = tokenPrices();
  return { mode: swarm.spec.mode, teammates: swarm.state.roster().length - 1, tokens: input + output + cacheRead,
    seconds: swarm.elapsedSeconds(), steers: swarm.steerDelivery().sent,
    providerUsd: prices && (!cacheRead || prices.cacheRead !== undefined) ? cost.estimatedUsd : undefined };
}

// Metrics are cumulative per swarm id. A steer retires the old decision, while a
// resumed runtime gets its own id and its own cost record.
export function invalidateReview(swarm) {
  const file = reviewFile(swarm.id);
  if (!fs.existsSync(file)) return;
  withLock(file, () => {
    const old = readJson(file);
    if (!old) return;
    const next = { ...old, stage: 'superseded', decision: undefined };
    writeJsonAtomic(file, next);
    try { remember(next); } catch { /* optional history */ }
  }, strict);
}
export function recordInterruption(swarm) {
  if (!swarm.startedAt || !swarm.prompts.length) return;
  try {
    const file = reviewFile(swarm.id);
    withLock(file, () => {
      const old = readJson(file);
      if (old && old.stage !== 'superseded') return;
      const record = { workspace: swarm.spec.projectWorkspace ?? swarm.spec.workspace,
        swarmId: swarm.id, stage: 'interrupted', metrics: measurements(swarm),
        revision: digest(JSON.stringify([swarm.id, swarm.prompts.length, 'interrupted'])),
        overheadUsd: old?.overheadUsd, attentionMinutes: old?.attentionMinutes };
      writeJsonAtomic(file, record);
      remember(record);
    }, strict);
  } catch { /* A missing project must not prevent shutdown. */ }
}

export function recordResult(swarm, result) {
  const { spec, id: swarmId } = swarm;
  const file = reviewFile(swarmId);
  const metrics = measurements(swarm);
  const patch = result.git?.patch;
  const brief = result.brief?.path;
  const hybrid = spec.parallel?.hybrid;
  const evidence = {
    ...(hybrid ? { hybrid: { ...hybrid, independent: hybrid.independent || Boolean(result.git?.independentReview) }, writeScopes: spec.parallel.writeScopes } : {}),
    objective: spec.objective, report: result.report, criteria: spec.acceptanceCriteria ?? [], open: result.ledger.open,
    questions: [...result.openQuestions, ...(result.ownerQuestions ?? [])],
    repo: result.git?.repo, patch, patchHash: patch ? digest(fs.readFileSync(patch)) : undefined,
    brief, briefHash: brief && !result.brief.missing ? digest(fs.readFileSync(brief)) : undefined,
    gitError: result.git?.error, outsideScope: result.git?.outsideScope,
    screenshots: result.screenshots, readFirst: result.readFirst,
  };
  const revision = digest(JSON.stringify([swarmId, swarm.prompts.length, evidence]));
  const workspace = spec.projectWorkspace ?? spec.workspace;
  return withLock(file, () => {
    const prior = readJson(file);
    // A merged job's worktree is removed, so collecting its result again cannot take a diff. That
    // says nothing new about the work and must not replace the record the coordinator decided on.
    if (prior?.decision && evidence.gitError && !prior.evidence.gitError) return { revision: prior.revision, stage: prior.decision.stage, file };
    const decision = prior?.revision === revision ? prior.decision : undefined;
    const record = { swarmId, workspace, revision, evidence, metrics, decision,
      overheadUsd: prior?.overheadUsd, attentionMinutes: prior?.attentionMinutes };
    writeJsonAtomic(file, record);
    try { remember(record); } catch { /* history cannot prevent a review */ }
    return { revision, stage: decision?.stage ?? 'reported', file };
  }, strict);
}

const NO_REPORT = 'No saved report. Collect swarm_result after a complete idle report first.';

export function review(args) {
  const file = reviewFile(args.swarm_id);
  // Checked before locking: a swarm that never ran has no directory to hold a lock file.
  if (!fs.existsSync(file)) throw new Error(NO_REPORT);
  return withLock(file, () => {
    const record = readJson(file);
    if (!record) throw new Error(NO_REPORT);
    const { revision, evidence: e, metrics } = record;
    const costsOnly = args.stage === undefined && (args.overhead_usd !== undefined || args.attention_minutes !== undefined);
    if (args.stage === undefined && !costsOnly) return { ...record, stage: record.decision?.stage ?? record.stage ?? 'reported' };
    if (args.revision !== revision) throw new Error('Review the current revision before deciding.');
    for (const n of [args.overhead_usd, args.attention_minutes]) {
      if (n !== undefined && (!Number.isFinite(n) || n < 0)) throw new Error('cost and attention must be nonnegative numbers');
    }
    record.overheadUsd = args.overhead_usd ?? record.overheadUsd;
    record.attentionMinutes = args.attention_minutes ?? record.attentionMinutes;
    if (costsOnly) return saveDecision(file, record);
    if (record.decision?.stage === 'changes_requested' && args.stage !== 'changes_requested') {
      throw new Error('Changes were requested. Collect a fresh revision after correction before verifying or accepting.');
    }
    if (record.stage) throw new Error('A superseded or interrupted run cannot receive a verdict.');
    if (!['verified', 'accepted', 'changes_requested'].includes(args.stage)) throw new Error('invalid review stage');
    if (typeof args.evidence !== 'string' || !args.evidence.trim() || args.evidence.length > 2000) throw new Error('Supply coordinator evidence (1-2000 characters).');
    if (args.reason !== undefined && (!reasons.includes(args.reason) || args.stage !== 'changes_requested')) throw new Error('reason is for requested changes only');
    if (args.lesson !== undefined && (typeof args.lesson !== 'string' || args.lesson.length > 300)) throw new Error('lesson must be at most 300 characters');
    if (args.resolution !== undefined && (typeof args.resolution !== 'string' || args.resolution.length > 2000)) throw new Error('Invalid resolution');
    if (args.independent_evidence !== undefined && (typeof args.independent_evidence !== 'string' || args.independent_evidence.length > 2000)) throw new Error('Invalid independent evidence');
    // Independent evidence recorded for this revision when it was verified still stands at acceptance.
    const independent = args.independent_evidence?.trim() || record.decision?.independentEvidence;
    if (args.stage !== 'changes_requested') {
      if (e.hybrid?.independent && !independent) throw new Error('Provide independent_evidence for the reviewed revision before verification or acceptance.');
      if (e.gitError || e.outsideScope?.length || (metrics.mode === 'brief' && !e.briefHash)) throw new Error('Cannot verify missing output, a failed diff or out-of-scope changes.');
      for (const [artifact, hash] of [[e.patch, e.patchHash], [e.brief, e.briefHash]]) {
        if (artifact && (!fs.existsSync(artifact) || digest(fs.readFileSync(artifact)) !== hash)) throw new Error('Artifact changed. Collect and review a fresh result.');
      }
      if ((e.open.length || e.questions.length || !/^none\.?$/i.test(e.report.unresolved)) && !args.resolution?.trim()) {
        throw new Error('Explain the disposition of open issues in resolution.');
      }
    }
    record.decision = { stage: args.stage, independentEvidence: independent, evidence: args.evidence.trim(), resolution: args.resolution,
      reason: args.reason, lesson: args.lesson?.trim(), at: new Date().toISOString() };
    return saveDecision(file, record);
  }, strict);
}

function saveDecision(file, record) {
  writeJsonAtomic(file, record);
  const receipt = { swarmId: record.swarmId, revision: record.revision, stage: record.decision?.stage ?? record.stage ?? 'reported', file };
  try { remember(record); } catch { receipt.warning = 'Review saved, project history unavailable'; }
  return receipt;
}

// Pass the checked bytes to git. Reopening the path after checking could apply different bytes.
export function withAcceptedPatch(result, apply) {
  const file = reviewFile(result.swarmId);
  if (!fs.existsSync(file)) throw new Error('Missing or stale review. Inspect the saved work and submit a fresh job.');
  return withLock(file, () => {
    const saved = readJson(file);
    if (!saved || !result.revision || saved.revision !== result.revision || saved.stage) {
      throw new Error('Missing or stale review. Inspect the saved work and submit a fresh job.');
    }
    if (saved.evidence.outsideScope?.length) throw new Error('Changes outside the declared scope. Submit corrected work.');
    if (saved.decision?.stage === 'changes_requested') throw new Error('Changes requested. Submit corrected work as a new job.');
    if (saved.decision?.stage !== 'accepted') {
      throw Object.assign(new Error('Coordinator acceptance required via swarm_review for this revision.'), { code: 'REVIEW_REQUIRED' });
    }
    if (saved.evidence.repo !== result.repo || saved.evidence.patch !== result.patch) throw new Error('Patch destination or source changed after review.');
    if (!fs.existsSync(result.patch)) throw new Error('Patch changed after review.');
    const bytes = fs.readFileSync(result.patch);
    if (digest(bytes) !== saved.evidence.patchHash) throw new Error('Patch changed after review.');
    return apply(bytes);
  }, strict);
}
