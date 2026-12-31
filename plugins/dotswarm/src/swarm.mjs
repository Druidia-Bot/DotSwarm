// Swarm lifecycle: one dsh runtime per swarm, driven over the SDK protocol.
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { BENIGN_TOOL_ERRORS, DEFAULTS, LIMITS, PROFILE_NAME, dataDir, dshBin, dshEnv, findingsServerPath, limitOf, oneOf, requireWorkspace, swarmsDir, toPosix, tokenPrices } from './config.mjs';
import { acquireSlot, noteProviderTrouble, pidAlive, readHalt, releaseSlot, renewSlot, setHalt } from './control.mjs';
import { changedFiles, classifyFiles, ledgerDigest, referencedIds, renderHandoff } from './digest.mjs';
import { parseSkillRequests } from './dotbot.mjs';
import { DshClient } from './dsh-client.mjs';
import { Findings, SERVER_AUTHORS } from './findings.mjs';
import { readJson, writeJsonAtomic } from './lock.mjs';
import { briefInReport, buildLeadPrompt, buildPeerPrompt, buildReattachPrompt, buildSteerPrompt, parseReport } from './prompt.mjs';
import { invalidateReview, recordInterruption, recordResult } from './outcomes.mjs';
import { outsideScope, sensitivePath } from './planning.mjs';
import { SwarmState, providerTrouble } from './swarm-state.mjs';

const execFileAsync = promisify(execFile);

function newId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
  return `sw-${stamp}-${randomBytes(4).toString('hex')}`;
}

export async function git(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  return stdout.trim();
}

async function isGitRepo(cwd) {
  try {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])) === 'true';
  } catch {
    return false;
  }
}

/** NUL-separated output of a git listing command, as paths. */
async function gitPaths(cwd, args) {
  const { stdout } = await execFileAsync('git', args, { cwd, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

// The snapshot commit in a swarm's own worktree must not depend on the user's identity, signing, or hooks.
const SNAPSHOT_GIT = ['-c', 'user.name=DotSwarm', '-c', 'user.email=dotswarm@localhost', '-c', 'commit.gpgsign=false'];

/**
 * Copy what the checkout holds but has not committed (changed, deleted, and untracked files that
 * are not ignored) into a fresh worktree, so a team sees the pattern the coordinator just wrote.
 * @returns {Promise<number>} how many paths were carried over
 */
async function carryUncommitted(root, worktree) {
  const paths = new Set([
    ...(await gitPaths(root, ['diff', '--name-only', '-z', 'HEAD'])),
    ...(await gitPaths(root, ['ls-files', '-z', '--others', '--exclude-standard'])),
  ]);
  let carried = 0;
  for (const rel of paths) {
    const from = path.join(root, rel);
    const to = path.join(worktree, rel);
    try {
      const stat = fs.lstatSync(from, { throwIfNoEntry: false });
      if (!stat) fs.rmSync(to, { force: true });
      else if (stat.isFile()) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); }
      else continue; // a nested repository or a link: not ours to copy
      carried += 1;
    } catch { /* an unreadable file stays behind; the team works from HEAD for it */ }
  }
  return carried;
}

export function isGitRepoSync(cwd) {
  try {
    return execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() === 'true';
  } catch {
    return false;
  }
}

// Worktrees are added one at a time: git locks the repository while it adds one, and a queue starts several swarms at once.
let worktreeChain = Promise.resolve();
function oneWorktreeAtATime(fn) {
  const run = worktreeChain.then(fn);
  worktreeChain = run.catch(() => {});
  return run;
}

const OWNER_HEARTBEAT_MS = 30_000;
// How often a running swarm checks its own limits and the halt switch, when no event prompts it sooner.
const LIMIT_POLL_MS = 5000;
const OWNER_STALE_MS = 4 * OWNER_HEARTBEAT_MS;

const SWARM_ID = /^sw-[A-Za-z0-9-]+$/;

/**
 * Whether the server process recorded in a swarm's state.json still owns it. The pid must be
 * alive and its heartbeat recent, so a reused pid or a rebooted machine reads as gone. Our own
 * pid never counts: a swarm this process owns is already in its manager.
 */
export function ownerAlive(owner, now = Date.now()) {
  const pid = Number(owner?.pid);
  if (pid === process.pid || !(now - Date.parse(owner?.heartbeatAt) < OWNER_STALE_MS)) return false;
  return pidAlive(pid);
}

/** Replay a swarm's events.jsonl into a SwarmState, for detached swarms and resume packets. */
function foldEventLog(dir, rootSessionId) {
  const state = new SwarmState(rootSessionId);
  let text = '';
  try { text = fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8'); } catch { return state; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.kind === 'notification') state.apply(r);
    } catch { /* torn line */ }
  }
  return state;
}

/** Per-swarm patch layered over the profile: the findings ledger MCP server with literal paths. */
function swarmPatch({ findingsFile, swarmId }) {
  const q = (s) => JSON.stringify(s);
  return [
    '# Generated per swarm. Findings ledger MCP server for every team member.',
    '- insert:',
    '    - id: mcp-findings',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: findings',
    '        transport: stdio',
    `        command: ${q(toPosix(process.execPath))}`,
    `        args: [${q(toPosix(findingsServerPath()))}]`,
    '        env:',
    `          SWARM_FINDINGS_FILE: ${q(toPosix(findingsFile))}`,
    `          SWARM_ID: ${q(swarmId)}`,
    '        failOnStartupError: true',
    '',
  ].join('\n');
}

const countBy = (rows, key) => rows.reduce((acc, r) => ({ ...acc, [key(r)]: (acc[key(r)] ?? 0) + 1 }), {});

// Names a ledger entry from outside the team may not sign with.
const RESERVED_AUTHORS = ['lead', ...SERVER_AUTHORS];
const WARNING_BURST = 3;
const TOOL_ERROR_BURST = 3;
const ATTENTION_POLL_MS = 3000;
const BRIEF_INLINE_SLACK = 1.2;
const OWNER_QUESTION_CAP = 3000;
const isOwnerScope = (scope) => /^owner(\/|$)/i.test(String(scope ?? ''));
const SCREEN_LIST_CAP = 40;
// How long the runtime may stay quiet without session/wait answering before the swarm counts as idle anyway.
const QUIET_GRACE_MS = 45_000;
const METHOD_NOT_FOUND = -32601;

/** One question a team member asked through the runtime, as a ledger entry the coordinator can answer. */
function questionText(q) {
  const options = (q.options ?? []).map((o) => (o.description ? `${o.label} (${o.description})` : o.label));
  return [
    `${q.header ? `${q.header}: ` : ''}${q.question}`,
    ...(q.detail ? [String(q.detail).slice(0, 2500)] : []),
    ...(options.length ? [`Options (${q.multiSelect ? 'choose any' : 'choose one'}): ${options.join(' | ')}`] : []),
    'The member who asked is stopped until you answer with swarm_answer.',
  ].join('\n').slice(0, 3900);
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

export class Swarm {
  constructor(spec, { launch, dotbot, previous } = {}) {
    this.id = spec.swarmId;
    // The swarm this one continues, when its Lead session is to be reopened.
    this.previous = previous ?? null;
    // 'reattached' (the old Lead session was reopened) or 'seeded' (a new Lead started from the old record).
    this.resumed = null;
    // Questions and approvals a team member is blocked on: finding id -> entry.
    this.waiting = new Map();
    // Optional DotBot connection (see dotbot.mjs); null means skills are never loaded.
    this.dotbot = dotbot ?? null;
    this.skills = null;
    this.spec = spec;
    this.dir = path.join(swarmsDir(), this.id);
    this.rootSessionId = spec.resume?.sessionId ?? `swarm-${this.id}`;
    this.state = new SwarmState(this.rootSessionId);
    this.findings = new Findings(path.join(this.dir, 'findings.jsonl'));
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
      error: this.error, savedAt: new Date().toISOString(),
      // Lets another server process tell a swarm running here from one whose owner is gone.
      owner: { pid: process.pid, heartbeatAt: new Date().toISOString() },
    };
    // Written beside the file and renamed over it: another server process reads state.json to tell a
    // live swarm from a detached one, and must never see it half written.
    // A runtime that is still starting holds its slot too, and a slow start must not let it go stale.
    if (this.alive || this.phase === 'starting') renewSlot(this.id);
    // This also runs from timers and exit handlers, so a write that fails is left to the next one.
    try { writeJsonAtomic(path.join(this.dir, 'state.json'), state); } catch { /* best effort */ }
  }

  /**
   * One list row for a swarm on disk, from its spec and saved state alone. Replaying a log costs
   * time in proportion to its size, and a machine keeps hundreds of them, so listing never does it.
   */
  static summaryFromDisk(id) {
    const dir = path.join(swarmsDir(), id);
    const spec = readJson(path.join(dir, 'spec.json'));
    if (!spec) return null;
    const saved = readJson(path.join(dir, 'state.json'), {});
    const phase = saved.phase === 'stopped' || saved.phase === 'failed' ? saved.phase : ownerAlive(saved.owner) ? 'owned-elsewhere' : 'detached';
    const ended = saved.endedAt ?? saved.savedAt;
    const end = phase === 'owned-elsewhere' || !ended ? Date.now() : Date.parse(ended);
    const branch = saved.branch ?? spec.branch;
    return {
      swarmId: id, phase, workspace: saved.workspace ?? spec.workspace, ...(branch ? { branch } : {}),
      elapsedSeconds: saved.startedAt ? Math.round((end - Date.parse(saved.startedAt)) / 1000) : 0,
      objective: String(spec.objective ?? '').slice(0, 120),
      ...(spec.resume ? { resumedFrom: spec.resume.fromSwarmId } : {}),
    };
  }

  /**
   * Rebuild a swarm from disk after the server process that owned it is gone. Status, inspect, and
   * result work from the event log, and stop marks it stopped; it cannot be steered.
   */
  static fromDisk(id) {
    const dir = path.join(swarmsDir(), id);
    const spec = readJson(path.join(dir, 'spec.json'));
    if (!spec) throw new Error(`no spec.json for swarm ${id}`);
    const saved = readJson(path.join(dir, 'state.json'), {});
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
    swarm.state = foldEventLog(dir, swarm.rootSessionId);
    // A clean end keeps its final phase. Otherwise a swarm whose owner is still alive is running in
    // another server process, and one whose owner died mid-run is detached.
    if (saved.phase === 'stopped' || saved.phase === 'failed') swarm.phase = saved.phase;
    else if (ownerAlive(saved.owner)) { swarm.phase = 'owned-elsewhere'; swarm.owner = saved.owner; }
    else swarm.phase = 'detached';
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
      if (this.spec.isolate) await this.#createWorktree();
      await this.#abortIfInterrupted();
      await this.#loadSkills();
      await this.#abortIfInterrupted();
      this.persist();
      const patchFile = path.join(this.dir, 'swarm.patch.yml');
      fs.writeFileSync(patchFile, swarmPatch({ findingsFile: this.findings.file, swarmId: this.id }));
      fs.writeFileSync(path.join(this.dir, 'spec.json'), JSON.stringify({ ...this.spec, workspace: this.workspace, branch: this.branch }, null, 2));

      this.client = this.launch({ swarm: this, patchFile });
      this.client.on('notification', (n) => {
        this.#write({ kind: 'notification', ...n });
        this.state.apply(n);
        if (n.method === 'user-question.cancelled') this.#questionCancelled(n.params?.requestId);
        this.#observe(n);
      });
      this.client.handle('user-question/ask', (params) => this.#ask(params));
      this.client.handle('approval/request', (params) => this.#approval(params));
      this.client.on('stderr', (chunk) => this.#write({ kind: 'stderr', text: chunk }));
      this.client.on('exit', (exit) => {
        this.#write({ kind: 'exit', ...exit });
        clearInterval(this.#heartbeat);
        clearInterval(this.#limitTimer);
        clearTimeout(this.#quietTimer);
        releaseSlot(this.id);
        this.waiting.clear();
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

  /**
   * A team member called ask_user_question. Each question becomes a ledger entry the coordinator
   * sees as an open question; the member stays stopped until every one is answered.
   */
  #ask({ requestId, sessionId, questions }) {
    const items = (Array.isArray(questions) ? questions : []).map((q) => ({ question: q, answer: null }));
    if (!items.length) return { cancelled: true };
    const author = this.state.nameFor(sessionId);
    return new Promise((resolve) => {
      const batch = { kind: 'question', requestId, items, resolve };
      for (const item of items) {
        item.findingId = this.findings.append({ author, type: 'question', scope: 'coordinator', message: questionText(item.question) }).id;
        this.waiting.set(item.findingId, { batch, item });
      }
      this.workedMs();
      this.state.emit('change');
    });
  }

  #questionCancelled(requestId) {
    for (const [id, entry] of this.waiting) {
      if (entry.batch.kind !== 'question' || entry.batch.requestId !== requestId) continue;
      this.waiting.delete(id);
      this.findings.append({ author: 'runtime', type: 'result', scope: 'coordinator', message: `${id} was withdrawn: the member stopped waiting for an answer.` });
    }
    this.workedMs();
  }

  /** A team member needs to step outside the sandbox. The coordinator decides, once, for this one operation. */
  #approval({ sessionId, toolName, reason }) {
    const author = this.state.nameFor(sessionId);
    return new Promise((resolve) => {
      const finding = this.findings.append({
        author, type: 'question', scope: 'coordinator',
        message: `Approval: ${author} asks to run ${toolName} outside the ${this.spec.permissionMode} sandbox.${reason ? ` Reason given: ${String(reason).slice(0, 1500)}` : ''}\nAnswer with swarm_answer and decision allow or reject; it covers this one operation. ${author} is stopped until you answer.`,
      });
      this.waiting.set(finding.id, { batch: { kind: 'approval', resolve } });
      this.state.emit('change');
    });
  }

  /**
   * Answer an open question by its finding id. A question a member is stopped on is answered
   * through the runtime, so the member continues at once; any other open question is answered
   * with a steer to the Lead.
   */
  async answer(findingId, { text, selected, decision } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.#ownedElsewhereNote('answer it'));
    const id = String(findingId ?? '').trim();
    const reply = String(text ?? '').trim();
    const entry = this.waiting.get(id);
    if (!entry) {
      if (!this.openQuestions(200).some((q) => q.id === id)) throw new Error(`${id || 'that id'} is not an open question of swarm ${this.id}; swarm_status lists openQuestions`);
      const said = [decision, ...(Array.isArray(selected) ? selected : []), reply].filter(Boolean).join('; ');
      if (!said) throw new Error('give text, selected, or decision');
      const steer = await this.steer(`Answer to ${id}: ${said}`);
      return { answered: id, via: 'steer', ...steer };
    }
    if (entry.batch.kind === 'approval') {
      if (decision !== 'allow' && decision !== 'reject') throw new Error(`${id} is an approval request: pass decision allow or reject`);
      this.waiting.delete(id);
      this.workedMs();
      this.findings.append({ author: 'coordinator', type: 'result', scope: 'coordinator', message: `${id}: ${decision === 'allow' ? 'allowed once' : 'rejected'}${reply ? `. ${reply}` : ''}` });
      entry.batch.resolve({ outcome: decision === 'allow' ? 'allowed-once' : 'rejected' });
      return { answered: id, via: 'runtime', outcome: decision === 'allow' ? 'allowed-once' : 'rejected' };
    }
    const options = (entry.item.question.options ?? []).map((o) => o.label);
    const wanted = (Array.isArray(selected) ? selected : []).map((s) => String(s).trim()).filter(Boolean);
    const labels = wanted.map((w) => options.find((o) => o.toLowerCase() === w.toLowerCase()));
    if (labels.includes(undefined)) throw new Error(`selected must name options of ${id}: ${options.join(' | ') || '(it has none; answer with text)'}`);
    if (!labels.length && !reply) throw new Error(options.length ? `answer ${id} with selected (one of: ${options.join(' | ')}) or with text` : `answer ${id} with text`);
    if (labels.length > 1 && !entry.item.question.multiSelect) throw new Error(`${id} takes one option`);
    entry.item.answer = { id: entry.item.question.id, selected: labels, ...(reply ? { custom: reply } : {}) };
    this.waiting.delete(id);
    this.workedMs();
    this.findings.append({ author: 'coordinator', type: 'result', scope: 'coordinator', message: `Answer to ${id}: ${[...labels, reply].filter(Boolean).join('; ')}` });
    const remaining = entry.batch.items.filter((i) => !i.answer).map((i) => i.findingId);
    if (!remaining.length) entry.batch.resolve({ answers: entry.batch.items.map((i) => i.answer) });
    return { answered: id, via: 'runtime', ...(remaining.length ? { stillWaitingOn: remaining, note: 'The member continues once these are answered too.' } : {}) };
  }

  #createWorktree() {
    return oneWorktreeAtATime(() => this.#addWorktree());
  }

  async #addWorktree() {
    if (!(await isGitRepo(this.spec.workspace))) throw new Error('isolate requires the workspace to be a git repository');
    const root = await git(this.spec.workspace, ['rev-parse', '--show-toplevel']);
    const prefix = await git(this.spec.workspace, ['rev-parse', '--show-prefix']);
    const worktree = path.join(dataDir(), 'worktrees', this.id);
    this.branch = `swarm/${this.id}`;
    await git(root, ['worktree', 'add', '-b', this.branch, worktree, 'HEAD']);
    // A worktree starts from HEAD. Bring the checkout's uncommitted work along and commit it on the
    // swarm branch, so the team builds on it and the team's own changes are everything after it.
    this.carried = await carryUncommitted(root, worktree);
    if (this.carried) {
      await git(worktree, ['add', '-A']);
      if (await git(worktree, ['status', '--porcelain'])) {
        await git(worktree, [...SNAPSHOT_GIT, 'commit', '--no-verify', '-q', '-m', 'DotSwarm: uncommitted work in the checkout when the swarm started']);
      }
    }
    this.spec.scopePrefix = prefix;
    this.spec.sourceRepo = root;
    this.spec.worktree = worktree;
    this.spec.baseCommit = await git(worktree, ['rev-parse', 'HEAD']);
    // A workspace below the repository root stays below it in the worktree.
    this.workspace = prefix ? path.join(worktree, prefix) : worktree;
  }

  /** The checkout an isolated swarm was cut from, and the root of its worktree. */
  async #worktreePaths() {
    const worktree = this.spec.worktree ?? await git(this.workspace, ['rev-parse', '--show-toplevel']);
    const sourceRepo = this.spec.sourceRepo
      ?? path.dirname(await git(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    return { worktree, sourceRepo };
  }

  /** Delete an isolated swarm's worktree and branch. Whatever was not applied to the checkout is lost. */
  async #removeWorktree() {
    if (!this.branch) return { worktree: 'this swarm has no worktree' };
    if (!fs.existsSync(this.workspace)) return { worktree: 'already removed' };
    try {
      const { worktree, sourceRepo } = await this.#worktreePaths();
      await git(sourceRepo, ['worktree', 'remove', '--force', worktree]);
      await git(sourceRepo, ['branch', '-D', this.branch]).catch(() => {});
      return { worktree: 'removed', branch: `${this.branch} deleted` };
    } catch (error) {
      return { worktree: `not removed: ${error.message.slice(0, 300)}` };
    }
  }

  /**
   * Load the skills the coordinator assigned into <swarm dir>/skills through DotBot, verified
   * before anything is written, and record each id and content hash in the ledger. On resume a
   * skill is fetched again by content hash; if that fails, the previous swarm's verified copy is
   * reused when it is still on disk. Anything else that fails is noted and the work proceeds
   * without that skill.
   */
  async #loadSkills() {
    const requests = this.spec.skillRequests ?? [];
    if (!requests.length) return;
    const dir = path.join(this.dir, 'skills');
    let outcome;
    if (this.dotbot) {
      try {
        outcome = await this.dotbot.loadSkills(requests, { dir, idempotencyPrefix: `dotswarm:${this.id}` });
      } catch (error) {
        outcome = { loaded: [], failed: requests.map((r) => ({ id: r.id, unit: r.unit ?? null, reason: error.message })) };
      }
    } else {
      outcome = { loaded: [], failed: requests.map((r) => ({ id: r.id, unit: r.unit ?? null, reason: 'DotBot is not configured' })) };
    }
    const failed = [];
    for (const miss of outcome.failed) {
      // The same skill may serve several work units; match the unit too so each keeps its own.
      const request = requests.find((r) => r.id === miss.id && (r.unit ?? null) === (miss.unit ?? null))
        ?? requests.find((r) => r.id === miss.id);
      const previous = request?.previous;
      if (previous?.path && fs.existsSync(path.join(previous.path, 'SKILL.md'))) {
        outcome.loaded.push({
          id: miss.id, version: previous.version ?? null, contentHash: request.contentHash, keyId: previous.keyId ?? null,
          path: previous.path, unit: request.unit ?? null, idempotencyKey: request.idempotencyKey, reused: true,
        });
      } else {
        failed.push(miss);
      }
    }
    this.skills = { loaded: outcome.loaded, failed };
    this.spec.skills = outcome.loaded;
    for (const s of outcome.loaded) {
      this.findings.append({
        author: 'dotbot', type: 'decision', scope: 'skills',
        message: `Skill ${s.id}${s.version ? ` v${s.version}` : ''} (content hash ${s.contentHash}) ${s.reused ? 're-used from the previous swarm' : 'loaded and verified'} at ${toPosix(s.path)}${s.unit ? ` for work unit: ${s.unit}` : ''}. Whoever works on that unit reads its SKILL.md first.`,
      });
    }
    for (const f of failed) {
      this.findings.append({
        author: 'dotbot', type: 'discovery', scope: 'skills',
        message: `Skill ${f.id} was not loaded (${f.reason}); ${f.unit ? `work unit "${f.unit}" proceeds` : 'the work proceeds'} without it.`,
      });
    }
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

  #ownedElsewhereNote(action) {
    return `swarm ${this.id} is running in another DotSwarm server process (pid ${this.owner?.pid}); ${action} from the session that started it`;
  }

  async steer(instruction, { author = 'coordinator' } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.#ownedElsewhereNote('steer it'));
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

  /** Open items the Lead raised for the coordinator: unanswered questions, and anything else scoped to coordinator. Owner questions are separate. */
  openQuestions(limit = 10) {
    const all = this.findings.readAll();
    // A question is closed once a later result, decision, or steer names its id. One a member is
    // stopped on is closed only by its answer, which takes it out of `waiting`.
    const answered = new Set();
    for (const f of all) {
      if (f.type !== 'result' && f.type !== 'decision' && f.type !== 'steer') continue;
      for (const n of referencedIds(f.message)) if (n < Findings.idNumber(f.id)) answered.add(n);
    }
    return all
      .filter((f) => !isOwnerScope(f.scope) && (f.type === 'question' || (f.scope === 'coordinator' && f.type !== 'steer' && f.type !== 'result')))
      .filter((f) => this.waiting.has(f.id) || !answered.has(Findings.idNumber(f.id)))
      // The newest, and every one a member is stopped on however old it is.
      .filter((f, i, open) => this.waiting.has(f.id) || i >= open.length - limit)
      .map((f) => ({ id: f.id, author: f.author, message: f.message.slice(0, 500), ...(this.waiting.has(f.id) ? { blocking: true } : {}) }));
  }

  /**
   * Questions for the owner recorded at this run's approval gate, complete and in order,
   * so the coordinator can show them as one numbered list without paging them out of the Lead.
   * A resumed swarm inherits the previous stage's ledger, so only this run's questions count.
   */
  ownerQuestions() {
    const since = this.startedAt ? Date.parse(this.startedAt) : 0;
    return this.findings.readAll()
      .filter((f) => f.type === 'question' && isOwnerScope(f.scope) && Date.parse(f.time) >= since)
      .map((f, i) => ({ n: i + 1, id: f.id, text: f.message.slice(0, OWNER_QUESTION_CAP) }));
  }

  cost() {
    const tokens = this.state.tokens();
    const prices = tokenPrices();
    const prompt = tokens.input + tokens.cacheRead;
    return {
      swarmTokens: tokens,
      ...(prompt > 0 ? { cacheHitPct: Number(((100 * tokens.cacheRead) / prompt).toFixed(1)) } : {}),
      ...(this.spec.tokenBudget ? { budget: { tokens: this.spec.tokenBudget, usedPct: Number(((100 * this.tokensUsed()) / this.spec.tokenBudget).toFixed(1)) } } : {}),
      byMember: this.state.tokensByMember(),
      ...(prices ? { estimatedUsd: Number(((tokens.input * prices.input + tokens.cacheRead * (prices.cacheRead ?? 0) + tokens.output * prices.output) / 1_000_000).toFixed(4)) } : {}),
      note: `DeepSeek tokens only; input excludes prompt tokens served from the provider cache, which cacheRead counts.${prices && prices.cacheRead === undefined && tokens.cacheRead > 0 ? ' estimatedUsd leaves cached reads out; set DOTSWARM_PRICE_CACHE_READ_PER_M to price them.' : ''} The coordinator spends separately; keep the coordinator to planning, steering, and review.`,
    };
  }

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

  #attentionSnapshot(sinceFinding) {
    const openQuestions = this.openQuestions(50);
    return {
      phase: this.phase,
      error: this.problem,
      newFindings: sinceFinding ? this.findings.list({ since: sinceFinding, limit: 500 }).filter((f) => f.type !== 'steer') : [],
      openQuestions,
      openQuestionIds: openQuestions.map((q) => q.id),
      toolErrorCount: this.state.errorTotal(BENIGN_TOOL_ERRORS),
    };
  }

  /**
   * Block until the coordinator needs to act (see attentionReason) or timeoutMs passes.
   * Findings come from a separate process, so this re-checks on a timer as well as on runtime changes.
   */
  waitForAttention(timeoutMs, { sinceFinding } = {}) {
    const since = sinceFinding ?? this.findings.lastId() ?? 'F-000';
    const start = this.#attentionSnapshot(since);
    // Open questions the caller has already seen do not wake it: those up to its marker, or without
    // one those that stop nobody. A member may have been stopped since before this wait began.
    const seen = (q) => (sinceFinding ? Findings.idNumber(q.id) <= Findings.idNumber(sinceFinding) : !q.blocking);
    const known = { knownQuestionIds: start.openQuestions.filter(seen).map((q) => q.id), knownToolErrorCount: start.toolErrorCount };
    const check = () => attentionReason({ ...this.#attentionSnapshot(since), ...known });
    const initial = check();
    if (initial || timeoutMs <= 0) return Promise.resolve(initial ?? 'timeout');
    return new Promise((resolve) => {
      const done = (reason) => {
        clearTimeout(timer); clearInterval(poll); this.state.off('change', onChange); resolve(reason);
      };
      const onChange = () => { const r = check(); if (r) done(r); };
      const poll = setInterval(onChange, ATTENTION_POLL_MS);
      const timer = setTimeout(() => done('timeout'), timeoutMs);
      this.state.on('change', onChange);
    });
  }

  /** Every token the team has put through the provider: prompt, cached prompt, and output, all members. */
  tokensUsed() {
    const tokens = this.state.tokens();
    return tokens.input + tokens.output + tokens.cacheRead;
  }

  /** Milliseconds the team has spent working, leaving out idle time and time stopped on a question. */
  workedMs(now = Date.now()) {
    const working = (this.phase === 'running' || this.phase === 'starting') && this.waiting.size === 0;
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

  async stop({ removeWorktree = false } = {}) {
    if (this.phase === 'owned-elsewhere') throw new Error(this.#ownedElsewhereNote('stop it'));
    const removed = async () => (removeWorktree ? this.#removeWorktree() : {});
    if (this.phase === 'detached') {
      this.phase = 'stopped';
      // Not through persist(), which would sign this process as the owner.
      const file = path.join(this.dir, 'state.json');
      const saved = readJson(file, {});
      try { writeJsonAtomic(file, { ...saved, phase: 'stopped', endedAt: saved.endedAt ?? new Date().toISOString() }); } catch { /* best effort */ }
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

  status({ sinceFinding } = {}) {
    const s = this.state;
    const findings = this.findings.readAll();
    const lead = s.lastLeadText();
    const sinceRows = sinceFinding ? this.findings.list({ since: sinceFinding, limit: 500 }).filter((f) => f.type !== 'steer') : null;
    const newFindings = sinceRows ? sinceRows.slice(-20) : findings.slice(-5);
    return {
      swarmId: this.id,
      phase: this.phase,
      ...(this.phase === 'owned-elsewhere' ? { ownedElsewhere: `${this.#ownedElsewhereNote('steer, stop, or resume it only')}. Status is replayed from its log.` } : {}),
      ...(this.phase === 'detached' ? { detached: 'The server that ran this swarm is gone. Status is replayed from its log; use swarm_resume to continue the work.' } : {}),
      ...(this.spec.resume ? { resumedFrom: this.spec.resume.fromSwarmId } : {}),
      mode: this.spec.mode ?? 'build',
      ...(this.spec.design ? { design: true, screens: toPosix(this.screensDir) } : {}),
      ...(this.problem ? { error: this.problem.slice(0, 1500) } : {}),
      ...(this.limitHit ? { stoppedBy: this.limitHit.detail } : {}),
      ...(this.spec.parallel ? { job: `${this.spec.parallel.queueId}/${this.spec.parallel.jobId}` } : {}),
      elapsedSeconds: this.elapsedSeconds(),
      workspace: this.workspace,
      ...(this.branch ? { branch: this.branch } : {}),
      roster: s.roster(),
      ...(s.members.size > this.spec.maxAgents ? { teammatesOverBudget: { budget: this.spec.maxAgents, spawned: s.members.size } } : {}),
      tasks: { counts: s.taskCounts(), board: s.taskBoard() },
      messages: s.mail.queued,
      steers: this.steerDelivery(),
      permissionMode: this.spec.permissionMode,
      findings: {
        count: findings.length,
        latestId: findings.at(-1)?.id ?? null,
        [sinceFinding ? 'new' : 'latest']: newFindings.map((f) => `${f.id} [${f.type}] ${f.scope}: ${f.message.slice(0, 200)}`),
        ...(sinceRows ? { newByType: countBy(sinceRows, (f) => f.type), ...(sinceRows.length > 20 ? { omitted: sinceRows.length - 20 } : {}) } : {}),
      },
      openQuestions: this.openQuestions(),
      toolErrors: s.errors.filter((e) => !BENIGN_TOOL_ERRORS.has(e.code)).slice(-3),
      cost: this.cost(),
      lastLeadMessage: lead.slice(-800),
      lastEventAt: s.lastEventAt,
      reportReady: this.reportReady,
    };
  }

  inspect(scope, limit = 10) {
    const s = this.state;
    const cap = Math.max(1, Math.min(limit, 50));
    if (scope === 'tasks') {
      return [...s.tasks.values()].filter((t) => t.status !== 'deleted').map((t) => ({
        ...t, owner: t.ownerId ? (t.ownerName ?? s.nameFor(t.ownerId)) : null,
      }));
    }
    if (scope === 'findings') return this.findings.list({ limit: cap });
    if (scope === 'roster') return s.roster();
    if (scope === 'mail') return s.mail.recent.slice(-cap);
    if (scope === 'errors') return s.errors.slice(-cap);
    if (scope === 'lead') return this.#sessionView(this.rootSessionId, cap);
    if (scope.startsWith('member:')) {
      const name = scope.slice('member:'.length);
      const member = s.members.get(name);
      if (!member) throw new Error(`unknown member ${name}; known: ${[...s.members.keys()].join(', ') || 'none'}`);
      return this.#sessionView(member.sessionId, cap);
    }
    if (scope === 'events') return this.#tailEvents(cap);
    if (scope === 'prompts') return this.prompts.slice(-cap);
    throw new Error('scope must be tasks, findings, roster, mail, errors, lead, member:<name>, events, or prompts');
  }

  #sessionView(sessionId, limit) {
    const s = this.state.sessions.get(sessionId);
    if (!s) return null;
    return {
      name: s.name, status: s.status, turns: s.turns, toolCalls: s.toolCalls, recentTools: s.recentTools,
      tokens: s.tokens, messages: s.messages.slice(-limit),
    };
  }

  #tailEvents(limit) {
    try {
      const lines = fs.readFileSync(path.join(this.dir, 'events.jsonl'), 'utf8').trim().split('\n');
      return lines.slice(-limit).map((line) => {
        try {
          const r = JSON.parse(line);
          if (r.kind === 'notification' && r.method === 'session.event') {
            return { time: r.time, session: this.state.nameFor(r.params.sessionId), type: r.params.event?.type };
          }
          return { time: r.time, kind: r.kind, method: r.method, text: r.text?.slice(0, 200) };
        } catch {
          return { raw: line.slice(0, 200) };
        }
      });
    } catch {
      return [];
    }
  }

  #briefInfo() {
    try {
      const text = fs.readFileSync(this.briefPath, 'utf8');
      const words = text.split(/\s+/).filter(Boolean).length;
      const info = { path: toPosix(this.briefPath), words, budget: this.spec.briefWords, overBudget: words > this.spec.briefWords };
      // Hand the finished brief back in the same call the coordinator waited on, so reading it costs no extra turn.
      return (this.phase === 'idle' || this.finishedOnExit === true) && words <= this.spec.briefWords * BRIEF_INLINE_SLACK ? { ...info, text } : info;
    } catch {
      return { path: toPosix(this.briefPath), missing: true };
    }
  }

  /** Final screenshots a verify or design swarm saved, so the coordinator views a few by path instead of listing folders. */
  #finalScreens() {
    try {
      return fs.readdirSync(this.screensDir).filter((f) => /-final.png$/i.test(f)).sort()
        .slice(0, SCREEN_LIST_CAP).map((f) => toPosix(path.join(this.screensDir, f)));
    } catch {
      return [];
    }
  }

  /**
   * What an isolated team changed since it started, as one patch the coordinator applies to its
   * checkout. The team commits nothing, so the branch alone carries no work; staging everything
   * in the swarm's own worktree lets the diff include new files.
   */
  async #worktreeChanges() {
    const { worktree, sourceRepo } = await this.#worktreePaths();
    const base = this.spec.baseCommit ?? 'HEAD';
    await git(worktree, ['add', '-A']);
    const paths = await gitPaths(worktree, ['diff', '--cached', '--no-renames', '--name-only', '-z', base]);
    const files = classifyFiles(paths);
    const declared = this.spec.parallel?.writeScopes;
    const ignoreCase = declared?.length && await git(worktree, ['config', '--bool', '--default', 'false', 'core.ignorecase']) === 'true';
    const violations = outsideScope(paths, declared, this.spec.scopePrefix, ignoreCase);
    const gitInfo = { changedFiles: files.count, diffStat: (await git(worktree, ['diff', '--cached', '--stat', base])).slice(-1500) };
    const prefix = this.spec.scopePrefix ?? '';
    if (this.spec.parallel?.hybrid && paths.some((p) => sensitivePath(p.startsWith(prefix) ? p.slice(prefix.length) : p))) gitInfo.independentReview = true;
    if (violations.length) gitInfo.outsideScope = violations.slice(0, 20);
    if (files.count) {
      const patch = path.join(this.dir, 'changes.patch');
      await git(worktree, ['diff', '--cached', '--binary', `--output=${patch}`, base]);
      gitInfo.patch = toPosix(patch);
      gitInfo.repo = toPosix(sourceRepo);
      gitInfo.apply = `git -C "${toPosix(sourceRepo)}" apply --whitespace=nowarn "${toPosix(patch)}"`;
    }
    return { files, gitInfo };
  }

  async result() {
    if (this.phase === 'owned-elsewhere') throw new Error(this.#ownedElsewhereNote('collect its result'));
    const lead = this.state.lastLeadText();
    const report = parseReport(lead);
    const turns = this.prompts.length;
    const findings = this.findings.readAll();
    const ledger = ledgerDigest(findings);
    const openQuestions = this.openQuestions().map((q) => `${q.id} (${q.author}): ${q.message}`);
    const ownerQuestions = this.ownerQuestions();
    let files = null;
    let gitInfo;
    // A read-only hybrid job runs in the original checkout. Its existing edits
    // belong to the user or another job and cannot be attributed to this worker.
    if (!this.spec.parallel?.hybrid?.readOnly && fs.existsSync(this.workspace) && await isGitRepo(this.workspace)) {
      try {
        if (this.branch) ({ files, gitInfo } = await this.#worktreeChanges());
        else {
          files = changedFiles(await git(this.workspace, ['status', '--porcelain', '--untracked-files=all']));
          gitInfo = { changedFiles: files.count, diffStat: (await git(this.workspace, ['diff', '--stat'])).slice(-1500) };
        }
      } catch (error) {
        gitInfo = { error: error.message };
      }
    }
    if (this.branch && !gitInfo) gitInfo = { error: 'The isolated workspace is missing or unreadable' };
    const screens = this.spec.design ? toPosix(this.screensDir) : null;
    const complete = !!report && this.reportReady && this.prompts.length === turns && this.state.lastLeadText() === lead;
    if (complete && briefInReport(this.spec)) {
      // A sandboxed team returns the text. Only this process writes the local artifact.
      fs.writeFileSync(this.briefPath, report.changes + '\n');
      report.changes = 'Brief saved to ' + toPosix(this.briefPath);
    }
    const handoffPath = path.join(this.dir, 'handoff.md');
    try {
      fs.writeFileSync(handoffPath, renderHandoff({
        swarmId: this.id, spec: { ...this.spec, workspace: this.workspace, branch: this.branch }, phase: this.phase, report, ledger, openQuestions, ownerQuestions,
        steers: findings.filter((f) => f.type === 'steer').map((f) => `${f.id}: ${f.message.slice(0, 600)}`), files, screens,
        brief: this.spec.mode === 'brief' ? toPosix(this.briefPath) : undefined,
      }));
    } catch { /* best effort; the result below still carries everything */ }
    const result = {
      swarmId: this.id,
      phase: this.phase,
      ...(this.problem ? { error: this.problem.slice(0, 1500) } : {}),
      ...(this.limitHit ? { stoppedBy: this.limitHit.detail } : {}),
      complete,
      workspace: this.workspace,
      ...(this.branch ? { branch: this.branch } : {}),
      report: report ?? { raw: lead.slice(-6000) },
      ledger: { open: ledger.open, addressedCount: ledger.addressed.length },
      openQuestions,
      ...(ownerQuestions.length ? { ownerQuestions } : {}),
      ...(files ? { readFirst: files.readFirst } : {}),
      ...(screens ? { screens, screenshots: this.#finalScreens() } : {}),
      handoff: toPosix(handoffPath),
      ...(this.spec.mode === 'brief' ? { brief: this.#briefInfo() } : {}),
      tasks: this.state.taskCounts(),
      ...(this.spec.skills?.length ? { skills: this.spec.skills.map((s) => `${s.id}@${s.contentHash.slice(0, 12)} ${toPosix(s.path)}`) } : {}),
      cost: this.cost(),
      elapsedSeconds: this.elapsedSeconds(),
      ...(gitInfo ? { git: gitInfo } : {}),
    };
    if (result.complete) result.review = recordResult(this, result);
    return result;
  }
}

/** The limits a caller asked for as spec fields. Without a value the user's default from the environment applies; 0 means none. */
function limitsOf(tokenBudget, maxMinutes) {
  const tokens = limitOf(tokenBudget, 'DOTSWARM_TOKEN_BUDGET');
  const minutes = limitOf(maxMinutes, 'DOTSWARM_MAX_MINUTES');
  return { ...(tokens ? { tokenBudget: tokens } : {}), ...(minutes ? { maxMinutes: minutes } : {}) };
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

export class SwarmManager {
  constructor({ launch, dotbot, prepare } = {}) {
    this.swarms = new Map();
    this.launch = launch;
    /** Awaited before any runtime starts, a queue's jobs included: the server sets the computer up here. */
    this.prepare = prepare;
    /** Optional DotBot connection; the server sets it once connectDotbot resolves. */
    this.dotbot = dotbot ?? null;
  }

  /** Ids of every swarm on disk, oldest first (an id starts with its start time). */
  #idsOnDisk() {
    try { return fs.readdirSync(swarmsDir()).filter((d) => SWARM_ID.test(d)).sort(); } catch { return []; }
  }

  /**
   * Load one swarm an earlier server process left on disk. Nothing is loaded at startup: the
   * host waits on this server's first reply, and replaying every old log would hold it up.
   */
  #load(id) {
    if (this.swarms.has(id) || !SWARM_ID.test(String(id))) return;
    try { this.swarms.set(id, Swarm.fromDisk(id)); } catch { /* unknown or incomplete directory */ }
  }

  /**
   * Whether a runtime may start now: not while DotSwarm is halted, and only while this machine has
   * a free slot. Takes the slot; the swarm gives it back when its runtime ends.
   */
  #admit(swarmId) {
    const halt = readHalt();
    if (halt) {
      throw Object.assign(new Error(`DotSwarm is halted${halt.reason ? ` (${halt.reason})` : ''} since ${halt.since}. Nothing starts until swarm_halt is called with on false.`), { code: 'HALTED' });
    }
    const slot = acquireSlot(swarmId);
    if (slot.ok) return;
    const idle = [...this.swarms.values()].filter((s) => s.alive && s.phase === 'idle').map((s) => s.id);
    throw Object.assign(new Error(
      `${slot.live.length} swarm runtimes are already open on this machine and the limit is ${slot.limit}. ${idle.length ? `Finished and still open here: ${idle.join(', ')}; call swarm_stop on the ones you are done with.` : 'Wait for one to finish, or stop one.'} To run many jobs, queue them with swarm_queue_add, which waits for a free slot. The user can raise the limit with DOTSWARM_MAX_SWARMS.`,
    ), { code: 'SLOTS_FULL' });
  }

  /** Halt DotSwarm on this machine: stop every swarm this process runs and let nothing start until it is lifted. */
  async haltAll(reason) {
    const halt = setHalt(reason);
    const running = [...this.swarms.values()].filter((s) => s.alive || s.phase === 'starting');
    await Promise.all(running.map((s) => s.halt(halt.reason)));
    return { halt, stopped: running.map((s) => s.id) };
  }

  normalizeSpec(input) {
    const objective = String(input.objective ?? '').trim();
    if (!objective) throw new Error('objective is required');
    const workspace = requireWorkspace(input.workspace);
    const maxAgents = Math.max(1, Math.min(Number(input.max_agents ?? DEFAULTS.maxAgents) || DEFAULTS.maxAgents, DEFAULTS.maxAgentsCap));
    const mode = oneOf(input.mode, 'mode', DEFAULTS.modes, 'build');
    // Build and refactor swarms get their own worktree in a git repo. Brief swarms only read, and
    // verify swarms check and repair the coordinator's own checkout, so both work in place.
    const inPlace = mode === 'brief' || mode === 'verify';
    const isolate = input.isolate === undefined ? (!inPlace && isGitRepoSync(workspace)) : Boolean(input.isolate);
    const design = Boolean(input.design);
    const model = input.model ? String(input.model) : DEFAULTS.model;
    // Skills only mean something when DotBot is connected; otherwise the argument is ignored.
    const skillRequests = this.dotbot ? parseSkillRequests(input.skills) : [];
    return {
      ...(skillRequests.length ? { skillRequests } : {}),
      swarmId: newId(),
      design,
      mode,
      objective,
      plan: input.plan ? String(input.plan) : undefined,
      acceptanceCriteria: Array.isArray(input.acceptance_criteria) ? input.acceptance_criteria.map(String) : undefined,
      context: input.context ? String(input.context) : undefined,
      roles: Array.isArray(input.roles) ? input.roles.map(String) : undefined,
      maxAgents,
      workspace,
      projectWorkspace: workspace,
      isolate,
      ...(mode === 'brief' ? { briefWords: Math.max(1000, Math.min(Number(input.brief_words ?? DEFAULTS.briefWords) || DEFAULTS.briefWords, DEFAULTS.briefWordsCap)) } : {}),
      permissionMode: oneOf(input.permission_mode, 'permission_mode', DEFAULTS.permissionModes, DEFAULTS.permissionMode),
      provider: input.provider ? String(input.provider) : DEFAULTS.provider,
      model,
      reasoningEffort: input.reasoning_effort ? String(input.reasoning_effort) : undefined,
      maxTokens: input.max_tokens ? Number(input.max_tokens) : undefined,
      // Limits the runtime's owner enforces; absent means none.
      ...limitsOf(input.token_budget, input.max_minutes),
    };
  }

  /**
   * @param {object} input the swarm_start arguments
   * @param {object} [options]
   * @param {{queueId: string, jobId: string, writeScopes?: string[]}} [options.parallel] set by a
   *   queue: this swarm is one of several working on the same repository at once
   * @param {(swarm: Swarm) => void} [options.onCreated] called as soon as the swarm exists, before
   *   its runtime starts, so the caller knows its id even if the start then fails or is interrupted
   */
  async start(input, { parallel, onCreated } = {}) {
    const spec = { ...this.normalizeSpec(input), ...(parallel ? { parallel } : {}) };
    if (this.prepare) await this.prepare();
    this.#admit(spec.swarmId);
    const swarm = new Swarm(spec, { launch: this.launch, dotbot: this.dotbot });
    this.swarms.set(swarm.id, swarm);
    onCreated?.(swarm);
    try {
      await swarm.start();
    } catch (error) {
      throw Object.assign(error, { swarmId: swarm.id });
    }
    return swarm;
  }

  /**
   * Continue an interrupted or finished swarm in a fresh runtime, on the same workspace or
   * worktree. When the mode and the design flag are unchanged the old Lead session is reopened,
   * so the Lead keeps its history, its board, and its teammates. Otherwise, or when the runtime
   * cannot reopen it, a new Lead starts from the old board, the full ledger, and the old Lead's
   * last message.
   */
  async resume(id, { instruction, maxAgents, mode, design, tokenBudget, maxMinutes, onCreated } = {}) {
    const previous = this.get(id);
    if (previous.alive && previous.phase !== 'idle') throw new Error(`swarm ${id} is still running; steer it instead of resuming`);
    if (this.prepare) await this.prepare();
    // A finished swarm in this same server still holds its idle runtime; end it so one team owns the workspace.
    if (previous.alive) await previous.stop();
    if (!fs.existsSync(previous.workspace)) throw new Error(`the workspace of swarm ${id} no longer exists (${previous.workspace}); start a new swarm instead`);
    if (previous.phase === 'owned-elsewhere') {
      throw new Error(`swarm ${id} is still running in another DotSwarm server process (pid ${previous.owner?.pid}); steer it from there instead of resuming`);
    }
    const nextDesign = design === undefined ? Boolean(previous.spec.design) : Boolean(design);
    // Skills the previous swarm loaded are fetched again by content hash, with the same
    // idempotency key so the same version is not charged twice.
    const { skills: previousSkills, skillRequests: _unused, ...previousSpec } = previous.spec;
    const skillRequests = (previousSkills ?? []).map((s) => ({
      id: s.id, contentHash: s.contentHash, ...(s.unit ? { unit: s.unit } : {}), idempotencyKey: s.idempotencyKey,
      previous: { path: s.path, version: s.version, keyId: s.keyId },
    }));
    const nextMode = DEFAULTS.modes.includes(mode) ? mode : (previous.spec.mode ?? 'build');
    // The old Lead was briefed for one mode; a different job needs a Lead briefed for it.
    const seedReason = nextMode !== (previous.spec.mode ?? 'build') ? 'the mode changed, so a new Lead was briefed for it'
      : nextDesign !== Boolean(previous.spec.design) ? 'the design flag changed, so a new Lead was briefed for it'
        : !previous.prompts.length ? 'the previous swarm never started its Lead'
          : null;
    // Limits count from zero for the continuation; a new value replaces the old, and 0 lifts it.
    const { tokenBudget: _oldBudget, maxMinutes: _oldMinutes, briefPath: _oldBrief, screensDir: _oldScreens, ...carried } = previousSpec;
    const limits = {
      ...(tokenBudget === undefined ? (_oldBudget ? { tokenBudget: _oldBudget } : {}) : limitsOf(tokenBudget, 0)),
      ...(maxMinutes === undefined ? (_oldMinutes ? { maxMinutes: _oldMinutes } : {}) : limitsOf(0, maxMinutes)),
    };
    const relative = previousSpec.worktree ? toPosix(path.relative(previousSpec.worktree, previous.workspace)) : '';
    const spec = {
      ...carried,
      scopePrefix: previousSpec.scopePrefix ?? (relative ? relative + '/' : ''),
      projectWorkspace: previousSpec.projectWorkspace ?? (previousSpec.sourceRepo ? path.join(previousSpec.sourceRepo, relative) : previous.workspace),
      ...limits,
      ...(skillRequests.length ? { skillRequests } : {}),
      swarmId: newId(),
      // The previous worktree (or plain workspace) already holds the work; never create another.
      workspace: previous.workspace,
      isolate: false,
      // A reopened Lead still has these paths in its history.
      ...(previous.spec.mode === 'brief' ? { briefPath: previous.briefPath } : {}),
      ...(previous.spec.design ? { screensDir: previous.screensDir } : {}),
      ...(nextMode === 'brief' ? { briefWords: previousSpec.briefWords ?? DEFAULTS.briefWords } : {}),
      maxAgents: maxAgents ? Math.max(1, Math.min(Number(maxAgents), DEFAULTS.maxAgentsCap)) : previous.spec.maxAgents,
      mode: nextMode,
      design: nextDesign,
      // The model a release before 1.9.0 used for text-only swarms is an alias of the current one.
      model: previous.spec.model === 'deepseek-v4-flash' ? DEFAULTS.model : previous.spec.model,
      resume: {
        ...previous.resumePacket(instruction), findingsFile: previous.findings.file,
        ...(seedReason ? { seedReason } : { sessionId: previous.rootSessionId }),
      },
    };
    this.#admit(spec.swarmId);
    const swarm = new Swarm(spec, { launch: this.launch, dotbot: this.dotbot, previous });
    swarm.branch = previous.branch;
    this.swarms.set(swarm.id, swarm);
    onCreated?.(swarm);
    try {
      await swarm.start();
    } catch (error) {
      throw Object.assign(error, { swarmId: swarm.id });
    }
    return swarm;
  }

  /**
   * Re-read a swarm another process may still be writing: its owner can have finished or died
   * since we loaded it, and its log has grown.
   */
  #refresh(id) {
    const swarm = this.swarms.get(id);
    if (!swarm?.detached || (swarm.phase !== 'detached' && swarm.phase !== 'owned-elsewhere')) return;
    try { this.swarms.set(id, Swarm.fromDisk(id)); } catch { /* keep what we had */ }
  }

  get(id) {
    this.#load(id);
    this.#refresh(id);
    const swarm = this.swarms.get(id);
    if (!swarm) {
      const recent = [...new Set([...this.#idsOnDisk(), ...this.swarms.keys()])].sort().slice(-5);
      throw new Error(`unknown swarm ${id}; most recent: ${recent.join(', ') || 'none'}`);
    }
    return swarm;
  }

  /**
   * The most recent swarms, oldest first. Swarms this process runs are described from memory;
   * every other one from its saved state, without replaying its log.
   */
  list({ limit = 25 } = {}) {
    const ids = [...new Set([...this.#idsOnDisk(), ...this.swarms.keys()])].sort();
    const rows = [];
    for (const id of ids.slice(-Math.max(1, limit))) {
      const s = this.swarms.get(id);
      if (s && !s.detached) {
        rows.push({
          swarmId: s.id, phase: s.phase, workspace: s.workspace, ...(s.branch ? { branch: s.branch } : {}),
          elapsedSeconds: s.elapsedSeconds(), objective: s.spec.objective.slice(0, 120),
          ...(s.spec.resume ? { resumedFrom: s.spec.resume.fromSwarmId } : {}),
        });
      } else {
        const row = Swarm.summaryFromDisk(id);
        if (row) rows.push(row);
      }
    }
    return rows;
  }

  async shutdownAll() {
    // Swarms this server only read from disk are not its to stop.
    await Promise.all([...this.swarms.values()].filter((s) => !s.detached).map((s) => s.stop().catch(() => {})));
  }
}
