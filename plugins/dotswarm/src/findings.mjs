// Append-only shared findings ledger: one JSONL file per swarm.
import fs from 'node:fs';
import path from 'node:path';
import { withLock } from './lock.mjs';

// The team's ledger server and the coordinator's server both append to one ledger, so numbering a
// row needs a lock across processes. If the lock cannot be had in time the finding is written
// anyway, because losing it is worse than a duplicate id.

export const FINDING_TYPES = ['discovery', 'warning', 'failure', 'decision', 'question', 'result', 'steer'];
/** What a team member may record. A steer is the coordinator's, and the Lead obeys it as one. */
export const MEMBER_FINDING_TYPES = FINDING_TYPES.filter((type) => type !== 'steer');

/** Names only the server process signs with. Each way into the ledger also reserves the role it must not be used for. */
export const SERVER_AUTHORS = ['runtime', 'dotbot'];

export class Findings {
  constructor(file) {
    this.file = file;
  }

  readAll() {
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch { /* skip torn line */ }
    }
    return out;
  }

  /** Numeric part of an id such as F-012, or 0 when absent or malformed. */
  static idNumber(id) {
    const match = /^F-(\d+)$/.exec(String(id ?? ''));
    return match ? Number(match[1]) : 0;
  }

  lastId() {
    return this.readAll().at(-1)?.id ?? null;
  }

  list({ scope, type, since, limit = 50 } = {}) {
    let rows = this.readAll();
    if (since) {
      const floor = Findings.idNumber(since);
      rows = rows.filter((r) => Findings.idNumber(r.id) > floor);
    }
    if (scope) rows = rows.filter((r) => r.scope === scope || r.scope.startsWith(scope + '/'));
    if (type) rows = rows.filter((r) => r.type === type);
    return rows.slice(-Math.max(1, Math.min(limit, 500)));
  }

  append({ author, type, scope, message }) {
    if (!FINDING_TYPES.includes(type)) throw new Error(`type must be one of ${FINDING_TYPES.join(', ')}`);
    if (typeof scope !== 'string' || !scope.trim()) throw new Error('scope is required');
    if (typeof message !== 'string' || !message.trim()) throw new Error('message is required');
    if (message.length > 4000) throw new Error('message must be 4000 characters or fewer');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    return withLock(this.file, () => {
      // One past the highest id, not the row count: a torn line must not hand out an id twice.
      const next = this.readAll().reduce((max, r) => Math.max(max, Findings.idNumber(r.id)), 0) + 1;
      const row = {
        id: `F-${String(next).padStart(3, '0')}`,
        time: new Date().toISOString(),
        author: String(author || 'unknown').slice(0, 64),
        type,
        scope: scope.trim().slice(0, 200),
        message: message.trim(),
      };
      fs.appendFileSync(this.file, JSON.stringify(row) + '\n');
      return row;
    });
  }

  /** Compact text rendering for prompts and status. */
  static render(rows) {
    return rows
      .map((r) => `${r.id} [${r.type}] (${r.scope}) by ${r.author}: ${r.message}`)
      .join('\n');
  }
}
