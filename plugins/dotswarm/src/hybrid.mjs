// A host owns its own agent tool. This server only launches the provider work.
import { agentName, classify, plan, scopes } from './planning.mjs';
import { DEFAULTS } from './config.mjs';
import { isGitRepoSync } from './worktree.mjs';

// Both the dry run and dispatch use exactly the same schedule. The caller supplies
// only an approved, dependency-free group. Nothing automatically starts a later group.
export async function dispatch(input, { codex = true, queues, requireRuntime }) {
  const { workspace, tasks, mode = 'build' } = input;
  const { waves } = plan(input, codex);
  if (waves.length !== 1) throw new Error('Dispatch one ready wave only. Integrate prerequisites and separate overlapping writes.');
  const host = [];
  const jobs = [];
  const ids = [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  for (const row of waves[0]) {
    const task = byId.get(row.id);
    if (typeof task.objective !== 'string' || !task.objective.trim()) throw new Error('Every dispatched task needs an objective');
    if (task.context !== undefined && typeof task.context !== 'string') throw new Error('Task context must be text');
    const criteria = task.acceptance_criteria ?? [];
    if (!Array.isArray(criteria) || criteria.some((v) => typeof v !== 'string' || !v.trim())) throw new Error('Invalid acceptance criteria');
    const paths = scopes(task.write_scopes);
    const { role, work } = classify(task, mode);
    if (role) {
      const agent = agentName(role, codex);
      host.push({
        ...(row.review ? { independentReview: { agent: row.reviewer, instruction: row.review } } : {}),
        id: task.id, role, agent, action: agent ? 'delegate' : role === 'imager' ? 'image-specification' : 'coordinate',
        assignment: [task.objective, task.context, 'Workspace: ' + workspace,
          task.read_only || role === 'reviewer' ? 'Read only. Make no edits.' : paths.length ? 'Write only inside: ' + paths.join(', ') : '',
          criteria.length ? 'Acceptance criteria:\n- ' + criteria.join('\n- ') : '',
          !agent && role === 'imager' ? 'Prepare an image specification. Use a supported image tool if available or request the asset.' : '',
          agent ? 'Return evidence to the coordinator. Do not launch other agents or accept work.' : '',
        ].filter(Boolean).join('\n'),
      });
      continue;
    }
    const readOnly = task.read_only === true || work === 'brief';
    if (!paths.length && !readOnly && work !== 'brief') throw new Error('Hybrid edits require explicit write_scopes. For inspection use verify with read_only.');
    ids.push(task.id);
    jobs.push({
      objective: task.objective, acceptance_criteria: criteria, context: task.context, write_scopes: paths,
      hybrid: { taskId: task.id, mode: work, readOnly, independent: Boolean(row.review) },
    });
  }
  const result = { host, launched: [], next: 'The coordinator handles host assignments with native tools. Review the evidence before accepting work or releasing dependencies.' };
  if (input.permission_mode !== undefined && !DEFAULTS.permissionModes.includes(input.permission_mode)) throw new Error('Invalid permission_mode');
  if (input.permission_mode === 'read-only' && jobs.some((j) => j.write_scopes.length)) throw new Error('Read-only permission conflicts with planned edits');
  const settings = {};
  for (const [key, min, max] of [['concurrency', 1, 64], ['max_agents', 1, DEFAULTS.maxAgentsCap], ['token_budget', 0, Number.MAX_SAFE_INTEGER], ['max_minutes', 0, Number.MAX_SAFE_INTEGER]]) {
    const value = input[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Invalid ' + key);
    settings[key] = value;
  }
  if (!jobs.length) return result;
  try {
    Object.assign(result, await requireRuntime());
    if (jobs.some((j) => j.write_scopes.length) && !isGitRepoSync(workspace)) {
      throw new Error('Isolated edits require a git checkout. Use swarm_start for intentional in-place edits.');
    }
  } catch (error) {
    return { ...result, pending: ids, blocked: String(error?.message ?? error), next: 'No provider work started. Keep host assignments local and resolve the blocker before dispatching pending jobs.' };
  }
  const { runner, jobIds } = queues.create({ workspace, mode, jobs, permission_mode: input.permission_mode, ...settings }, { hybrid: true });
  result.queueId = runner.queue.id;
  result.launched = ids.map((id, i) => ({ id, job: jobIds[i] }));
  result.next += ' Wait with swarm_queue_status. Inspect swarm_review for each job, including independent review instructions, then merge accepted patches.';
  return result;
}
