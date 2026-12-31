// What a team asks: questions and approvals a member is stopped on, the ones that stop nobody, and
// those for the owner. All of them are ledger entries; the ones a member is stopped on also hold the
// runtime's request until they are answered.
import { referencedIds } from './digest.mjs';
import { Findings } from './findings.mjs';

const OWNER_QUESTION_CAP = 3000;
const isOwnerScope = (scope) => /^owner(\/|$)/i.test(String(scope ?? ''));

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

export class Questions {
  /** @param {Findings} findings the swarm's ledger */
  constructor(findings) {
    this.findings = findings;
    // What a member is stopped on: finding id -> entry.
    this.waiting = new Map();
  }

  /**
   * A team member called ask_user_question. Each question becomes a ledger entry the coordinator
   * sees as an open question; the member stays stopped until every one is answered.
   */
  ask(author, { requestId, questions }) {
    const items = (Array.isArray(questions) ? questions : []).map((q) => ({ question: q, answer: null }));
    if (!items.length) return { cancelled: true };
    return new Promise((resolve) => {
      const batch = { kind: 'question', requestId, items, resolve };
      for (const item of items) {
        item.findingId = this.findings.append({ author, type: 'question', scope: 'coordinator', message: questionText(item.question) }).id;
        this.waiting.set(item.findingId, { batch, item });
      }
    });
  }

  /** The member stopped waiting for an answer. */
  withdraw(requestId) {
    for (const [id, entry] of this.waiting) {
      if (entry.batch.kind !== 'question' || entry.batch.requestId !== requestId) continue;
      this.waiting.delete(id);
      this.findings.append({ author: 'runtime', type: 'result', scope: 'coordinator', message: `${id} was withdrawn: the member stopped waiting for an answer.` });
    }
  }

  /** A team member needs to step outside the sandbox. The coordinator decides, once, for this one operation. */
  askApproval(author, permissionMode, { toolName, reason }) {
    return new Promise((resolve) => {
      const finding = this.findings.append({
        author, type: 'question', scope: 'coordinator',
        message: `Approval: ${author} asks to run ${toolName} outside the ${permissionMode} sandbox.${reason ? ` Reason given: ${String(reason).slice(0, 1500)}` : ''}\nAnswer with swarm_answer and decision allow or reject; it covers this one operation. ${author} is stopped until you answer.`,
      });
      this.waiting.set(finding.id, { batch: { kind: 'approval', resolve } });
    });
  }

  /** Answer a question a member is stopped on, through the runtime, so the member continues at once. */
  answer(id, { reply, selected, decision }) {
    const entry = this.waiting.get(id);
    if (entry.batch.kind === 'approval') {
      if (decision !== 'allow' && decision !== 'reject') throw new Error(`${id} is an approval request: pass decision allow or reject`);
      this.waiting.delete(id);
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
    this.findings.append({ author: 'coordinator', type: 'result', scope: 'coordinator', message: `Answer to ${id}: ${[...labels, reply].filter(Boolean).join('; ')}` });
    const remaining = entry.batch.items.filter((i) => !i.answer).map((i) => i.findingId);
    if (!remaining.length) entry.batch.resolve({ answers: entry.batch.items.map((i) => i.answer) });
    return { answered: id, via: 'runtime', ...(remaining.length ? { stillWaitingOn: remaining, note: 'The member continues once these are answered too.' } : {}) };
  }

  /** Open items the Lead raised for the coordinator: unanswered questions, and anything else scoped to coordinator. Owner questions are separate. */
  open(limit = 10) {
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
  forOwner(startedAt) {
    const since = startedAt ? Date.parse(startedAt) : 0;
    return this.findings.readAll()
      .filter((f) => f.type === 'question' && isOwnerScope(f.scope) && Date.parse(f.time) >= since)
      .map((f, i) => ({ n: i + 1, id: f.id, text: f.message.slice(0, OWNER_QUESTION_CAP) }));
  }
}
