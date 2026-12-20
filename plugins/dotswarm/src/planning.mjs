import fs from 'node:fs';
import path from 'node:path';
import { experience } from './outcomes.mjs';
import { DEFAULTS, LIMITS } from './config.mjs';

export const specialists = ['designer', 'writer', 'imager', 'reviewer', 'coordinator'];
const roles = new Map([
  ['architecture', 'coordinator'], ['decision', 'coordinator'], ['review', 'reviewer'],
  ['design', 'designer'], ['writing', 'writer'], ['image', 'imager'],
]);
export const kinds = [...roles.keys(), ...DEFAULTS.modes];

export function agentName(role, codex) {
  if (role === 'coordinator' || (!codex && role === 'imager')) return null;
  return (codex ? '' : 'dotswarm:') + 'dotswarm-' + role;
}

export function classify(task, mode) {
  if (task.kind !== undefined && !kinds.includes(task.kind)) throw new Error('Unknown task kind');
  if (task.specialist !== undefined && !specialists.includes(task.specialist)) throw new Error('Unknown specialist');
  if (task.kind && task.specialist && roles.get(task.kind) !== task.specialist) throw new Error('Conflicting task kind and specialist');
  const role = task.specialist ?? roles.get(task.kind);
  for (const key of ['read_only', 'high_risk']) {
    if (task[key] !== undefined && typeof task[key] !== 'boolean') throw new Error(key + ' must be a boolean');
  }
  const work = role ? undefined : task.kind ?? (task.read_only && mode !== 'brief' ? 'verify' : mode);
  if (task.read_only && work && !['brief', 'verify'].includes(work)) throw new Error('Use verify or brief for read-only work');
  return { role, work };
}

function scope(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('write_scopes must be nonempty relative paths or globs');
  const s = value.trim().replaceAll('\\', '/').replace(/\/+$/, '').replace(/^\.\//, '');
  if (!s || s.startsWith('/') || /^[a-z]:/i.test(s) || s.split('/').includes('..')) throw new Error('Use workspace-relative write_scopes');
  return s.split('/').filter((part) => part && part !== '.').join('/') || '.';
}

export function scopes(values = []) {
  if (!Array.isArray(values)) throw new Error('write_scopes must be a list');
  return values.map(scope);
}

// matchesGlob treats a leading dot as hidden unless the pattern names it. A declared scope
// authorizes its paths, so `src/**` covers `src/.env` just as the directory scope `src` does.
const unhide = (value) => value.split('/').map((part) => (part.startsWith('.') ? '\u0000' + part.slice(1) : part)).join('/');
// Brackets are a character class to matchesGlob and a directory name to a router: `app/[id]/*.tsx`
// has to cover the files in the directory actually called [id].
const literal = (value) => unhide(value).replaceAll('[', '\u0001').replaceAll(']', '\u0002');

export function outsideScope(files, declared, prefix = '', ignoreCase = false) {
  if (!declared?.length) return [];
  const fold = (s) => ignoreCase ? s.toLowerCase() : s;
  const allowed = scopes(declared).map(fold);
  return files.filter((file) => !fold(file).startsWith(fold(prefix)) || !allowed.some((s) => {
    const name = fold(file.slice(prefix.length));
    return s === '.' || name === s || name.startsWith(s + '/') || path.posix.matchesGlob(name, s)
      || path.posix.matchesGlob(unhide(name), unhide(s)) || path.posix.matchesGlob(literal(name), literal(s));
  }));
}

// A glob can touch any path under its fixed directory prefix. Be conservative when
// scheduling: a wildcard may serialize work, but cannot promise false independence.
function rootOf(pattern) {
  let root = '';
  for (const part of pattern.toLowerCase().split('/')) {
    if (part === '.' || /[*?[\]{}()!]/.test(part)) break;
    root += part + '/';
  }
  return root;
}

function overlaps(a, b) {
  if (a.readOnly || b.readOnly) return false;
  if (!a.roots.length || !b.roots.length) return true;
  return a.roots.some((x) => b.roots.some((y) => x.startsWith(y) || y.startsWith(x)));
}

export function sensitivePath(p) {
  return /(^|[^a-z0-9])(auth|secrets?|credentials?|passwords?|payments?|deploy(?:ments?)?|migrations?|schemas?|polic(y|ies)|permissions?|sessions?|tokens?|env)([^a-z0-9]|$)/i.test(p);
}

export function plan({ workspace, mode = 'build', tasks = [] }, codex = true) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace) || !fs.statSync(workspace, { throwIfNoEntry: false })?.isDirectory() || !DEFAULTS.modes.includes(mode)) throw new Error('Provide an absolute workspace and a supported mode');
  if (!Array.isArray(tasks) || tasks.length > LIMITS.queueMaxJobs) throw new Error('Invalid task list');
  const history = experience(workspace, mode);
  const pending = new Map();
  for (const task of tasks) {
    const id = task?.id;
    if (typeof id !== 'string' || !id.trim() || pending.has(id)) throw new Error('Each task needs a distinct id');
    const after = task.after ?? [];
    if (!Array.isArray(after)) throw new Error('after must be a list of task ids');
    const paths = scopes(task.write_scopes);
    const { role, work } = classify(task, mode);
    const readOnly = task.read_only === true || role === 'reviewer' || work === 'brief' || (role === 'coordinator' && !paths.length);
    if (readOnly && paths.length) throw new Error('A read-only task cannot declare writes');
    const risk = task.high_risk === true || paths.some(sensitivePath);
    pending.set(id, { id, after, roots: paths.map(rootOf), readOnly, specialist: role, work, risk });
  }
  for (const t of pending.values()) {
    if (t.after.some((id) => !pending.has(id))) throw new Error('Unknown dependency for ' + t.id);
  }
  const waves = [];
  while (pending.size) {
    const wave = [];
    for (const t of pending.values()) {
      if (t.after.some((id) => pending.has(id))) continue;
      if (wave.some((u) => overlaps(t, u))) continue;
      wave.push(t);
    }
    if (!wave.length) throw new Error('Dependency cycle in task list');
    for (const t of wave) pending.delete(t.id);
    const parallel = wave.filter((t) => !t.specialist).length > 1;
    waves.push(wave.map((t) => ({ id: t.id, route: t.specialist || (parallel ? 'queue' : 'single'),
      ...(t.specialist ? { executor: agentName(t.specialist, codex) ?? 'coordinator' } : { executor: 'swarm', mode: t.work }),
      // A review task is itself the independent check; it is not sent to the same reviewer again.
      ...(t.risk && t.specialist !== 'reviewer' ? { review: 'Independent reproduction before acceptance', reviewer: agentName('reviewer', codex) } : {}) })));
  }
  const advice = [];
  for (const { reason } of history.recurring) advice.push({
    scope: 'Narrow file ownership and check the final diff against it.',
    incorrect: 'Ask an independent reviewer to reproduce the result.',
    'missing-check': 'Supply the exact acceptance command and a failing example.',
    overwork: 'Try a solo Lead with an explicit stopping condition.',
    blocked: 'Check prerequisites and permissions before dispatch.',
    other: 'Review project lessons before dispatch.',
  }[reason]);
  const [solo, team] = ['solo', 'team'].map((type) => history.strategies.find((s) => s.strategy === mode + '/' + type));
  if (solo?.accepted >= 3 && team?.accepted >= 3 && team.acceptedMedianTokens > 2 * solo.acceptedMedianTokens) {
    advice.push('Among accepted runs, teams used over twice the median tokens here. Prefer solo for comparable tasks unless parallel work or independent review justifies a team.');
  }
  return { waves, advice, history, next: 'The coordinator chooses assignments. Review and integrate each wave before starting dependent work. Project lessons are suggestions.' };
}
