import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SwarmState } from '../src/swarm-state.mjs';

const root = 'swarm-root';
const ev = (sessionId, type, data) => ({ method: 'session.event', params: { sessionId, event: { type, seq: 1, data } } });

test('folds team events into roster, tasks, mail, tokens, and errors', () => {
  const s = new SwarmState(root);
  const changes = [];
  s.on('change', () => changes.push(1));
  s.apply({ method: 'session.status', params: { sessionId: root, status: 'running' } });
  s.apply(ev(root, 'team/member', { member: { id: 'w1', name: 'worker', description: 'd', phase: 'active' } }));
  s.apply(ev(root, 'team/task', { task: { id: 'task-1', revision: 2, subject: 'A', status: 'in_progress', ownerId: 'w1', blockedBy: [] } }));
  s.apply(ev(root, 'team/task', { task: { id: 'task-2', revision: 1, subject: 'B', status: 'deleted', blockedBy: [] } }));
  s.apply(ev('w1', 'tool/call', { name: 'read' }));
  s.apply(ev('w1', 'tool/result', { message: {}, error: { code: 'ENOENT', reason: 'gone' } }));
  s.apply(ev('w1', 'assistant/message', { message: { content: [{ type: 'text', text: 'hi' }] }, usage: { inputTokens: 10, outputTokens: 5 } }));
  s.apply(ev(root, 'team/message/queued', { message: { id: 'm', senderId: 'w1', senderName: 'worker', targetId: root, content: [{ type: 'text', text: 'done' }] } }));
  s.apply(ev(root, 'team/message/delivered', { messageId: 'm', targetId: root }));
  s.apply(ev(root, 'assistant/message', { message: { content: [{ type: 'text', text: 'lead says' }] }, usage: { inputTokens: 100, outputTokens: 50 } }));
  s.apply({ method: 'session.status', params: { sessionId: root, status: 'idle' } });

  assert.equal(s.rootStatus, 'idle');
  assert.deepEqual(s.roster().map((r) => r.name), ['lead', 'worker']);
  assert.deepEqual(s.taskBoard(), [{ id: 'task-1', subject: 'A', status: 'in_progress', owner: 'worker', blockedBy: [] }]);
  assert.deepEqual(s.taskCounts(), { pending: 0, in_progress: 1, completed: 0 });
  assert.equal(s.mail.queued, 1);
  assert.equal(s.mail.delivered, 1);
  assert.equal(s.mail.recent[0].from, 'worker');
  assert.equal(s.mail.recent[0].to, 'lead');
  assert.deepEqual(s.tokens(), { input: 110, output: 55, cacheRead: 0 });
  assert.deepEqual(s.tokensByMember(), { lead: { input: 100, output: 50, cacheRead: 0 }, worker: { input: 10, output: 5, cacheRead: 0 } });
  assert.equal(s.errors[0].code, 'ENOENT');
  assert.equal(s.lastLeadText(), 'lead says');
  assert.equal(s.sessions.get('w1').toolCalls, 1);
  assert.ok(changes.length >= 6);
});

test('folds named subagents, task owners, and messages as harness 0.2.2 records them', () => {
  const s = new SwarmState(root);
  s.apply(ev(root, 'subagent/catalog', { childId: 'w1', name: 'worker', label: 'does work' }));
  s.apply(ev('w1', 'subagent/descriptor', { label: 'does work', agentModel: 'deepseek-flash' }));
  s.apply({ method: 'session.status', params: { sessionId: 'w1', status: 'running' } });
  assert.equal(s.teammateRunning(), true);
  s.apply(ev(root, 'team/task', { task: { id: 'task-1', revision: 2, subject: 'A', status: 'in_progress', ownerId: 'w1', ownerName: 'worker', blockedBy: [] } }));
  s.apply(ev(root, 'team/task', { task: { id: 'task-2', revision: 2, subject: 'B', status: 'pending', ownerId: 'gone', ownerName: 'reviewer/checker', blockedBy: [] } }));
  s.apply(ev('w1', 'tool/call', { callId: 'c1', name: 'send_message', arguments: '{"agent":"lead","message":"done"}' }));
  s.apply({ method: 'session.status', params: { sessionId: 'w1', status: 'idle' } });
  s.apply({ method: 'subagent.finished', params: { childSessionId: 'w1', status: 'ok', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'bye' }] } });

  assert.equal(s.teammateRunning(), false);
  assert.deepEqual(s.roster()[1], { name: 'worker', role: 'teammate', phase: 'finished', status: 'idle', description: 'does work', toolCalls: 1 });
  assert.deepEqual(s.taskBoard().map((t) => t.owner), ['worker', 'reviewer/checker'], 'the recorded owner name wins over a session id');
  assert.deepEqual(s.mail.recent, [{ id: 'c1', from: 'worker', to: 'lead', preview: 'done' }]);
  assert.equal(s.subagentsFinished[0].text, 'bye');
  // Work sent to a finished teammate starts it again.
  s.apply(ev('w1', 'turn/start', { turn: 2 }));
  assert.equal(s.roster()[1].phase, 'active');

  // What a successor needs after the session is reopened: the roster and the board, not the chatter.
  const next = new SwarmState(root);
  for (const n of s.carryOver()) next.apply(n);
  assert.deepEqual(next.roster().map((r) => [r.name, r.phase]), [['lead', undefined], ['worker', 'finished']]);
  assert.deepEqual(next.taskBoard(), s.taskBoard());
  assert.deepEqual(next.tokens(), { input: 0, output: 0, cacheRead: 0 });
});

test('worker chatter is not a significant change but lead text is', () => {
  const s = new SwarmState(root);
  let changes = 0;
  s.on('change', () => { changes += 1; });
  s.apply(ev('w1', 'assistant/message', { message: { content: [{ type: 'text', text: 'thinking' }] } }));
  s.apply(ev('w1', 'tool/call', { name: 'bash' }));
  assert.equal(changes, 0);
  s.apply(ev(root, 'assistant/message', { message: { content: [{ type: 'text', text: 'report' }] } }));
  assert.equal(changes, 1);
});

test('tool errors are counted past the size of the recent list', () => {
  const s = new SwarmState('root');
  const fail = (code) => s.apply({ method: 'session.event', params: { sessionId: 'root', event: { type: 'tool/result', data: { error: { code, reason: 'r' } } } } });
  for (let i = 0; i < 25; i += 1) fail('EPERM');
  for (let i = 0; i < 5; i += 1) fail('FS_NOT_FOUND');
  assert.equal(s.errors.length, 10, 'only the latest errors are kept for display');
  assert.equal(s.errorTotal(), 30);
  assert.equal(s.errorTotal(new Set(['FS_NOT_FOUND'])), 25);
});

test('provider pushback is recognised from any member\'s events', async () => {
  const { providerTrouble, troubleKind } = await import('../src/swarm-state.mjs');
  const event = (type, data) => ({ method: 'session.event', params: { sessionId: 'any', event: { type, data } } });
  assert.equal(providerTrouble(event('llm/retry', { failure: { code: 'RATE_LIMIT' } })), 'rate-limit');
  assert.equal(providerTrouble(event('llm/retry', { failure: { code: 'TRANSPORT' } })), null, 'an ordinary retry is not pushback');
  assert.equal(providerTrouble(event('turn/end', { reason: { kind: 'error', error: { code: 'QUOTA', status: 402 } } })), 'quota');
  assert.equal(providerTrouble(event('turn/end', { reason: { kind: 'error', error: { code: 'UNKNOWN', status: 429 } } })), 'rate-limit');
  assert.equal(providerTrouble(event('turn/end', { reason: { kind: 'error', error: { code: 'INVALID_REQUEST', status: 400 } } })), null);
  assert.equal(providerTrouble(event('turn/end', { reason: { kind: 'completed' } })), null);
  assert.equal(providerTrouble({ method: 'session.status', params: {} }), null);
  assert.equal(troubleKind(undefined), null);

  // The Lead's own turn ending on it is remembered until its next turn starts.
  const state = new SwarmState('root');
  state.apply({ method: 'session.event', params: { sessionId: 'root', event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'Insufficient Balance', code: 'QUOTA', status: 402 } } } } } });
  assert.equal(state.leadTurnTrouble, 'quota');
  state.apply({ method: 'session.status', params: { sessionId: 'root', status: 'running' } });
  assert.equal(state.leadTurnTrouble, null);
});

test('the Lead\'s latest message is kept whole, so a long report keeps its Handoff', () => {
  const state = new SwarmState('root');
  const report = `## Summary\nDone.\n## Changes\n${'- a change\n'.repeat(900)}## Verification\nok\n## Unresolved\nNone\n## Handoff\nRead queue.mjs first.`;
  assert.ok(report.length > 9000);
  const say = (sessionId, text) => state.apply({ method: 'session.event', params: { sessionId, event: { type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text }] } } } } });
  say('root', report);
  say('teammate', 'a teammate speaking does not replace it');
  assert.equal(state.lastLeadText(), report);
  assert.match(state.lastLeadText().slice(-40), /Read queue\.mjs first\.$/);
  assert.equal(state.sessions.get('root').messages.at(-1).text.length, 4000, 'the per-message history stays capped');
  // One real report in twenty runs past 24,000 characters; cut there, it would lose its last sections.
  // A hybrid brief job returns its whole brief inside the report, up to 30,000 words.
  const long = report.replace('- a change\n', '- a change\n'.repeat(20_000));
  assert.ok(long.length > 200_000);
  say('root', long);
  assert.equal(state.lastLeadText(), long);
  say('root', 'A short follow-up.');
  assert.equal(state.lastLeadText(), 'A short follow-up.');
  assert.equal(new SwarmState('root').lastLeadText(), '');
});
