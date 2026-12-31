// Fold runtime notifications into a compact model of what the swarm believes and
// has done. Nothing here talks to a process; it is pure state for status and inspect.
import { EventEmitter } from 'node:events';

const KEEP_MESSAGES = 20;
const KEEP_TOOL_NAMES = 12;
const KEEP_ERRORS = 10;
const KEEP_MAIL = 30;
const TEXT_CAP = 4000;
// The Lead's latest message is its report, and a report counts only with all five sections, the
// last of which is its Handoff: kept whole. The longest of 208 real reports was 65,000 characters,
// and a sandboxed brief swarm returns its whole brief inside the report: up to 30,000 words, which
// run near 9 characters each when most of them are citations.
const LEAD_TEXT_CAP = 1_000_000;

const SIGNIFICANT = new Set([
  'team/member', 'team/task', 'team/message/queued', 'team/message/delivered',
  'subagent/catalog', 'assistant/message', 'turn/end',
]);

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

/** One line naming a failed Lead turn and the provider's own message, code, and status. */
function describeTurnError(turn, error) {
  const detail = [error?.code, error?.status, error?.requestId && `request ${error.requestId}`].filter((v) => v !== undefined && v !== null && v !== '').join(', ');
  return `Lead turn ${turn ?? '?'} ended in an error: ${error?.message ?? 'no message'}${detail ? ` (${detail})` : ''}`;
}

/** 'quota' when a provider error means the account is out of balance, 'rate-limit' when it is being throttled, else null. */
export function troubleKind(error) {
  if (!error) return null;
  if (error.code === 'QUOTA' || error.status === 402) return 'quota';
  if (error.code === 'RATE_LIMIT' || error.status === 429) return 'rate-limit';
  return null;
}

/**
 * Whether a runtime notification shows the provider pushing back, for any member: a retry the
 * harness scheduled after a rate limit, or a turn that ended on one or on an empty balance.
 * @returns {'rate-limit' | 'quota' | null}
 */
export function providerTrouble(notification) {
  if (notification?.method !== 'session.event') return null;
  const event = notification.params?.event;
  if (event?.type === 'llm/retry') return troubleKind(event.data?.failure);
  if (event?.type === 'turn/end' && event.data?.reason?.kind === 'error') return troubleKind(event.data.reason.error);
  return null;
}

export class SwarmState extends EventEmitter {
  constructor(rootSessionId) {
    super();
    this.rootSessionId = rootSessionId;
    this.rootStatus = 'unknown';
    this.sessions = new Map();
    this.members = new Map(); // name -> member snapshot + sessionId
    this.tasks = new Map(); // task id -> snapshot
    this.mail = { queued: 0, delivered: 0, recent: [] };
    this.receipts = new Set();
    this.userMessageIds = new Set(); // prompts actually claimed by a Lead turn
    this.subagentsFinished = [];
    this.errors = [];
    // Every tool error by code. `errors` keeps only the latest few, so bursts are counted here.
    this.errorCounts = new Map();
    this.eventCount = 0;
    this.lastEventAt = null;
    this.lastRootTurnEnd = null;
    // The error that ended the Lead's latest turn, until the Lead starts another turn.
    this.leadTurnError = null;
    // The Lead's latest message in full; `messages` keeps only the start of each.
    this.leadText = '';
    // 'quota' or 'rate-limit' when that error was the provider pushing back, which says nothing about the work.
    this.leadTurnTrouble = null;
    this.#session(rootSessionId).name = 'lead';
    this.#session(rootSessionId).role = 'lead';
  }

  #session(id) {
    let s = this.sessions.get(id);
    if (!s) {
      s = {
        id, name: null, role: 'teammate', status: 'unknown',
        messages: [], toolCalls: 0, recentTools: [], tokens: { input: 0, output: 0, cacheRead: 0 }, turns: 0,
      };
      this.sessions.set(id, s);
    }
    return s;
  }

  nameFor(sessionId) {
    return this.sessions.get(sessionId)?.name ?? sessionId;
  }

  /** @param {{method: string, params: any}} notification */
  apply(notification) {
    const { method, params } = notification;
    let significant = false;
    if (method === 'session.status') {
      const s = this.#session(params.sessionId);
      s.status = params.status;
      if (params.sessionId === this.rootSessionId) {
        this.rootStatus = params.status;
        if (params.status === 'running') { this.leadTurnError = null; this.leadTurnTrouble = null; }
      }
      significant = true;
    } else if (method === 'subagent.started') {
      this.#session(params.childSessionId);
    } else if (method === 'subagent.finished') {
      const member = this.#memberOf(params.childSessionId);
      if (member) member.phase = params.status === 'ok' ? 'finished' : 'failed';
      this.subagentsFinished.push({
        session: params.childSessionId,
        name: this.nameFor(params.childSessionId),
        status: params.status,
        stopReason: params.stopReason,
        text: textOf(params.lastAssistantMessage).slice(0, TEXT_CAP),
      });
      significant = true;
    } else if (method === 'session.event') {
      significant = this.#applyEvent(params.sessionId, params.event);
    }
    this.eventCount += 1;
    this.lastEventAt = new Date().toISOString();
    if (significant) this.emit('change');
  }

  #memberOf(sessionId) {
    for (const m of this.members.values()) if (m.sessionId === sessionId) return m;
    return null;
  }

  /** Whether any teammate is in the middle of a turn. */
  teammateRunning() {
    for (const m of this.members.values()) if (this.sessions.get(m.sessionId)?.status === 'running') return true;
    return false;
  }

  #applyEvent(sessionId, event) {
    if (!event || typeof event.type !== 'string') return false;
    const s = this.#session(sessionId);
    const data = event.data ?? {};
    switch (event.type) {
      // A teammate is a named subagent: its parent's log records the name when it is created.
      case 'subagent/catalog': {
        if (!data.childId) return false;
        const name = data.name ?? data.childId;
        this.members.set(name, { id: data.childId, name, description: data.label ?? '', phase: data.phase ?? 'active', sessionId: data.childId });
        const member = this.#session(data.childId);
        member.name = name;
        member.role = 'teammate';
        return true;
      }
      case 'subagent/descriptor':
        if (data.agentModel) s.model = data.agentModel;
        return false;
      // Harness versions before 0.2.1 recorded the roster and the mailbox as team events.
      case 'team/member': {
        const m = data.member;
        if (!m) return false;
        this.members.set(m.name, { ...m, sessionId: m.id });
        const member = this.#session(m.id);
        member.name = m.name;
        member.role = 'teammate';
        return true;
      }
      case 'team/task': {
        if (!data.task) return false;
        this.tasks.set(data.task.id, data.task);
        return true;
      }
      case 'team/message/queued': {
        const m = data.message;
        this.mail.queued += 1;
        this.mail.recent.push({
          id: m?.id, from: m?.senderName ?? this.nameFor(m?.senderId), to: this.nameFor(m?.targetId),
          preview: textOf(m?.content).slice(0, 300),
        });
        if (this.mail.recent.length > KEEP_MAIL) this.mail.recent.shift();
        return true;
      }
      case 'team/message/delivered':
        this.mail.delivered += 1;
        return true;
      case 'agent/inbox/spliced':
        for (const inserted of data.inserted ?? []) if (inserted?.id) this.receipts.add(inserted.id);
        return false;
      case 'user/message':
        if (sessionId === this.rootSessionId && data.id) this.userMessageIds.add(data.id);
        return false;
      case 'assistant/message': {
        const text = textOf(data.message?.content);
        if (text) {
          s.messages.push({ time: event.time ?? null, turn: data.turn, text: text.slice(0, TEXT_CAP) });
          if (sessionId === this.rootSessionId) this.leadText = text.slice(0, LEAD_TEXT_CAP);
          if (s.messages.length > KEEP_MESSAGES) s.messages.shift();
        }
        if (data.usage) {
          s.tokens.input += data.usage.inputTokens ?? 0;
          s.tokens.output += data.usage.outputTokens ?? 0;
          s.tokens.cacheRead += data.usage.cacheReadTokens ?? 0;
        }
        return sessionId === this.rootSessionId && Boolean(text);
      }
      case 'tool/call':
        s.toolCalls += 1;
        s.recentTools.push(data.name);
        if (s.recentTools.length > KEEP_TOOL_NAMES) s.recentTools.shift();
        if (data.name === 'send_message') {
          // Messages between members no longer have events of their own; the call is the record.
          const args = parseArguments(data.arguments);
          this.mail.queued += 1;
          this.mail.recent.push({ id: data.callId, from: s.name ?? sessionId, to: String(args.agent ?? '?'), preview: String(args.message ?? '').slice(0, 300) });
          if (this.mail.recent.length > KEEP_MAIL) this.mail.recent.shift();
        }
        return false;
      case 'tool/result':
        if (data.error) {
          this.errors.push({ session: s.name ?? sessionId, code: data.error.code, reason: data.error.reason ?? data.error.name });
          this.errorCounts.set(data.error.code, (this.errorCounts.get(data.error.code) ?? 0) + 1);
          if (this.errors.length > KEEP_ERRORS) this.errors.shift();
          return true;
        }
        return false;
      case 'turn/start': {
        const member = this.#memberOf(sessionId);
        if (member && member.phase !== 'active') member.phase = 'active';
        return false;
      }
      case 'turn/end':
        s.turns += 1;
        if (sessionId === this.rootSessionId) {
          this.lastRootTurnEnd = data.reason?.kind ?? null;
          this.leadTurnError = data.reason?.kind === 'error' ? describeTurnError(data.turn, data.reason.error) : null;
          this.leadTurnTrouble = data.reason?.kind === 'error' ? troubleKind(data.reason.error) : null;
        }
        return true;
      default:
        return SIGNIFICANT.has(event.type);
    }
  }

  /**
   * The roster and the board as notifications a successor state can apply. A reopened session does
   * not replay its history, so the swarm that continues it starts from these.
   */
  carryOver() {
    const event = (type, data) => ({ method: 'session.event', params: { sessionId: this.rootSessionId, event: { type, data } } });
    return [
      ...[...this.members.values()].map((m) => event('subagent/catalog', {
        childId: m.sessionId, name: m.name, label: m.description, phase: m.phase === 'failed' ? 'failed' : 'finished',
      })),
      ...[...this.tasks.values()].map((task) => event('team/task', { task })),
    ];
  }

  /** How many tool errors the run has had in total, leaving out the codes in `ignore`. */
  errorTotal(ignore = new Set()) {
    let total = 0;
    for (const [code, count] of this.errorCounts) if (!ignore.has(code)) total += count;
    return total;
  }

  lastLeadText() {
    return this.leadText;
  }

  roster() {
    const rows = [{ name: 'lead', role: 'lead', status: this.rootStatus }];
    for (const [name, m] of this.members) {
      const s = this.sessions.get(m.sessionId);
      rows.push({
        name, role: 'teammate', phase: m.phase, status: s?.status ?? 'unknown',
        description: m.description, toolCalls: s?.toolCalls ?? 0, ...(m.error ? { error: m.error } : {}),
      });
    }
    return rows;
  }

  taskBoard() {
    const rows = [];
    for (const t of this.tasks.values()) {
      if (t.status === 'deleted') continue;
      rows.push({
        id: t.id, subject: t.subject, status: t.status,
        owner: t.ownerId ? (t.ownerName ?? this.nameFor(t.ownerId)) : null, blockedBy: t.blockedBy ?? [],
      });
    }
    return rows;
  }

  taskCounts() {
    const counts = { pending: 0, in_progress: 0, completed: 0 };
    for (const t of this.tasks.values()) if (t.status in counts) counts[t.status] += 1;
    return counts;
  }

  tokens() {
    let input = 0; let output = 0; let cacheRead = 0;
    for (const s of this.sessions.values()) { input += s.tokens.input; output += s.tokens.output; cacheRead += s.tokens.cacheRead; }
    return { input, output, cacheRead };
  }

  tokensByMember() {
    const out = {};
    for (const s of this.sessions.values()) {
      if (s.tokens.input === 0 && s.tokens.output === 0) continue;
      out[s.name ?? s.id] = { ...s.tokens };
    }
    return out;
  }
}
