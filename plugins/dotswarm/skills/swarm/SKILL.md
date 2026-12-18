---
name: swarm
description: "Use DotSwarm for extensive reading, parallel work, bulk changes, independent verification, or when the user requests it. For a small task, do the work directly. Specialist subagents handle design, persuasive writing and image generation."
---

## Choose the smallest complete approach

You are the coordinator. For a small, clear change, make it directly and check the result. If the user asks for a swarm, use one even for a small job. Keep architecture, scope, creative choices and final judgment with you.

Give every change a reason in the request or a concrete failure. Reuse the project's patterns. Prefer a direct edit or deletion to adding a layer. Keep required safeguards and project checks intact. Avoid speculative guards, fallback paths, abstractions, dependencies and validation scripts. Once the request is met and verified, stop.

## Choose only the work you need

- **Build** delegates well-specified work such as repeating a pattern across files. Give the team an existing example, file scope, observable outcomes and any required commands. A build swarm verifies its own work.
- **Brief** condenses extensive sources into one document. Supply paths or URLs, confirmed facts, questions the brief should answer and a suitable `brief_words` ceiling. Once started, call `swarm_result` with `wait_ms: 600000` to receive `brief.text`. Avoid duplicating its reading. Check a source line yourself when a decision hinges on it.
- **Verify** is a separate pass for work that needs independent checking or substantial QA. Specify the checks and whether fixes are allowed. Run requested commands and relevant existing checks. A one-off example often suffices. Test rejection of bad input when the gate itself is in scope. A passing result can mean zero edits.
- **Refactor** resolves a supplied audit list while preserving behaviour unless explicitly asked to change it.

For UI work that needs visual review, set `design: true`. The team inspects affected screens at mobile and desktop sizes, and checks them again after fixes. Use `result.screenshots` to judge the result or ask the designer for a verdict.

## Starting a swarm

Call `swarm_start` with an `objective`, the absolute `workspace` and the mode you need. Include relevant constraints, confirmed facts, applicable commands and files to leave alone in `context` and `acceptance_criteria`. A single task needs no breakdown.

The Lead handles one cohesive task alone. The default `max_agents` allows one optional teammate. Raise it only for distinct parallel assignments or independent review warranted by a specific risk or request. Give parallel workers disjoint write scopes. Never invent work to fill a team.

If `swarm_find_skills` is among your tools, DotBot skills are available. While you write the plan, call it once with all your work units as short task descriptions that name the tools involved, and pass the strong matches to `swarm_start` as `skills` with the work unit each one serves and its `content_hash`. Skip a match whose score is low or whose "not for" note fits your case. The team receives the skill folders and reads them; you do not need to. If the tool is absent, plan as usual.

Brief and verify swarms work in your checkout. In a git repository, build and refactor default to a worktree on branch `swarm/<id>` with your uncommitted changes included. The team leaves its edits uncommitted. After checking the result, use `result.git.apply` to bring the patch into your checkout. If it conflicts, inspect the overlap and preserve existing work. Pass `isolate: false` for direct edits with disjoint write scopes.

The default `permission_mode` is `danger-full-access`. In `workspace-write` or `read-only`, a member that needs to step outside the sandbox asks for approval and waits.

## Reviewing results

Read the Lead's summary, verification, `openQuestions`, `ownerQuestions` and `ledger.open`. Check the scope of the diff and inspect relevant files when the risk or evidence warrants it. Look for unnecessary additions as well as missed requirements. Treat a warning as information. Act on evidence of an in-scope defect. Avoid launching a second swarm just to repeat passing checks.

## Specialist subagents

Use your host's subagent tool to give a specialist the brief, relevant examples and exact files to produce. Hosts may namespace the agents as `dotswarm:<name>`. These agents return paths and a short summary. If one is missing, run `swarm_setup`.

- `dotswarm-designer` handles visual direction, brand, the first instance of a page type and judging screenshots.
- `dotswarm-writer` handles prose where voice or persuasion matters.
- `dotswarm-imager` generates raster images from a specification on hosts with image generation.

## Images

The DeepSeek team cannot generate raster images. When a stage needs new images, the swarm writes each image's prompt and specification and tells you where they are (an open question to you). Spawn the `dotswarm-imager` subagent with the path of that specification: it generates each image, saves it where the specification says, and reports pass or fail per image. Then have the swarm verify, crop, and place them. When there is no imager subagent, generate the images yourself if you have an image tool; if you have none, give the user the path of the specification and ask them to supply the images. Say this in the stage's `context` so the team plans for it.

## Owner questions

When a stage stops at an approval gate, `swarm_result.ownerQuestions` holds every question for the owner, numbered and in order. Show them to the user exactly as given, as one numbered list, and wait. Do not page them out of the Lead's report with extra steers.

## While a swarm runs

Call `swarm_status` with `wait_ms` of 300000 to 600000 and `since_finding` set to the `latestId` from your previous call. It blocks until the swarm needs you and says why in `wake`: `plan`, `question`, `failure`, `warnings`, `tool-errors`, `idle`, `stopped`, `failed`, `detached`, `owned-elsewhere`, or `timeout`. Do not poll and do not sleep between calls. While you wait, do not write status messages to the user; say something only when a call returns with something to report.

- `plan`: check the plan against your intent once. This is the cheapest point to correct drift.
- `question`: answer with `swarm_answer` and the question's finding id. An open question marked `blocking` was asked through the runtime and the member who asked is stopped until you answer, so answer it first: `selected` when it lists options, `text` otherwise. One that begins "Approval:" in a sandboxed swarm takes `decision` `allow` or `reject` for that one operation. Any other open question goes to the Lead as a steer, which `swarm_answer` does for you.
- `failure` or `warnings` that change the plan: one `swarm_steer` with the decision.
- `idle`: the Lead and every teammate have stopped. Call `swarm_result`.
- `failed` with phase `idle`: the Lead's turn ended in a provider error, named in `error`. Fix the cause (a model or setting the provider rejects), then one `swarm_steer` retries; otherwise `swarm_stop`.
- `teammatesOverBudget` in a status: the Lead spawned more teammates than `max_agents`. Steer it to finish with the teammates it has.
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

The subagents need no DeepSeek key: when there is no key or the harness is missing, keep using `dotswarm-designer`, `dotswarm-imager`, and `dotswarm-writer`, and tell the user that swarms need a key. When a tool says setup is needed, or the user asks whether DotSwarm is ready, call `swarm_doctor`. If the runtime is missing, call `swarm_setup`; it installs the pinned DeepSeek Harness into the user's DotSwarm data directory. If the key is missing, tell the user the key file path from the doctor result and ask them to put `DEEPSEEK_API_KEY=...` in it themselves. Never ask for the key in chat and never write it anywhere. A `failed` phase includes the runtime's stderr tail in `error`.
