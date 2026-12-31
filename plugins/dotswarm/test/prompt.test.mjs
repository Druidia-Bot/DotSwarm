import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLeadPrompt, buildReattachPrompt, buildResumeSection, buildSteerPrompt, parseReport, WORKER_PROTOCOL } from '../src/prompt.mjs';

test('design and refactor sections appear only when requested', () => {
  const base = { swarmId: 'sw-1', objective: 'Do X', maxAgents: 3, workspace: 'C:/ws' };
  const plain = buildLeadPrompt(base);
  assert.ok(!/UX AND DESIGN ITERATION/.test(plain));
  assert.ok(!/REFACTOR MODE/.test(plain));
  assert.ok(!/designer:/.test(plain));
  const design = buildLeadPrompt({ ...base, design: true, screensDir: 'C:/work/swarms/sw-1/screens' });
  assert.match(design, /UX AND DESIGN ITERATION/);
  assert.match(design, /390x844 and 1440x900/);
  assert.match(design, /C:\/work\/swarms\/sw-1\/screens/);
  assert.match(design, /read_image/);
  assert.match(design, /Render the affected screens/);
  assert.doesNotMatch(design, /add it as a devDependency|at least two rounds/i);
  const refactor = buildLeadPrompt({ ...base, mode: 'refactor' });
  assert.match(refactor, /REFACTOR MODE/);
  assert.match(refactor, /does not add features/);
  assert.match(refactor, /naming the audit id/);
});

test('resume section lists the old board, ledger size, and instruction', () => {
  const text = buildResumeSection({
    fromSwarmId: 'sw-old', tasks: [{ id: 'task-2', subject: 'Tests', status: 'in_progress', owner: 'tester' }],
    lastLeadMessage: 'half done', findingsCount: 12, instruction: 'finish tests',
  });
  assert.match(text, /RESUMING PREVIOUS SWARM sw-old/);
  assert.match(text, /12 entries/);
  assert.match(text, /- task-2 \[in_progress, was tester\] Tests/);
  assert.match(text, /half done/);
  assert.match(text, /finish tests/);
  assert.match(buildResumeSection({ fromSwarmId: 'x', tasks: [], findingsCount: 0 }), /had not created tasks/);
});

test('Lead can work alone and has the team protocol for delegated work', () => {
  const text = buildLeadPrompt({
    swarmId: 'sw-1', objective: 'Do X', plan: '1. a\n2. b', acceptanceCriteria: ['tests pass'],
    context: 'do not touch db', maxAgents: 3, workspace: 'C:/ws', isolated: true,
  });
  assert.match(text, /For one cohesive task, work alone/);
  assert.match(text, /Skip the task board/);
  assert.match(text, /at most 3 teammates in total with the subagent tool/);
  for (const tool of ['subagent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent', 'ask_user_question']) assert.ok(text.includes(tool), `names ${tool}`);
  assert.doesNotMatch(text, /spawn_teammate|mailbox/, 'tools the harness no longer has are not named');
  assert.match(text, /a task changing on the board does not wake you/i);
  assert.match(text, /mcp__findings__record_finding/);
  assert.match(text, /## Handoff/);
  assert.match(text, /isolated git worktree/);
  assert.match(text, /do not touch db/);
  assert.match(text, /- tests pass/);
  assert.ok(!/\[Coordinator steer\]\n/.test(text));
  assert.ok(!/\bAstra\b/.test(text), 'the coordinator is not named');
});

test('a reopened Lead is told only what changed', () => {
  const text = buildReattachPrompt({ fromSwarmId: 'sw-old', instruction: 'finish the tests', maxAgents: 4 });
  assert.match(text, /^\[Coordinator steer\] RESUMING/);
  assert.match(text, /send_message, which starts it again with its memory intact/);
  assert.match(text, /budget is 4 teammates in total/);
  assert.match(text, /Handle a small follow-up yourself/);
  assert.match(text, /finish the tests/);
  assert.match(text, /FINAL REPORT/);
  assert.doesNotMatch(buildReattachPrompt({ fromSwarmId: 'x', maxAgents: 1 }), /INSTRUCTION FOR THE RESUME/);
});

test('steer prompt is framed and report parsing splits headings', () => {
  assert.match(buildSteerPrompt('stop editing db'), /^\[Coordinator steer\]\nstop editing db/);
  const report = parseReport('preamble\n## Summary\nok\n## Changes\n- a\n## Verification\nran\n## Unresolved\nNone\n## Handoff\nreview');
  assert.deepEqual(report, { summary: 'ok', changes: '- a', verification: 'ran', unresolved: 'None', handoff: 'review' });
  assert.equal(parseReport('no headings'), null);
});

test('a larger budget never implies a roster, and explicit role hints still work', () => {
  const spec = { swarmId: 'sw-x', objective: 'Do it', maxAgents: 7, workspace: '/w' };
  for (const mode of ['build', 'verify', 'refactor', 'brief']) {
    const prompt = buildLeadPrompt({ ...spec, mode });
    assert.doesNotMatch(prompt, /SUGGESTED TEAMMATE ROLES|ROLE HINTS|reviewer:|tester:|brief-checker:/);
  }
  const prompt = buildLeadPrompt({ ...spec, roles: ['reviewer: review the import diff'] });
  assert.match(prompt, /- reviewer: review the import diff/);
});

test('Lead and workers limit scope while retaining verification and owner decisions', () => {
  const prompt = buildLeadPrompt({ swarmId: 'sw-x', objective: 'Rename the label', maxAgents: 1, workspace: '/w' });
  assert.ok(prompt.includes(WORKER_PROTOCOL));
  assert.match(WORKER_PROTOCOL, /smallest complete change/);
  for (const needle of ['REVIEW STANDARD', 'QUALITY BAR', 'Use existing checks first', 'Warnings are advice', 'A clean review is a valid outcome', 'acceptance commands after the last edit', 'scope owner', 'cannot generate raster images']) {
    assert.ok(prompt.includes(needle), `lead prompt includes ${needle}`);
  }
  assert.doesNotMatch(prompt, /fixed in the work by default|Check the checks|runs from npm scripts/);
});

test('brief and verify swarms get their own rules', () => {
  const brief = buildLeadPrompt({ swarmId: 'sw-b', objective: 'Brief the site build', maxAgents: 3, workspace: '/w', mode: 'brief', briefPath: '/d/brief.md', briefWords: 8000, notesDir: '/d/notes' });
  assert.match(brief, /BRIEF MODE/);
  assert.match(brief, /at most 8000 words/);
  assert.match(brief, /\/d\/brief\.md/);
  assert.match(brief, /Quote verbatim/);
  assert.match(brief, /web search, which costs nothing extra/);
  assert.doesNotMatch(brief, /QUALITY BAR/);
  assert.match(brief, /When the acceptance criteria say what the brief contains, follow them/);
  // A sandboxed team cannot write to the swarm directory, so its brief comes back in the report.
  for (const permissionMode of ['read-only', 'workspace-write']) {
    const inline = buildLeadPrompt({ swarmId: 'sw-b', objective: 'Brief', maxAgents: 1, workspace: '/w', mode: 'brief', briefPath: '/d/brief.md', permissionMode });
    assert.match(inline, /Put the complete brief under Changes/);
    assert.doesNotMatch(inline, /\/d\/brief\.md/);
  }

  const verify = buildLeadPrompt({ swarmId: 'sw-v', objective: 'Verify the site', maxAgents: 3, workspace: '/w', mode: 'verify' });
  assert.match(verify, /VERIFY MODE/);
  assert.match(verify, /Never change judgment content/);
  assert.match(verify, /QUALITY BAR/);
  assert.match(verify, /If the work passes, finish without edits/);
  assert.match(verify, /existing project checks relevant to the work/);
});

test('a queue job is told it works beside others, and a limited swarm is told its limits', async () => {
  const { buildLimitsSection, buildParallelSection } = await import('../src/prompt.mjs');
  const base = { swarmId: 'sw-1', objective: 'Do X', maxAgents: 1, workspace: 'C:/ws' };
  const plain = buildLeadPrompt(base);
  assert.doesNotMatch(plain, /PARALLEL JOB|LIMITS\n/);

  const job = buildLeadPrompt({ ...base, isolated: true, parallel: { queueId: 'q-1', jobId: 'j-007', writeScopes: ['src/a', 'docs/a.md'] }, tokenBudget: 2_000_000, maxMinutes: 45 });
  assert.match(job, /PARALLEL JOB\nThis swarm is job j-007 of queue q-1\./);
  assert.match(job, /Write only inside: src\/a, docs\/a\.md\. Another job's patch has to apply beside yours/);
  assert.match(job, /must not wait for it/);
  assert.match(job, /LIMITS\nThis swarm is stopped at 2,000,000 tokens across all members \(prompt, cached prompt, and output\) or 45 minutes of work, whichever comes first\. That is enforced outside this session/);
  assert.match(buildParallelSection({ queueId: 'q', jobId: 'j' }), /Change only the files this objective names or plainly needs\./);
  assert.doesNotMatch(buildLimitsSection({ maxMinutes: 10 }), /tokens/);
  assert.match(buildReattachPrompt({ fromSwarmId: 'sw-old', maxAgents: 1, tokenBudget: 900 }), /stopped at 900 tokens[^\n]*The count starts again from zero now\./);
});

test('queue jobs that share one directory are told so, not that each has its own copy', async () => {
  const { buildParallelSection } = await import('../src/prompt.mjs');
  const parallel = { queueId: 'q-1', jobId: 'j-002', writeScopes: ['notes/b.md'] };
  const shared = buildLeadPrompt({ swarmId: 'sw-1', objective: 'Check X', maxAgents: 1, workspace: 'C:/ws', mode: 'verify', parallel });
  assert.match(shared, /PARALLEL JOB\nThis swarm is job j-002 of queue q-1\. Other swarms are working in this same directory at the same time\./);
  assert.match(shared, /Write only inside: notes\/b\.md\. A file you did not change may change under you/);
  assert.doesNotMatch(shared, /each in its own copy/);
  assert.match(buildLeadPrompt({ swarmId: 'sw-1', objective: 'Do X', maxAgents: 1, workspace: 'C:/ws', isolated: true, parallel }), /each in its own copy/);
  assert.match(buildParallelSection(parallel), /each in its own copy/, 'isolated unless told otherwise');
});
