// Drives a job queue with swarms: one small swarm per job, a fixed number at a time. It leases
// jobs, keeps the leases alive while their swarms run, collects each result and stops the runtime,
// puts back what failed, and applies the finished patches to the checkout. Fan-out is many swarms,
// never a bigger team.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { DEFAULTS, LIMITS, limitOf, maxSwarms, oneOf, requireWorkspace, tokenPrices, toPosix } from './config.mjs';
import { liveSlots, providerHold, readHalt, throttled } from './control.mjs';
import { JobQueue, driverAlive, jobCounts } from './queue.mjs';
import { withAcceptedPatch } from './outcomes.mjs';
import { scopes as normalizeScopes } from './planning.mjs';

const TICK_MS = 3000;
const BEAT_MS = 15_000;
const RETRY_DELAY_MS = 5000;
const SLOT_WAIT_MS = 15_000;
const ATTENTION_POLL_MS = 2000;
const FINISHED_ROWS = 20;
const MAX_ATTEMPTS_CAP = 5;
// Merge outcomes that leave nothing more to do for a job.
const SETTLED_MERGES = ['applied', 'nothing-to-apply'];

const clamp = (value, fallback, min, max) => Math.max(min, Math.min(Math.trunc(Number(value ?? fallback)) || fallback, max));
const strings = (value) => (Array.isArray(value) ? value.map(String).map((s) => s.trim()).filter(Boolean) : []);

/** The jobs of a swarm_queue_add call as the queue stores them. */
export function normalizeJobs(jobs) {
  if (!Array.isArray(jobs) || !jobs.length) throw new Error('jobs is required: one entry per independent piece of work');
  return jobs.map((job, index) => {
    const objective = String(job?.objective ?? '').trim();
    if (!objective) throw new Error(`jobs[${index}].objective is required`);
    const criteria = strings(job.acceptance_criteria);
    const scopes = normalizeScopes(job.write_scopes);
    return {
      objective,
      ...(job.plan ? { plan: String(job.plan) } : {}),
      ...(job.context ? { context: String(job.context) } : {}),
      ...(criteria.length ? { acceptanceCriteria: criteria } : {}),
      ...(scopes.length ? { writeScopes: scopes } : {}),
    };
  });
}

/** What a swarm_queue_add call that creates a queue asks for, validated. */
export function normalizeQueue(input) {
  const workspace = requireWorkspace(input.workspace);
  const permissionMode = oneOf(input.permission_mode, 'permission_mode', DEFAULTS.permissionModes);
  const criteria = strings(input.acceptance_criteria);
  return {
    workspace,
    concurrency: clamp(input.concurrency, LIMITS.queueConcurrency, 1, maxSwarms()),
    maxAttempts: clamp(input.max_attempts, LIMITS.queueMaxAttempts, 1, MAX_ATTEMPTS_CAP),
    settings: {
      mode: oneOf(input.mode, 'mode', DEFAULTS.modes, 'build'),
      maxAgents: clamp(input.max_agents, DEFAULTS.maxAgents, 1, DEFAULTS.maxAgentsCap),
      ...(input.isolate === undefined ? {} : { isolate: Boolean(input.isolate) }),
      ...(permissionMode ? { permissionMode } : {}),
      ...(input.model ? { model: String(input.model) } : {}),
      ...(input.reasoning_effort ? { reasoningEffort: String(input.reasoning_effort) } : {}),
      ...(input.max_tokens ? { maxTokens: Number(input.max_tokens) } : {}),
      ...(input.brief_words ? { briefWords: Number(input.brief_words) } : {}),
      ...(input.context ? { context: String(input.context) } : {}),
      ...(criteria.length ? { acceptanceCriteria: criteria } : {}),
      // A queue runs unattended, so its jobs are capped unless the caller lifts the cap with 0.
      tokenBudget: limitOf(input.token_budget, 'DOTSWARM_TOKEN_BUDGET', LIMITS.jobTokenBudget) ?? 0,
      maxMinutes: limitOf(input.max_minutes, 'DOTSWARM_MAX_MINUTES', LIMITS.jobMaxMinutes) ?? 0,
    },
  };
}

function jobInput(data, job) {
  const s = data.settings;
  return {
    objective: job.objective,
    plan: job.plan,
    acceptance_criteria: [...(s.acceptanceCriteria ?? []), ...(job.acceptanceCriteria ?? [])],
    context: [s.context, job.context].filter(Boolean).join('\n\n') || undefined,
    workspace: data.workspace,
    mode: job.hybrid?.mode ?? s.mode,
    max_agents: s.maxAgents,
    isolate: job.hybrid ? Boolean(job.writeScopes?.length) : s.isolate,
    permission_mode: job.hybrid?.readOnly ? 'read-only' : s.permissionMode,
    model: s.model,
    reasoning_effort: s.reasoningEffort,
    max_tokens: s.maxTokens,
    brief_words: s.briefWords,
    token_budget: s.tokenBudget,
    max_minutes: s.maxMinutes,
  };
}

function retryInstruction(job) {
  return `An earlier attempt at this job stopped before it finished${job.lastError ? ` (${String(job.lastError).slice(0, 300)})` : ''}. Check what is on disk against the objective, redo nothing that is already verified, finish the rest, and end with the FINAL REPORT.`;
}

/** What a finished swarm leaves on its job: enough to review and merge it without opening the swarm. */
function jobResult(swarm, result) {
  const unresolved = String(result.report.unresolved ?? '').trim();
  return {
    swarmId: swarm.id,
    revision: result.review?.revision,
    independentReview: result.git?.independentReview,
    outsideScope: result.git?.outsideScope,
    summary: String(result.report.summary ?? '').trim().slice(0, 400),
    ...(unresolved && !/^none\.?$/i.test(unresolved) ? { unresolved: unresolved.slice(0, 400) } : {}),
    changedFiles: swarm.spec.parallel?.hybrid?.readOnly ? undefined : result.git?.changedFiles ?? 0,
    ...(result.git?.patch ? { patch: result.git.patch, repo: result.git.repo } : {}),
    ...(result.git?.error ? { gitError: String(result.git.error).slice(0, 300) } : {}),
    ...(result.brief && !result.brief.missing ? { brief: result.brief.path } : {}),
    openQuestions: result.openQuestions.length,
    ledgerOpen: result.ledger.open.length,
    handoff: result.handoff,
  };
}

/** How a swarm that did not finish leaves its job: retried, retried at no cost, cancelled, or failed for good. */
function failureOf(swarm) {
  const hit = swarm.limitHit;
  // A halt says nothing about the job. A spent limit does: another attempt would spend it again.
  if (hit) return hit.kind === 'halt' ? { refund: true, error: hit.detail } : { final: true, error: hit.detail };
  // Stopped because someone asked, as against a runtime that went away by itself after a bad turn.
  if (swarm.phase === 'stopped' && swarm.stopRequested) return { cancel: true, error: 'its swarm was stopped before it finished' };
  if (swarm.phase === 'failed') return { error: swarm.error ?? 'the runtime exited', delayMs: RETRY_DELAY_MS };
  // An empty balance or a rate limit is the provider's state, not the job's fault; the hold paces the retry.
  if (swarm.problem) return swarm.state.leadTurnTrouble ? { refund: true, error: swarm.problem } : { error: swarm.problem, delayMs: RETRY_DELAY_MS };
  return { error: 'the Lead stopped without a final report' };
}

const finishedRow = (job) => (job.state === 'done'
  ? {
    job: job.id, state: 'done', title: job.objective.slice(0, 80), swarmId: job.result.swarmId, summary: job.result.summary.slice(0, 200),
    changedFiles: job.result.changedFiles,
    ...(job.hybrid ? { taskId: job.hybrid.taskId, independentReview: job.hybrid.independent || Boolean(job.result.independentReview) } : {}),
    ...(job.result.outsideScope ? { outsideScope: job.result.outsideScope.slice(0, 3) } : {}),
    ...(job.result.unresolved ? { unresolved: job.result.unresolved.slice(0, 200) } : {}),
    ...(job.result.openQuestions ? { openQuestions: job.result.openQuestions } : {}),
    ...(job.result.ledgerOpen ? { ledgerOpen: job.result.ledgerOpen } : {}),
    ...(job.result.brief ? { brief: job.result.brief } : {}),
    ...(job.merged ? { merged: job.merged.status } : {}),
  }
  : { job: job.id, state: job.state, title: job.objective.slice(0, 80), attempts: job.attempts, swarmId: job.swarms.at(-1) ?? null, error: String(job.lastError ?? '').slice(0, 300) });

export class QueueRunner extends EventEmitter {
  /**
   * @param {JobQueue} queue
   * @param {import('./swarm.mjs').SwarmManager} swarms
   * @param {object} [options]
   * @param {boolean} [options.readOnly] another live server process drives this queue, or it is stopped
   */
  constructor(queue, swarms, { readOnly = false, tickMs = TICK_MS, beatMs = BEAT_MS, retryDelayMs = RETRY_DELAY_MS } = {}) {
    super();
    this.queue = queue;
    this.swarms = swarms;
    this.readOnly = readOnly;
    // Unique per runner, so a later process that happens to get this pid is not mistaken for it.
    this.owner = `${process.pid}:${randomBytes(4).toString('hex')}`;
    /** Job id -> { swarm, attempt, startedAt } for every job this runner has leased. */
    this.running = new Map();
    this.lastError = null;
    this.#tickMs = tickMs;
    this.#beatMs = beatMs;
    this.#retryDelayMs = retryDelayMs;
  }

  #tickMs;
  #beatMs;
  #retryDelayMs;
  #timer = null;
  #beatTimer = null;
  #ticking = false;
  #again = false;
  #disposed = false;
  #slotWaitUntil = 0;
  #merging = Promise.resolve();

  kick = () => {
    this.#tick().catch((error) => { this.lastError = String(error?.message ?? error).slice(0, 500); });
  };

  /**
   * Start driving the queue, if no other live process does: a driver that is gone is replaced and
   * its leases go back. When another process holds the queue this runner stays read-only.
   */
  drive() {
    if (this.readOnly || this.#timer || this.#disposed) return this;
    if (!this.queue.claim(this.owner)) {
      this.readOnly = true;
      return this;
    }
    this.#timer = setInterval(this.kick, this.#tickMs);
    this.#timer.unref();
    // The heartbeat has its own timer: collecting a large result must not let the leases lapse.
    this.#beatTimer = setInterval(() => this.#beat(), this.#beatMs);
    this.#beatTimer.unref();
    this.kick();
    return this;
  }

  #beat() {
    if (this.readOnly || this.#disposed) return;
    try {
      // Null means another process claimed the queue while this one was not beating: step aside for it.
      if (this.queue.beat(this.owner) === null) this.#stepAside();
    } catch (error) {
      this.lastError = String(error?.message ?? error).slice(0, 500);
    }
  }

  /** Stop driving without touching the queue's jobs. */
  dispose() {
    this.#disposed = true;
    clearInterval(this.#timer);
    clearInterval(this.#beatTimer);
    this.#timer = null;
    for (const run of this.running.values()) run.swarm?.state.off('change', this.kick);
  }

  /** On a clean shutdown the leases go straight back, so whoever drives next need not wait them out. */
  handBack() {
    if (this.readOnly) return;
    this.dispose();
    try { this.queue.handBack(this.owner); } catch { /* they expire on their own */ }
  }

  async #tick() {
    if (this.readOnly || this.#disposed) return;
    if (this.#ticking) { this.#again = true; return; }
    this.#ticking = true;
    try {
      do {
        this.#again = false;
        for (const [jobId, run] of [...this.running]) await this.#settle(jobId, run);
        if (!this.#disposed) this.#launch();
      } while (this.#again && !this.#disposed);
    } finally {
      this.#ticking = false;
    }
  }

  #stepAside() {
    this.readOnly = true;
    this.dispose();
    for (const run of this.running.values()) run.swarm?.stop().catch(() => {});
    this.running.clear();
    try { this.queue.handBack(this.owner); } catch { /* they expire on their own */ }
    this.emit('change');
  }

  /** Lease and start jobs up to the queue's concurrency, the provider's patience, and the machine's slots. */
  #launch() {
    const data = this.queue.read();
    // A release that failed to write leaves a lease this runner will never settle, and beat would
    // renew it forever. Hand back anything still leased to us that no run is tracking.
    for (const job of data.jobs) {
      if (job.state === 'leased' && job.lease.owner === this.owner && !this.running.has(job.id)) {
        try { this.queue.release(job.id, this.owner, { error: 'the runner lost track of this job' }); } catch { /* the next tick tries again */ }
      }
    }
    if (data.state !== 'open' || readHalt()) return;
    const hold = providerHold();
    if (hold?.active) return;
    const limit = throttled(data.concurrency, hold);
    while (this.running.size < limit) {
      if (Date.now() < this.#slotWaitUntil || liveSlots().length >= maxSwarms()) break;
      const [job] = this.queue.lease(this.owner, { limit: 1 });
      if (!job) break;
      this.#run(job, data);
    }
  }

  #run(job, data) {
    const run = { swarm: null, attempt: job.attempts, startedAt: Date.now(), settling: false };
    this.running.set(job.id, run);
    this.#startSwarm(job, data).then((swarm) => {
      if (this.#disposed) return void swarm.stop({ removeWorktree: Boolean(run.removeWorktree) }).catch(() => {});
      run.swarm = swarm;
      this.lastError = null;
      swarm.state.on('change', this.kick);
      this.emit('change');
      this.kick();
    }, (error) => {
      this.running.delete(job.id);
      // No free slot, a halt, or a computer another release is using: nothing was tried, so the job keeps its attempt and waits.
      const waiting = ['SLOTS_FULL', 'HALTED', 'NOT_SET_UP'].includes(error.code);
      if (error.code === 'NOT_SET_UP') this.lastError = error.message;
      if (waiting) this.#slotWaitUntil = Date.now() + SLOT_WAIT_MS;
      try {
        this.queue.release(job.id, this.owner, { error: error.message, refund: waiting, delayMs: waiting ? SLOT_WAIT_MS : this.#retryDelayMs * job.attempts });
      } catch (failure) {
        this.lastError = String(failure.message).slice(0, 500);
      }
      // A start that failed after a stop asked to clear worktrees must still discard its own.
      if (run.removeWorktree && error.swarmId) {
        try { void this.swarms.get(error.swarmId).stop({ removeWorktree: true }).catch(() => {}); } catch { /* already gone */ }
      }
      this.emit('change');
      this.kick();
    });
  }

  /** The latest attempt whose Lead got as far as its prompt and whose workspace is still there: work worth continuing. */
  #attemptToContinue(job) {
    if (job.fresh) return null;
    for (const id of [...job.swarms].reverse()) {
      try {
        const swarm = this.swarms.get(id);
        if (swarm.prompts.length && swarm.phase !== 'owned-elsewhere' && fs.existsSync(swarm.workspace)) return swarm;
      } catch { /* that attempt left nothing to read */ }
    }
    return null;
  }

  /**
   * Remove the worktrees a job's attempts left behind. Returns the ones that would not go (on
   * Windows a directory something still has open), so the caller can say so instead of reporting success.
   */
  async #discardAttempts(job) {
    const notRemoved = [];
    for (const id of new Set([...job.swarms, ...(job.superseded ?? [])])) {
      try {
        const { worktree } = await this.swarms.get(id).stop({ removeWorktree: true });
        if (String(worktree).startsWith('not removed')) notRemoved.push(`${job.id} ${id}: ${worktree}`);
      } catch { /* already gone */ }
    }
    return notRemoved;
  }

  /** A retry continues the previous attempt in its worktree, so the work on disk is kept; otherwise the job starts fresh. */
  async #startSwarm(job, data) {
    // Recorded the moment the swarm exists, so its worktree is found again even if the start is
    // interrupted and another process ends up running the job.
    const onCreated = (swarm) => { try { this.queue.setSwarm(job.id, this.owner, swarm.id); } catch { /* the lease is renewed regardless */ } };
    const previous = this.#attemptToContinue(job);
    if (previous) return this.swarms.resume(previous.id, { instruction: retryInstruction(job), onCreated });
    if (job.swarms.length || job.superseded?.length) await this.#discardAttempts(job);
    if (this.#disposed) throw new Error('the queue stopped before this job started');
    return this.swarms.start(jobInput(data, job), { parallel: { queueId: data.id, jobId: job.id, ...(job.hybrid ? { hybrid: job.hybrid } : {}), ...(job.writeScopes ? { writeScopes: job.writeScopes } : {}) }, onCreated });
  }

  /** When a job's swarm has stopped working, record the outcome, end its runtime, and free the lease. */
  async #settle(jobId, run) {
    const swarm = run.swarm;
    if (!swarm || run.settling) return;
    const { phase } = swarm;
    if (phase !== 'idle' && phase !== 'failed' && phase !== 'stopped') return;
    const report = swarm.reportReady;
    // A Lead that went quiet on a question for the coordinator is waiting, not finished.
    if (phase === 'idle' && !swarm.problem && !report && swarm.openQuestions(1).length) return;
    run.settling = true;
    swarm.state.off('change', this.kick);
    const tokens = swarm.state.tokens();
    try {
      if (report) {
        const result = await swarm.result();
        if (!result.complete || !result.review?.revision) throw new Error('Report changed during collection. Check the latest work before retrying.');
        await swarm.stop().catch(() => {});
        this.queue.complete(jobId, this.owner, jobResult(swarm, result), { tokens });
      } else {
        const outcome = failureOf(swarm);
        await swarm.stop().catch(() => {});
        this.queue.release(jobId, this.owner, { ...outcome, delayMs: outcome.delayMs ? this.#retryDelayMs : 0, tokens });
      }
    } catch (error) {
      await swarm.stop().catch(() => {});
      try { this.queue.release(jobId, this.owner, { error: `collecting the result failed: ${error.message}`, tokens }); } catch { /* the lease expires */ }
    } finally {
      this.running.delete(jobId);
      this.emit('change');
    }
  }

  #stateOf(data, counts) {
    if (data.state === 'stopped') return 'stopped';
    if (this.readOnly) return 'driven-elsewhere';
    if (readHalt()) return 'halted';
    return counts.pending + counts.running === 0 ? 'drained' : 'running';
  }

  /** Open questions across the running jobs: `swarm_answer` takes the swarm id and the finding id. */
  #questions() {
    const rows = [];
    for (const [jobId, run] of this.running) {
      if (!run.swarm) continue;
      for (const q of run.swarm.openQuestions(5)) rows.push({ job: jobId, swarmId: run.swarm.id, id: q.id, ...(q.blocking ? { blocking: true } : {}), message: q.message.slice(0, 300) });
    }
    return rows;
  }

  #cost(data) {
    const tokens = { input: 0, output: 0, cacheRead: 0 };
    const add = (t) => { if (t) for (const key of Object.keys(tokens)) tokens[key] += t[key] ?? 0; };
    for (const job of data.jobs) add(job.tokens);
    for (const run of this.running.values()) add(run.swarm?.state.tokens());
    const prices = tokenPrices();
    return {
      tokens,
      ...(prices ? { estimatedUsd: Number(((tokens.input * prices.input + tokens.cacheRead * (prices.cacheRead ?? 0) + tokens.output * prices.output) / 1_000_000).toFixed(4)) } : {}),
    };
  }

  /**
   * Compressed state of the whole queue. Finished jobs are reported once: pass the latestSeq of the
   * previous call as sinceSeq and only jobs that ended after it come back.
   */
  status({ sinceSeq } = {}) {
    const data = this.queue.read();
    const counts = jobCounts(data.jobs);
    const state = this.#stateOf(data, counts);
    const hold = providerHold();
    const halt = readHalt();
    const ended = data.jobs.filter((j) => j.seq).sort((a, b) => a.seq - b.seq);
    const fresh = sinceSeq === undefined ? ended.slice(-5) : ended.filter((j) => j.seq > (Number(sinceSeq) || 0));
    const now = Date.now();
    const running = this.readOnly
      ? data.jobs.filter((j) => j.state === 'leased').map((j) => ({ job: j.id, swarmId: j.swarms.at(-1) ?? null, attempt: j.attempts }))
      : [...this.running].map(([jobId, run]) => ({
        job: jobId, swarmId: run.swarm?.id ?? null, phase: run.swarm?.phase ?? 'starting', attempt: run.attempt, minutes: Math.round((now - run.startedAt) / 60_000),
      }));
    return {
      queueId: this.queue.id,
      state,
      ...(state === 'driven-elsewhere' ? { drivenElsewhere: `Another DotSwarm server process (pid ${data.driver?.pid}) is running this queue. You can read it and add jobs to it from here; merge and stop it from the session that started it.` } : {}),
      ...(halt ? { halted: `DotSwarm is halted${halt.reason ? ` (${halt.reason})` : ''} since ${halt.since}; nothing starts until swarm_halt is called with on false.` } : {}),
      workspace: data.workspace,
      counts,
      concurrency: data.concurrency,
      ...(hold ? { providerHold: `${hold.kind === 'quota' ? 'The DeepSeek account is out of balance' : 'DeepSeek is rate limiting'}: ${hold.active ? `no job starts before ${hold.until}` : 'jobs are starting again'}, at ${throttled(data.concurrency, hold)} at a time until it has been quiet for ten minutes.` } : {}),
      running,
      questions: this.#questions(),
      finished: fresh.slice(0, FINISHED_ROWS).map(finishedRow),
      ...(fresh.length > FINISHED_ROWS ? { finishedOmitted: fresh.length - FINISHED_ROWS } : {}),
      latestSeq: fresh.length > FINISHED_ROWS ? fresh[FINISHED_ROWS - 1].seq : data.seq,
      unmerged: data.jobs.filter((j) => j.state === 'done' && j.result.patch && j.merged?.status !== 'applied').length,
      cost: this.#cost(data),
      ...(this.lastError ? { runnerError: this.lastError } : {}),
    };
  }

  #attention(sinceSeq) {
    const data = this.queue.read();
    const hold = providerHold();
    return {
      state: this.#stateOf(data, jobCounts(data.jobs)),
      questions: this.#questions(),
      failedSeq: Math.max(0, ...data.jobs.filter((j) => j.state === 'failed' || j.state === 'cancelled').map((j) => j.seq ?? 0)),
      // The hold's end identifies it: a second hold during one wait is news again.
      quota: hold?.active && hold.kind === 'quota' ? hold.until : null,
      seq: sinceSeq ?? data.seq,
    };
  }

  /**
   * Block until the queue needs the coordinator or timeoutMs passes. A job finishing is routine and
   * is held back; a question, a job that failed for good, an empty balance, and the end of the queue are not.
   */
  waitForAttention(timeoutMs, { sinceSeq, any = false } = {}) {
    const start = this.#attention(sinceSeq === undefined ? undefined : Number(sinceSeq) || 0);
    // A question a member is stopped on always wakes, even one asked before this wait began.
    const key = (q) => `${q.swarmId}:${q.id}`;
    const known = start.questions.filter((q) => !q.blocking).map(key);
    const check = () => {
      const now = this.#attention();
      if (now.state === 'stopped' || now.state === 'halted' || now.state === 'driven-elsewhere') return now.state;
      if (now.questions.some((q) => !known.includes(key(q)))) return 'question';
      // Before drained: a queue whose last job failed has something to say first.
      if (now.failedSeq > start.seq) return 'job-failed';
      if (now.state === 'drained') return 'drained';
      if (now.quota && now.quota !== start.quota) return 'provider-quota';
      if (any && now.seq > start.seq) return 'job-finished';
      return null;
    };
    const initial = check();
    if (initial || timeoutMs <= 0) return Promise.resolve(initial ?? 'timeout');
    return new Promise((resolve) => {
      const done = (reason) => { clearTimeout(timer); clearInterval(poll); this.off('change', onChange); resolve(reason); };
      const onChange = () => { let r; try { r = check(); } catch { return; } if (r) done(r); };
      const poll = setInterval(onChange, ATTENTION_POLL_MS);
      const timer = setTimeout(() => done('timeout'), timeoutMs);
      this.on('change', onChange);
    });
  }

  /** Merging and stopping belong to the process that drives the queue; a stopped queue has no driver and anyone may finish it. */
  #requireDriver(action) {
    if (!this.readOnly) return;
    const data = this.queue.read();
    if (data.state === 'stopped') return;
    throw new Error(`queue ${this.queue.id} is run by another DotSwarm server process (pid ${data.driver?.pid}); ${action} it from the session that started it`);
  }

  /** Apply finished jobs' patches to the checkout, one at a time and in job order. Nothing is committed. */
  merge(options = {}) {
    const run = this.#merging.then(() => this.#merge(options));
    this.#merging = run.catch(() => {});
    return run;
  }

  async #merge({ jobIds = [], redoConflicts = false, keepWorktrees = false } = {}) {
    this.#requireDriver('merge');
    const jobs = this.queue.read().jobs.filter((j) => j.state === 'done' && (!jobIds.length || jobIds.includes(j.id)) && !SETTLED_MERGES.includes(j.merged?.status));
    const out = { applied: [], conflicts: [], nothingToApply: [] };
    const notRemoved = [];
    const base = ['apply', '--whitespace=nowarn'];
    for (const job of jobs) {
      const { patch, repo, swarmId } = job.result;
      let merged;
      // No patch because the diff could not be taken is not the same as no changes: the work is still in the worktree.
      if (job.result.gitError) merged = { status: 'error', detail: `the job's changes could not be collected (${job.result.gitError}); nothing was applied, and its worktree is left as it is` };
      else if (!patch) merged = { status: 'nothing-to-apply' };
      else {
        try {
          withAcceptedPatch(job.result, (input) => {
            execFileSync('git', [...base, '-'], { cwd: repo, input, windowsHide: true, stdio: 'pipe', env: { ...process.env, LC_ALL: 'C' } });
          });
          merged = { status: 'applied' };
        } catch (error) {
          const detail = String(error.stderr || error.message).trim();
          const conflict = Number.isInteger(error.status) && /patch does not apply|already exists in working directory|does not exist in working directory|no such file or directory|wrong type|patch failed:|does not match index/i.test(detail);
          const status = error.code === 'REVIEW_REQUIRED' ? 'review' : conflict ? 'conflict' : 'error';
          merged = { status, detail: detail.slice(0, 500) };
        }
      }
      merged.at = new Date().toISOString();
      this.queue.setMerged(job.id, merged);
      if (merged.status === 'applied') out.applied.push(job.id);
      else if (merged.status === 'nothing-to-apply') out.nothingToApply.push(job.id);
      else out.conflicts.push({ job: job.id, title: job.objective.slice(0, 80), swarmId, status: merged.status, detail: merged.detail, ...(patch ? { patch } : {}) });
      // An applied patch is in the checkout, so the worktree it came from has nothing left to give.
      if (!keepWorktrees && SETTLED_MERGES.includes(merged.status)) notRemoved.push(...await this.#discardAttempts(job));
    }
    const redo = redoConflicts ? out.conflicts.filter((c) => c.status === 'conflict').map((c) => c.job) : [];
    if (redo.length) {
      try {
        out.redone = this.queue.redo(redo);
        this.kick();
      } catch (error) {
        out.redoError = error.message;
      }
    }
    this.emit('change');
    const hints = [];
    if (out.conflicts.some((c) => c.status === 'review')) hints.push('Review the named swarm with swarm_review. Accept only verified work.');
    if (out.conflicts.some((c) => c.status === 'error')) hints.push('Inspect the error and retained worktree. Correct the environment or submit fresh work for a missing or changed artifact.');
    if (out.redone?.length) hints.push(out.redone.join(', ') + ' requeued. Wait for new results and review them before merging.');
    else if (out.redoError) hints.push('Requeue failed. Submit new jobs for conflicting patches.');
    else if (out.conflicts.some((c) => c.status === 'conflict')) hints.push('Merge again with redo_conflicts true to redo conflicting jobs against the current checkout.');
    return {
      ...out,
      ...(notRemoved.length ? { worktreesNotRemoved: notRemoved } : {}),
      ...(hints.length ? { hint: hints.join(' ') } : {}),
    };
  }

  /** Close the queue: cancel what has not started, stop what is running, and optionally clear worktrees. */
  async stop({ removeWorktrees } = {}) {
    this.#requireDriver('stop');
    // One write closes the queue and cancels every unfinished job, running ones included, before any
    // slow stop: a start that fails meanwhile cannot put its job back.
    this.queue.stop();
    this.dispose();
    const runs = [...this.running];
    for (const [, run] of runs) {
      run.settling = true;
      // Only 'all' can cover a job still in flight: a running job is not merged.
      if (removeWorktrees === 'all') run.removeWorktree = true;
    }
    for (const [jobId, run] of runs) {
      await run.swarm?.stop().catch(() => {});
      try { this.queue.noteTokens(jobId, run.swarm?.state.tokens()); } catch { /* accounting only */ }
    }
    this.running.clear();
    let cleared = 0;
    const notRemoved = [];
    if (removeWorktrees === 'all' || removeWorktrees === 'merged') {
      for (const job of this.queue.read().jobs) {
        if (removeWorktrees === 'merged' && !SETTLED_MERGES.includes(job.merged?.status)) continue;
        const failures = await this.#discardAttempts(job);
        notRemoved.push(...failures);
        if (!failures.length) cleared += 1;
      }
    }
    this.readOnly = true;
    this.emit('change');
    const data = this.queue.read();
    return {
      queueId: this.queue.id, state: 'stopped', counts: jobCounts(data.jobs),
      ...(runs.length ? { stoppedJobs: runs.map(([jobId]) => jobId) } : {}),
      ...(removeWorktrees ? { worktreesClearedForJobs: cleared } : {}),
      ...(notRemoved.length ? { worktreesNotRemoved: notRemoved } : {}),
    };
  }
}

export class QueueManager {
  /** @param {import('./swarm.mjs').SwarmManager} swarms */
  constructor(swarms, runnerOptions = {}) {
    this.swarms = swarms;
    this.runners = new Map();
    this.runnerOptions = runnerOptions;
  }

  /** Create a queue, add its first jobs, and start running it. */
  create(input, { hybrid = false } = {}) {
    const spec = normalizeQueue(input);
    const jobs = normalizeJobs(input.jobs);
    if (hybrid) {
      spec.settings.hybrid = true;
      jobs.forEach((job, i) => { job.hybrid = input.jobs[i].hybrid; });
    }
    const queue = JobQueue.create(spec);
    const jobIds = queue.add(jobs);
    // Driven before it is remembered: a runner that could not start driving must not be handed out again.
    const runner = new QueueRunner(queue, this.swarms, this.runnerOptions).drive();
    this.runners.set(queue.id, runner);
    return { runner, jobIds };
  }

  /** Add jobs to an existing queue; they run under whichever process drives it. */
  add(id, jobs) {
    const runner = this.get(id);
    if (runner.queue.read().settings.hybrid) throw new Error('Use swarm_dispatch for the next approved group.');
    const jobIds = runner.queue.add(normalizeJobs(jobs));
    runner.kick();
    return { runner, jobIds };
  }

  /**
   * The runner for a queue. A queue whose driver is gone (its server process ended) is taken over
   * here: leases the dead driver held go back to pending and their jobs are retried.
   */
  get(id) {
    const known = this.runners.get(id);
    // A read-only runner is looked at afresh, because the process it deferred to may be gone by now;
    // a stopped queue stays stopped, and keeping its one runner keeps merges of it in order.
    if (known && (!known.readOnly || known.queue.read().state === 'stopped')) return known;
    let queue;
    try {
      queue = JobQueue.open(id);
    } catch {
      throw new Error(`unknown queue ${id}; most recent: ${JobQueue.ids().slice(-5).join(', ') || 'none'}`);
    }
    const runner = new QueueRunner(queue, this.swarms, { ...this.runnerOptions, readOnly: queue.read().state !== 'open' }).drive();
    this.runners.set(id, runner);
    return runner;
  }

  /** The most recent queues, oldest first, from their files alone. */
  list({ limit = 10 } = {}) {
    const rows = [];
    for (const id of JobQueue.ids().slice(-Math.max(1, limit))) {
      try {
        const data = new JobQueue(id).read();
        const counts = jobCounts(data.jobs);
        rows.push({
          queueId: id, state: data.state === 'stopped' ? 'stopped' : counts.pending + counts.running === 0 ? 'drained' : driverAlive(data.driver) ? 'running' : 'not running (swarm_queue_status takes it over)',
          workspace: toPosix(data.workspace), counts,
        });
      } catch { /* an unreadable queue file */ }
    }
    return rows;
  }

  /** On shutdown: stop driving and hand every lease back before the swarms themselves are stopped. */
  shutdownAll() {
    for (const runner of this.runners.values()) runner.handBack();
  }
}
