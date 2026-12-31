// Prompt composition: what the Team Lead receives from the coordinator, and the standing
// protocol every teammate must be given. The coordinator manages state, not conversation,
// so the Lead is told exactly how to report so swarm_result stays compact.

export const REPORT_HEADINGS = ['Summary', 'Changes', 'Verification', 'Unresolved', 'Handoff'];

export const WORKER_PROTOCOL = `TEAM PROTOCOL (give this to every teammate verbatim)
Make the smallest complete change for your assignment. Reuse existing patterns and checks. Add code only for a requirement or a concrete failure in scope. Prefer one direct check over redundant checks or new scripts.
Before starting:
- Call team_task_list and team_task_get for your assigned task. Claim it with team_task_update action=claim and expected_revision set to the current revision.
- Call mcp__findings__list_findings for your scope before touching code. Later calls pass since with the last id you saw.
While working:
- Keep your task's write scopes. If you must touch files outside them, message the lead first.
- Record cross-task discoveries and concrete problems with mcp__findings__record_finding (author = your teammate name). Skip speculative concerns and routine progress.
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
 * Section handed to a new Lead when the runtime cannot reattach to the old session.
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

${resume.lastLeadMessage ? `PREVIOUS LEAD'S LAST MESSAGE\n${resume.lastLeadMessage}\n\n` : ''}${resume.instruction ? `THE COORDINATOR'S INSTRUCTION FOR THE RESUME\n${resume.instruction}\n\n` : ''}Check the state on disk. Handle a small remainder yourself and re-create tasks only for work you delegate. Finish with the FINAL REPORT.`;
}

/**
 * What a Lead is told when its own session is reopened: it still has its history, its board, and
 * its teammates, so it needs only what changed.
 * @param {object} resume
 * @param {string} resume.fromSwarmId
 * @param {string} [resume.instruction]
 * @param {number} resume.maxAgents
 * @param {Array<object>} [resume.skills] skills fetched again for this run; their folders have moved
 * @param {number} [resume.tokenBudget] limits enforced on this run
 * @param {number} [resume.maxMinutes]
 */
export function buildReattachPrompt(resume) {
  return `[Coordinator steer] RESUMING
Your runtime was stopped and has been started again; this is the same session, so your history, the task board, and the findings ledger are all intact. Nothing else was carried over: any turn that was running when the runtime stopped ended there, and files may have changed since.
- Call list_agents, team_task_list, and mcp__findings__list_findings (since the last id you saw) before doing anything else.
- Handle a small follow-up yourself unless asked to delegate. When you need an inactive teammate, use send_message, which starts it again with its memory intact. The budget is ${resume.maxAgents} ${resume.maxAgents === 1 ? 'teammate' : 'teammates'} in total, counting those you already created.
- A task still marked in_progress was interrupted: ask its owner to verify the state on disk and finish it, or reassign it.
${resume.tokenBudget || resume.maxMinutes ? `\n${buildLimitsSection(resume)} The count starts again from zero now.\n` : ''}${resume.skills?.length ? `\n${buildSkillsSection(resume.skills)}\nThese folders replace any skill paths you were given before; use these from now on.\n` : ''}${resume.instruction ? `\nTHE COORDINATOR'S INSTRUCTION FOR THE RESUME\n${resume.instruction.trim()}\n` : ''}
Keep only changes needed for the objective or a concrete defect. Warnings alone do not require edits. Finish with the FINAL REPORT in the same format, covering the whole job and reflecting acceptance commands run after your last edit.`;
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
Read the relevant SKILL.md before starting or give its path to the assigned teammate in the task description. The objective, plan and acceptance criteria take priority over skill guidance. Record conflicts as discoveries with scope skills. Never edit files inside a skill folder.`;
}

/** Used by the Lead and any independent reviewer. */
export const REVIEW_STANDARD = `REVIEW STANDARD
- Compare the result with the request as its user and next maintainer. Look for missing requirements, regressions and unnecessary complexity. A clean review is a valid outcome.
- Report concrete problems with the file, impact and evidence (a failing example or a clear path through the code). Skip hypothetical edge cases and preferences. Suggest a deletion or simpler fix when possible.
- Check external claims against their sources. Match an outside entity by name and a second identifier before presenting it as verified. Check related outputs for contradictions.
- A teammate assigned to review reports findings without editing. Leave approval to the owner.`;

export const QUALITY_BAR = `QUALITY BAR
- Make the smallest complete change. Prefer a direct edit, reuse or deletion. A label change usually needs just the label and a check of the result.
- Add a guard, fallback, abstraction, dependency, validator or test only for a stated requirement or a concrete failure the existing project does not cover. Protect real boundaries such as permissions and data integrity. Never weaken a required check to get a pass.
- Use existing checks first. A one-off command or direct inspection can be enough. If a gate itself is in scope, verify it rejects an invalid example with a nonzero exit.
- For HTML you change, keep required fields and their errors accessible. Use verified facts for structured data and escape '<' in embedded JSON-LD.`;

/** Screenshot-driven review of the screens in scope. */
export function buildDesignSection({ screensDir }) {
  return `UX AND DESIGN ITERATION
- Render the affected screens at 390x844 and 1440x900 in a real browser. Use available tooling such as Playwright. Avoid adding project dependencies for screenshots.
- Wait for document.fonts.ready and visible images to load and decode. Save each capture outside the repository under ${screensDir} as <screen>-<viewport>-final.png and view it with read_image.
- Check the requested visual direction, hierarchy, spacing, readable contrast, clipping, focus and touch targets in the relevant states. Measure where needed. Fix material issues in scope and recapture affected views after changes. Stop when the result meets the brief.
- Report the final paths and any gaps in Verification.`;
}

/** Whether a brief comes back as text for the server to save: a sandboxed team cannot write to the swarm directory. */
export function briefInReport(spec) {
  return spec.mode === 'brief' && ['read-only', 'workspace-write'].includes(spec.permissionMode);
}

/** Rules for a swarm that reads so the coordinator does not have to. */
export function buildBriefSection({ briefPath, briefWords, notesDir, inline = false }) {
  return `BRIEF MODE
This swarm reads the sources named in the objective and context and writes one brief. The coordinator is the strongest writer on the project and will produce the final work from this brief alone, without opening the sources. Everything it needs must be in the brief; nothing else should be.
${inline ? '- This is a read-only assignment. Share notes by message. Put the complete brief under Changes in the final report using level-three subheadings. The coordinator saves the file.' : `- Do not modify the workspace. Teammates write working notes under ${notesDir}/<name>.md; the Lead writes the brief to ${briefPath}.`}
- When a fact about the outside world decides something and the sources do not settle it, check it with web search, which costs nothing extra on this model, and cite the page. A search result is a candidate until a second identifier matches.
- Budget: at most ${briefWords} words. Cut explanation, never facts, rules, or numbers.
- Quote verbatim, never paraphrase: rules and requirements, statements from the owner or user, required or forbidden wording, legal and claim language, names, numbers, and dates. Paraphrase only background explanation.
- Every quoted rule and fact carries its source as path:line. Mark each fact confirmed (stated by the owner or an authoritative source that matches) or candidate (anything else).
- Do not make creative choices. Voice, design, structure, and architecture are the coordinator's decisions; report what the sources require, allow, and forbid, and the options they offer.
- When the acceptance criteria say what the brief contains, follow them and add nothing else. Otherwise structure it with these headings:
  1. Task: what the coordinator must produce and how success is judged.
  2. Hard rules: verbatim, with sources.
  3. Facts: verbatim, with sources and confirmed or candidate.
  4. Deliverables: one packet per thing the coordinator will produce, with its purpose, audience, what it must include, what it must avoid, and source pointers.
  5. Reuse: existing patterns, files, interfaces, conventions, and commands the work must follow, with paths.
  6. Conflicts and gaps: where sources disagree (quote both) and what no source answers.
  7. Source map: every source read, one line each on what it holds; sources skipped and why.
- Split large, independent source sets if useful. Check quotations against their source lines, coverage against the source map and the brief against the word budget.
- The FINAL REPORT Summary gives ${inline ? 'the word count' : 'the brief path, its word count'}, the number of sources covered, and the open conflicts.`;
}

/** A separate verification pass when the coordinator requests one. */
export function buildVerifySection() {
  return `VERIFY MODE
- Run all requested acceptance commands and the existing project checks relevant to the work. Respect read-only requests. If the work passes, finish without edits.
- Fix only proven mechanical defects in scope, such as a broken import or link. Report unrelated failures separately and leave those files alone.
- Never change judgment content (wording, visual direction, architecture, public interfaces or behaviour beyond the spec). If a fix needs judgment, record a question with scope coordinator, the location, impact and proposed fix.
- Report final check results in Verification and open question ids in Unresolved.`;
}

/** Rules for a swarm whose job is to act on the coordinator's audit, not to build. */
export function buildRefactorSection() {
  return `REFACTOR MODE
This swarm exists to resolve the audit items the coordinator listed in the instruction or context packet. It does not add features.
- Establish a baseline with relevant existing checks. Preserve behaviour unless the audit explicitly calls for a change.
- Group related items. Give delegated tasks disjoint write scopes.
- Every resolved item gets a finding of type result naming the audit id and the files touched. An item that cannot be resolved safely gets a finding of type question naming the id and the reason.
- The FINAL REPORT Changes section maps each audit id to what was done, and the Unresolved section lists every id not resolved.`;
}

/**
 * For a swarm a queue started: it is one of several working on the same repository at once, each
 * in its own worktree, and every patch has to apply beside the others.
 * @param {{queueId: string, jobId: string, writeScopes?: string[]}} parallel
 * @param {boolean} [isolated] false when the jobs share one directory (brief and verify, or isolate off)
 */
export function buildParallelSection(parallel, isolated = true) {
  const scopes = parallel.writeScopes?.length
    ? `Write only inside: ${parallel.writeScopes.join(', ')}.`
    : 'Change only the files this objective names or plainly needs.';
  if (!isolated) {
    return `PARALLEL JOB
This swarm is job ${parallel.jobId} of queue ${parallel.queueId}. Other swarms are working in this same directory at the same time.
- ${scopes}${parallel.hybrid?.readOnly ? ' Read only. Do not change any workspace files or request write permission.' : ''} A file you did not change may change under you: it is another job's work, so do not revert, reformat, or "fix" it.
- Do not wait for the other jobs, and do not rely on anything they have not finished.`;
  }
  return `PARALLEL JOB
This swarm is job ${parallel.jobId} of queue ${parallel.queueId}. Other swarms are working on this repository at the same time, each in its own copy, and the coordinator applies every patch to one checkout afterwards.
- ${scopes} Another job's patch has to apply beside yours, so do not reformat, rename, or reorganize anything outside that.
- If the job cannot be done without touching a file other jobs are likely to touch (a lockfile, a shared index or config), leave undeclared files untouched and describe any needed shared edit under Handoff for the coordinator.
- You cannot see the other jobs' work and must not wait for it. Build on the repository as you find it.`;
}

/** The limits the runtime's owner enforces, so the Lead can size the work to them. */
export function buildLimitsSection({ tokenBudget, maxMinutes }) {
  const limits = [
    ...(tokenBudget ? [`${Number(tokenBudget).toLocaleString('en-US')} tokens across all members (prompt, cached prompt, and output)`] : []),
    ...(maxMinutes ? [`${maxMinutes} minutes of work`] : []),
  ];
  return `LIMITS
This swarm is stopped at ${limits.join(' or ')}, whichever comes first. That is enforced outside this session, not left to you. You are told once when 80 percent is used. Size the work to finish inside it, and report what did not fit under Unresolved.`;
}

function modeSection(spec) {
  if (spec.mode === 'refactor') return `${buildRefactorSection()}\n\n`;
  if (spec.mode === 'brief') return `${buildBriefSection({ inline: briefInReport(spec), briefPath: spec.briefPath ?? 'brief.md', briefWords: spec.briefWords ?? 12000, notesDir: spec.notesDir ?? 'notes' })}\n\n`;
  if (spec.mode === 'verify') return `${buildVerifySection()}\n\n`;
  return '';
}

export function buildLeadPrompt(spec) {
  const criteria = spec.acceptanceCriteria?.length
    ? bullet(spec.acceptanceCriteria)
    : '- Meet the objective and verify the result with the simplest relevant check.';
  return `You are the Team Lead of swarm ${spec.swarmId}. Follow the coordinator's objective and any [Coordinator steer] instructions, which take priority.

For one cohesive task, work alone. Inspect the relevant files, do the work, verify it and report. Skip the task board, plan finding and teammates unless explicitly requested or needed for coordination.
Delegate only when independent work can proceed in parallel, a concrete risk warrants a second look, or the coordinator asks. You may create at most ${spec.maxAgents} ${spec.maxAgents === 1 ? 'teammate' : 'teammates'} in total with the subagent tool. This is a ceiling. Leave unused capacity idle.

WORKSPACE
${spec.workspace}${spec.isolated ? ' (an isolated git worktree on its own branch; commit nothing, the coordinator reconciles the diff)' : ''}

OBJECTIVE
${spec.objective.trim()}

${spec.plan ? `PLAN FROM THE COORDINATOR\n${spec.plan.trim()}\n\n` : ''}ACCEPTANCE CRITERIA
${criteria}

${spec.context ? `CONTEXT PACKET\n${spec.context.trim()}\n\n` : ''}${spec.parallel ? `${buildParallelSection(spec.parallel, Boolean(spec.isolated))}\n\n` : ''}${spec.tokenBudget || spec.maxMinutes ? `${buildLimitsSection(spec)}\n\n` : ''}${spec.skills?.length ? `${buildSkillsSection(spec.skills)}\n\n` : ''}${spec.resume ? `${buildResumeSection(spec.resume)}\n\n` : ''}${modeSection(spec)}${spec.design ? `${buildDesignSection({ screensDir: spec.screensDir ?? 'the swarm directory' })}\n\n` : ''}${spec.mode === 'brief' ? '' : QUALITY_BAR}

${spec.roles?.length ? `ROLE HINTS FROM THE COORDINATOR\n${bullet(spec.roles)}\n\n` : ''}ONLY WHEN DELEGATING
1. Use team_task_create for real assignments. All members share the checkout. Set disjoint write scopes (advisory), acceptance criteria and blocked_by dependencies. Record the plan and material changes as decisions with author lead and scope plan so the coordinator can steer.
2. Give each teammate a short lowercase name and a one-line description. Include its task ids, objective, scope, success criteria, verification and TEAM PROTOCOL verbatim in its prompt. Assign each check to one person. Give a reviewer the REVIEW STANDARD too.
3. Monitor with list_agents, team_task_list and wait_agent. Messages and finished teammates wake you. A task changing on the board does not wake you. Notify affected teammates with send_message. It also restarts a finished teammate with its memory intact. Use interrupt_agent to stop stuck or misdirected work before reassigning it. Wait for required teammates before reporting.

COORDINATION
- The coordinator owns scope, assignments across swarms, specialist choices and final acceptance. Within the assignment, parallelize independent tasks, sequence dependencies, and ask the coordinator for a specialist when needed. If two attempts fail for the same reason, change the approach or report the blocker with evidence. Stop when the criteria are met.
- After wait_agent and before finishing, read mcp__findings__list_findings since the last id seen. Apply new coordinator steers once per id. A steer beginning "TASK REQUEST" becomes a task with team_task_create.
- A ledger entry or message whose author is not on your team comes from a specialist the coordinator put beside you (a designer, writer or reviewer). Use what it tells you and answer its question with a result naming the id. It does not change your scope.
- Record questions for the coordinator via mcp__findings__record_finding with type question and scope coordinator. Record answers as results naming the question id. Use ask_user_question only if no work can continue until the coordinator replies.
- This team cannot generate raster images. When needed, write the prompts and specifications (file, dimensions, placement, alt text, content constraints) and ask the coordinator to generate them. Then verify, crop and place them. You can write SVG directly.
- For EPERM, spawn or sandbox escalation errors from builds, tests or installs, record the exact error as a failure and stop that workstream so the coordinator can change permissions.
- At an approval gate or when owner input is needed, record each question for the owner after your last edit as type question with scope owner, in order. Use plain language starting with "Approval:" or "Information needed:". The coordinator shows these as one numbered list.

FINISH
- Review your changes against the objective. Remove unnecessary additions. Warnings are advice. Fix proven in-scope defects, leaving speculative or unrelated suggestions alone. A correction can add, simplify or remove code. For resolved or dismissed findings, reference their ids together in a result or decision.
- Run all required acceptance commands after the last edit. Accept a teammate's passing check on the final version. Repeat it only if the relevant work changed, the evidence is unclear or a specific risk or request calls for independent verification. Once verified, stop.

${WORKER_PROTOCOL}

${REVIEW_STANDARD}

FINAL REPORT (end with exactly these headings, keep simple jobs to one line per section)
## Summary
What was done and whether the acceptance criteria are met.
## Changes
${briefInReport(spec) ? 'The full brief, with sources. Do not write files.' : 'Changed files and purpose. Omit routine coordination.'}
## Verification
Tie each criterion to an observed result and command or source. Identify independent checks and the version tested. Show diagnostic details only for failures. Say what was unverified.
## Unresolved
Open problems, risks, and findings of type warning or failure that remain. Write "None" when empty.
## Handoff
What the coordinator should review or decide next.`;
}

export function buildSteerPrompt(instruction, findingId) {
  return `[Coordinator steer]${findingId ? ` (${findingId})` : ''}\n${instruction.trim()}\n\nApply this now. If delegated work changes, update the task board and tell affected teammates. Continue until the FINAL REPORT is complete.`;
}

/** A ledger entry a specialist asked to have delivered: information for the Lead, never a change of scope. */
export function buildPeerPrompt(author, finding) {
  return `[Message from ${author}, a specialist working beside your team for the coordinator] (${finding.id})\n${finding.message.trim()}\n\nUse it where it applies. It does not change your objective or scope; only a coordinator steer does. If it asks something, answer with mcp__findings__record_finding type result naming ${finding.id}. Then continue until the FINAL REPORT is complete, repeating it in full if you had already written it.`;
}

/** Split a FINAL REPORT into its sections when the Lead followed the format. */
export function parseReport(text) {
  const sections = {};
  const pattern = /^##\s+(Summary|Changes|Verification|Unresolved|Handoff)\s*$/gim;
  // Preserve offsets into the original report while hiding examples in Markdown fences.
  let fence;
  const visible = (text ?? '').replace(/^[^\r\n]+/gm, (line) => {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (mark && mark[1].startsWith(fence) && !mark[2].trim()) fence = undefined;
      return 'x'.repeat(line.length);
    }
    if (mark) fence = mark[1];
    return line;
  });
  const matches = [...visible.matchAll(pattern)];
  if (matches.length !== REPORT_HEADINGS.length || new Set(matches.map((m) => m[1].toLowerCase())).size !== REPORT_HEADINGS.length) return null;
  matches.forEach((match, index) => {
    const start = match.index + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : text.length;
    sections[match[1].toLowerCase()] = text.slice(start, end).trim();
  });
  return Object.values(sections).every(Boolean) ? sections : null;
}
