#!/usr/bin/env node
// A fake dsh SDK runtime speaking the documented protocol over stdio, as harness 0.2.2 does:
// teammates are named subagents, the board is team/task events, messages are send_message calls.
// Modes via FAKE_DSH_MODE: normal | exit-early | hang-shutdown | reject-initialize | turn-error |
// ask (a member asks two questions) | approval (a member asks to leave the sandbox) |
// no-resume (session/resume is refused) | no-wait (session/wait is not implemented) |
// slow-teammate (the Lead goes idle while its teammate is still working) | die-mid-turn (the runtime
// exits during the Lead's first turn) | quota (the Lead's first turn ends on an empty balance) |
// rate-limit (the harness retries a throttled request, then carries on) | hold (the Lead's first
// turn never ends) | no-report (the Lead stops without its final report) | bad-profile (the composed
// profile lacks a row DotSwarm needs).
// A prompt containing "FAKE_WRITE <path> <word>" makes the team write that word to that file in the
// workspace, so a test can tell one job's patch from another's.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const mode = process.env.FAKE_DSH_MODE ?? 'normal';
const out = (frame) => process.stdout.write(JSON.stringify(frame) + '\n');
const notify = (method, params) => out({ jsonrpc: '2.0', method, params });
let seq = 0;
const event = (sessionId, type, data) => notify('session.event', { sessionId, event: { type, seq: ++seq, time: Date.now(), data } });

// The composed profile, as setup reads it: the rows DotSwarm depends on.
if (process.argv.includes('--dump-config')) {
  const live = ['sdk-jsonrpc-server', 'tool-agent-team', 'tool-subagent', 'tool-subagent-control', 'session-persistence-jsonl'];
  process.stdout.write([...live.map((id) => `- id: ${id}\n`), mode === 'bad-profile' ? '' : '- id: agent-team\n  config:\n    defaultEnabled: true\n', '- id: tool-plugin-manager\n  disabled: true\n'].join(''));
  process.exit(0);
}

if (mode === 'exit-early') {
  process.stderr.write('fake dsh: boot failure\n');
  process.exit(3);
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptCount = 0;
let capabilities = {};
let approvalRequests = false;
let resumed = false;
let cwd = process.cwd();
// Work in flight, and the session/wait requests held until it is over.
let busy = 0;
const waiters = [];
const settle = () => { if (busy === 0) for (const id of waiters.splice(0)) out({ jsonrpc: '2.0', id, result: {} }); };
// Requests we sent to the client, by id.
let nextRequest = 1000;
const asked = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = `srv-${nextRequest++}`;
  asked.set(id, resolve);
  out({ jsonrpc: '2.0', id, method, params });
});

const teammate = 'sess-worker-1';
const report = (summary) => `## Summary\n${summary}\n## Changes\n- hello.txt: created\n## Verification\n- ls: ok\n## Unresolved\nNone\n## Handoff\nNothing.`;

function teamWork(sessionId) {
  const task = (revision, status, owner = {}) => event(sessionId, 'team/task', { version: 2, teamId: sessionId, task: { id: 'task-1', revision, subject: 'Explore', description: 'look', status, blockedBy: [], writeScopes: [], ...owner } });
  const owned = { ownerId: teammate, ownerName: 'worker' };
  event(sessionId, 'team/mode', { enabled: true });
  task(1, 'pending');
  event(sessionId, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'subagent', arguments: '{"name":"worker","description":"does work","prompt":"go"}' });
  event(sessionId, 'subagent/catalog', { version: 3, childId: teammate, childCreatedAt: Date.now(), mode: 'continuable', label: 'does work', name: 'worker' });
  event(teammate, 'subagent/descriptor', { version: 3, mode: 'continuable', provider: 'spawn', label: 'does work', agentProvider: 'deepseek-official', agentModel: 'deepseek-flash' });
  notify('subagent.started', { parentSessionId: sessionId, childSessionId: teammate });
  notify('session.status', { sessionId: teammate, status: 'running' });
  event(teammate, 'turn/start', { turn: 1 });
  task(2, 'in_progress', owned);
  event(teammate, 'tool/call', { turn: 1, step: 1, callId: 'c2', name: 'read', arguments: '{}' });
  event(teammate, 'tool/result', { turn: 1, step: 1, message: { content: [{ type: 'tool-result', isError: true }] }, error: { name: 'FsError', code: 'ENOENT', reason: 'missing file' } });
  event(teammate, 'assistant/message', { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'worker done' }] }, stream: [], usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 300 } });
  task(3, 'completed', owned);
  event(teammate, 'tool/call', { turn: 1, step: 3, callId: 'c3', name: 'send_message', arguments: '{"agent":"lead","message":"finished task-1"}' });
}

function teammateDone(sessionId) {
  event(teammate, 'turn/end', { turn: 1, reason: { kind: 'completed' } });
  notify('session.status', { sessionId: teammate, status: 'idle' });
  notify('subagent.finished', { provider: 'spawn', agentId: teammate, parentSessionId: sessionId, childSessionId: teammate, status: 'ok', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'worker done' }] });
}

function leadReplies(sessionId, text) {
  event(sessionId, 'assistant/message', { turn: promptCount, step: 3, message: { content: [{ type: 'text', text }] }, stream: [], usage: { inputTokens: 500, outputTokens: 80 } });
  event(sessionId, 'turn/end', { turn: promptCount, reason: { kind: 'completed' } });
  notify('session.status', { sessionId, status: 'idle' });
}

async function runTurn(sessionId, messageId, text) {
  event(sessionId, 'agent/inbox/spliced', { inserted: [{ id: messageId }] });
  notify('session.status', { sessionId, status: 'running' });
  event(sessionId, 'user/message', { id: messageId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  if (mode === 'turn-error' && promptCount === 1) {
    // The provider rejects the Lead's first request; the runtime stays up and the session goes idle.
    const failure = { message: 'DeepSeek API error (HTTP 400)', code: 'INVALID_REQUEST', status: 400, requestId: 'req-1' };
    event(sessionId, 'assistant/attempt', { turn: 1, step: 1, finishReason: { kind: 'error' }, failure });
    event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'error', error: failure } });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (mode === 'quota' && promptCount === 1) {
    const failure = { message: 'Insufficient Balance', code: 'QUOTA', status: 402, requestId: 'req-2' };
    event(sessionId, 'turn/end', { turn: 1, reason: { kind: 'error', error: failure } });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  for (const [, file, word] of text.matchAll(/FAKE_WRITE (\S+) (\S+)/g)) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${word}\n`);
  }
  if (mode === 'die-mid-turn' && promptCount === 1 && !resumed) {
    process.stderr.write('fake dsh: crashed mid-turn\n');
    process.exit(7);
  }
  if (mode === 'hold' && promptCount === 1 && !resumed) return new Promise(() => {});
  if (mode === 'rate-limit' && promptCount === 1) {
    event(sessionId, 'llm/retry', { retryId: 'r1', turn: 1, step: 1, provider: 'deepseek-official', mode: 'normal', retry: 1, maxRetries: 5, delayMs: 500, failure: { message: 'Too Many Requests', code: 'RATE_LIMIT', status: 429 } });
    event(sessionId, 'llm/retry-started', { retryId: 'r1' });
  }
  if (text.includes('The full brief, with sources. Do not write files.')) {
    leadReplies(sessionId, report('Brief ready.').replace('- hello.txt: created', '### Findings\nVerified from README.md:1.'));
    return;
  }
  if (mode === 'no-report' && promptCount === 1 && !resumed) {
    leadReplies(sessionId, '## Changes\nI looked around.');
    return;
  }
  let summary = 'All done.';
  const first = promptCount === 1 && !resumed;
  if (first) {
    teamWork(sessionId);
    if (mode === 'ask' && capabilities.userQuestions) {
      const answer = await ask('user-question/ask', {
        requestId: 'req-q1', sessionId: teammate,
        questions: [
          { id: 'db', header: 'Database', question: 'Which database?', options: [{ label: 'Postgres', description: 'managed' }, { label: 'SQLite' }] },
          { id: 'name', question: 'What is the project called?' },
        ],
      });
      summary = `Asked: ${JSON.stringify(answer)}`;
    }
    if (mode === 'approval' && approvalRequests) {
      const decision = await ask('approval/request', { sessionId: teammate, toolName: 'pwsh', callId: 'c9', reason: 'npm install needs the network' });
      summary = `Approval: ${JSON.stringify(decision)}`;
    }
    if (mode === 'slow-teammate') {
      // The Lead ends its turn first; the teammate finishes a moment later.
      busy += 1;
      leadReplies(sessionId, 'Waiting for worker.');
      await new Promise((r) => setTimeout(r, 400));
      teammateDone(sessionId);
      notify('session.status', { sessionId, status: 'running' });
      leadReplies(sessionId, report(summary));
      busy -= 1;
      return;
    }
    teammateDone(sessionId);
  }
  leadReplies(sessionId, text.startsWith('[Coordinator steer]') ? `Steer applied.\n${report('Steered and done.').replace('- hello.txt: created', '- none').replace('- ls: ok', '- none').replace('Nothing.', 'Review.')}` : report(summary));
}

lines.on('line', (line) => {
  if (!line.trim()) return;
  const frame = JSON.parse(line);
  const { id, method, params } = frame;
  if (method === undefined && asked.has(id)) {
    const resolve = asked.get(id);
    asked.delete(id);
    resolve(frame.error ? { error: frame.error } : frame.result);
    return;
  }
  if (method === 'initialize') {
    if (mode === 'reject-initialize') {
      out({ jsonrpc: '2.0', id, error: { code: -32603, message: `unknown model ${params.model}` } });
      return;
    }
    capabilities = params.capabilities ?? {};
    cwd = params.cwd ?? cwd;
    approvalRequests = params.approvalRequests === true;
    process.stderr.write(`fake dsh: initialized cwd=${params.cwd} model=${params.model}\n`);
    out({ jsonrpc: '2.0', id, result: { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } } });
  } else if (method === 'session/prompt') {
    promptCount += 1;
    const messageId = `msg-${promptCount}`;
    out({ jsonrpc: '2.0', id, result: { messageId } });
    const text = params.contentBlocks.map((b) => b.text ?? '').join('');
    busy += 1;
    setTimeout(() => runTurn(params.sessionId, messageId, text).finally(() => { busy -= 1; settle(); }), 20);
  } else if (method === 'session/wait') {
    if (mode === 'no-wait') {
      out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
      return;
    }
    waiters.push(id);
    settle();
  } else if (method === 'session/resume') {
    if (mode === 'no-resume') {
      out({ jsonrpc: '2.0', id, error: { code: -32603, message: `session "${params.sessionId}" not found` } });
      return;
    }
    resumed = true;
    out({ jsonrpc: '2.0', id, result: {} });
  } else if (method === 'shutdown') {
    if (mode === 'hang-shutdown') return; // never answer, never exit on EOF
    out({ jsonrpc: '2.0', id, result: {} });
    setTimeout(() => process.exit(0), 10);
  } else if (id !== undefined) {
    out({ jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } });
  }
});
lines.on('close', () => {
  if (mode !== 'hang-shutdown') process.exit(0);
});
