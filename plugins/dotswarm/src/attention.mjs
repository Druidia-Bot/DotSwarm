// When a held wait should wake the coordinator. A swarm and a queue each have their own reasons;
// how the wait is held, and which open questions count as already seen, is the same for both.
import { BENIGN_TOOL_ERRORS } from './config.mjs';
import { Findings } from './findings.mjs';

const WARNING_BURST = 3;
const TOOL_ERROR_BURST = 3;
// Findings and queues are files other processes write, so a wait also looks again on a timer.
const POLL_MS = 2000;

/**
 * Hold until check() names a reason or timeoutMs passes, looking again on every change and on a timer.
 * @param {import('node:events').EventEmitter} source emits 'change'
 * @param {() => string | null} check
 */
export function holdUntil(source, timeoutMs, check) {
  const initial = check();
  if (initial || timeoutMs <= 0) return Promise.resolve(initial ?? 'timeout');
  return new Promise((resolve) => {
    const done = (reason) => { clearTimeout(timer); clearInterval(poll); source.off('change', onChange); resolve(reason); };
    // A file another process is replacing can fail one look; the next one decides.
    const onChange = () => { let reason; try { reason = check(); } catch { return; } if (reason) done(reason); };
    const poll = setInterval(onChange, POLL_MS);
    const timer = setTimeout(() => done('timeout'), timeoutMs);
    source.on('change', onChange);
  });
}

/**
 * Whether an open question was there when the wait began and need not wake it: one up to the caller's
 * marker, or without a marker one that stops nobody. A member may have been stopped since before the
 * wait began, and that always wakes.
 */
export function seenBefore(question, marker) {
  return marker ? Findings.idNumber(question.id) <= Findings.idNumber(marker) : !question.blocking;
}

/**
 * Why the coordinator should wake now, or null to keep holding. Routine progress
 * (discoveries, results, ordinary decisions, board and mail churn) is held back and
 * summarized at the deadline; plans, questions, failures, bursts of warnings, tool
 * errors in a burst, and the end of the run wake immediately so drift is still caught early.
 */
export function attentionReason({ phase, error, newFindings, openQuestionIds, knownQuestionIds, toolErrorCount, knownToolErrorCount }) {
  if (error || phase === 'failed') return 'failed';
  if (phase === 'idle' || phase === 'stopped' || phase === 'detached' || phase === 'owned-elsewhere') return phase;
  if (openQuestionIds.some((id) => !knownQuestionIds.includes(id))) return 'question';
  if (newFindings.some((f) => f.type === 'failure')) return 'failure';
  if (newFindings.some((f) => f.type === 'decision' && /plan/i.test(f.scope))) return 'plan';
  if (newFindings.filter((f) => f.type === 'warning').length >= WARNING_BURST) return 'warnings';
  if (toolErrorCount - knownToolErrorCount >= TOOL_ERROR_BURST) return 'tool-errors';
  return null;
}

function snapshot(swarm, since) {
  return {
    phase: swarm.phase,
    error: swarm.problem,
    newFindings: swarm.findings.list({ since, limit: 500 }).filter((f) => f.type !== 'steer'),
    openQuestions: swarm.openQuestions(50),
    toolErrorCount: swarm.state.errorTotal(BENIGN_TOOL_ERRORS),
  };
}

/** Block until the coordinator needs to act on a swarm (see attentionReason) or timeoutMs passes. */
export function waitForSwarm(swarm, timeoutMs, { sinceFinding } = {}) {
  const since = sinceFinding ?? swarm.findings.lastId() ?? 'F-000';
  const start = snapshot(swarm, since);
  const known = {
    knownQuestionIds: start.openQuestions.filter((q) => seenBefore(q, sinceFinding)).map((q) => q.id),
    knownToolErrorCount: start.toolErrorCount,
  };
  return holdUntil(swarm.state, timeoutMs, () => {
    const now = snapshot(swarm, since);
    return attentionReason({ ...now, openQuestionIds: now.openQuestions.map((q) => q.id), ...known });
  });
}
