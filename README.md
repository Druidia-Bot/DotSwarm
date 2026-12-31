# DotSwarm

**Give your AI a workforce.**

Run your session with the strongest model you have for coordination. It owns the plan, decides what to delegate, challenges the evidence and accepts the result. DotSwarm gives it local teams for research, implementation and independent checks. The host chooses the coordinator model. DotSwarm cannot upgrade or replace it.

## Hybrid execution

Start Codex with your strongest available model, for example `codex --model gpt-6.3-astra`. In Claude Code, use `claude --model opus`. Either host works on its own. DotSwarm never starts another host CLI or changes a model preference.

| Task kind | Who does it |
|---|---|
| `architecture`, `decision` | The session coordinator |
| `build`, `refactor`, `brief`, `verify` | DeepSeek workers with per-job budgets and retries |
| `design`, `writing`, `review` | Native designer, writer or read-only reviewer |
| `image` | Native imager on Codex. Claude Code returns an image specification assignment to the coordinator. |

Try “Use DotSwarm to update checkout, draft the help page in parallel and independently check payment failures before accepting the changes.”

The coordinator can preview the assignments with `swarm_plan`, then submit an independent group to `swarm_dispatch`.

```json
{
  "workspace": "/absolute/path/to/shop",
  "tasks": [
    {"id":"payment","kind":"build","objective":"Preserve the cart after a declined payment.","write_scopes":["src/payments","test/payments"],"acceptance_criteria":["A declined payment preserves all items."],"high_risk":true},
    {"id":"help","kind":"writing","objective":"Explain the approved retry policy.","write_scopes":["docs/retries.md"]}
  ]
}
```

The tool starts one durable queue for DeepSeek jobs and returns a task-to-job mapping. The coordinator starts the returned host assignments with native agent tools. Host prompts stay out of worker instructions. Workers still have workspace access under their runtime permissions. If setup or credentials are missing, `pending` lists jobs that never started. Host-only groups need no key.

Dispatch accepts one ready group at a time. It rejects unresolved dependencies and overlapping writes. Supply verified outputs to later groups as context and remove satisfied dependencies. Edits sent to the provider queue need explicit scopes and a Git checkout; native specialist assignments are carried out directly by the host. Use `verify` with `read_only: true` for inspection. Hybrid briefs run read-only and the server saves the returned text in the swarm directory. For sensitive native assignments, the coordinator follows the returned independent review instructions before integration. The coordinator uses `swarm_review` for provider jobs. High-risk provider jobs require `independent_evidence` before verification or acceptance. The tool records the coordinator's account of the check. It cannot authenticate who performed it.

## Enhance: review and improve existing code

Say “enhance this codebase”, or pick the `enhance` skill (`/dotswarm:enhance` in Claude Code). One request runs the whole process:

| Step | Who | What happens |
|---|---|---|
| 1. Prepare | your session | collects the vision, settled decisions, earlier records and check results, and creates the branch `enhance/<date>` |
| 2. Review | up to 12 DeepSeek reviewers, one angle each | every finding needs an exact line, a concrete failure and the smallest good fix |
| 3. Judge | `dotswarm-judge` | checks the findings against the code and your vision, and sorts them into build now, roadmap, your decision or rejected |
| 4. Build | `dotswarm-builder` | builds only what was accepted, checking and committing one packet at a time |
| 5. Final review | a new `dotswarm-judge` | asks whether the result is correct, good code, ready for growth and true to the vision; problems and new drift go back to the builder once |
| 6. Finish | your session | reruns the checks and gives you the result, with your decisions as one numbered list |

The judge runs on the maker's top model and the builder on the next one down: Fable and Opus in Claude Code, `gpt-6.3-astra` and `gpt-6.2-sol` in Codex. The volume of reading goes to DeepSeek.

The final review is there to keep the code from turning to spaghetti over many runs. It reads the changed files as a whole, not only the diff, and looks for a second way of doing the same job, logic in the wrong place and special cases piling up. Each run also saves a short map of the code: which part owns what, and the one accepted way to do each recurring job. The next run is measured against it.

Add a folder or feature to focus the run. Say “quick” for about five reviewers, “review only” to stop after the judge, or “pause after judging” to approve the plan before anything is built. The verdicts are saved in the project (`docs/enhance/` unless it keeps such reports elsewhere), so a later run does not raise rejected ideas again. Enhance needs a git repository and a DeepSeek key. It never merges, pushes or deploys.

## From a plan to an accepted result

For example, say “Update checkout and receipts in parallel, then verify a purchase across both. Have an independent reviewer try a failed payment.” The coordinator can call `swarm_plan` with an absolute workspace, mode and these tasks.

```json
[
  {"id":"checkout","write_scopes":["src/checkout"]},
  {"id":"receipts","write_scopes":["src/receipts"]},
  {"id":"purchase","after":["checkout","receipts"],"read_only":true,"high_risk":true}
]
```

Declare ordering with `after`, including when a reader must see a specific edit. The planner groups disjoint paths and separates dependencies, unknown writes and potential overlaps. It proposes a queue for independent work, identifies specialist assignments and flags high-risk tasks and sensitive paths for a separate check (a review task already is that check). Specialist work stays with the host. A single remaining assignment can run alongside a specialist without a queue. Only the coordinator launches work. Integrate each group before starting the next one. Hybrid dispatch passes explicit read-only requests through to the runtime. Standalone calls use their own permission settings.

A complete five-section report means the Lead finished reporting. For a queue job, read `swarm_review` with its `swarm_id` to see the criteria, checks, open findings and artifact paths. For a single run, `swarm_result` also returns the review revision. Check the evidence. Call `swarm_review` again with that id, `revision`, a specific `evidence` statement and a `stage`.

- `verified` records the coordinator's check without authorizing merge.
- `accepted` records verification and approval together. Explain remaining issues in `resolution`. This authorizes merging that exact queue patch. It grants no permission to publish or deploy.
- `changes_requested` holds the patch. Optionally include a reason and a short lesson. Steer an active swarm or submit a corrected job. A requested correction requires a fresh revision.

Queue patches require acceptance from 1.13. Queues run by an earlier release lack review records. Inspect their saved patches manually or rerun those jobs. The server checks isolated queue paths against declared workspace-relative files, directories or globs and rejects changes outside them. This checks the diff at review time. In-place work has already changed the workspace and has no patch gate. The coordinator judges evidence and runs integrated checks. A recorded verdict alone cannot establish correctness.

### Local experience

`swarm_plan` also works with just workspace and mode. It summarizes the latest 500 project results across modes, filtered to that mode, with solo and team medians, recurring problems and lessons supplied by the coordinator. Use `attention_minutes` and `overhead_usd` for cumulative supervision time and cost per swarm id. To update only costs, including on interrupted runs, pass the id, revision and totals without a stage. Steering retires a verdict and retains the totals. Resuming creates a separate run. Cost per accepted result includes unaccepted work in the window. Unknown inputs stay unknown. These descriptive figures depend on task mix.

Each collected report and its decision are saved together in `review.json`. An interrupted attempt can record metrics alone. Strategy advice compares accepted runs only. The local `experience` directory stores compact project summaries keyed by the real workspace path. Keep lessons free of secrets. They are shown to the coordinator, never injected as instructions into a team. No hosted service, account or new runtime dependency is needed.

## How it works

DotSwarm lets the model running your session (the coordinator) delegate work to inexpensive DeepSeek Flash agents in the DeepSeek Harness (`dsh`). The coordinator can handle small changes directly or start a swarm to condense sources, implement a spec, verify a result, or work through an audit. Codex subagents handle specialist work, including independent checks by `dotswarm-reviewer`. Use `dotswarm-designer` for visual design, `dotswarm-imager` for image generation, and `dotswarm-writer` for persuasive prose. The `enhance` skill uses `dotswarm-judge` and `dotswarm-builder`.

The subagents are plain agents of the host, so DotSwarm is useful with or without a DeepSeek key: without one you get the subagents and the skill that routes work to them, and the swarm tools start working as soon as you add a key.

```
Codex or Claude Code session = the coordinator
  ├─ plugin: dotswarm  (swarm and enhance skills + zero-dependency MCP server)
  │    ├─ one dsh runtime per swarm   (profile "swarm" = dsh-base + sdk-app, Team mode on)
  │    │    ├─ Team Lead (Flash)       works solo or delegates, reviews, reports
  │    │    ├─ teammates (Flash)       optional, each with a specific assignment
  │    │    ├─ task board + messages   upstream Agent Teams (durable, in the Lead session log)
  │    │    └─ findings ledger         DotSwarm, over MCP, one JSONL per swarm
  │    ├─ job queues                   one swarm per job, a few at a time, leased and retried
  │    └─ machine-wide limits          runtime slots, token and time caps, provider hold, halt switch
  └─ subagents (installed with the plugin, own context, no DeepSeek needed)
       ├─ dotswarm-designer  taste: direction, design systems, brand, first instances
       ├─ dotswarm-imager    generates images from a written specification on Codex
       ├─ dotswarm-reviewer  checks evidence and challenges assumptions
       ├─ dotswarm-writer    prose people read
       ├─ dotswarm-judge     rules on findings and reviews the result, for enhance
       └─ dotswarm-builder   builds the accepted plan, for enhance
```

## Install

Requirements on the machine running Codex: Node.js 24.22.3 or a newer 24.x, or 26.13.1 or newer (the DeepSeek Harness requires it; Node 25 is refused), git, and npm. A DeepSeek API key is needed for the swarms; the subagents work without one.

In the Codex desktop app: **Plugins > Add > Add a marketplace**, paste `https://github.com/Druidia-Bot/DotSwarm`, then install **DotSwarm**.

With the Codex CLI on Windows:

```powershell
irm https://raw.githubusercontent.com/Druidia-Bot/DotSwarm/main/install-codex.ps1 | iex
```

On macOS or Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/Druidia-Bot/DotSwarm/main/install-codex.sh | sh
```

That is all the subagents need: they install themselves into `~/.codex/agents` the first time the plugin's server starts, and work with no key and no further setup.

Swarms need the DeepSeek side: a key, and npm on your `PATH`. The rest sets itself up. Before the first swarm, DotSwarm installs the pinned DeepSeek Harness into your local data directory (`%LOCALAPPDATA%\DotSwarm` on Windows, `~/.dotswarm` elsewhere; override with `DOTSWARM_HOME`), which can take a few minutes. To do that ahead of time, ask it to set DotSwarm up. Put your key in this file:

```
<data dir>/dsh-home/.env
DEEPSEEK_API_KEY=...
```

`swarm_doctor` confirms everything, including which subagents are installed. On Claude Code, add the same repository as a marketplace and install the plugin:

```
/plugin marketplace add Druidia-Bot/DotSwarm
/plugin install dotswarm@dotswarm
```

To update it later, run `claude plugin marketplace update dotswarm` and `claude plugin update dotswarm@dotswarm`, then restart Claude Code. The plugin provides five agents there: `dotswarm:dotswarm-designer`, `dotswarm:dotswarm-writer`, `dotswarm:dotswarm-reviewer`, `dotswarm:dotswarm-judge` and `dotswarm:dotswarm-builder`.

## Updating

Codex keeps its own copy of the plugin, so new releases do not arrive on their own. Close every Codex window and session first; a running one holds the old copy open and the install reports `Access is denied`. Then, with the Codex CLI:

```sh
codex plugin marketplace upgrade dotswarm
codex plugin add dotswarm@dotswarm
```

Then start a new Codex session; open sessions keep the old version. The first swarm brings the DeepSeek Harness and the swarm profile up to date by itself, once per release. It waits when another session is already doing that, and does not replace the harness while a swarm is running on the old one. Close sessions that were open before the update: from 1.14.0 on an older session leaves a newer setup alone, but a 1.13 one may put its own harness back. Release 1.14.0 moves to a harness that needs Node 24.22.3 or a newer 24.x, or Node 26.13.1 or newer; if `swarm_doctor` reports an unsupported Node, update Node first. In the desktop app, remove the DotSwarm marketplace under **Plugins** and add it again. `codex plugin list` shows the installed version; compare it with the [latest release](https://github.com/Druidia-Bot/DotSwarm/releases).

## What the coordinator gets

| Tool | Purpose |
|---|---|
| `swarm_plan` | propose independent groups and inspect project experience |
| `swarm_dispatch` | launch one group of worker jobs and return host assignments |
| `swarm_review` | read evidence and record the coordinator’s verdict for a revision |
| `swarm_start` | `mode` `brief` (read and condense into `brief.md`), `build` (work a spec fully determines), `verify` (check, fix mechanical defects, escalate judgment), or `refactor`; objective, plan, acceptance criteria, context packet, absolute workspace, `max_agents`, `isolate`, `design`, `brief_words`, model and effort; `token_budget` and `max_minutes` are limits DotSwarm enforces by stopping the runtime |
| `swarm_status` | compressed state; `wait_ms` blocks until the swarm needs you (plan, question, failure, warning or tool-error burst, idle/stopped/failed) and `wake` names the reason; idle means the Lead and every teammate have stopped; `wake_on: "any"` wakes on every change; `since_finding` returns only new ledger entries; lists open questions (those marked `blocking` have a team member stopped on them), filtered tool errors, and a cost line |
| `swarm_answer` | answer an open question by its finding id: a question a member asked through the runtime is answered straight back to that member (`selected` for options, `text` otherwise), an approval request from a sandboxed swarm takes `decision` allow or reject for one operation, and any other open question goes to the Lead as a steer |
| `swarm_steer` | one instruction to the Lead, delivered as its next turn and immediately as a ledger entry |
| `swarm_task_add` | hand the Lead a new board task instead of editing the workspace yourself |
| `swarm_inspect` | drill into `tasks`, `findings`, `roster`, `mail` (messages members sent each other), `errors`, `lead`, `member:<name>`, `events`, `prompts` |
| `swarm_ledger` | the team's shared findings ledger from outside the team: read it (`since` for only newer entries), or record a discovery, warning, failure, decision, question or result under your own name; `to_lead` also delivers the entry to the Lead as its next turn. The designer, reviewer and writer subagents use it when their assignment names a swarm id |
| `swarm_result` | `review.revision` for complete reports, the Lead's report split into Summary, Changes, Verification, Unresolved, Handoff; `ledger.open` (warnings and failures nobody answered); `readFirst` (changed gates, scripts, config, schema, forms, auth); `git diff --stat`; for a swarm in a worktree, `git.patch` (one patch of everything the team changed) and `git.apply` (the command that applies it to your checkout); `ownerQuestions` (every question for the owner at an approval gate, numbered and complete); and writes `handoff.md` so the next stage can start in a fresh session |
| `swarm_stop` | shut the runtime down; workspace changes stay. `remove_worktree: true` also deletes the swarm's worktree and branch once its patch is applied |
| `swarm_resume` | Continue a detached or finished swarm in the same workspace. With mode and design unchanged, the Lead can reopen its session and restart any teammates it still needs. If the session cannot reopen or either setting changes, a new Lead gets the previous board, ledger, and last report. `resumed` says which happened and why. An idle swarm is stopped first. A swarm another live server owns cannot be resumed here. `token_budget` and `max_minutes` replace the limits for the continuation, which is how a swarm stopped at its budget carries on. |
| `swarm_queue_add` | run many independent jobs as swarms in parallel: one small swarm per job (each build or refactor job in its own worktree), `concurrency` at a time, retried up to `max_attempts`, each capped by `token_budget` and `max_minutes`; `brief_words` sets the length of each brief; omit `queue_id` to create a queue, pass it to add jobs |
| `swarm_queue_status` | compressed state of a queue; `wait_ms` blocks until it needs you and `wake` names the reason (`question`, `job-failed`, `provider-quota`, `drained`, `halted`, `stopped`, `driven-elsewhere`, `timeout`, and with `wake_on: "any"` also `job-finished`); `since_seq` reports each ended job once, 20 rows at most per call; called with a `queue_id` whose server process is gone, it takes the queue over |
| `swarm_queue_merge` | apply accepted jobs' patches to the checkout, checked one at a time so a patch that does not fit changes nothing and is listed with its reason; `redo_conflicts` sends those jobs back to be redone on the merged checkout |
| `swarm_queue_stop` | cancel every job that has not finished, stop the running swarms, and optionally remove job worktrees; finished jobs keep their patches |
| `swarm_halt` | the kill switch: stops every swarm in every DotSwarm server process on the machine and lets nothing start until it is lifted |
| `swarm_list` | the most recent swarms (25 unless `limit` says otherwise), including detached ones and `owned-elsewhere` ones still running in another server process |
| `swarm_setup`, `swarm_doctor` | set the runtime up now instead of with the next swarm; report health |

### How much work to delegate

The bundled `swarm` skill lets the coordinator choose just the mode it needs. For example, a `build` swarm can make and verify a change in one run. A separate `verify` swarm is optional.

For one cohesive task, the Lead works alone and skips the task board. `max_agents` sets the teammate budget, excluding the Lead. It defaults to **1** and can go up to **7**. The Lead brings in teammates for independent work that can run in parallel, or for a second review when requested or warranted by risk.

The swarm runs the requested checks and relevant existing project checks. A warning alone doesn't call for a code change. Add a validator, fallback, or other permanent code only when a requirement or a demonstrated failure calls for it.

For visual review, set `design: true`. The swarm inspects affected screens at 390x844 and 1440x900, captures them again after fixes, and keeps screenshots outside the repository.

In a git repository, `brief` and `verify` run in your checkout by default. The `build` and `refactor` modes default to a worktree under the data directory on branch `swarm/<id>`. The worktree starts from your checkout as it stands, including uncommitted changes, deletions, and untracked files, but excluding ignored files. DotSwarm commits that starting point on the swarm branch. The team leaves its own edits uncommitted. Use the `git apply` command from `swarm_result` to bring those edits into your checkout from `changes.patch`. Then `swarm_stop` with `remove_worktree: true` deletes the worktree and the branch. Pass `isolate: false` to work directly in the checkout.

### Running many swarms at once

A team stays small on purpose: a Lead and up to seven teammates on one checkout is where coordination still works. To put dozens of agents on a job, run many small swarms instead of one large team. `swarm_queue_add` takes a list of jobs that do not need each other and runs one swarm per job:

- **Queue.** Jobs live in `<data dir>/queues/<id>/queue.json`. A job is leased to the server process running it and the lease is renewed while its swarm is alive. When the swarm's runtime dies the job goes back and is tried again, up to `max_attempts` (default 2); a retry continues in the same worktree (or checkout, when the job runs in place), reopening the previous attempt's Lead session when it can, so work on disk is kept. When the server process itself goes away the leases expire within a minute, and the next session to call `swarm_queue_status` with its `queue_id` takes the queue over. A job that spent its token or time limit is not retried.
- **Fan-out.** `concurrency` (default 4) swarms run at once, up to the machine's limit on open runtimes (8; raise it with `DOTSWARM_MAX_SWARMS` when the computer has the memory for more). In a git repository each build or refactor job works in its own worktree by default (`isolate: false` works in place) and is told which paths are its own (`write_scopes`), so the patches apply side by side; `brief` and `verify` jobs run in place by default. A finished swarm has its result recorded and its runtime stopped, and the next job starts.
- **Merge.** `swarm_queue_merge` applies accepted patches to your checkout in job order. Each is checked before it is applied, so one that does not fit leaves the checkout untouched and is listed with the reason and the path of its patch. With `redo_conflicts` those jobs go back into the queue and are redone on the checkout as it stands after the merge. Nothing is committed, and a job whose changes could not be collected keeps its worktree.
- **Waiting.** `swarm_queue_status` with `wait_ms` holds the coordinator through routine progress, as `swarm_status` does for one swarm. A question from any job is answered with `swarm_answer`, using the swarm id and question id the status lists.

### Limits DotSwarm enforces

The harness has no token cap, no teammate cap, and no request throttle of its own, and a line in the Lead's prompt is not a limit. These are enforced by the server process that owns each runtime:

| Limit | Default | What happens |
|---|---|---|
| `token_budget` per swarm | none for `swarm_start`; 200 million per queue job | counts every token the team puts through the provider (prompt, cached prompt, output). At 80 percent the Lead is told to wrap up; at the limit the runtime is stopped and `stoppedBy` says why. `swarm_resume` continues it, with a larger budget if you give one |
| `max_minutes` per swarm | none for `swarm_start`; 120 per queue job | counts time spent working, not time sitting finished or waiting for an answer |
| open runtimes on the machine | 8 (`DOTSWARM_MAX_SWARMS`) | counted across every DotSwarm server process. `swarm_start` is refused when they are all in use; a queue waits for a free one |
| provider pushback | automatic | a rate limit reported by any swarm holds new jobs back for 20 seconds (doubling each time it recurs, to 160 at most) and halves queue concurrency each time, until DeepSeek has been quiet for ten minutes. An empty balance holds new jobs for ten minutes, then twenty, then thirty, and costs the waiting jobs no attempts |
| teammates per swarm | `max_agents` | the harness cannot refuse a teammate, so the Lead is told once, by DotSwarm, when it goes over; a `token_budget`, when set, bounds what an oversized team can spend |
| halt | off | `swarm_halt` with `on: true`, or `npm run halt` in `plugins/dotswarm`, stops every running swarm on the machine within seconds and refuses every start until `swarm_halt` with `on: false` or `npm run unhalt`. Work on disk stays and queued jobs keep their place |

Set `DOTSWARM_TOKEN_BUDGET` and `DOTSWARM_MAX_MINUTES` to give every new swarm a default limit, including ones started with `swarm_start`; `swarm_resume` keeps the previous limit unless you pass a new one. The defaults for queue jobs come from 243 real swarm logs: half used under 32 million tokens, nine in ten under 140 million, and almost all of that is cached prompt reads.

### Optional: DotBot skills

DotSwarm works fully on its own. When the DotBot client is installed and a DotBot key is configured, the coordinator also gets vetted, signed skills for the team:

- `swarm_find_skills` searches the DotBot catalog once per work unit while the coordinator plans, and `swarm_start` accepts `skills: [{ id, work_unit, content_hash }]`.
- Each assigned skill is downloaded and verified by the DotBot client into the swarm's directory (`<data dir>/swarms/<id>/skills/`, never the workspace), its id and content hash are recorded in the findings ledger, and the Lead is told to put the skill folder in the description of every task for that work unit.
- `swarm_resume` fetches the same versions again by content hash; if that fails, it reuses the previous swarm's verified copy when it is still on disk.
- Anything that goes wrong (no client, no key, network, a slow search, a skill that fails verification) is noted and the swarm runs exactly as it would without DotBot. `swarm_doctor` reports whether DotBot is connected and, if not, why.

DotSwarm ships none of DotBot's code. It looks for the client library at `DOTSWARM_DOTBOT_CLIENT` (the client folder or its `index.mjs`), then at a `dotbot` plugin beside this one in the same marketplace, and reads the key the way the client does (`DOTBOT_API_KEY` or the client's config file).

## Subagents: taste and images

A swarm is cheap and thorough, but it cannot generate images and its taste is weaker than a frontier model's. On Codex, the plugin's server installs six lean subagents in your Codex home (`~/.codex/agents`) to cover that:

| Agent | Model | For |
|---|---|---|
| `dotswarm-reviewer` | `gpt-6.3-astra`, high | read-only independent review of a specific revision |
| `dotswarm-designer` | `gpt-6.3-astra`, medium | visual direction, design systems, logo and brand, the first instance of each page or screen type, judging finished screens from their screenshots |
| `dotswarm-imager` | `gpt-6-luna`, low | generating raster images from a written specification |
| `dotswarm-writer` | `gpt-6.2-sol`, high | prose people read where voice and persuasion matter |
| `dotswarm-judge` | `gpt-6.3-astra`, high | the enhance skill: ruling on review findings, and the final review |
| `dotswarm-builder` | `gpt-6.2-sol`, high | the enhance skill: building the accepted plan |

Each starts lean (memories, app guidance and the skills catalog are off) and returns paths and a summary, never content. The designer, reviewer and writer keep plugins on so they can reach `swarm_ledger`: when an assignment names a swarm id, they read that team's findings ledger, record decisions, warnings, failures and questions in it under their own name, and can send an entry to the Lead as a message. The imager, judge and builder run without plugins.

To use other models, put your choices in `<data dir>/agents.json`; they are applied every time the agents are refreshed, so they survive updates while the instructions keep improving:

```json
{
  "dotswarm-designer": { "model": "gpt-6.2-sol", "reasoning_effort": "xhigh" },
  "dotswarm-writer": { "model": "gpt-6.1-terra" }
}
```

Do not edit the `model` line of a managed file: the next server start restores it. To take a file over completely, remove its `# managed-by: dotswarm` line and DotSwarm will leave it alone.

On Claude Code the judge (`fable`), the designer, reviewer and builder (`opus`) and the writer (`sonnet`) ship as plugin agents in `plugins/dotswarm/agents/*.md`, and nothing is written to a Codex home. Each has a fixed list of tools. The designer and writer get files, the shell, web search and fetch, and `swarm_ledger`, so they cannot start or stop a swarm or use your other connected tools.

## What is ours and what is upstream

| Piece | Owner |
|---|---|
| Agent loop, tools, sandbox, sessions and their resume, the task board, named subagents, `send_message`, `wait_agent`, web search | DeepSeek Harness (`@deepseek-ai/dsh`, pinned, installed into the data directory at setup); Agent Teams is part of its base bundle |
| Stdio JSON-RPC client for the harness SDK protocol, including the questions and approval requests the runtime sends back | `src/dsh-client.mjs` |
| Hybrid routing, native handoffs and scheduling | `src/hybrid.mjs`, `src/planning.mjs` |
| Review records and local project experience | `src/outcomes.mjs` |
| One swarm: its runtime, prompts and enforced limits; which swarms start and how one is continued | `src/swarm.mjs`, `src/swarm-manager.mjs` |
| What a swarm's events say, its record on disk, its status and result | `src/swarm-state.mjs`, `src/swarm-record.mjs`, `src/swarm-report.mjs` |
| Worktrees and patches, the team's questions, when a wait wakes the coordinator | `src/worktree.mjs`, `src/questions.mjs`, `src/attention.mjs` |
| Job queue with leases and retries; the runner that turns jobs into swarms and merges their patches | `src/queue.mjs`, `src/queue-runner.mjs` |
| Machine-wide limits: runtime slots, provider hold, halt switch | `src/control.mjs`, `src/lock.mjs` |
| Lead prompt, worker protocol, review standard, quality bar, brief, verify, design, and refactor sections, report format | `src/prompt.mjs` |
| Result digest, risky-file list, and `handoff.md` | `src/digest.mjs` |
| Findings ledger and its MCP server | `src/findings.mjs`, `src/findings-server.mjs` |
| Minimal MCP stdio server | `src/mcp.mjs` |
| Profile generation, setup, doctor | `src/profile.mjs`, `src/setup.mjs` |

## Privacy and cost

The generated harness home disables telemetry, the upstream session-log contributor, and plugin-inventory contributions. The team works from the instruction files of the workspace it is given (`AGENTS.md`, `CLAUDE.md`); it does not load your personal instructions or skills from `~/.agents`, because its agents home is an empty directory inside the data directory.

A team runs with full access by default and reads material nobody has vetted, so it does not inherit your secrets. Environment variables whose names look like credentials (`KEY`, `PAT`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIALS` as a word in the name, as in `OPENAI_API_KEY` or `GH_PAT`), and those whose value is a URL with a password in it (other than the standard proxy variables), are withheld from the runtime; only `DEEPSEEK_API_KEY` passes. If a build the team runs needs one (an `NPM_TOKEN` for a private registry, a deploy token), name it in `DOTSWARM_ENV_ALLOW` as a comma-separated list, or set it to `*` to pass everything as before. `swarm_doctor` lists the names it withholds, never the values. Each swarm writes `<data dir>/swarms/<id>/` with the Lead prompt, an `events.jsonl` of every runtime notification, the findings ledger, screenshots, and its state. Each queue writes `<data dir>/queues/<id>/queue.json`, and `<data dir>/control/` holds the halt switch, one small file per open runtime, and the provider hold.

DeepSeek charges for each team member, and a queue multiplies that by its concurrency; see [Limits DotSwarm enforces](#limits-dotswarm-enforces) for the caps and the halt switch. Its web searches carry no per-search fee. To limit the coordinator's cost, the skill encourages working in batches, reading summaries, and waiting on `swarm_status` instead of polling. Set `DOTSWARM_PRICE_INPUT_PER_M` and `DOTSWARM_PRICE_OUTPUT_PER_M` (USD per million tokens) for a dollar estimate in the cost line, and `DOTSWARM_PRICE_CACHE_READ_PER_M` to include prompt tokens served from the provider cache, which bill at their own lower rate.

## Development

```bash
cd plugins/dotswarm
npm install            # test dependencies only
npm test               # fake runtime: client, folding, findings server, plugin launcher, swarm lifecycle, questions, approvals, resume, limits, queues
npm run halt           # the kill switch from outside any session; npm run unhalt lifts it
npm run setup          # real dsh into the data directory
npm run doctor
npm run smoke:live     # spends tokens: one-teammate swarm creating a file in a temp dir, then stopped and reopened
npm run monitor        # replay any swarm's log from outside the server
```

## Known limits

- A worktree starts without anything git ignores: `node_modules`, build output, and `.env` files are not copied, so a build swarm installs dependencies before it can build.
- An idle team keeps its runtime open until `swarm_stop` or the end of the session; worktrees and `swarm/<id>` branches stay until `swarm_stop` with `remove_worktree: true`.
- A team is one process on one shared checkout, with advisory write scopes and no automatic release of a board task its owner abandoned; that is why fan-out goes through a queue of small swarms, where a job is leased and comes back when its swarm dies. The harness itself is a release candidate, pinned to the exact version this release was tested with.
- A queue runs on this one machine. Every swarm is a Node process; in a git repository each isolated swarm gets its own worktree (the default for build and refactor), and a worktree starts without `node_modules`, so the practical ceiling is memory and disk well before the limit on open runtimes. Queues, leases, and limits are files in the data directory: they coordinate the server processes on one computer, not several computers.
- Isolated queue jobs cannot see each other; jobs that run in place share the checkout. Work where one piece needs another's result belongs in one swarm, or in a second queue after the first is merged.
- A limit is checked as usage is reported, so a swarm overshoots its token budget by the responses already in flight. A stopped swarm keeps what it wrote but no turn that was running continues.
- Provider throttling is reactive: DotSwarm cannot meter the harness's requests, so its queues start fewer swarms after DeepSeek pushes back rather than preventing the pushback. Inside a runtime the harness retries a throttled request itself.
- No mid-turn cancel exists in the SDK protocol; `swarm_stop` ends the runtime. Inside a team the Lead can stop one teammate's turn.
- A restart ends every turn that was running. The reopened Lead has its history, the board, and the ledger, and can restart a teammate with a message. When the session cannot be reopened, or you change the mode or the design flag, a new Lead is seeded from the old record instead.
- The harness has no teammate limit to set, so `max_agents` cannot be refused at the moment a Lead exceeds it. DotSwarm tells the Lead once, `swarm_status` reports it, and a token or time limit, when set, is the hard stop.
- The default permission mode is full access; the objective's boundaries are what keep the team out of other repositories. `workspace-write` is usable but costs coordinator turns. Measured on Windows with harness 0.2.2-rc.5: a native binary such as esbuild runs inside the sandbox, `npm install` needs one approval because npm's cache is outside the workspace, and a Node script that starts a child process through `cmd.exe` is still refused (`spawnSync cmd.exe EPERM`), which breaks test runners and build tools that work that way. Each approval is a question to the coordinator, answered with `swarm_answer`.
