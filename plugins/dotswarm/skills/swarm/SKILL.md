---
name: swarm
description: "Use DotSwarm for extensive reading, parallel work, bulk changes, independent verification, or when the user requests it. For a small task, do the work directly. Use hybrid dispatch for extensive execution and native specialists for judgment, design, writing and images."
---

## Choose the smallest complete approach

You are the coordinator. Keep all planning, scope, specialist routing, steering and acceptance with the strongest available session model. Do not hand off overall coordination to a Lead.

For substantial work use `swarm_plan` with workspace and mode. Supply task ids, write_scopes, after dependencies, high_risk flags and specialist choices when useful. Review proposed groups, project trends and lessons as advice. Revise the plan yourself. Launch only the current group. Independent tasks with disjoint files can share a queue. Check and integrate each group before its dependents. If repeated attempts fail for the same reason, change the approach or escalate the specific blocker. For a small, clear change, make it directly and check the result. When the user wants existing code reviewed and improved as a whole, use the `enhance` skill. If the user asks for a swarm, use one even for a small job. Keep architecture, scope, creative choices and final judgment with you.

Give every change a reason in the request or a concrete failure. Reuse the project's patterns. Prefer a direct edit or deletion to adding a layer. Keep required safeguards and project checks intact. Avoid speculative guards, fallback paths, abstractions, dependencies and validation scripts. Once the request is met and verified, stop.

## Hybrid execution

Keep the current session as coordinator throughout. Keep provider model settings separate from the coordinator. Never delegate overall planning, approvals, acceptance or integration to another session.

1. Use `swarm_plan` with task ids, kinds, objectives, relevant context, acceptance_criteria and precise write_scopes for edits. Give dependencies in after. Mark consequential work high_risk. Keep unrelated host context out of provider tasks.
2. Keep architecture and decision tasks here. Use build, refactor, brief and verify for expensive execution, analysis and bulk checks. Use verify with read_only for inspection. Reserve review for independent native judgment. Use design, writing and image for specialist work.
3. For mixed work call `swarm_dispatch` once with only the current approved group. Remove dependencies only after you have verified and integrated them. Pass their relevant outputs to dependent tasks. Dispatch starts the provider jobs immediately. Do not start them again.
4. For host action delegate, use your native agent tool with the returned agent name and assignment. For coordinate, do the work yourself. For image-specification, use an available image tool or request the asset. A blocked response lists pending work that never launched. Resolve the blocker or report the gap.
5. Collect native results. For a host assignment with independentReview, send the actual deliverable to the named reviewer and evaluate the findings before integrating it. Use swarm_queue_status for the returned queueId. Read each swarm_review. If independentReview is present, give the named native reviewer that exact revision, criteria and artifact, then check its findings yourself. If unavailable, independently reproduce the material claims yourself. Include the observed results in independent_evidence. Only the coordinator records a verdict. Request changes on unresolved defects, merge accepted work and test the combined result before releasing the next group.

Use the standalone tools for a single ordinary task, a specific runtime profile or deliberate in-place work. Provider edits use isolated git worktrees; native specialist work runs in the host workspace.

## Choose only the work you need

- **Build** delegates well-specified work such as repeating a pattern across files. Give the team an existing example, file scope, observable outcomes and any required commands. A build swarm verifies its own work.
- **Brief** condenses extensive sources into one document. Supply paths or URLs, confirmed facts, questions the brief should answer and a suitable `brief_words` ceiling. Once started, call `swarm_result` with `wait_ms: 600000` to receive `brief.text`. Avoid duplicating its reading. Check a source line yourself when a decision hinges on it.
- **Verify** is a separate pass for work that needs independent checking or substantial QA. Specify the checks and whether fixes are allowed. Run requested commands and relevant existing checks. A one-off example often suffices. Test rejection of bad input when the gate itself is in scope. A passing result can mean zero edits.
- **Refactor** resolves a supplied audit list while preserving behaviour unless explicitly asked to change it.

For UI work that needs visual review, set `design: true`. The team inspects affected screens at mobile and desktop sizes, and checks them again after fixes. Use `result.screenshots` to judge the result or ask the designer for a verdict.

## Many independent pieces: use a queue, not a bigger team

When the work splits into pieces that do not need each other (the same change across twenty packages, thirty sources to brief, a list of unrelated fixes), do not raise `max_agents`. Call `swarm_queue_add` with one job per piece. Each job becomes one small swarm (isolated in its own worktree for build and refactor in a git repository; brief and verify jobs run in place by default), a few run at a time, and a job whose swarm dies is put back and retried.

- Write each job so it stands alone: an isolated job's swarm cannot see the other jobs or their results, while jobs that run in place share the checkout. Put what every job shares (the pattern to copy, constraints, commands) in the queue's `context` and `acceptance_criteria`, and what is particular in the job.
- Give each job its own files in `write_scopes`. Two jobs that edit the same file produce patches that conflict at merge. A file every job must touch (a shared index, a lockfile) is better left to you after the merge.
- Pieces that depend on each other belong in one swarm, or in a second queue started after the first is merged.
- By default every job is capped: `token_budget` and `max_minutes` have defaults, and a job that hits one is stopped and not retried. `concurrency` defaults to 4.

Then call `swarm_queue_status` with `wait_ms` of 300000 to 600000 and `since_seq` set to the `latestSeq` of your previous call (pass `0` on the first call). It holds through routine progress and says why it woke:

- `question`: `questions` lists the job, swarm id and finding id. Answer with `swarm_answer`, blocking ones first.
- `job-failed`: a job used up its attempts, hit its limit, or was cancelled; its row under `finished` says why. Decide whether to add a corrected job, do it yourself, or leave it.
- `provider-quota`: the DeepSeek account is out of balance. Tell the user; the queue holds its jobs at no cost for ten minutes, then twenty, then thirty if it recurs, and retries after each hold.
- `drained`: nothing is pending or running. Read the `finished` rows (up to 20 at a time, repeat without waiting using latestSeq as since_seq while finishedOmitted is positive), read each patch job with `swarm_review` and record your verdict before calling `swarm_queue_merge`. A merge response with status `review` also lists outstanding swarm ids.
- `halted`, `stopped`, `driven-elsewhere`: nothing more will happen from this session until that changes. `timeout` means `wait_ms` passed; `job-finished` is a wake only with `wake_on: "any"`, when a job finishes while the queue still has work.

`swarm_queue_merge` applies only accepted patches to your checkout in job order and reports `applied` and `conflicts`. A conflicting patch changes nothing. Call it again with `redo_conflicts: true` and those jobs are redone on the checkout as it now stands; wait and merge once more. Then run the project's checks on the merged checkout yourself or with one verify swarm: each job verified only its own piece. Finish with `swarm_queue_stop`.

After a restart, `swarm_queue_status` with no arguments lists the queues; calling it with a `queue_id` whose server is gone takes the queue over and its interrupted jobs are retried.

## Limits and the halt

A swarm with `token_budget` or `max_minutes` is stopped by DotSwarm when it reaches one, after the Lead was told at 80 percent to wrap up. Its status then has phase `stopped` and `stoppedBy` with the reason. Read `swarm_result` for what it finished; continue it with `swarm_resume` and a larger limit only if the remaining work is worth it.

`swarm_start` is refused when the machine's runtime slots are all in use: stop swarms you are finished with, or queue the work.

`swarm_halt` with `on: true` stops every swarm on the machine and lets nothing start. Use it when the user says to stop everything, or when spend or behaviour is plainly out of hand. Tell the user you did, and lift it with `on: false` only when they agree.

## Starting a swarm

Call `swarm_start` with an `objective`, the absolute `workspace` and the mode you need. Include relevant constraints, confirmed facts, applicable commands and files to leave alone in `context` and `acceptance_criteria`. A single task needs no breakdown.

The Lead handles one cohesive task alone. The default `max_agents` allows one optional teammate. Raise it only for distinct parallel assignments or independent review warranted by a specific risk or request. Give parallel workers disjoint write scopes. Never invent work to fill a team.

If `swarm_find_skills` is among your tools, DotBot skills are available. While you write the plan, call it once with all your work units as short task descriptions that name the tools involved, and pass the strong matches to `swarm_start` as `skills` with the work unit each one serves and its `content_hash`. Skip a match whose score is low or whose "not for" note fits your case. The team receives the skill folders and reads them; you do not need to. If the tool is absent, plan as usual.

Brief and verify swarms work in your checkout. In a git repository, build and refactor default to a worktree on branch `swarm/<id>` with your uncommitted changes included. The team leaves its edits uncommitted. After checking the result, use `result.git.apply` to bring the patch into your checkout. If it conflicts, inspect the overlap and preserve existing work. Pass `isolate: false` for direct edits with disjoint write scopes.

The default `permission_mode` is `danger-full-access`. In `workspace-write` or `read-only`, a member that needs to step outside the sandbox asks for approval and waits.

## Reviewing results

A complete report is the Lead's claim. Inspect the actual diff or deliverable, compare checks with acceptance criteria and reproduce consequential claims independently. For high risk, commission an independent verify pass with a concrete counterexample, disjoint from the author. Check its evidence yourself. Never accept an unsupported claim.

Use `swarm_review` with swarm_id alone to read saved evidence. Then provide swarm_id, revision, stage and your evidence. Use verified to record a check pending a decision, accepted to confirm both verification and acceptance, or changes_requested, with a reason when you can name one, to return work. Explain open issues in resolution. Accept only the reviewed revision. Add a short project-specific lesson when useful. Supply attention_minutes and overhead_usd only if known. To update cumulative costs alone, even on an interrupted attempt, pass swarm_id, revision and totals without stage. Review any redone job again. A queue merge requires acceptance for every job with a patch; a job with nothing to apply needs none. Check the combined result afterwards.

Read the Lead's summary, verification, `openQuestions`, `ownerQuestions` and `ledger.open`. Check the scope of the diff and inspect relevant files when the risk or evidence warrants it. Look for unnecessary additions as well as missed requirements. Treat a warning as information. Act on evidence of an in-scope defect. Avoid launching a second swarm just to repeat passing checks.

## Specialist subagents

Use your host's subagent tool to give a specialist the brief, relevant examples and exact files to produce. Hosts may namespace the agents as `dotswarm:<name>`. These agents return paths and a short summary. If one is missing: on Codex, run `swarm_setup` and start a new session; on a host that loads the plugin's own agents, update or reinstall the plugin.

- `dotswarm-designer` handles visual direction, brand, the first instance of a page type and judging screenshots.
- `dotswarm-reviewer` checks a specific revision independently and returns evidence without editing or accepting it.
- `dotswarm-writer` handles prose where voice or persuasion matters.
- `dotswarm-imager` generates raster images from a specification on hosts with image generation.

The designer, reviewer and writer can use the team's own channel. When one works beside a running swarm or checks a swarm's result, put the swarm id in its assignment: it reads that team's findings ledger with `swarm_ledger`, records decisions, warnings, failures and questions there under its own name, and with `to_lead` sends an entry to the Lead as a message (a plain entry waits until the team next reads the ledger, which a Lead working alone may not do before it finishes). What it records shows up for you in `swarm_status` and `ledger.open`, and a question from it is an open question you answer with `swarm_answer`. It informs the team; scope changes are still yours to make with `swarm_steer`, and acceptance is still `swarm_review`. You can use `swarm_ledger` yourself to read a ledger or leave a note for the team without spending a Lead turn.

## Images

The DeepSeek team cannot generate raster images. When a stage needs new images, the swarm writes each image's prompt and specification and tells you where they are (an open question to you). Spawn the `dotswarm-imager` subagent with the path of that specification: it generates each image, saves it where the specification says, and reports pass or fail per image. Then have the swarm verify, crop, and place them. When there is no imager subagent, generate the images yourself if you have an image tool; if you have none, give the user the path of the specification and ask them to supply the images. Say this in the stage's `context` so the team plans for it.

## Owner questions

When a stage stops at an approval gate, `swarm_result.ownerQuestions` holds every question for the owner, numbered and in order. Show them to the user exactly as given, as one numbered list, and wait. Do not page them out of the Lead's report with extra steers.

## While a swarm runs

Call `swarm_status` with `wait_ms` of 300000 to 600000 and `since_finding` set to the `latestId` from your previous call. It blocks until the swarm needs you and says why in `wake`: `plan`, `question`, `failure`, `warnings`, `tool-errors`, `idle`, `stopped` (with `stoppedBy` when a limit or a halt stopped it), `failed`, `detached`, `owned-elsewhere`, or `timeout`. Do not poll and do not sleep between calls. While you wait, do not write status messages to the user; say something only when a call returns with something to report.

- `plan`: check the plan against your intent once. This is the cheapest point to correct drift.
- `question`: answer with `swarm_answer` and the question's finding id. An open question marked `blocking` was asked through the runtime and the member who asked is stopped until you answer, so answer it first: `selected` when it lists options, `text` otherwise. One that begins "Approval:" in a sandboxed swarm takes `decision` `allow` or `reject` for that one operation. Any other open question goes to the Lead as a steer, which `swarm_answer` does for you.
- `failure` or `warnings` that change the plan: one `swarm_steer` with the decision.
- `idle`: the Lead and every teammate have stopped. Call `swarm_result`.
- `failed` with phase `idle`: the Lead's turn ended in a provider error, named in `error`. Fix the cause (a model or setting the provider rejects), then one `swarm_steer` retries; otherwise `swarm_stop`.
- `teammatesOverBudget` in a status: the Lead created more teammates than `max_agents`. DotSwarm has already told it to create no more; steer only if it keeps going.
- Two `timeout` wakes with no task movement: `swarm_inspect` `errors`, then steer or stop.

Never edit files inside a running swarm's write scopes. Use `swarm_steer` for corrections and `swarm_task_add` for a distinct new assignment.

## When a swarm is done

An idle team keeps its runtime open. Once you have a swarm's result and will not steer it again, call `swarm_stop`; for a build swarm whose patch you applied, pass `remove_worktree: true` so its worktree and branch do not pile up. A swarm you may still resume keeps its worktree: stop it without that flag.

## Continuing a job

When a long job needs a fresh session, use `handoff.md` from the swarm directory. It contains the objective, acceptance criteria, steers, summary, open items and brief path when applicable. To address a large list of mechanical audit items, use `swarm_resume` with `mode: "refactor"` and the numbered list as `instruction`.

## If a swarm is detached

After your session restarts, `swarm_list` shows earlier swarms with phase `detached`. Their work on disk and their ledger survive, and so does the Lead's session. Call `swarm_resume` with the swarm id and an `instruction` saying what remains; do not start a fresh `swarm_start` for the same objective. The Lead comes back with its history and its task board and can restart the teammates it needs with their memory intact (`resumed.kind` is `reattached`). If you change `mode` or `design`, or the session cannot be reopened, a new Lead starts from the old board, the ledger, and the last report instead (`resumed.kind` is `seeded`, and `why` says which). Either way, whatever was mid-turn when the runtime stopped was not finished: say in the instruction what to re-verify.

A swarm with phase `owned-elsewhere` is still running in another DotSwarm server process, such as a second session of your host. It cannot be steered, stopped, or resumed from here; leave it to the session that started it, and do not start another swarm in its workspace.

## Setup and failures

The subagents need no DeepSeek key: when there is no key or the harness is missing, keep using the available native specialists, and tell the user that swarms need a key. DotSwarm sets itself up before the first swarm after an install or an update: it installs the pinned DeepSeek Harness into the user's DotSwarm data directory, which can take a few minutes, and the result then has a `setup` note. When it says another swarm is still using the old harness, wait for that swarm or ask before stopping it. When it says a newer release set the computer up, ask the user to start a new session. When the user asks whether DotSwarm is ready, call `swarm_doctor`. If the key is missing, tell the user the key file path from the doctor result and ask them to put `DEEPSEEK_API_KEY=...` in it themselves. Never ask for the key in chat and never write it anywhere. A `failed` phase includes the runtime's stderr tail in `error`.
