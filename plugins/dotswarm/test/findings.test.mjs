import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Findings } from '../src/findings.mjs';
import { ROOT } from '../src/config.mjs';

test('ledger appends numbered rows and filters by scope and type', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'findings-')), 'f.jsonl');
  const f = new Findings(file);
  assert.deepEqual(f.list(), []);
  const a = f.append({ author: 'lead', type: 'decision', scope: 'plan', message: 'three tasks' });
  const b = f.append({ author: 'worker', type: 'warning', scope: 'db/migrations', message: 'id type change breaks 018' });
  assert.equal(a.id, 'F-001');
  assert.equal(b.id, 'F-002');
  assert.equal(f.list({ scope: 'db' }).length, 1);
  assert.equal(f.list({ type: 'decision' })[0].id, 'F-001');
  assert.deepEqual(f.list({ since: 'F-001' }).map((r) => r.id), ['F-002']);
  assert.deepEqual(f.list({ since: 'F-002' }), []);
  assert.equal(f.lastId(), 'F-002');
  assert.throws(() => f.append({ type: 'nope', scope: 's', message: 'm' }), /type must be/);
  assert.throws(() => f.append({ type: 'warning', scope: '', message: 'm' }), /scope is required/);
});

test('findings MCP server serves record_finding and list_findings over stdio', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'findings-')), 'f.jsonl');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'findings-server.mjs')],
    env: { ...process.env, SWARM_FINDINGS_FILE: file },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['list_findings', 'record_finding']);
  const rec = await client.callTool({ name: 'record_finding', arguments: { author: 'tester', type: 'failure', scope: 'tests', message: 'three tests fail' } });
  assert.match(rec.content[0].text, /F-001/);
  const list = await client.callTool({ name: 'list_findings', arguments: { type: 'failure' } });
  assert.match(list.content[0].text, /F-001 \[failure\] \(tests\) by tester/);
  const bad = await client.callTool({ name: 'record_finding', arguments: { author: 'x', type: 'bogus', scope: 's', message: 'm' } });
  assert.equal(bad.isError, true);
  const none = await client.callTool({ name: 'list_findings', arguments: { since: 'F-001' } });
  assert.match(none.content[0].text, /No findings newer than F-001/);

  // Steers and the names that carry authority are not a member's to write.
  const entry = { author: 'tester', type: 'decision', scope: 's', message: 'm' };
  const record = (over) => client.callTool({ name: 'record_finding', arguments: { ...entry, ...over } });
  assert.match((await record({ type: 'steer' })).content[0].text, /^type must be one of (?!.*steer)/);
  assert.match((await record({ author: 'Coordinator ' })).content[0].text, /^author Coordinator is reserved; use your team member name$/);
  assert.equal(new Findings(file).readAll().length, 1, 'a refused entry is not recorded');
  assert.match((await record()).content[0].text, /F-002/);

  // Reading steers is part of the Lead's job, so the filter still takes them.
  assert.match((await client.callTool({ name: 'list_findings', arguments: { type: 'steer' } })).content[0].text, /No findings recorded yet/);

  // A Lead told to read the whole ledger gets all of it, not the newest fifty.
  for (let i = 0; i < 58; i += 1) await record({ message: `m${i}` });
  const whole = await client.callTool({ name: 'list_findings', arguments: {} });
  assert.match(whole.content[0].text, /^F-001 /);
  assert.match(whole.content[0].text, /^F-060 /m);
  await client.close();
});

test('writers in separate processes never hand out the same id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'findings-race-'));
  const file = path.join(dir, 'f.jsonl');
  const writer = path.join(dir, 'writer.mjs');
  fs.writeFileSync(writer, `import { Findings } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src', 'findings.mjs')).href)};
const f = new Findings(${JSON.stringify(file)});
for (let i = 0; i < 40; i += 1) f.append({ author: process.argv[2], type: 'discovery', scope: 's', message: 'm' + i });
`);
  await Promise.all(['a', 'b', 'c'].map((name) => new Promise((resolve, reject) => {
    spawn(process.execPath, [writer, name], { stdio: 'inherit' }).on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`writer ${name} exited ${code}`))));
  })));
  const rows = new Findings(file).readAll();
  assert.equal(rows.length, 120);
  assert.equal(new Set(rows.map((r) => r.id)).size, 120);
  assert.ok(!fs.existsSync(`${file}.lock`), 'the lock is released');

  // A torn line does not make the next id repeat an earlier one.
  fs.appendFileSync(file, '{"id":"F-12');
  fs.appendFileSync(file, '\n');
  assert.equal(new Findings(file).append({ author: 'a', type: 'result', scope: 's', message: 'after a torn line' }).id, 'F-121');
});
