#!/usr/bin/env node
// The MCP server the coordinator (the model running the Codex session) talks to.
// A small set of tools; everything below them is the DeepSeek Harness Agent Teams runtime.
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, LIMITS, NODE_NEEDED, VERSION, deepseekKeySource, keyFile, maxSwarms, nodeSupported } from './config.mjs';
import { clearHalt, clearProviderHold, liveSlots, providerHold, readHalt } from './control.mjs';
import { agentName, kinds, plan, specialists } from './planning.mjs';
import { dispatch } from './hybrid.mjs';
import { MEMBER_FINDING_TYPES } from './findings.mjs';
import { review, reasons } from './outcomes.mjs';
import { QueueManager } from './queue-runner.mjs';
import { serveStdio } from './mcp.mjs';
import { ensureSetup, runDoctor, runSetup } from './setup.mjs';
import { installAgents } from './agents.mjs';
import { SwarmManager } from './swarm.mjs';
import { DOTBOT_LIMITS, connectDotbot } from './dotbot.mjs';

// DotBot is optional. Without its client and a key this is null and every tool behaves exactly
// as it does without DotBot; the reason is reported by swarm_doctor.
let dotbotSkipReason = null;
const dotbot = await connectDotbot({ onSkip: (reason) => { dotbotSkipReason = reason; } });
const manager = new SwarmManager({ dotbot, prepare: ensureSetup });
const queues = new QueueManager(manager);

// Which subagents exist depends on the host, known once it initializes. A Codex host gets the
// .toml agents copied into its home. The other host loads namespaced plugin agents directly.
let codexAgents = true;

const TOOLS = [
  {
    name: 'swarm_plan',
    description: 'Read local project experience and suggest parallel waves for coordinator approval. No execution. Use before substantial work or to inspect cost per accepted result.',
    inputSchema: {
      type: 'object', required: ['workspace'], additionalProperties: false,
      properties: {
        workspace: { type: 'string' }, mode: { type: 'string', enum: DEFAULTS.modes },
        tasks: { type: 'array', maxItems: LIMITS.queueMaxJobs, items: {
          type: 'object', required: ['id'], additionalProperties: false,
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', enum: kinds, description: 'Keep architecture and decisions here. Use review for native judgment, verify for bulk checks, brief for large research, build or refactor for implementation.' },
            objective: { type: 'string' }, context: { type: 'string' },
            acceptance_criteria: { type: 'array', items: { type: 'string' } }, after: { type: 'array', items: { type: 'string' } },
            write_scopes: { type: 'array', items: { type: 'string' } }, read_only: { type: 'boolean' },
            specialist: { type: 'string', enum: specialists }, high_risk: { type: 'boolean' },
          },
        } },
      },
    },
  },
  {
    name: 'swarm_review',
    description: 'Read a saved report by swarm_id. The coordinator alone records verified, accepted or changes_requested with the revision and evidence. Accept only after checking the evidence. Optional lessons stay local. Update cumulative supervision totals alone with id and revision, even for interrupted runs.',
    inputSchema: {
      type: 'object', required: ['swarm_id'], additionalProperties: false,
      properties: {
        swarm_id: { type: 'string' }, revision: { type: 'string' },
        stage: { type: 'string', enum: ['verified', 'accepted', 'changes_requested'] },
        independent_evidence: { type: 'string', maxLength: 2000, description: 'Separate reviewer findings or independent reproduction on this revision. Required for high-risk hybrid work.' },
        evidence: { type: 'string', maxLength: 2000 }, resolution: { type: 'string', description: 'Disposition of any open issues.' },
        reason: { type: 'string', enum: reasons }, lesson: { type: 'string', maxLength: 300 },
        overhead_usd: { type: 'number', minimum: 0, description: 'Total coordinator and human cost for this run, excluding the swarm.' },
        attention_minutes: { type: 'number', minimum: 0 },
      },
    },
  },
  {
    name: 'swarm_start',
    description: 'Start a background swarm in an absolute workspace and return its swarm_id. Give it the outcome and scope. One task is enough. The Lead can work alone or delegate independent work. Choose only the mode you need.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['objective', 'workspace'],
      properties: {
        objective: { type: 'string', description: 'What must be true when the swarm is done. One to three paragraphs.' },
        plan: { type: 'string', description: 'Optional approach, file scopes and dependencies for work that needs coordination.' },
        acceptance_criteria: { type: 'array', items: { type: 'string' }, description: 'Observable outcomes and any required commands. Prefer existing checks.' },
        context: { type: 'string', description: 'Context packet: relevant repo facts, constraints, decisions already made, things not to touch. Not the conversation.' },
        workspace: { type: 'string', description: 'Absolute path of the checkout the team works in.' },
        max_agents: { type: 'integer', minimum: 1, maximum: DEFAULTS.maxAgentsCap, description: `Optional teammate ceiling, excluding the Lead (default ${DEFAULTS.maxAgents}). The Lead may use zero. Raise only for distinct assignments. The runtime reports excess teammates in swarm_status.teammatesOverBudget.` },
        roles: { type: 'array', items: { type: 'string' }, description: 'Optional role hints for specific assignments. No roles are staffed by default.' },
        isolate: { type: 'boolean', description: 'Run in a fresh git worktree on branch swarm/<id> so the main checkout stays untouched. Default: true for build and refactor when the workspace is a git repository; brief and verify work in place. Pass false to work directly in the checkout.' },
        permission_mode: { type: 'string', enum: DEFAULTS.permissionModes, description: `Runtime sandbox for the team (default ${DEFAULTS.permissionMode}). workspace-write confines writes to the workspace: on Windows npm install then needs your approval (its cache is outside the workspace) and tools that start child processes through cmd.exe, as many test runners and build tools do, are refused. Use danger-full-access for real build work and rely on the objective's boundaries; use read-only for exploration-only swarms. Outside danger-full-access a member that needs to step out of the sandbox asks you and waits: the request appears in openQuestions and you decide it with swarm_answer, one operation at a time.` },
        design: { type: 'boolean', description: 'Enable visual review for UI work. Render affected screens at mobile and desktop sizes, inspect screenshots and recheck after fixes.' },
        mode: { type: 'string', enum: DEFAULTS.modes, description: 'build (default) implements and checks the requested change. brief condenses sources into result.brief without workspace edits. verify runs requested and relevant checks and fixes in-scope mechanical defects. refactor resolves a supplied audit list. Brief and verify run in place, build and refactor use a worktree in a git repo.' },
        brief_words: { type: 'integer', minimum: 1000, maximum: DEFAULTS.briefWordsCap, description: `Word budget for a brief swarm's brief (default ${DEFAULTS.briefWords}).` },
        model: { type: 'string', description: `Model for every team member (default ${DEFAULTS.model}, which also reads images).` },
        reasoning_effort: { type: 'string', enum: ['off', 'low', 'high', 'max'], description: 'DeepSeek reasoning effort for the team.' },
        max_tokens: { type: 'integer', minimum: 1024, description: 'Per-response output token cap for team members.' },
        token_budget: { type: 'integer', minimum: 0, description: 'Stop the swarm once its members have put this many tokens through the provider, counting prompt, cached prompt, and output. The Lead is told to wrap up at 80 percent and the runtime is stopped at the limit. Half of real swarms used under 32 million tokens and nine in ten under 140 million, nearly all cached prompt. Omit for the user\'s default, which is no cap unless they set one; 0 means no cap.' },
        max_minutes: { type: 'integer', minimum: 0, description: 'Stop the swarm after this many minutes of work, not counting time it sits finished or waits on your answer. Omit for the user\'s default; 0 means no cap.' },
      },
    },
  },
  {
    name: 'swarm_status',
    description: 'Compact state of a swarm: phase, roster, task counts, open questions for you, new findings since the id you pass, filtered tool errors, cost, last Lead message. An open question marked blocking has a team member stopped on it: answer it with swarm_answer before anything else. Pass wait_ms to block (up to 600000) until the swarm needs you: the Lead posts a plan, a question, a failure, three or more warnings or tool errors, or the run goes idle (the Lead and every teammate have stopped), stops, or fails. Routine progress is held and summarized in findings.newByType; the result names the reason in wake. Pass since_finding with the latestId from your previous call so you only read new ledger entries.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id'],
      properties: {
        swarm_id: { type: 'string' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 600_000, description: 'Block until the swarm needs you or this deadline passes. Use 300000 to 600000 while the team is working.' },
        since_finding: { type: 'string', description: 'The latestId from your previous status call; only newer findings are returned and considered for waking.' },
        wake_on: { type: 'string', enum: ['attention', 'any'], description: 'attention (default) wakes only when you need to act; any wakes on every runtime change.' },
      },
    },
  },
  {
    name: 'swarm_task_add',
    description: 'Hand the Lead a new task for the shared board instead of doing the work yourself. Use this for root configs, docs, fixes you noticed, or anything you would otherwise edit while the swarm runs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id', 'subject', 'description'],
      properties: {
        swarm_id: { type: 'string' },
        subject: { type: 'string', description: 'Concise task title.' },
        description: { type: 'string', description: 'Complete details, acceptance criteria, and the verification command.' },
        write_scopes: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths the task may modify.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Existing board task ids that must complete first.' },
      },
    },
  },
  {
    name: 'swarm_steer',
    description: 'Send an instruction to the Team Lead: redirect, add a constraint, answer a question, or ask for a specific check. Delivered as the Lead\'s next turn and immediately as a findings-ledger entry of type steer that the Lead checks each cycle. swarm_status reports steers sent versus read.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id', 'instruction'],
      properties: { swarm_id: { type: 'string' }, instruction: { type: 'string' } },
    },
  },
  {
    name: 'swarm_answer',
    description: 'Answer one of a swarm\'s openQuestions by its finding id. A question marked blocking was asked through the runtime and the member who asked is stopped on it: your answer goes straight back and the member continues. Give selected when it lists options, text otherwise or as well. An approval request (a member in a sandboxed swarm asking to step outside it) takes decision allow or reject, for that one operation. Any other open question is delivered to the Lead as a steer.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id', 'question'],
      properties: {
        swarm_id: { type: 'string' },
        question: { type: 'string', description: 'The finding id of the open question, such as F-012.' },
        text: { type: 'string', description: 'Your answer in words.' },
        selected: { type: 'array', items: { type: 'string' }, description: 'The option label or labels you choose, exactly as the question lists them.' },
        decision: { type: 'string', enum: ['allow', 'reject'], description: 'For an approval request only.' },
      },
    },
  },
  {
    name: 'swarm_inspect',
    description: 'Drill into one part of a swarm when status is not enough. Scopes: tasks, findings, roster, mail (messages members sent each other), errors, lead, member:<name>, events, prompts. Costs context; prefer swarm_status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id', 'scope'],
      properties: {
        swarm_id: { type: 'string' },
        scope: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
  {
    name: 'swarm_ledger',
    description: 'The shared findings ledger of one swarm, the channel its team members use with each other. For the coordinator and for a subagent working beside the team or checking its result. Without message it reads the ledger, oldest first: pass since with the last id you saw. With message it records one finding under your own author name, as team members do. A question reaches the coordinator as an open question. The team sees a new entry when it next reads the ledger, which a Lead working alone may not do before it finishes: to_lead also delivers the entry to the Lead as its next turn, the way a teammate messages the lead. It informs the team and never changes scope or accepts work.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id'],
      properties: {
        swarm_id: { type: 'string' },
        message: { type: 'string', maxLength: 4000, description: 'Self-contained finding, concrete and short, with paths and evidence. Omit to read.' },
        author: { type: 'string', description: 'Required with message: your own agent name, such as dotswarm-reviewer.' },
        type: { type: 'string', enum: MEMBER_FINDING_TYPES, description: 'Required with message. When reading, only entries of this type.' },
        scope: { type: 'string', description: 'Required with message: the path prefix, module or topic concerned; coordinator for a question to the coordinator. When reading, only this scope.' },
        to_lead: { type: 'boolean', description: 'With message: also wake the Lead with it. Use when the team must act on it now.' },
        since: { type: 'string', description: 'When reading: the last finding id you saw, such as F-012.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'When reading: newest entries to return, 20 by default.' },
      },
    },
  },
  {
    name: 'swarm_result',
    description: 'The Lead\'s final report (Summary, Changes, Verification, Unresolved, Handoff), warnings and failures nobody answered (ledger.open), open questions, readFirst (changed files where defects are costly: gates, scripts, build config, schema, forms, auth), task counts, cost, and git diff stat. For a swarm in a worktree, git.patch is one patch of everything the team changed and git.apply is the command that applies it to your checkout; the team commits nothing, so the branch itself carries no work. Also writes handoff.md, a one-page brief the next stage starts from in a fresh session. For a brief swarm, brief.text carries the finished brief inline; for a design or verify swarm, screenshots lists the final screenshots. At an approval gate, ownerQuestions holds every question for the owner, numbered and complete: show them to the user as one numbered list. Pass wait_ms to wait for the Lead to go idle first. Treat the report as claims to verify, not proof.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id'],
      properties: {
        swarm_id: { type: 'string' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 600_000 },
      },
    },
  },
  {
    name: 'swarm_stop',
    description: 'Stop a swarm and shut its runtime down. Call it when you are finished with a swarm: an idle team keeps its runtime open until then. Work already written to the workspace stays.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id'],
      properties: {
        swarm_id: { type: 'string' },
        remove_worktree: { type: 'boolean', description: 'Also delete the swarm\'s worktree and its swarm/<id> branch. Only after you applied git.patch from swarm_result or decided to discard the work: anything not applied is lost and the swarm can no longer be resumed.' },
      },
    },
  },
  {
    name: 'swarm_resume',
    description: 'Continue a swarm whose server process is gone (phase detached) or that already finished (its idle runtime is stopped first), on the same workspace or worktree. When mode and design are unchanged the Lead\'s own session is reopened: it keeps its history and its task board and can start its teammates again with their memory intact (resumed.kind reattached). When you change mode or design, or the session cannot be reopened, a new Lead starts instead, seeded with the previous task board, the complete findings ledger, and the previous Lead\'s last report (resumed.kind seeded, with why). Either way a turn that was running when the runtime stopped is not continued. Returns the new swarm_id.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['swarm_id'],
      properties: {
        swarm_id: { type: 'string', description: 'The detached or finished swarm to continue.' },
        instruction: { type: 'string', description: 'What to focus on now: remaining work, what to re-verify, what changed. For mode refactor, the complete numbered audit list.' },
        max_agents: { type: 'integer', minimum: 1, maximum: DEFAULTS.maxAgentsCap },
        mode: { type: 'string', enum: DEFAULTS.modes, description: 'Override the mode for the continuation; use refactor to act on your audit.' },
        design: { type: 'boolean', description: 'Override the design flag for the continuation.' },
        token_budget: { type: 'integer', minimum: 0, description: 'Token limit for the continuation, counted from zero. Omit to keep the previous one; raise it to continue a swarm that was stopped at its budget; 0 lifts it.' },
        max_minutes: { type: 'integer', minimum: 0, description: 'Working-time limit for the continuation, counted from zero. Omit to keep the previous one; 0 lifts it.' },
      },
    },
  },
  {
    name: 'swarm_list',
    description: 'List the most recent swarms, oldest first, including detached ones left by earlier server processes (resumable with swarm_resume).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many to return. Default 25.' } } },
  },
  {
    name: 'swarm_queue_add',
    description: 'Run many independent jobs as swarms in parallel. Each job becomes one small swarm; in build and refactor mode in a git repository each works in its own worktree. A durable queue keeps concurrency of them running, starts the next as each finishes, puts a job back when its swarm dies or its server process goes away, and gives up on it after max_attempts. Use this, not a larger max_agents, when the work splits into pieces that do not need each other: one job per piece, each with its own files in write_scopes so the patches apply side by side. Omit queue_id and give workspace to create a queue; pass queue_id to add jobs to a queue this tool created (queue-level context and acceptance_criteria apply only at creation, and a swarm_dispatch queue takes its next group through swarm_dispatch). Finished swarms are stopped for you. Wait with swarm_queue_status, review patches using swarm_review, and apply accepted patches with swarm_queue_merge.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['jobs'],
      properties: {
        queue_id: { type: 'string', description: 'An existing queue to add these jobs to. Its settings stay as they were created.' },
        workspace: { type: 'string', description: 'Absolute path of the checkout every job starts from. Required when creating a queue.' },
        jobs: {
          type: 'array',
          minItems: 1,
          maxItems: 200,
          description: 'One entry per independent piece of work. A job must make sense alone: its swarm is not told about the other jobs or their results.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['objective'],
            properties: {
              objective: { type: 'string', description: 'What must be true when this job is done.' },
              acceptance_criteria: { type: 'array', items: { type: 'string' }, description: 'Outcomes and commands for this job, added to the queue\'s own.' },
              context: { type: 'string', description: 'Facts only this job needs.' },
              plan: { type: 'string', description: 'Optional approach for this job.' },
              write_scopes: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative paths this job may change. Keep them disjoint across jobs; overlapping patches conflict at merge.' },
            },
          },
        },
        context: { type: 'string', description: 'Context packet every job receives: the pattern to follow, constraints, things not to touch.' },
        acceptance_criteria: { type: 'array', items: { type: 'string' }, description: 'Outcomes and commands every job must meet.' },
        mode: { type: 'string', enum: DEFAULTS.modes, description: 'Mode for every job, as in swarm_start (default build). brief jobs each write their own brief; with the default isolate, brief and verify jobs run in place and nothing is merged for them.' },
        brief_words: { type: 'integer', minimum: 1000, maximum: DEFAULTS.briefWordsCap, description: `Word budget for each brief job's brief (default ${DEFAULTS.briefWords}).` },
        concurrency: { type: 'integer', minimum: 1, maximum: 64, description: `How many jobs run at once (default ${LIMITS.queueConcurrency}). Capped by the machine-wide limit on open runtimes, which swarm_doctor reports. It drops by itself while the provider is rate limiting.` },
        max_attempts: { type: 'integer', minimum: 1, maximum: 5, description: `How many times a job is tried before it is marked failed (default ${LIMITS.queueMaxAttempts}). A retry continues the previous attempt's worktree or checkout when that attempt got as far as its Lead; otherwise the job starts fresh. A job stopped at its token or time limit is not retried.` },
        max_agents: { type: 'integer', minimum: 1, maximum: DEFAULTS.maxAgentsCap, description: `Teammate ceiling per job (default ${DEFAULTS.maxAgents}). Keep it small: the fan-out is the parallelism.` },
        token_budget: { type: 'integer', minimum: 0, description: `Token limit per job, enforced by stopping its runtime (default ${LIMITS.jobTokenBudget.toLocaleString('en-US')}, or the user's own default; 0 means no cap).` },
        max_minutes: { type: 'integer', minimum: 0, description: `Working-time limit per job in minutes (default ${LIMITS.jobMaxMinutes}, or the user's own default; 0 means no cap).` },
        isolate: { type: 'boolean', description: 'As in swarm_start. Leave it unset for build and refactor in a git repository: jobs that edit one checkout in place at the same time overwrite each other.' },
        permission_mode: { type: 'string', enum: DEFAULTS.permissionModes, description: 'As in swarm_start.' },
        model: { type: 'string', description: `Model for every member of every job (default ${DEFAULTS.model}).` },
        reasoning_effort: { type: 'string', enum: ['off', 'low', 'high', 'max'] },
        max_tokens: { type: 'integer', minimum: 1024, description: 'Per-response output token cap for team members.' },
      },
    },
  },
  {
    name: 'swarm_queue_status',
    description: 'Compact state of a queue: counts by state, the jobs running now with their swarm ids, open questions from them, jobs that ended since the latestSeq you pass, cost, and how many patches wait to be merged. Pass wait_ms to block (up to 600000) until the queue needs you; wake names the reason: question (answer it with swarm_answer, using the swarm id and question id listed), job-failed (a job used up its attempts, hit its limit, or was cancelled), provider-quota (the DeepSeek account is out of balance; tell the user), drained (nothing pending or running: review and merge), halted, stopped, driven-elsewhere (another session runs this queue: read it here, merge and stop it there), or timeout. A job finishing while others remain is routine and does not wake you unless wake_on is any; the last one ending wakes you as drained, or job-failed if it failed. Pass since_seq with the latestSeq from your previous call, 0 on the first, so each ended job is reported once. A queue left by a server process that is gone is taken over by this call: its interrupted jobs go back in and are retried. Without queue_id, lists recent queues.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        queue_id: { type: 'string' },
        wait_ms: { type: 'integer', minimum: 0, maximum: 600_000, description: 'Block until the queue needs you or this deadline passes. Use 300000 to 600000 while jobs run.' },
        since_seq: { type: 'integer', minimum: 0, description: 'The latestSeq from your previous call, or 0 on the first; only jobs that ended after it are returned (up to 20 in order, repeat immediately with latestSeq while finishedOmitted is positive) and considered for waking.' },
        wake_on: { type: 'string', enum: ['attention', 'any'], description: 'attention (default) wakes only when you need to act; any also wakes when a job finishes.' },
      },
    },
  },
  {
    name: 'swarm_queue_merge',
    description: 'Apply only patches accepted by the coordinator via swarm_review to the checkout the queue was created on, one at a time in job order. Each patch is checked before it is applied, so one that does not fit leaves the checkout untouched and is reported under conflicts with the reason and the patch path. Nothing is committed. Jobs that applied, or had nothing to apply, have their worktrees removed. You can merge while other jobs still run. For conflicts, merge again with redo_conflicts true: those jobs go back into the queue and are redone on the checkout as it now stands.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['queue_id'],
      properties: {
        queue_id: { type: 'string' },
        jobs: { type: 'array', items: { type: 'string' }, description: 'Job ids to merge. Default: every finished job not merged yet.' },
        redo_conflicts: { type: 'boolean', description: 'Put jobs whose patch does not apply back into the queue, to be redone from the current checkout. Their old worktrees are discarded when they restart. Needs the queue still open.' },
        keep_worktrees: { type: 'boolean', description: 'Keep the worktrees of applied jobs, so their swarms can still be resumed.' },
      },
    },
  },
  {
    name: 'swarm_queue_stop',
    description: 'Close a queue: jobs that have not started are cancelled, running swarms are stopped, and nothing more starts. Finished jobs keep their patches and can still be merged. Call it when you are done with a queue.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['queue_id'],
      properties: {
        queue_id: { type: 'string' },
        remove_worktrees: { type: 'string', enum: ['merged', 'all'], description: 'Also delete job worktrees and branches: merged removes those whose patch is in the checkout or that had nothing to apply; all removes every one. A finished job keeps its patch file and can still be merged afterwards, but it can no longer be resumed, and a job that had not finished loses its work.' },
      },
    },
  },
  {
    name: 'swarm_halt',
    description: 'The kill switch for this machine. With on true, every running swarm in every DotSwarm server process is stopped within seconds, queues stop starting jobs, and nothing can start until it is lifted. Work already written stays on disk and queued jobs keep their place. With on false the halt is lifted: queues carry on, and stopped swarms can be resumed. Use it when spend or behaviour is out of hand, or when the user says stop everything. Without on, reports the current state and the machine-wide limits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        on: { type: 'boolean' },
        reason: { type: 'string', description: 'Why, in a few words. Shown to every session that tries to start something.' },
      },
    },
  },
  {
    name: 'swarm_doctor',
    description: 'Check that DotSwarm can run: Node, the pinned DeepSeek Harness and whether the installed one is that version, the swarm profile, the subagents, and the DeepSeek API key. Also names the secret-looking environment variables withheld from the team. Returns the data directory and the key file path to tell the user about.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'swarm_setup',
    description: `Set DotSwarm up now instead of with the next swarm, which does it by itself when it is needed: installs the pinned DeepSeek Harness into the DotSwarm data directory, replacing an older version a previous release left, and writes and verifies the swarm profile. Takes a few minutes and needs npm on PATH and ${NODE_NEEDED}. Safe to rerun. The DeepSeek API key is not handled here; the result names the file the user must put it in.`,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { reinstall: { type: 'boolean', description: 'Reinstall even when already present.' } },
    },
  },
];

// Dispatch has the same task vocabulary as the dry run, plus the existing queue limits.
const planning = TOOLS.find((t) => t.name === 'swarm_plan').inputSchema.properties;
const queueOptions = TOOLS.find((t) => t.name === 'swarm_queue_add').inputSchema.properties;
TOOLS.splice(1, 0, {
  name: 'swarm_dispatch',
  description: 'Start only the approved independent group. Provider jobs run in one durable queue. Host assignments are returned for the coordinator to delegate with native tools. Omit completed dependencies and supply their verified outputs as context. Provider edits require a git workspace and write_scopes; host assignments are carried out in the host workspace.',
  inputSchema: {
    type: 'object', required: ['workspace', 'tasks'], additionalProperties: false,
    properties: {
      ...planning,
      tasks: { ...planning.tasks, minItems: 1, items: { ...planning.tasks.items, required: ['id', 'objective'] } },
      ...Object.fromEntries(['concurrency', 'max_agents', 'token_budget', 'max_minutes', 'permission_mode'].map((key) => [key, queueOptions[key]])),
    },
  },
});

// With DotBot connected: one search tool for planning, and a skills argument on swarm_start.
if (dotbot) {
  TOOLS.find((t) => t.name === 'swarm_start').inputSchema.properties.skills = {
    type: 'array',
    maxItems: DOTBOT_LIMITS.maxSkills,
    description: 'Skills from swarm_find_skills to load for the team, one entry per work unit that should use one. Each is downloaded and verified into the swarm directory before the team starts, recorded in the findings ledger, and handed to the Lead to put in task descriptions. A skill that fails to load is noted and the work proceeds without it.',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Skill id from swarm_find_skills.' },
        work_unit: { type: 'string', description: 'The work unit from your plan this skill is for.' },
        content_hash: { type: 'string', description: 'Pin the exact version swarm_find_skills returned.' },
      },
    },
  };
  TOOLS.splice(1, 0, {
    name: 'swarm_find_skills',
    description: 'Search the DotBot skill catalog once per work unit while you plan a swarm. Pass the work units of your plan as short task descriptions naming the tools involved; each returns up to three ranked skills with id, score, content hash, and when not to use it. Pass the ones worth using to swarm_start as skills. Searching is free; loading a skill uses DotBot credits.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['work_units'],
      properties: {
        work_units: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: DOTBOT_LIMITS.maxUnits, description: 'One sentence per work unit.' },
      },
    },
  });
}

/** What the swarm loaded through DotBot, for the start and resume results; empty without skills. */
function skillsSummary(swarm) {
  if (!swarm.skills) return {};
  const { loaded, failed } = swarm.skills;
  return {
    skills: {
      loaded: loaded.map((s) => `${s.id}${s.version ? ` v${s.version}` : ''} -> ${s.path}${s.reused ? ' (previous copy)' : ''}`),
      ...(failed.length ? { notLoaded: failed.map((f) => `${f.id}: ${f.reason}`) } : {}),
    },
  };
}

/** The harness refuses to start on an unsupported Node, and the runtime runs on the Node that runs this server. */
function requireNode() {
  if (!nodeSupported()) throw new Error(`The DeepSeek Harness needs ${NODE_NEEDED}, and this server runs on Node ${process.versions.node}. Ask the user to update Node and start a new session; the subagents work meanwhile.`);
}

async function waitUntilIdle(swarm, waitMs) {
  const deadline = Date.now() + waitMs;
  while (swarm.phase !== 'idle' && swarm.alive && Date.now() < deadline) {
    await swarm.waitForChange(Math.min(15_000, deadline - Date.now()));
  }
}

/**
 * What starting any runtime needs: a Node that can run the harness, a key, and a computer set up for
 * this release, which is done here when it has not been. What only the user can fix comes first.
 * @returns {Promise<{setup?: string}>} a note for the result when it did set up
 */
async function requireRuntime({ key = true } = {}) {
  requireNode();
  if (key && !deepseekKeySource()) {
    fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
    throw new Error(`No DEEPSEEK_API_KEY found in the environment or in ${keyFile()}. Ask the user to put DEEPSEEK_API_KEY=... in that file, then retry; the rest of the setup runs by itself.`);
  }
  const setup = await ensureSetup();
  return setup ? { setup } : {};
}

/** The limits every server process on this machine shares, as swarm_halt and swarm_doctor report them. */
function machineLimits() {
  const halt = readHalt();
  const hold = providerHold();
  return {
    halted: halt ? { since: halt.since, reason: halt.reason || null } : false,
    openRuntimes: liveSlots().length,
    maxRuntimes: maxSwarms(),
    ...(hold ? { providerHold: { kind: hold.kind, until: hold.until, active: hold.active } } : {}),
  };
}

/** A documented limit argument: absent, or a non-negative integer (0 means no cap). */
function limitArg(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative integer (0 means no cap)`);
  return Math.trunc(n);
}

async function call(name, args) {
  switch (name) {
    case 'swarm_plan': return plan(args, codexAgents);
    case 'swarm_dispatch':
      return dispatch(args, { codex: codexAgents, queues, requireRuntime: () => {
        if (readHalt()) throw new Error('DotSwarm is halted on this machine.');
        return requireRuntime();
      } });
    case 'swarm_review': {
      const result = review(args);
      if (result.evidence?.hybrid?.independent) {
        result.independentReview = {
          agent: agentName('reviewer', codexAgents), revision: result.revision,
          instruction: 'Give the reviewer this revision, its criteria, the patch or artifact, and the swarm id so it can read the team ledger with swarm_ledger. Check the findings independently and include independent_evidence with your verdict.',
        };
      }
      return result;
    }
    case 'swarm_start': {
      const setup = await requireRuntime();
      const swarm = await manager.start({
        ...args, token_budget: limitArg(args.token_budget, 'token_budget'), max_minutes: limitArg(args.max_minutes, 'max_minutes'),
      });
      return {
        swarmId: swarm.id, phase: swarm.phase, workspace: swarm.workspace, branch: swarm.branch, mode: swarm.spec.mode, design: swarm.spec.design, model: swarm.spec.model,
        ...setup,
        ...(swarm.carried ? { carriedUncommitted: `${swarm.carried} uncommitted path(s) of your checkout were copied into the worktree, so the team builds on them` } : {}),
        ...(swarm.spec.tokenBudget || swarm.spec.maxMinutes ? { limits: { ...(swarm.spec.tokenBudget ? { tokens: swarm.spec.tokenBudget } : {}), ...(swarm.spec.maxMinutes ? { minutes: swarm.spec.maxMinutes } : {}) } } : {}),
        ...skillsSummary(swarm),
        ...(swarm.spec.mode === 'brief' ? { brief: swarm.briefPath } : {}),
        hint: swarm.spec.mode === 'brief'
          ? 'Your next call is swarm_result with wait_ms 600000; it returns the finished brief inline. Until then do not read the sources, skill references, or planning files the brief covers, and do not start writing work that depends on them; reading them now pays for the same material twice. If it returns before the brief is done, call it again.'
          : 'Call swarm_status with wait_ms of 300000 to 600000; it returns when the team needs you or finishes. Then swarm_result.',
      };
    }
    case 'swarm_status': {
      const swarm = manager.get(args.swarm_id);
      if (!args.wait_ms) return swarm.status({ sinceFinding: args.since_finding });
      if (args.wake_on === 'any') {
        const changed = await swarm.waitForChange(args.wait_ms);
        return { wake: changed ? 'change' : 'timeout', ...swarm.status({ sinceFinding: args.since_finding }) };
      }
      const wake = await swarm.waitForAttention(args.wait_ms, { sinceFinding: args.since_finding });
      return { wake, ...swarm.status({ sinceFinding: args.since_finding }) };
    }
    case 'swarm_steer':
      return manager.get(args.swarm_id).steer(String(args.instruction ?? ''));
    case 'swarm_answer':
      return manager.get(args.swarm_id).answer(args.question, { text: args.text, selected: args.selected, decision: args.decision });
    case 'swarm_task_add':
      return manager.get(args.swarm_id).addTask({
        subject: args.subject, description: args.description, writeScopes: args.write_scopes ?? [], blockedBy: args.blocked_by ?? [],
      });
    case 'swarm_inspect':
      return manager.get(args.swarm_id).inspect(String(args.scope ?? ''), args.limit ?? 10);
    case 'swarm_ledger':
      return manager.get(args.swarm_id).ledger({
        author: args.author, type: args.type, scope: args.scope, message: args.message, toLead: args.to_lead === true, since: args.since, limit: args.limit,
      });
    case 'swarm_result': {
      const swarm = manager.get(args.swarm_id);
      if (args.wait_ms) await waitUntilIdle(swarm, args.wait_ms);
      return swarm.result();
    }
    case 'swarm_stop':
      return manager.get(args.swarm_id).stop({ removeWorktree: Boolean(args.remove_worktree) });
    case 'swarm_resume': {
      const limits = { tokenBudget: limitArg(args.token_budget, 'token_budget'), maxMinutes: limitArg(args.max_minutes, 'max_minutes') };
      const setup = await requireRuntime({ key: false });
      const swarm = await manager.resume(args.swarm_id, { instruction: args.instruction, maxAgents: args.max_agents, mode: args.mode, design: args.design, ...limits });
      return { swarmId: swarm.id, resumedFrom: args.swarm_id, resumed: swarm.resumed, phase: swarm.phase, workspace: swarm.workspace, branch: swarm.branch, ...setup, ...skillsSummary(swarm) };
    }
    case 'swarm_find_skills': {
      if (!dotbot) throw new Error('DotBot is not connected; plan without skills.');
      const units = Array.isArray(args.work_units) ? args.work_units : [];
      if (!units.length) throw new Error('work_units is required');
      return {
        units: await dotbot.findSkills(units),
        hint: 'Pass the skills worth using to swarm_start as skills: [{ id, work_unit, content_hash }]. Skip a unit whose best score is low or whose skill says it is not for this case.',
      };
    }
    case 'swarm_queue_add': {
      // Twenty swarms must not start in whatever directory this server happens to run from.
      if (!args.queue_id && !String(args.workspace ?? '').trim()) throw new Error('workspace is required when creating a queue: the absolute path of the checkout the jobs start from');
      const halt = readHalt();
      if (halt) throw new Error(`DotSwarm is halted${halt.reason ? ` (${halt.reason})` : ''} since ${halt.since}. Nothing starts until swarm_halt is called with on false.`);
      const setup = await requireRuntime();
      const { runner, jobIds } = args.queue_id
        ? queues.add(String(args.queue_id), args.jobs)
        : queues.create({ ...args, token_budget: limitArg(args.token_budget, 'token_budget'), max_minutes: limitArg(args.max_minutes, 'max_minutes') });
      const data = runner.queue.read();
      return {
        queueId: runner.queue.id, jobs: jobIds, workspace: data.workspace, mode: data.settings.mode, concurrency: data.concurrency, maxAttempts: data.maxAttempts,
        ...setup,
        limitsPerJob: { tokens: data.settings.tokenBudget || 'none', minutes: data.settings.maxMinutes || 'none' },
        hint: 'Call swarm_queue_status with wait_ms of 300000 to 600000 and since_seq set to the latestSeq of your previous call. It returns when a job needs you or the queue is drained; then inspect and accept each patch with swarm_review, then swarm_queue_merge and swarm_queue_stop.',
      };
    }
    case 'swarm_queue_status': {
      if (!args.queue_id) return { queues: queues.list(), limits: machineLimits() };
      const runner = queues.get(String(args.queue_id));
      if (!args.wait_ms) return runner.status({ sinceSeq: args.since_seq });
      const wake = await runner.waitForAttention(args.wait_ms, { sinceSeq: args.since_seq, any: args.wake_on === 'any' });
      return { wake, ...runner.status({ sinceSeq: args.since_seq }) };
    }
    case 'swarm_queue_merge': {
      // A malformed list must not silently widen to every finished job.
      if (args.jobs !== undefined && !Array.isArray(args.jobs)) throw new Error('jobs must be an array of job ids');
      return queues.get(String(args.queue_id)).merge({
        jobIds: Array.isArray(args.jobs) ? args.jobs.map(String) : [], redoConflicts: Boolean(args.redo_conflicts), keepWorktrees: Boolean(args.keep_worktrees),
      });
    }
    case 'swarm_queue_stop':
      return queues.get(String(args.queue_id)).stop({ removeWorktrees: args.remove_worktrees });
    case 'swarm_halt': {
      if (args.on === true) {
        const { halt, stopped } = await manager.haltAll(args.reason);
        return { ...machineLimits(), stoppedHere: stopped, note: `Halted since ${halt.since}. Swarms in other server processes stop within seconds. Nothing starts until you call swarm_halt with on false.` };
      }
      if (args.on === false) {
        const was = clearHalt();
        clearProviderHold();
        for (const runner of queues.runners.values()) runner.kick();
        return { ...machineLimits(), note: was ? 'The halt is lifted. Queues carry on from where they were; continue a stopped swarm with swarm_resume.' : 'DotSwarm was not halted.' };
      }
      return machineLimits();
    }
    case 'swarm_list':
      return manager.list({ limit: Math.min(200, Math.max(1, Math.trunc(Number(args.limit)) || 25)) });
    case 'swarm_doctor':
      return { ...(await runDoctor({ agents: codexAgents })), limits: machineLimits(), dotbot: dotbot ? { connected: true, baseUrl: dotbot.baseUrl } : { connected: false, reason: dotbotSkipReason } };
    case 'swarm_setup':
      return runSetup({ reinstall: Boolean(args.reinstall), agents: codexAgents });
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // Queues first: their leases go back before the swarms holding them are stopped.
  queues.shutdownAll();
  await manager.shutdownAll();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// The subagents are plain agents of the host: no key, no network, no harness. On a Codex host,
// install them when it connects so every install has them, whether or not the DeepSeek side is ever
// set up. A file whose managed-by marker the user removed is theirs and is left alone.
function onInitialize(clientInfo) {
  codexAgents = process.env.DOTSWARM_PLUGIN_HOST !== 'claude' && !/claude/i.test(String(clientInfo?.name ?? ''));
  if (!codexAgents) return;
  try {
    installAgents();
  } catch { /* a read-only or unusual Codex home must not stop the server */ }
}

const subagentNote = () => (codexAgents
  ? 'The team cannot generate raster images: hand the image specification to the dotswarm-imager subagent. Taste work goes to dotswarm-designer, prose that has to persuade to dotswarm-writer; independent checks go to dotswarm-reviewer. These agents need no DeepSeek key.'
  : 'The team cannot generate raster images and this host has no image subagent. Return the image specification to the coordinator. Use dotswarm:dotswarm-designer for design, dotswarm:dotswarm-writer for prose and dotswarm:dotswarm-reviewer for independent checks.');

serveStdio({
  name: 'dotswarm',
  version: VERSION,
  tools: TOOLS,
  call,
  onInitialize,
  onClose: shutdown,
  instructions: () => `The coordinator retains planning, steering and acceptance. Use swarm_plan for project experience and proposed waves. For hybrid work use swarm_dispatch for one approved group, delegate its host assignments natively and leave extensive research, implementation and bulk checks to the provider queue. To review and improve existing code from end to end, use the enhance skill. DotSwarm delegates work to a Lead with optional teammates. Handle small jobs directly unless the user requests a swarm. Use brief for extensive reading, build to implement and verify a change, or verify for a separate check when useful. Keep scope narrow and reuse existing checks. Review the summary, openQuestions, ownerQuestions and ledger.open. Answer with swarm_answer, blocking questions first. ${subagentNote()} Give a subagent that works beside a team or checks its result the swarm id: it shares the team ledger through swarm_ledger. Wait with swarm_status wait_ms 300000 to 600000. Call swarm_stop when finished. For many independent pieces of work, queue one job per piece with swarm_queue_add instead of enlarging a team, wait with swarm_queue_status, review each job that has a patch with swarm_review before swarm_queue_merge. swarm_halt stops everything on this machine. Setup runs by itself before the first swarm of a release, which can take a few minutes; only the key needs the user. swarm_doctor reports the state.${dotbot ? ' DotBot skills are available through swarm_find_skills. Pass useful matches to swarm_start as skills.' : ''}`,
});
