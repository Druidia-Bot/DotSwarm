// Every swarm this server process knows: who may start, with which spec, how a finished or interrupted
// one is continued, and finding one by its id.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, limitOf, oneOf, requireWorkspace, toPosix } from './config.mjs';
import { acquireSlot, readHalt, setHalt } from './control.mjs';
import { parseSkillRequests } from './dotbot.mjs';
import { Swarm } from './swarm.mjs';
import { isSwarmId, summarize, swarmIds } from './swarm-record.mjs';
import { isGitRepoSync } from './worktree.mjs';

function newId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
  return `sw-${stamp}-${randomBytes(4).toString('hex')}`;
}

/** The limits a caller asked for as spec fields. Without a value the user's default from the environment applies; 0 means none. */
function limitsOf(tokenBudget, maxMinutes) {
  const tokens = limitOf(tokenBudget, 'DOTSWARM_TOKEN_BUDGET');
  const minutes = limitOf(maxMinutes, 'DOTSWARM_MAX_MINUTES');
  return { ...(tokens ? { tokenBudget: tokens } : {}), ...(minutes ? { maxMinutes: minutes } : {}) };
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

  /**
   * Load one swarm an earlier server process left on disk. Nothing is loaded at startup: the
   * host waits on this server's first reply, and replaying every old log would hold it up.
   */
  #load(id) {
    if (this.swarms.has(id) || !isSwarmId(id)) return;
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
    return this.#run(spec, { onCreated });
  }

  /** Start a swarm from its finished spec. `previous` is the swarm it continues, whose branch it keeps. */
  async #run(spec, { previous, onCreated }) {
    this.#admit(spec.swarmId);
    const swarm = new Swarm(spec, { launch: this.launch, dotbot: this.dotbot, previous });
    if (previous) swarm.branch = previous.branch;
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
    return this.#run(spec, { previous, onCreated });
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
      const recent = [...new Set([...swarmIds(), ...this.swarms.keys()])].sort().slice(-5);
      throw new Error(`unknown swarm ${id}; most recent: ${recent.join(', ') || 'none'}`);
    }
    return swarm;
  }

  /**
   * The most recent swarms, oldest first. Swarms this process runs are described from memory;
   * every other one from its saved state, without replaying its log.
   */
  list({ limit = 25 } = {}) {
    const ids = [...new Set([...swarmIds(), ...this.swarms.keys()])].sort();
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
        const row = summarize(id);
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
