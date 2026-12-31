// What the coordinator reads about one swarm: status, detail on request, cost, and the final result.
// Everything here reads a swarm; only the result writes, to the brief and handoff files and the review record.
import fs from 'node:fs';
import path from 'node:path';
import { BENIGN_TOOL_ERRORS, toPosix, tokenPrices } from './config.mjs';
import { ledgerDigest, renderHandoff } from './digest.mjs';
import { recordResult } from './outcomes.mjs';
import { briefInReport, parseReport } from './prompt.mjs';
import { lastEvents } from './swarm-record.mjs';
import { workspaceChanges } from './worktree.mjs';

const BRIEF_INLINE_SLACK = 1.2;
const SCREEN_LIST_CAP = 40;

const countBy = (rows, key) => rows.reduce((acc, r) => ({ ...acc, [key(r)]: (acc[key(r)] ?? 0) + 1 }), {});

/** What the team has used, and an estimate in dollars when the user has set prices. */
export function swarmCost(swarm) {
  const tokens = swarm.state.tokens();
  const prices = tokenPrices();
  const prompt = tokens.input + tokens.cacheRead;
  return {
    swarmTokens: tokens,
    ...(prompt > 0 ? { cacheHitPct: Number(((100 * tokens.cacheRead) / prompt).toFixed(1)) } : {}),
    ...(swarm.spec.tokenBudget ? { budget: { tokens: swarm.spec.tokenBudget, usedPct: Number(((100 * swarm.tokensUsed()) / swarm.spec.tokenBudget).toFixed(1)) } } : {}),
    byMember: swarm.state.tokensByMember(),
    ...(prices ? { estimatedUsd: Number(((tokens.input * prices.input + tokens.cacheRead * (prices.cacheRead ?? 0) + tokens.output * prices.output) / 1_000_000).toFixed(4)) } : {}),
    note: `DeepSeek tokens only; input excludes prompt tokens served from the provider cache, which cacheRead counts.${prices && prices.cacheRead === undefined && tokens.cacheRead > 0 ? ' estimatedUsd leaves cached reads out; set DOTSWARM_PRICE_CACHE_READ_PER_M to price them.' : ''} The coordinator spends separately; keep the coordinator to planning, steering, and review.`,
  };
}

/** Compressed state: only what the coordinator needs to decide something. Everything else is behind inspectSwarm. */
export function swarmStatus(swarm, { sinceFinding } = {}) {
  const s = swarm.state;
  const findings = swarm.findings.readAll();
  const lead = s.lastLeadText();
  const sinceRows = sinceFinding ? swarm.findings.list({ since: sinceFinding, limit: 500 }).filter((f) => f.type !== 'steer') : null;
  const newFindings = sinceRows ? sinceRows.slice(-20) : findings.slice(-5);
  return {
    swarmId: swarm.id,
    phase: swarm.phase,
    ...(swarm.phase === 'owned-elsewhere' ? { ownedElsewhere: `${swarm.ownedElsewhere('steer, stop, or resume it only')}. Status is replayed from its log.` } : {}),
    ...(swarm.phase === 'detached' ? { detached: 'The server that ran this swarm is gone. Status is replayed from its log; use swarm_resume to continue the work.' } : {}),
    ...(swarm.spec.resume ? { resumedFrom: swarm.spec.resume.fromSwarmId } : {}),
    mode: swarm.spec.mode ?? 'build',
    ...(swarm.spec.design ? { design: true, screens: toPosix(swarm.screensDir) } : {}),
    ...(swarm.problem ? { error: swarm.problem.slice(0, 1500) } : {}),
    ...(swarm.limitHit ? { stoppedBy: swarm.limitHit.detail } : {}),
    ...(swarm.spec.parallel ? { job: `${swarm.spec.parallel.queueId}/${swarm.spec.parallel.jobId}` } : {}),
    elapsedSeconds: swarm.elapsedSeconds(),
    workspace: swarm.workspace,
    ...(swarm.branch ? { branch: swarm.branch } : {}),
    roster: s.roster(),
    ...(s.members.size > swarm.spec.maxAgents ? { teammatesOverBudget: { budget: swarm.spec.maxAgents, spawned: s.members.size } } : {}),
    tasks: { counts: s.taskCounts(), board: s.taskBoard() },
    messages: s.mail.queued,
    steers: swarm.steerDelivery(),
    permissionMode: swarm.spec.permissionMode,
    findings: {
      count: findings.length,
      latestId: findings.at(-1)?.id ?? null,
      [sinceFinding ? 'new' : 'latest']: newFindings.map((f) => `${f.id} [${f.type}] ${f.scope}: ${f.message.slice(0, 200)}`),
      ...(sinceRows ? { newByType: countBy(sinceRows, (f) => f.type), ...(sinceRows.length > 20 ? { omitted: sinceRows.length - 20 } : {}) } : {}),
    },
    openQuestions: swarm.openQuestions(),
    toolErrors: s.errors.filter((e) => !BENIGN_TOOL_ERRORS.has(e.code)).slice(-3),
    cost: swarm.cost(),
    lastLeadMessage: lead.slice(-800),
    lastEventAt: s.lastEventAt,
    reportReady: swarm.reportReady,
  };
}

/** One detail of a swarm, by name. */
export function inspectSwarm(swarm, scope, limit = 10) {
  const s = swarm.state;
  const cap = Math.max(1, Math.min(limit, 50));
  if (scope === 'tasks') {
    return [...s.tasks.values()].filter((t) => t.status !== 'deleted').map((t) => ({
      ...t, owner: t.ownerId ? (t.ownerName ?? s.nameFor(t.ownerId)) : null,
    }));
  }
  if (scope === 'findings') return swarm.findings.list({ limit: cap });
  if (scope === 'roster') return s.roster();
  if (scope === 'mail') return s.mail.recent.slice(-cap);
  if (scope === 'errors') return s.errors.slice(-cap);
  if (scope === 'lead') return sessionView(s, swarm.rootSessionId, cap);
  if (scope.startsWith('member:')) {
    const name = scope.slice('member:'.length);
    const member = s.members.get(name);
    if (!member) throw new Error(`unknown member ${name}; known: ${[...s.members.keys()].join(', ') || 'none'}`);
    return sessionView(s, member.sessionId, cap);
  }
  if (scope === 'events') return lastEvents(swarm.id, cap, (id) => s.nameFor(id));
  if (scope === 'prompts') return swarm.prompts.slice(-cap);
  throw new Error('scope must be tasks, findings, roster, mail, errors, lead, member:<name>, events, or prompts');
}

function sessionView(state, sessionId, limit) {
  const s = state.sessions.get(sessionId);
  if (!s) return null;
  return {
    name: s.name, status: s.status, turns: s.turns, toolCalls: s.toolCalls, recentTools: s.recentTools,
    tokens: s.tokens, messages: s.messages.slice(-limit),
  };
}

function briefInfo(swarm) {
  try {
    const text = fs.readFileSync(swarm.briefPath, 'utf8');
    const words = text.split(/\s+/).filter(Boolean).length;
    const info = { path: toPosix(swarm.briefPath), words, budget: swarm.spec.briefWords, overBudget: words > swarm.spec.briefWords };
    // Hand the finished brief back in the same call the coordinator waited on, so reading it costs no extra turn.
    return (swarm.phase === 'idle' || swarm.finishedOnExit === true) && words <= swarm.spec.briefWords * BRIEF_INLINE_SLACK ? { ...info, text } : info;
  } catch {
    return { path: toPosix(swarm.briefPath), missing: true };
  }
}

/** Final screenshots a verify or design swarm saved, so the coordinator views a few by path instead of listing folders. */
function finalScreens(swarm) {
  try {
    return fs.readdirSync(swarm.screensDir).filter((f) => /-final.png$/i.test(f)).sort()
      .slice(0, SCREEN_LIST_CAP).map((f) => toPosix(path.join(swarm.screensDir, f)));
  } catch {
    return [];
  }
}

/** The finished swarm's report with what the coordinator needs beside it, and its handoff file. */
export async function swarmResult(swarm) {
  if (swarm.phase === 'owned-elsewhere') throw new Error(swarm.ownedElsewhere('collect its result'));
  const lead = swarm.state.lastLeadText();
  const report = parseReport(lead);
  const turns = swarm.prompts.length;
  const findings = swarm.findings.readAll();
  const ledger = ledgerDigest(findings);
  const openQuestions = swarm.openQuestions().map((q) => `${q.id} (${q.author}): ${q.message}`);
  const ownerQuestions = swarm.ownerQuestions();
  // A read-only hybrid job runs in the original checkout. Its existing edits
  // belong to the user or another job and cannot be attributed to this worker.
  let { files = null, gitInfo } = swarm.spec.parallel?.hybrid?.readOnly ? {} : await workspaceChanges(swarm);
  if (swarm.branch && !gitInfo) gitInfo = { error: 'The isolated workspace is missing or unreadable' };
  const screens = swarm.spec.design ? toPosix(swarm.screensDir) : null;
  const complete = !!report && swarm.reportReady && swarm.prompts.length === turns && swarm.state.lastLeadText() === lead;
  if (complete && briefInReport(swarm.spec)) {
    // A sandboxed team returns the text. Only this process writes the local artifact.
    fs.writeFileSync(swarm.briefPath, report.changes + '\n');
    report.changes = 'Brief saved to ' + toPosix(swarm.briefPath);
  }
  const handoffPath = path.join(swarm.dir, 'handoff.md');
  try {
    fs.writeFileSync(handoffPath, renderHandoff({
      swarmId: swarm.id, spec: { ...swarm.spec, workspace: swarm.workspace, branch: swarm.branch }, phase: swarm.phase, report, ledger, openQuestions, ownerQuestions,
      steers: findings.filter((f) => f.type === 'steer').map((f) => `${f.id}: ${f.message.slice(0, 600)}`), files, screens,
      brief: swarm.spec.mode === 'brief' ? toPosix(swarm.briefPath) : undefined,
    }));
  } catch { /* best effort; the result below still carries everything */ }
  const result = {
    swarmId: swarm.id,
    phase: swarm.phase,
    ...(swarm.problem ? { error: swarm.problem.slice(0, 1500) } : {}),
    ...(swarm.limitHit ? { stoppedBy: swarm.limitHit.detail } : {}),
    complete,
    workspace: swarm.workspace,
    ...(swarm.branch ? { branch: swarm.branch } : {}),
    report: report ?? { raw: lead.slice(-6000) },
    ledger: { open: ledger.open, addressedCount: ledger.addressed.length },
    openQuestions,
    ...(ownerQuestions.length ? { ownerQuestions } : {}),
    ...(files ? { readFirst: files.readFirst } : {}),
    ...(screens ? { screens, screenshots: finalScreens(swarm) } : {}),
    handoff: toPosix(handoffPath),
    ...(swarm.spec.mode === 'brief' ? { brief: briefInfo(swarm) } : {}),
    tasks: swarm.state.taskCounts(),
    ...(swarm.spec.skills?.length ? { skills: swarm.spec.skills.map((s) => `${s.id}@${s.contentHash.slice(0, 12)} ${toPosix(s.path)}`) } : {}),
    cost: swarm.cost(),
    elapsedSeconds: swarm.elapsedSeconds(),
    ...(gitInfo ? { git: gitInfo } : {}),
  };
  if (result.complete) result.review = recordResult(swarm, result);
  return result;
}
