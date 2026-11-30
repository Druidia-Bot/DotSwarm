// Prompt composition: what the Team Lead receives from the coordinator, and the standing
// protocol every teammate must be given. The coordinator manages state, not conversation,
// so the Lead is told exactly how to report so swarm_result stays compact.

export const REPORT_HEADINGS = ['Summary', 'Changes', 'Verification', 'Unresolved', 'Handoff'];

export const WORKER_PROTOCOL = `TEAM PROTOCOL (give this to every teammate verbatim)
Before starting:
- Call team_task_list and team_task_get for your assigned task. Claim it with team_task_update action=claim and expected_revision set to the current revision.
- Call mcp__findings__list_findings for your scope before touching code. Later calls pass since with the last id you saw.
While working:
- Keep your task's write scopes. If you must touch files outside them, message the lead first.
- Record discoveries that affect other tasks, warnings, and failures with mcp__findings__record_finding (author = your teammate name). Do not record routine progress.
- Message a teammate directly with send_message (agent = the name list_agents shows) only when they need information from you. Do not send status chatter.
When blocked:
- Message the teammate who can unblock you; if none can, message the lead with the exact blocker and evidence.
When finished:
- Run the verification named in your task. Complete the task with team_task_update action=complete only after verification passed or you have recorded the failure as a finding.
- Send the lead one message with send_message agent=lead: what changed, files changed, tests run with results, unresolved concerns. Completing a task wakes nobody; this message is what tells the lead you are done.`;

function bullet(items) {
  return items.map((item) => `- ${item}`).join('\n');
}

/**
 * @param {object} spec
 * @param {string} spec.swarmId
 * @param {string} spec.objective
 * @param {string} [spec.plan]
 * @param {string[]} [spec.acceptanceCriteria]
 * @param {string} [spec.context]
 * @param {number} spec.maxAgents
 * @param {string[]} [spec.roles]
 * @param {string} spec.workspace
 * @param {boolean} [spec.isolated]
 */
/**
 * Section handed to the Lead of a resumed swarm: what the previous team had
 * done, since the runtime cannot reattach to the old session.
 * @param {object} resume
 * @param {string} resume.fromSwarmId
 * @param {Array<{id: string, subject: string, status: string, owner?: string|null}>} resume.tasks
 * @param {string} [resume.lastLeadMessage]
 * @param {number} resume.findingsCount
 * @param {string} [resume.instruction]
 */
export function buildResumeSection(resume) {
  const board = resume.tasks.length
    ? resume.tasks.map((t) => `- ${t.id} [${t.status}${t.owner ? `, was ${t.owner}` : ''}] ${t.subject}`).join('\n')
    : '- (the previous team had not created tasks yet)';
  return `RESUMING PREVIOUS SWARM ${resume.fromSwarmId}
A previous team worked on this objective in this same workspace and you are a new Lead taking over. Its teammates and task board are gone, but its work on disk and its findings ledger remain. The ledger already holds ${resume.findingsCount} entries from that team, including its plan, decisions, warnings, and results. Read the whole ledger with mcp__findings__list_findings before planning; do not redo verified work, and do not trust unverified claims.

PREVIOUS TASK BOARD (final state)
${board}

${resume.lastLeadMessage ? `PREVIOUS LEAD'S LAST MESSAGE\n${resume.lastLeadMessage}\n\n` : ''}${resume.instruction ? `THE COORDINATOR'S INSTRUCTION FOR THE RESUME\n${resume.instruction}\n\n` : ''}Re-create only the remaining work as tasks, verify what the previous team claimed as complete, then continue to the FINAL REPORT.`;
}

/**
 * What a Lead is told when its own session is reopened: it still has its history, its board, and
 * its teammates, so it needs only what changed.
 * @param {object} resume
 * @param {string} resume.fromSwarmId
 * @param {string} [resume.instruction]
 * @param {number} resume.maxAgents
 * @param {Array<object>} [resume.skills] skills fetched again for this run; their folders have moved
 */
export function buildReattachPrompt(resume) {
  return `[Coordinator steer] RESUMING
Your runtime was stopped and has been started again; this is the same session, so your history, the task board, and the findings ledger are all intact. Nothing else was carried over: any turn that was running when the runtime stopped ended there, and files may have changed since.
- Call list_agents, team_task_list, and mcp__findings__list_findings (since the last id you saw) before doing anything else.
- A teammate shown as inactive is not working. Give it its next piece of work with send_message, which starts it again with its memory intact; start a new teammate only for work no existing one fits. The budget is ${resume.maxAgents} teammates in total, counting those you already created.
- A task still marked in_progress was interrupted: ask its owner to verify the state on disk and finish it, or reassign it.
${resume.skills?.length ? `\n${buildSkillsSection(resume.skills)}\nThese folders replace any skill paths you were given before; use these from now on.\n` : ''}${resume.instruction ? `\nTHE COORDINATOR'S INSTRUCTION FOR THE RESUME\n${resume.instruction.trim()}\n` : ''}
Continue until the work is complete, then give the FINAL REPORT again in the same format, covering the whole job and reflecting acceptance commands rerun after your last edit.`;
}

/**
 * Skills the coordinator assigned and the swarm loaded, verified, before the team started.
 * @param {Array<{id: string, version?: string|null, path: string, unit?: string|null}>} skills
 */
export function buildSkillsSection(skills) {
  const lines = skills.map((s) => `- ${s.unit ? `${s.unit}: ` : ''}${s.path.split('\\').join('/')}/SKILL.md (skill ${s.id}${s.version ? ` v${s.version}` : ''})`);
  return `SKILLS ASSIGNED BY THE COORDINATOR
These skill folders were downloaded and verified for this swarm. Each holds instructions for a kind of work, and sometimes scripts; relative paths inside a skill are relative to its folder.
${lines.join('\n')}
Copy the skill folder path into the description of every task for that work unit, and tell the teammate who owns it to read SKILL.md before starting. A skill is guidance, not a requirement: when it conflicts with the objective, the plan, or the acceptance criteria, those win; record the conflict as a finding of type discovery with scope skills. Never edit files inside a skill folder.`;
}

/** How the reviewer judges work: the standard the coordinator would otherwise have to apply in its own audit. */
export const REVIEW_STANDARD = `REVIEW STANDARD (give this to the reviewer verbatim)
- Prove every failure. Reproduce it with a command, a test, or a small fixture and record the evidence in the finding. A claim you cannot reproduce is a question, not a failure.
- Read the result the way its real user will. For anything people read, read the rendered text as that audience and flag wording that sounds like internal notes, audits, compliance, or tooling. For code, read the diff as its next maintainer.
- A fact about an outside entity (a company record, a licence, an address, a person) is verified only when the source matches on name and at least one other identifier. Otherwise it is a candidate and must not be presented as fact.
- Check the checks. A validator, gate, or release script passes review only if it fails when it should: run it against a deliberately bad input and confirm a nonzero exit.
- Review the whole set, not only each piece: repeated sentences across outputs, claims used where they are not allowed, one piece contradicting another.
- Record each problem as its own finding of type failure or warning with the file and the exact text or line. Do not approve your own team's work on the user's behalf.`;

/** Defects the coordinator's audit kept finding after green builds; every swarm checks these. */
export const QUALITY_BAR = `QUALITY BAR
- Any script that gates a release, build, or deploy exits nonzero when it blocks. A gate that prints a warning and exits 0 is a defect.
- Validation the build depends on lives in the project and runs from npm scripts or the test suite; never depend on paths outside the workspace.
- Structured data (JSON-LD, sitemaps, feeds) is generated only from verified facts. Serialize JSON-LD with '<' escaped before injecting it into HTML.
- Form controls that are required carry the required attribute and aria-required; errors are announced and tied to their field.
- Rerun the acceptance commands after the final edit, not before it. The FINAL REPORT reflects the last run.`;

/** Screenshot-driven iteration protocol for swarms that touch anything a person sees. */
export function buildDesignSection({ screensDir }) {
  return `UX AND DESIGN ITERATION
This swarm's model can see images. Anything a person will look at is not done until it has been rendered, viewed, critiqued, and improved in a real browser.
- Assign one teammate the designer role for all user-facing screens and components. The reviewer views the final screenshots independently.
- Run the application locally (dev server or built preview). Render each screen with Playwright at 390x844 and 1440x900. If the project has no Playwright, add it as a devDependency and install chromium; never commit browser binaries or screenshots into the repository.
- Before every capture wait for document.fonts.ready, scroll the full page so lazy media loads, wait until every visible img is complete with naturalWidth greater than 0 and decoded, then wait two animation frames. A blank or unstyled region in a screenshot is a capture defect: re-capture before judging.
- Save screenshots outside the repository under ${screensDir} as <screen>-<viewport>-v<round>.png, then view each one with read_image. Do not judge a screen from its DOM or its code.
- Critique every screenshot against the objective's visual direction and these checks: visual hierarchy, spacing rhythm, typography scale and readability, colour contrast (text 4.5:1, input borders and focus rings 3:1), alignment, overflow or clipping, empty, loading, and error states, focus visibility, touch targets of at least 44 by 44 px, tables and wide content at 390 px without horizontal scroll, and how it looks with content of realistic length. Measure contrast and target sizes with a script across every route rather than eyeballing them. Record each critique as a finding of type discovery with scope ui/<screen>.
- Iterate: fix, re-render, view again. At least two rounds per screen; stop when a round produces no material improvement. Keep the best version, not the last one.
- In the FINAL REPORT Verification section, list every screen with its final screenshot path, the number of rounds, and what changed between the first and final round.`;
}

/** Rules for a swarm that reads so the coordinator does not have to. */
export function buildBriefSection({ briefPath, briefWords, notesDir }) {
  return `BRIEF MODE
This swarm reads the sources named in the objective and context and writes one brief. The coordinator is the strongest writer on the project and will produce the final work from this brief alone, without opening the sources. Everything it needs must be in the brief; nothing else should be.
- Do not modify the workspace. Teammates write working notes under ${notesDir}/<name>.md; the Lead writes the brief to ${briefPath}.
- When a fact about the outside world decides something and the sources do not settle it, check it with web search, which costs nothing extra on this model, and cite the page. A search result is a candidate until a second identifier matches.
- Budget: at most ${briefWords} words. Cut explanation, never facts, rules, or numbers.
- Quote verbatim, never paraphrase: rules and requirements, statements from the owner or user, required or forbidden wording, legal and claim language, names, numbers, and dates. Paraphrase only background explanation.
- Every quoted rule and fact carries its source as path:line. Mark each fact confirmed (stated by the owner or an authoritative source that matches) or candidate (anything else).
- Do not make creative choices. Voice, design, structure, and architecture are the coordinator's decisions; report what the sources require, allow, and forbid, and the options they offer.
- Structure the brief with these headings:
  1. Task: what the coordinator must produce and how success is judged.
  2. Hard rules: verbatim, with sources.
  3. Facts: verbatim, with sources and confirmed or candidate.
  4. Deliverables: one packet per thing the coordinator will produce, with its purpose, audience, what it must include, what it must avoid, and source pointers.
  5. Reuse: existing patterns, files, interfaces, conventions, and commands the work must follow, with paths.
  6. Conflicts and gaps: where sources disagree (quote both) and what no source answers.
  7. Source map: every source read, one line each on what it holds; sources skipped and why.
- Split the reading across teammates by source. A brief-checker teammate then verifies every quoted rule and fact in the draft against its source line, confirms every source appears in the source map, and checks the word budget; its failures are fixed before the report.
- The FINAL REPORT Summary gives the brief path, its word count, the number of sources covered, and the open conflicts.`;
}

/** Rules for a swarm that proves work is done so the coordinator never reads it. */
export function buildVerifySection() {
  return `VERIFY MODE
This swarm proves the work in the workspace meets the acceptance criteria and repairs mechanical defects, so the coordinator never has to read the work itself.
- Run every acceptance command and the project's standard checks: install, build, type check, tests, lint, and any validators. For anything a person sees, render and inspect it as the design protocol describes when design is on, and measure contrast, target size, and overflow with scripts.
- Check the checks: run each gate or validator against a deliberately bad input and confirm it fails.
- Fix mechanical defects directly: failing builds, types, lint, or tests; broken links and imports; measurable accessibility (contrast, target size, labels, required attributes); overflow and clipping; missing files the spec requires; configuration. Each fix is a finding of type result naming the file.
- Never change judgment content: wording people read, visual direction, architecture, public interfaces, or behaviour beyond the spec. When a defect needs such a change, record a finding of type question with scope coordinator giving the file, the exact text or line, the problem, and a proposed fix. These are the only items the coordinator reads.
- Keep the escalation list short: one finding per distinct problem, most important first. Do not escalate what you can fix mechanically.
- When design is on, the coordinator judges the look from your screenshots alone. After the last fix, save one final screenshot of every screen at each viewport as <screen>-<viewport>-final.png in the screens directory, captured with the readiness waits of the design protocol. Name the screens so the page types are obvious (home, service-<name>, city-<name>, contact).
- The FINAL REPORT Verification section lists every check with its final result after the last fix; Unresolved lists only the escalations by finding id.`;
}

/** Rules for a swarm whose job is to act on the coordinator's audit, not to build. */
export function buildRefactorSection() {
  return `REFACTOR MODE
This swarm exists to resolve the audit items the coordinator listed in the instruction or context packet. It does not add features.
- Run the complete test suite and type check first and record the baseline as a finding of type result. Every task must leave them green.
- Preserve behaviour unless an audit item explicitly asks for a change; a task that must change behaviour records a finding of type decision before editing.
- One audit item, or one coherent group of items, per task, with disjoint write scopes. Prefer deleting and simplifying over adding.
- Every resolved item gets a finding of type result naming the audit id and the files touched. An item that cannot be resolved safely gets a finding of type question naming the id and the reason.
- The FINAL REPORT Changes section maps each audit id to what was done, and the Unresolved section lists every id not resolved.`;
}

function modeSection(spec) {
  if (spec.mode === 'refactor') return `${buildRefactorSection()}\n\n`;
  if (spec.mode === 'brief') return `${buildBriefSection({ briefPath: spec.briefPath ?? 'brief.md', briefWords: spec.briefWords ?? 12000, notesDir: spec.notesDir ?? 'notes' })}\n\n`;
  if (spec.mode === 'verify') return `${buildVerifySection()}\n\n`;
  return '';
}

export function buildLeadPrompt(spec) {
  const roles = spec.roles?.length ? spec.roles : suggestedRoles(spec.maxAgents, { design: Boolean(spec.design), mode: spec.mode });
  const criteria = spec.acceptanceCriteria?.length
    ? bullet(spec.acceptanceCriteria)
    : '- The objective is met and every change is verified by running the relevant tests or commands.';
  return `You are the Team Lead of swarm ${spec.swarmId}. The coordinator, the supervising architect, planned this work and will review the outcome. The coordinator is not in this conversation; messages framed as [Coordinator steer] are its instructions and take priority.

Run this work as a team. Create at most ${spec.maxAgents} teammates in total with the subagent tool, giving each a short lowercase name (the name is how everyone addresses it) and a one-line description; this is a hard budget the coordinator sized the run with, so when more work appears, give it to an existing teammate with send_message instead of starting another. A teammate that has finished stays available: send_message starts it again with its memory intact. Coordinate through the shared task board (team_task_create, team_task_list, team_task_get, team_task_update) and direct messages. Do the planning, arbitration, and final review yourself; delegate exploration, implementation, testing, and review to teammates so they run in parallel.

WORKSPACE
${spec.workspace}${spec.isolated ? ' (an isolated git worktree on its own branch; commit nothing, the coordinator reconciles the diff)' : ''}
All members share this checkout. Split write work into disjoint write scopes, record them on tasks, and order dependent work with task dependencies. Write scopes are advisory, not locks.

OBJECTIVE
${spec.objective.trim()}

${spec.plan ? `PLAN FROM THE COORDINATOR\n${spec.plan.trim()}\n\n` : ''}ACCEPTANCE CRITERIA
${criteria}

${spec.context ? `CONTEXT PACKET\n${spec.context.trim()}\n\n` : ''}${spec.skills?.length ? `${buildSkillsSection(spec.skills)}\n\n` : ''}${spec.resume ? `${buildResumeSection(spec.resume)}\n\n` : ''}${modeSection(spec)}${spec.design ? `${buildDesignSection({ screensDir: spec.screensDir ?? 'the swarm directory' })}\n\n` : ''}${spec.mode === 'brief' ? '' : QUALITY_BAR}

SUGGESTED TEAMMATE ROLES
${bullet(roles)}
Adjust the roster to the work; fewer teammates is better when the work is small.

HOW TO RUN THE SWARM
1. Inspect the workspace briefly, then create the shared tasks with team_task_create: one per meaningful work unit, each with a complete description, acceptance criteria, write scopes, and blocked_by dependencies. Record the task plan as a finding of type decision with author lead and scope plan; record any later change to the plan the same way. The coordinator wakes on that scope to check the plan before the team builds on it.
2. Start the teammates. Each one's prompt must contain: the objective in one paragraph, the task ids they own, the acceptance criteria for those tasks, the exact verification commands, and the TEAM PROTOCOL below verbatim. The reviewer's prompt also contains the REVIEW STANDARD below verbatim.
3. Monitor with list_agents, team_task_list, mcp__findings__list_findings, and wait_agent. wait_agent returns only when a message reaches you or a teammate finishes; a task changing on the board does not wake you or anyone else, so whenever you change a task someone must act on, tell them with send_message. After each wakeup ask: what do we know, what conflicts, what is unverified, is another teammate actually useful? Redirect with send_message. Reassign or reopen tasks that stall, and stop a teammate that is stuck or working on the wrong thing with interrupt_agent before redirecting it.
   The coordinator's instructions arrive two ways: as a [Coordinator steer] message at your next turn, and immediately as a finding of type steer with author coordinator. After every wait_agent and before completing any task, call mcp__findings__list_findings with since set to the last finding id you have seen, so you read only new entries; apply new steers at once. A steer beginning "TASK REQUEST" becomes a task on the board with team_task_create. Each steer id counts once; do not re-apply one you already handled.
   Anything you need from the coordinator (a decision, a file you must not edit, missing configuration, an approval) is a finding of type question with scope coordinator. The coordinator sees those directly; do not bury them in messages. When the coordinator answers, record the outcome as a finding of type result that names the question id. Keep working on everything the question does not block.
   ask_user_question also reaches the coordinator, and it stops you until the answer comes back. Use it only when no work at all can continue without the answer, and offer options when the choice is between known alternatives. Never use it for questions meant for the owner.
   This team cannot generate raster images; no image-generation tool exists here. When the work needs new images, write each image's generation prompt and specification (file name, dimensions, placement, alt text, what it must and must not show) to the files the work calls for, and record a finding of type question with scope coordinator listing them. The coordinator generates the images; your team then verifies, crops, and places them. Vector graphics you can write yourself (SVG) are fine.
   If a build tool, test runner, or package install fails with EPERM, spawn errors, or a sandbox escalation message, do not reverse-engineer the tool. Record a finding of type failure with the exact error and stop that workstream; the coordinator restarts the swarm with a different permission mode.
4. When all tasks are complete, review the complete diff yourself, run the acceptance verification, and fix or delegate anything that fails.
   A reviewer's failure or warning is fixed in the work by default. Relax a rule, a limit, or an allow-list only when the rule itself is wrong, and record a finding of type decision that names the finding id and the reason before changing it. Every warning or failure gets a finding of type result or decision that names its id, so the coordinator can see it was answered.
   After the last edit of any kind, rerun every acceptance command. Do not write the FINAL REPORT from an earlier run.
5. When the work stops at an approval gate or needs decisions from the owner (the person the coordinator works for), record every question for the owner as its own finding of type question with scope owner, after your last edit and before the FINAL REPORT. Record them in the order the owner should read them, one question per finding, worded exactly as the owner should see it: plain language, no internal jargon, and starting with "Approval:" or "Information needed:". The coordinator receives them all at once and shows them as one numbered list, so never put them only in your report or only in a file.
6. Finish with the FINAL REPORT format below and nothing after it. Do not stop while a required teammate is still running.

${WORKER_PROTOCOL}

${REVIEW_STANDARD}

FINAL REPORT (use exactly these headings)
## Summary
Two to five sentences: what was done and whether the acceptance criteria are met.
## Changes
Files changed, one line each, with the purpose.
## Verification
Each command run and its actual result. Say plainly when something was not verified.
## Unresolved
Open problems, risks, and findings of type warning or failure that remain. Write "None" when empty.
## Handoff
What the coordinator should review or decide next.`;
}

export function buildSteerPrompt(instruction, findingId) {
  return `[Coordinator steer]${findingId ? ` (${findingId})` : ''}\n${instruction.trim()}\n\nApply this now. If it changes the task plan, update the task board and tell affected teammates. Continue until the FINAL REPORT is complete.`;
}

export function suggestedRoles(maxAgents, { design = false, mode = 'build' } = {}) {
  if (mode === 'brief') {
    return [
      'reader: read an assigned set of sources and write verbatim notes with path:line',
      'brief-checker: verify every quoted rule and fact in the draft brief against its source and check coverage and budget',
      'reader-2: read a second, disjoint set of sources',
      'reader-3: read a third, disjoint set of sources',
    ].slice(0, Math.max(1, Math.min(maxAgents, 4)));
  }
  if (mode === 'verify') {
    return [
      'checker: run every acceptance command and standard check and record exact results',
      'fixer: repair mechanical defects the checker finds, within the verify rules',
      ...(design ? ['designer: render and measure every user-facing screen'] : []),
      'gate-tester: run each gate and validator against deliberately bad input',
    ].slice(0, Math.max(1, Math.min(maxAgents, 4)));
  }
  // A reviewer comes second: an independent check is worth more than a second pair of hands.
  const all = [
    'implementer: make the code changes for assigned tasks',
    'reviewer: adversarially review the work against the REVIEW STANDARD and record failures with evidence',
    ...(design ? ['designer: render, screenshot, critique, and iterate every user-facing screen'] : []),
    'explorer: map the relevant code, record findings, no edits',
    'tester: write and run tests against the acceptance criteria',
    'implementer-2: a second implementer for a disjoint write scope',
    'researcher: read docs or references and record findings',
    'implementer-3: a third implementer for a disjoint write scope',
  ];
  return all.slice(0, Math.max(1, Math.min(maxAgents, all.length)));
}

/** Split a FINAL REPORT into its sections when the Lead followed the format. */
export function parseReport(text) {
  const sections = {};
  const pattern = /^##\s+(Summary|Changes|Verification|Unresolved|Handoff)\s*$/gim;
  const matches = [...(text ?? '').matchAll(pattern)];
  if (!matches.length) return null;
  matches.forEach((match, index) => {
    const start = match.index + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : text.length;
    sections[match[1].toLowerCase()] = text.slice(start, end).trim();
  });
  return sections;
}
