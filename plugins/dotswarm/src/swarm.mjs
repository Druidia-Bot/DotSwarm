// One swarm: its runtime, driven over the SDK protocol, from start to stop. It holds the limits, sends
// the prompts and carries the team's questions. Its files on disk, its git work, what it reports and
// when a wait wakes are modules of their own; the manager decides which swarms run.
import fs from 'node:fs';
import path from 'node:path';
import { waitForSwarm } from './attention.mjs';
import { DEFAULTS, LIMITS, PROFILE_NAME, dshBin, dshEnv, toPosix } from './config.mjs';
import { noteProviderTrouble, readHalt, releaseSlot, renewSlot } from './control.mjs';
import { loadAssigned } from './dotbot.mjs';
import { DshClient } from './dsh-client.mjs';
import { Findings, SERVER_AUTHORS } from './findings.mjs';
import { invalidateReview, recordInterruption } from './outcomes.mjs';
import { swarmPatch } from './profile.mjs';
import { buildLeadPrompt, buildPeerPrompt, buildReattachPrompt, buildSteerPrompt, parseReport } from './prompt.mjs';
import { Questions } from './questions.mjs';
import { OWNER_HEARTBEAT_MS, readRecord, replayEvents, saveState, saveStopped, swarmDir } from './swarm-record.mjs';
import { inspectSwarm, swarmCost, swarmResult, swarmStatus } from './swarm-report.mjs';
import { SwarmState, providerTrouble } from './swarm-state.mjs';
import { createWorktree, removeWorktree } from './worktree.mjs';

// How often a running swarm checks its own limits and the halt switch, when no event prompts it sooner.
const LIMIT_POLL_MS = 5000;
// Names a ledger entry from outside the team may not sign with.
const RESERVED_AUTHORS = ['lead', ...SERVER_AUTHORS];
// How long the runtime may stay quiet without session/wait answering before the swarm counts as idle anyway.
const QUIET_GRACE_MS = 45_000;
const METHOD_NOT_FOUND = -32601;

export class Swarm {
  constructor(spec, { launch, dotbot, previous } = {}) {
    this.id = spec.swarmId;
    // The swarm this one continues, when its Lead session is to be reopened.
    this.previous = previous ?? null;
    // 'reattached' (the old Lead session was reopened) or 'seeded' (a new Lead started from the old record).
    this.resumed = null;
    // Optional DotBot connection (see dotbot.mjs); null means skills are never loaded.
    this.dotbot = dotbot ?? null;
    this.skills = null;
    this.spec = spec;
    this.dir = swarmDir(this.id);
    this.rootSessionId = spec.resume?.sessionId ?? `swarm-${this.id}`;
    this.state = new SwarmState(this.rootSessionId);
    this.findings = new Findings(path.join(this.dir, 'findings.jsonl'));
    this.questions = new Questions(this.findings);
    this.phase = 'created';
    this.error = null;
    this.startedAt = null;
    this.endedAt = null;
    this.prompts = [];
    this.client = null;
    this.workspace = spec.workspace;
    this.branch = null;
    // How many uncommitted paths of the checkout were copied into this swarm's worktree.
    this.carried = 0;
    this.launch = launch ?? defaultLaunch;
    this.#log = null;
    this.owner = null;
    // Set when DotSwarm itself stopped the swarm: { kind: 'tokens' | 'time' | 'halt', detail, at }.
    this.limitHit = null;
    this.stopRequested = false;
  }

  #log;
  #heartbeat = null;
  // session/wait for the latest prompt has answered, so the runtime itself says the work is finished.
  #settled = true;
  #waitGeneration = 0;
  #quietTimer = null;
  #limitTimer = null;
  // Limits the Lead has already been told it is close to, and whether it was told about its teammate ceiling.
  #warned = new Set();
  #ceilingSteered = false;
  // Time spent working: not idle, and not stopped on a question for the coordinator.
  #workedMs = 0;
  #workingSince = null;

  #write(record) {
    // The runtime's last lines can still arrive after a stop has closed the log.
    if (!this.#log || this.#log.writableEnded) return;
    this.#log.write(JSON.stringify({ time: new Date().toISOString(), ...record }) + '\n');
  }

  /** Durable summary so a later server process can list, inspect, and resume this swarm. */
  persist() {
    if (this.detached) return;
    const state = {
      id: this.id, phase: this.phase, workspace: this.workspace, branch: this.branch, rootSessionId: this.rootSessionId,
      startedAt: this.startedAt, endedAt: this.endedAt, prompts: this.prompts, resumedFrom: this.spec.resume?.fromSwarmId ?? null,
      ...(this.resumed ? { resumed: this.resumed } : {}),
      ...(this.finishedOnExit ? { finishedOnExit: true } : {}),
      ...(this.limitHit ? { limitHit: this.limitHit } : {}),
      error: this.error,
    };
    // A runtime that is still starting holds its slot too, and a slow start must not let it go stale.
    if (this.alive || this.phase === 'starting') renewSlot(this.id);
    // This also runs from timers and exit handlers, so a write that fails is left to the next one.
    try { saveState(this.id, state); } catch { /* best effort */ }
  }

  /**
   * Rebuild a swarm from disk after the server process that owned it is gone. Status, inspect, and
   * result work from the event log, and stop marks it stopped; it cannot be steered.
   */
  static fromDisk(id) {
    const record = readRecord(id);
    if (!record) throw new Error(`no spec.json for swarm ${id}`);
    const { spec, saved, phase } = record;
    const swarm = new Swarm({ ...spec, swarmId: id });
    swarm.detached = true;
    // A resume that could not reopen the old session fell back to a session of its own.
    if (saved.rootSessionId && saved.rootSessionId !== swarm.rootSessionId) {
      swarm.rootSessionId = saved.rootSessionId;
    }
    swarm.resumed = saved.resumed ?? null;
    swarm.workspace = saved.workspace ?? spec.workspace;
    swarm.branch = saved.branch ?? spec.branch ?? null;
    swarm.startedAt = saved.startedAt ?? null;
    swarm.endedAt = saved.endedAt ?? saved.savedAt ?? null;
    swarm.prompts = saved.prompts ?? [];
    swarm.error = saved.error ?? null;
    swarm.limitHit = saved.limitHit ?? null;
    swarm.finishedOnExit = saved.finishedOnExit === true;
    swarm.state = replayEvents(id, swarm.rootSessionId);
    swarm.phase = phase;
    if (phase === 'owned-elsewhere') swarm.owner = saved.owner;
    return swarm;
  }

  /** What a successor Lead needs to know from this swarm. */
  resumePacket(instruction) {
    const lead = this.state.lastLeadText();
    return {
      fromSwarmId: this.id,
      tasks: this.state.taskBoard(),
      lastLeadMessage: lead.slice(-3000),
      findingsCount: this.findings.readAll().length,
      ...(instruction ? { instruction } : {}),
    };
  }

  /** Abort a start that a stop or halt interrupted while it was still setting up. */
  async #abortIfInterrupted() {
    if (!this.limitHit && this.phase === 'starting') {
      const halt = readHalt();
      if (halt) await this.#trip('halt', `DotSwarm was halted${halt.reason ? `: ${halt.reason}` : ''}`);
    }
    if (this.limitHit || this.phase !== 'starting') {
      throw new Error(this.limitHit?.detail ?? this.error ?? `swarm ${this.id} was stopped while starting`);
    }
  }

  async start() {
    if (this.detached) throw new Error(`swarm ${this.id} is detached; use swarm_resume`);
    this.startedAt = new Date().toISOString();
    this.phase = 'starting';
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.#log = fs.createWriteStream(path.join(this.dir, 'events.jsonl'), { flags: 'a' });
      this.#heartbeat = setInterval(() => this.persist(), OWNER_HEARTBEAT_MS);
      this.#heartbeat.unref();
      if (this.spec.resume?.findingsFile && fs.existsSync(this.spec.resume.findingsFile)) {
        // Continue the previous ledger; ids keep counting up.
        fs.copyFileSync(this.spec.resume.findingsFile, this.findings.file);
      }
      if (this.spec.isolate) {
        const { workspace, branch, carried, spec } = await createWorktree(this.id, this.workspace);
        Object.assign(this, { workspace, branch, carried });
        Object.assign(this.spec, spec);
      }
      await this.#abortIfInterrupted();
      if (this.spec.skillRequests?.length) {
        this.skills = await loadAssigned(this.dotbot, this.spec.skillRequests, { dir: path.join(this.dir, 'skills'), swarmId: this.id, findings: this.findings });
        this.spec.skills = this.skills.loaded;
      }
      await this.#abortIfInterrupted();
      this.persist();
      const patchFile = path.join(this.dir, 'swarm.patch.yml');
      fs.writeFileSync(patchFile, swarmPatch({ findingsFile: this.findings.file, swarmId: this.id }));
      fs.writeFileSync(path.join(this.dir, 'spec.json'), JSON.stringify({ ...this.spec, workspace: this.workspace, branch: this.branch }, null, 2));

      this.client = this.launch({ swarm: this, patchFile });
      this.client.on('notification', (n) => {
        this.#write({ kind: 'notification', ...n });
        this.state.apply(n);
        if (n.method === 'user-question.cancelled') {
          this.questions.withdraw(n.params?.requestId);
          this.workedMs();
        }
        this.#observe(n);
      });
      this.client.handle('user-question/ask', (params) => this.#stopOn(this.questions.ask(this.state.nameFor(params.sessionId), params)));
      this.client.handle('approval/request', (params) => this.#stopOn(this.questions.askApproval(this.state.nameFor(params.sessionId), this.spec.permissionMode, params)));
      this.client.on('stderr', (chunk) => this.#write({ kind: 'stderr', text: chunk }));
      this.client.on('exit', (exit) => {
        this.#write({ kind: 'exit', ...exit });
        clearInterval(this.#heartbeat);
        clearInterval(this.#limitTimer);
        clearTimeout(this.#quietTimer);
        releaseSlot(this.id);
        this.questions.waiting.clear();
        if (this.phase !== 'stopped') {
          // A runtime that goes away after the Lead finished is a stop, not a failure.
          const finished = this.phase === 'idle';
          this.finishedOnExit = finished && !this.limitHit && !this.problem && !!parseReport(this.state.lastLeadText());
          this.phase = finished ? 'stopped' : 'failed';
          if (!finished) this.error ??= `runtime exited (code ${exit.code}) ${this.client.stderrTail.slice(-1500)}`;
        }
        this.workedMs();
        this.endedAt = new Date().toISOString();
        this.persist();
        if (!this.finishedOnExit) recordInterruption(this);
        this.state.emit('change');
      });
      this.client.start();
      await this.client.initialize({
        cwd: this.workspace,
        provider: this.spec.provider,
        model: this.spec.model,
        reasoningEffort: this.spec.reasoningEffort,
        maxTokens: this.spec.maxTokens,
      });
      await this.#abortIfInterrupted();
      if (this.spec.design) fs.mkdirSync(this.screensDir, { recursive: true });
      const reattached = await this.#reattach();
      const prompt = reattached
        ? buildReattachPrompt({ ...this.spec.resume, maxAgents: this.spec.maxAgents, skills: this.spec.skills, tokenBudget: this.spec.tokenBudget, maxMinutes: this.spec.maxMinutes })
        : buildLeadPrompt({
          ...this.spec, workspace: this.workspace, isolated: Boolean(this.branch), screensDir: toPosix(this.screensDir),
          briefPath: toPosix(this.briefPath), notesDir: toPosix(path.join(this.dir, 'notes')),
        });
      fs.writeFileSync(path.join(this.dir, 'lead-prompt.md'), prompt);
      this.previous = null;
      await this.#prompt(prompt, reattached ? 'resume' : 'objective');
      await this.#abortIfInterrupted();
      this.phase = 'running';
      this.workedMs();
      this.persist();
      this.#limitTimer = setInterval(() => this.#enforceLimits(), LIMIT_POLL_MS);
      this.#limitTimer.unref();
      this.state.on('change', () => this.#refreshPhase());
      return this;
    } catch (error) {
      clearInterval(this.#heartbeat);
      clearInterval(this.#limitTimer);
      releaseSlot(this.id);
      // A halt or stop that arrived while the runtime was starting is not a failure of the swarm.
      const halted = this.limitHit?.kind === 'halt';
      const stopped = halted || this.limitHit !== null || this.phase === 'stopped';
      this.phase = stopped ? 'stopped' : 'failed';
      this.error = stopped ? null : `${error.message}${this.client?.stderrTail ? `\n--- dsh stderr ---\n${this.client.stderrTail.slice(-2000)}` : ''}`;
      this.endedAt = new Date().toISOString();
      this.persist();
      await this.client?.close().catch(() => {});
      if (halted) throw Object.assign(new Error(this.limitHit.detail), { code: 'HALTED' });
      throw new Error(stopped ? (this.limitHit?.detail ?? `swarm ${this.id} was stopped while starting`) : this.error);
    }
  }

  /**
   * Reopen the previous swarm's Lead session, so the Lead keeps its whole history and can still
   * reach its teammates. Returns false, after switching to a session of our own, when there is no
   * session to reopen or the runtime refuses it; the caller then seeds a new Lead instead.
   */
  async #reattach() {
    const resume = this.spec.resume;
    if (!resume) return false;
    if (resume.sessionId) {
      try {
        await this.client.resume(resume.sessionId);
        // The runtime does not replay history, so carry the board and the roster over ourselves.
        for (const notification of this.previous?.state.carryOver() ?? []) {
          this.#write({ kind: 'notification', carried: true, ...notification });
          this.state.apply(notification);
        }
        this.resumed = { kind: 'reattached' };
        return true;
      } catch (error) {
        if (this.client.exited) throw error;
        this.resumed = { kind: 'seeded', why: `the previous Lead session could not be reopened (${String(error.message).slice(0, 300)})` };
      }
      const { sessionId: _gone, ...rest } = resume;
      this.spec.resume = rest;
      this.rootSessionId = `swarm-${this.id}`;
      this.state = new SwarmState(this.rootSessionId);
    }
    this.resumed ??= { kind: 'seeded', why: resume.seedReason ?? 'a new Lead was asked for' };
    return false;
  }

  /** Idle means the Lead has stopped and so has everyone it started; the Lead alone going quiet is not enough. */
  #refreshPhase() {
    if (this.phase === 'stopped' || this.phase === 'failed') return;
    const before = this.phase;
    clearTimeout(this.#quietTimer);
    const quiet = this.state.rootStatus === 'idle' && !this.state.teammateRunning();
    if (quiet && this.#settled) this.phase = 'idle';
    else if (quiet) {
      // The runtime normally confirms through session/wait at once; do not hang on it forever.
      this.#quietTimer = setTimeout(() => { this.#settled = true; this.#refreshPhase(); this.state.emit('change'); }, QUIET_GRACE_MS);
      this.#quietTimer.unref();
    } else if (this.state.rootStatus === 'running' || this.state.teammateRunning()) this.phase = 'running';
    if (this.phase !== before) {
      this.workedMs();
      this.persist();
    }
  }

  async #prompt(text, kind) {
    const messageId = await this.client.prompt(this.rootSessionId, text);
    if (kind === 'steer' || kind === 'message') invalidateReview(this);
    this.prompts.push({ kind, messageId, time: new Date().toISOString(), text: text.slice(0, 500) });
    this.#write({ kind: 'prompt', promptKind: kind, messageId });
    this.#awaitSettled();
    return messageId;
  }

  /** Ask the runtime to tell us when this prompt's work, teammates included, is over. */
  #awaitSettled() {
    const generation = ++this.#waitGeneration;
    this.#settled = false;
    const done = (error) => {
      if (generation !== this.#waitGeneration || !this.alive) return;
      // A runtime without session/wait leaves the decision to the events alone.
      if (error && error.code !== METHOD_NOT_FOUND && !this.client.exited) this.#write({ kind: 'wait-error', text: String(error.message).slice(0, 500) });
      this.#settled = true;
      this.#refreshPhase();
      this.state.emit('change');
    };
    this.client.wait(this.rootSessionId).then(() => done(null), done);
  }

  /** Hand the runtime the answer it waits for, with the clock stopped until it comes. */
  #stopOn(reply) {
    this.workedMs();
    this.state.emit('change');
    return reply;
  }

  /**
   * Answer an open question by its finding id. A question a member is stopped on is answered
   * through the runtime, so the member continues at once; any other open question is answered
   * with a steer to the Lead.
   */
  async answer(findingId, { text, selected, decision } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.ownedElsewhere('answer it'));
    const id = String(findingId ?? '').trim();
    const reply = String(text ?? '').trim();
    if (!this.questions.waiting.has(id)) {
      if (!this.openQuestions(200).some((q) => q.id === id)) throw new Error(`${id || 'that id'} is not an open question of swarm ${this.id}; swarm_status lists openQuestions`);
      const said = [decision, ...(Array.isArray(selected) ? selected : []), reply].filter(Boolean).join('; ');
      if (!said) throw new Error('give text, selected, or decision');
      const steer = await this.steer(`Answer to ${id}: ${said}`);
      return { answered: id, via: 'steer', ...steer };
    }
    const answered = this.questions.answer(id, { reply, selected, decision });
    this.workedMs();
    return answered;
  }

  /**
   * Where a brief swarm writes its brief: outside the workspace, next to the ledger. A continuation
   * keeps the place its Lead was first given, for this and for the screens.
   */
  get briefPath() {
    return this.spec.briefPath ?? path.join(this.dir, 'brief.md');
  }

  /** Where a design swarm saves its screenshots. */
  get screensDir() {
    return this.spec.screensDir ?? path.join(this.dir, 'screens');
  }

  /**
   * What went wrong, if anything: a runtime or start failure, else the provider error that ended
   * the Lead's latest turn. A turn error leaves the runtime up, so a steer can retry once the cause is fixed.
   */
  get problem() {
    return this.error ?? this.state.leadTurnError;
  }

  get reportReady() {
    // A limit that stops a swarm mid-work leaves no report to trust; one that stops a runtime whose Lead had already finished does.
    return ((this.phase === 'idle' && !this.limitHit) || this.finishedOnExit === true) && !this.problem && !!parseReport(this.state.lastLeadText());
  }

  get alive() {
    return !this.detached && this.client !== null && !this.client.exited && (this.phase === 'running' || this.phase === 'idle' || this.phase === 'starting');
  }

  /** Why an action is refused while another server process runs this swarm. */
  ownedElsewhere(action) {
    return `swarm ${this.id} is running in another DotSwarm server process (pid ${this.owner?.pid}); ${action} from the session that started it`;
  }

  async steer(instruction, { author = 'coordinator' } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.ownedElsewhere('steer it'));
    if (this.detached) throw new Error(`swarm ${this.id} is detached (its server process is gone); use swarm_resume to continue it`);
    if (!this.alive) throw new Error(`swarm ${this.id} is ${this.phase}; it cannot be steered`);
    const text = String(instruction ?? '').trim();
    if (!text) throw new Error('instruction is required');
    // The SDK protocol has no mid-turn steer: a prompt is claimed at the next turn. The
    // ledger entry reaches a Lead that is still mid-turn, because it reads findings each cycle.
    const finding = this.findings.append({ author, type: 'steer', scope: 'coordinator', message: text });
    const messageId = await this.#prompt(buildSteerPrompt(text, finding.id), 'steer');
    if (this.alive) {
      this.phase = 'running';
      this.workedMs();
    }
    return { messageId, findingId: finding.id, note: 'Queued as the next Lead turn and recorded in the findings ledger as type steer, which the Lead checks each cycle.' };
  }

  /**
   * The team's ledger from outside the team: the coordinator, or a subagent the coordinator put
   * beside it. Reading and recording work for any swarm on this machine, because the ledger is a
   * file. Waking the Lead needs the runtime, which only the process that started the swarm holds.
   */
  async ledger({ author, type, scope, message, toLead = false, since, limit } = {}) {
    if (message === undefined || message === null) {
      const rows = this.findings.list({ since, scope, type, limit: Math.max(1, Math.min(Math.trunc(Number(limit)) || 20, 100)) });
      return { latestId: this.findings.lastId(), entries: rows.map((r) => Findings.render([r])) };
    }
    const name = String(author ?? '').trim();
    if (!name) throw new Error('author is required to record: your own agent name, such as dotswarm-reviewer');
    if (RESERVED_AUTHORS.includes(name.toLowerCase()) || this.state.members.has(name)) throw new Error(`author ${name} belongs to the team or the runtime; use your own agent name`);
    if (type === 'steer') throw new Error('Only the coordinator steers, with swarm_steer. Record a decision, warning or question instead.');
    const finding = this.findings.append({ author: name, type, scope, message });
    const recorded = { recorded: finding.id, latestId: finding.id };
    if (!toLead) return recorded;
    if (this.phase === 'owned-elsewhere' || this.detached || !this.alive) {
      return { ...recorded, delivered: false, note: `Recorded, but the Lead was not woken: swarm ${this.id} is ${this.phase}${this.phase === 'owned-elsewhere' ? ' (another server process runs it; its team reads the ledger each cycle)' : ''}.` };
    }
    const messageId = await this.#prompt(buildPeerPrompt(name, finding), 'message');
    if (this.alive) {
      this.phase = 'running';
      this.workedMs();
    }
    return { ...recorded, delivered: true, messageId, note: 'Recorded and queued as the next Lead turn. Read the reply later with since set to this id.' };
  }

  /** Hand the Lead a new board task instead of the coordinator doing the work itself. */
  async addTask({ subject, description, writeScopes = [], blockedBy = [] }) {
    const title = String(subject ?? '').trim();
    const body = String(description ?? '').trim();
    if (!title || !body) throw new Error('subject and description are required');
    const lines = [
      'TASK REQUEST from the coordinator. Create this task on the shared board with team_task_create, assign or announce an owner, and complete it under the usual verification rules.',
      `Subject: ${title}`,
      `Description: ${body}`,
      ...(writeScopes.length ? [`Write scopes: ${writeScopes.join(', ')}`] : []),
      ...(blockedBy.length ? [`Blocked by: ${blockedBy.join(', ')}`] : []),
    ];
    const result = await this.steer(lines.join('\n'));
    return { ...result, note: 'Task request queued as a steer and recorded in the ledger; the Lead creates the board task.' };
  }

  openQuestions(limit) { return this.questions.open(limit); }

  /** Questions for the owner recorded at this run's approval gate. */
  ownerQuestions() { return this.questions.forOwner(this.startedAt); }

  cost() { return swarmCost(this); }

  status(options) { return swarmStatus(this, options); }

  inspect(scope, limit) { return inspectSwarm(this, scope, limit); }

  result() { return swarmResult(this); }

  waitForAttention(timeoutMs, options) { return waitForSwarm(this, timeoutMs, options); }

  steerDelivery() {
    const steers = this.prompts.filter((p) => p.kind === 'steer');
    return { sent: steers.length, read: steers.filter((p) => this.state.userMessageIds.has(p.messageId)).length };
  }

  /** Resolve on the next significant change, or after timeoutMs. Returns whether a change happened. */
  waitForChange(timeoutMs) {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (changed) => { clearTimeout(timer); this.state.off('change', onChange); resolve(changed); };
      const onChange = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.state.once('change', onChange);
    });
  }

  /** Every token the team has put through the provider: prompt, cached prompt, and output, all members. */
  tokensUsed() {
    const tokens = this.state.tokens();
    return tokens.input + tokens.output + tokens.cacheRead;
  }

  /** Milliseconds the team has spent working, leaving out idle time and time stopped on a question. */
  workedMs(now = Date.now()) {
    const working = (this.phase === 'running' || this.phase === 'starting') && this.questions.waiting.size === 0;
    if (working) this.#workingSince ??= now;
    else if (this.#workingSince !== null) {
      this.#workedMs += now - this.#workingSince;
      this.#workingSince = null;
    }
    return this.#workedMs + (this.#workingSince === null ? 0 : now - this.#workingSince);
  }

  /** What DotSwarm itself watches for in the runtime's events: provider pushback, the teammate ceiling, spend. */
  #observe(notification) {
    const trouble = providerTrouble(notification);
    if (trouble) try { noteProviderTrouble(trouble); } catch { /* a hold nobody recorded only costs a retry */ }
    const type = notification.method === 'session.event' ? notification.params?.event?.type : null;
    if (type === 'subagent/catalog' && !this.#ceilingSteered && this.state.members.size > this.spec.maxAgents) {
      // The harness has no teammate limit to set, so the Lead hears about it once, from us.
      this.#ceilingSteered = true;
      const count = this.state.members.size;
      this.steer(`TEAMMATE CEILING: you have created ${count} ${count === 1 ? 'teammate' : 'teammates'} and the ceiling is ${this.spec.maxAgents}. Create no more. Finish with the ones you have.`, { author: 'runtime' }).catch(() => {});
    }
    if (type === 'assistant/message') this.#enforceLimits();
  }

  /**
   * Hold the swarm to its limits. These are enforced here, in the process that owns the runtime,
   * and not left to the Lead: at 80 percent the Lead is told to wrap up, and at the limit the
   * runtime is stopped. The halt switch stops every swarm on the machine the same way.
   */
  #enforceLimits() {
    const worked = this.workedMs();
    if (!this.alive || this.limitHit) return;
    const halt = readHalt();
    if (halt) return void this.#trip('halt', `DotSwarm was halted${halt.reason ? `: ${halt.reason}` : ''}`);
    const { tokenBudget, maxMinutes } = this.spec;
    const limits = [
      ['tokens', this.tokensUsed(), tokenBudget, (state) => `token budget ${state}: ${this.tokensUsed().toLocaleString('en-US')} of ${Number(tokenBudget).toLocaleString('en-US')} tokens`],
      ['time', worked / 60_000, maxMinutes, (state) => `time limit ${state}: ${Math.round(worked / 60_000)} of ${maxMinutes} minutes of work`],
    ];
    // Stop on any limit that is reached before telling the Lead to wrap up for one that is not.
    for (const [kind, used, limit, describe] of limits) {
      if (limit && used >= limit) return void this.#trip(kind, describe('reached'));
    }
    for (const [kind, used, limit, describe] of limits) {
      // A Lead that has just written its report needs no telling to wrap up.
      if (!limit || used < limit * LIMITS.warnRatio || this.#warned.has(kind) || parseReport(this.state.lastLeadText()) !== null) continue;
      this.#warned.add(kind);
      this.steer(`LIMIT: ${describe('nearly used')}. The runtime stops this swarm at the limit. Finish what is in flight, start nothing optional, and write the FINAL REPORT now, with whatever remains under Unresolved.`, { author: 'runtime' }).catch(() => {});
    }
  }

  /** Stop the swarm because a limit was hit, and say so where the coordinator will see it. */
  async #trip(kind, detail) {
    if (this.limitHit) return;
    // A halt reaches idle swarms too. One whose Lead had finished is stopped like the rest but stays reviewable.
    if (this.phase === 'idle' && this.reportReady) this.finishedOnExit = true;
    this.limitHit = { kind, detail, at: new Date().toISOString() };
    try {
      this.findings.append({
        author: 'runtime', type: 'failure', scope: 'limits',
        message: `DotSwarm stopped this swarm: ${detail}. Work already written to the workspace stays. ${kind === 'halt' ? 'Nothing starts until the halt is lifted.' : 'swarm_resume continues it; pass a larger limit there if the work needs one.'}`,
      });
    } catch { /* the stop matters more than the note */ }
    await this.stop().catch(() => {});
    this.state.emit('change');
  }

  /** Stop this swarm as part of a machine-wide halt. */
  halt(reason) {
    if (!this.alive && this.phase !== 'starting') return Promise.resolve();
    return this.#trip('halt', `DotSwarm was halted${reason ? `: ${reason}` : ''}`);
  }

  async stop({ removeWorktree: discard = false } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.ownedElsewhere('stop it'));
    const removed = async () => (discard ? removeWorktree(this) : {});
    if (this.phase === 'detached') {
      this.phase = 'stopped';
      try { saveStopped(this.id); } catch { /* best effort */ }
      return { phase: this.phase, note: 'detached swarm marked stopped; its runtime was already gone', ...(await removed()) };
    }
    if (this.phase === 'stopped' || this.phase === 'failed') return { phase: this.phase, ...(await removed()) };
    // A Lead that already finished keeps its report complete when someone stops its runtime.
    if (this.phase === 'idle' && this.reportReady) this.finishedOnExit = true;
    this.phase = 'stopped';
    // Set by a stop someone asked for, as against a runtime that went away by itself.
    this.stopRequested = true;
    this.workedMs();
    this.endedAt = new Date().toISOString();
    clearInterval(this.#heartbeat);
    clearInterval(this.#limitTimer);
    clearTimeout(this.#quietTimer);
    this.persist();
    const exit = await this.client?.close();
    releaseSlot(this.id);
    this.#log?.end();
    return { phase: this.phase, exit, ...(await removed()) };
  }

  elapsedSeconds() {
    const end = this.endedAt ? Date.parse(this.endedAt) : Date.now();
    return Math.round((end - Date.parse(this.startedAt ?? new Date().toISOString())) / 1000);
  }
}

/** Spawn a real dsh runtime for a swarm. */
export function defaultLaunch({ swarm, patchFile }) {
  const bin = dshBin();
  if (!fs.existsSync(bin)) throw new Error(`dsh is not installed at ${bin}; run: npm run setup`);
  return new DshClient({
    command: process.execPath,
    args: [bin, '--profile', PROFILE_NAME, '--patch', patchFile],
    cwd: swarm.workspace,
    env: dshEnv({ SWARM_ID: swarm.id, DSH_PERMISSION_MODE: swarm.spec.permissionMode }),
    initializeTimeoutMs: DEFAULTS.initializeTimeoutMs,
    requestTimeoutMs: DEFAULTS.requestTimeoutMs,
  });
}
