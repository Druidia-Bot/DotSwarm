import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../src/config.mjs';

test('the Codex plugin launcher starts the MCP server, installs the subagents, and exposes the swarm tools', async (t) => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-home-'));
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-test-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'server.mjs')],
    env: {
      ...process.env,
      DOTSWARM_HOME: dataHome,
      DOTSWARM_MAX_SWARMS: '',
      CODEX_HOME: codexHome,
      DOTSWARM_DOTBOT_CLIENT: '',
      DOTBOT_API_KEY: '',
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  // Close the server even when an assertion fails, or its process keeps the test run open.
  t.after(() => client.close());
  const json = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  assert.equal(client.getServerVersion().name, 'dotswarm');
  const tools = (await client.listTools()).tools;
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    'swarm_answer', 'swarm_dispatch', 'swarm_doctor', 'swarm_halt', 'swarm_inspect', 'swarm_ledger', 'swarm_list', 'swarm_plan', 'swarm_queue_add', 'swarm_queue_merge', 'swarm_queue_status',
    'swarm_queue_stop', 'swarm_result', 'swarm_resume', 'swarm_review', 'swarm_setup', 'swarm_start', 'swarm_status', 'swarm_steer', 'swarm_stop', 'swarm_task_add',
  ]);
  for (const tool of tools) assert.doesNotMatch(tool.description, /Claude|Codex|GPT/, `${tool.name} names no model or product`);
  for (const name of ['swarm_start', 'swarm_resume', 'swarm_queue_add']) {
    const { properties } = tools.find((tool) => tool.name === name).inputSchema;
    assert.ok(properties.token_budget && properties.max_minutes, `${name} takes the limits the runtime enforces`);
  }
  assert.match(client.getInstructions(), /swarm_queue_add/);
  const proposal = await json('swarm_plan', { workspace: dataHome, tasks: [{ id: 'a', write_scopes: ['auth.js'] }] });
  assert.ok(proposal.waves[0][0].review);
  const local = await json('swarm_dispatch', { workspace: dataHome, tasks: [
    { id: 'art', kind: 'image', objective: 'Use the image specification' },
  ] });
  assert.equal(local.host[0].agent, 'dotswarm-imager');
  assert.deepEqual(local.launched, []);
  assert.equal(proposal.history.runs, 0);
  const report = await json('swarm_doctor');
  assert.ok(Array.isArray(report.checks) && report.checks.length >= 4);
  assert.match(report.keyFile, /dsh-home[\\/]\.env$/);
  assert.equal(report.dotbot.connected, false);
  assert.deepEqual(report.limits, { halted: false, openRuntimes: 0, maxRuntimes: 8 });
  assert.deepEqual(await client.ping(), {});
  const list = await client.callTool({ name: 'swarm_list', arguments: {} });
  assert.equal(list.content[0].text, '[]');
  const missing = await client.callTool({ name: 'swarm_status', arguments: { swarm_id: 'nope' } });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /unknown swarm nope/);

  // The kill switch is a file every server process on the machine reads.
  assert.deepEqual(await json('swarm_queue_status'), { queues: [], limits: { halted: false, openRuntimes: 0, maxRuntimes: 8 } });
  const halted = await json('swarm_halt', { on: true, reason: 'spend is out of hand' });
  assert.equal(halted.halted.reason, 'spend is out of hand');
  assert.deepEqual(halted.stoppedHere, []);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dataHome, 'control', 'halt.json'), 'utf8')).reason, 'spend is out of hand');
  assert.equal((await json('swarm_halt')).halted.reason, 'spend is out of hand');
  assert.match((await json('swarm_halt', { on: false })).note, /halt is lifted/);
  assert.equal((await json('swarm_halt')).halted, false);
  // Malformed arguments are refused rather than read as something wider or more destructive.
  const refused = async (name, args) => { const r = await client.callTool({ name, arguments: args }); assert.equal(r.isError, true); return r.content[0].text; };
  assert.match(await refused('swarm_queue_add', { jobs: [{ objective: 'x' }] }), /workspace is required when creating a queue/);
  assert.match(await refused('swarm_queue_merge', { queue_id: 'q-nope', jobs: 'j-001' }), /jobs must be an array of job ids/);
  assert.match(await refused('swarm_queue_merge', { queue_id: 'q-nope', redo_conflicts: 'false' }), /redo_conflicts must be a boolean/);
  assert.match(await refused('swarm_stop', { swarm_id: 'sw-nope', remove_worktree: 'false' }), /^remove_worktree must be a boolean$/);
  assert.match(await refused('swarm_start', { objective: 'x', workspace: dataHome, permission_mode: 'read_only' }), /^permission_mode must be one of danger-full-access, workspace-write, read-only$/);
  assert.match(await refused('swarm_resume', { swarm_id: 'sw-nope', token_budget: 'lots' }), /token_budget must be a non-negative integer/);
  assert.equal(tools.find((tool) => tool.name === 'swarm_queue_merge').inputSchema.properties.three_way, undefined);
  const unknown = await client.callTool({ name: 'swarm_queue_status', arguments: { queue_id: 'q-nope' } });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /unknown queue q-nope/);

  // Starting the server is enough to get the subagents; swarm_setup is only for the DeepSeek side.
  assert.deepEqual(fs.readdirSync(path.join(codexHome, 'agents')).sort(),
    ['builder', 'designer', 'imager', 'judge', 'reviewer', 'writer'].map((name) => `dotswarm-${name}.toml`));
});

test('with a DotBot client and key the coordinator gets skill search and a skills argument', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'server.mjs')],
    env: {
      ...process.env,
      DOTSWARM_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-dotbot-')),
      CODEX_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-dotbot-home-')),
      DOTSWARM_DOTBOT_CLIENT: fileURLToPath(new URL('./fixtures/fake-dotbot-client.mjs', import.meta.url)),
      DOTBOT_API_KEY: 'dot_test',
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions(), /swarm_find_skills/);
    const tools = (await client.listTools()).tools;
    assert.ok(tools.some((t) => t.name === 'swarm_find_skills'));
    assert.ok(tools.find((t) => t.name === 'swarm_start').inputSchema.properties.skills);
    for (const tool of tools) assert.doesNotMatch(tool.description, /Claude|Codex|GPT/);
    const found = await client.callTool({ name: 'swarm_find_skills', arguments: { work_units: ['print a greeting', 'this will fail'] } });
    const body = JSON.parse(found.content[0].text);
    assert.equal(body.units[0].results[0].id, 'fixture-alpha');
    assert.match(body.units[1].error, /network down/);
    const doctor = JSON.parse((await client.callTool({ name: 'swarm_doctor', arguments: {} })).content[0].text);
    assert.deepEqual(doctor.dotbot, { connected: true, baseUrl: 'https://dotbot.test' });
  } finally {
    await client.close();
  }
});

test('the first swarm of a release sets the computer up by itself, and a missing key is asked for first', async (t) => {
  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-profile-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'server.mjs')],
    env: {
      ...process.env,
      DOTSWARM_HOME: dataHome,
      CODEX_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-profile-home-')),
      DOTSWARM_DSH_BIN: fileURLToPath(new URL('./fixtures/fake-dsh.mjs', import.meta.url)),
      DEEPSEEK_API_KEY: '',
      DOTSWARM_DOTBOT_CLIENT: '',
      DOTBOT_API_KEY: '',
    },
  });
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(transport);
  t.after(() => client.close());
  const start = () => client.callTool({ name: 'swarm_start', arguments: { objective: 'x', workspace: dataHome } });
  const refused = await start();
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^No DEEPSEEK_API_KEY found/);
  const profile = path.join(dataHome, 'dsh-home', 'profiles', 'swarm', 'cordis.patch.yml');
  assert.equal(fs.existsSync(profile), false);
  fs.writeFileSync(path.join(dataHome, 'dsh-home', '.env'), 'DEEPSEEK_API_KEY=not-a-real-key\n');
  const first = JSON.parse((await start()).content[0].text);
  assert.match(first.setup, /set itself up for release/);
  assert.ok(fs.existsSync(profile));
  const second = JSON.parse((await start()).content[0].text);
  assert.equal(second.setup, undefined, 'once per release');
  for (const { swarmId } of [first, second]) await client.callTool({ name: 'swarm_stop', arguments: { swarm_id: swarmId } });
});

test('a host that loads plugin agents itself gets no Codex agents and is told which subagents it has', async () => {
  const codexHome = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-host-')), 'codex');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'server.mjs')],
    env: {
      ...process.env,
      DOTSWARM_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-server-host-data-')),
      CODEX_HOME: codexHome,
      DOTSWARM_DOTBOT_CLIENT: '',
      DOTBOT_API_KEY: '',
    },
  });
  const client = new Client({ name: 'claude-code', version: '0' });
  await client.connect(transport);
  try {
    assert.match(client.getInstructions(), /this host has no image subagent/);
    const delegated = await client.callTool({ name: 'swarm_dispatch', arguments: { workspace: ROOT, tasks: [
      { id: 'art', kind: 'image', objective: 'Create a hero', write_scopes: ['hero.png'] },
      { id: 'design', kind: 'design', objective: 'Create layout', write_scopes: ['layout.html'] },
    ] } });
    const { host, launched } = JSON.parse(delegated.content[0].text);
    assert.equal(host[0].action, 'image-specification');
    assert.equal(host[0].agent, null);
    assert.equal(host[1].agent, 'dotswarm:dotswarm-designer');
    assert.deepEqual(launched, []);
    assert.doesNotMatch(client.getInstructions(), /all three are installed/);
    const report = JSON.parse((await client.callTool({ name: 'swarm_doctor', arguments: {} })).content[0].text);
    assert.ok(!report.checks.some((c) => /Codex subagents/.test(c.label)));
    assert.ok(report.checks.some((c) => c.label === 'secrets withheld from the team' && c.ok));
    assert.ok(!fs.existsSync(codexHome), 'nothing is written to a Codex home this host does not use');
  } finally {
    await client.close();
  }
  // The same agents, without the imager, ship as plugin agents for this host.
  for (const name of ['dotswarm-builder', 'dotswarm-designer', 'dotswarm-judge', 'dotswarm-reviewer', 'dotswarm-writer']) {
    const text = fs.readFileSync(path.join(ROOT, 'agents', `${name}.md`), 'utf8');
    assert.ok(text.replace(/\r\n/g, '\n').startsWith(`---\nname: ${name}\ndescription: "`), 'front matter names the agent and quotes its description');
    assert.match(text, /^model: [a-z]+$/m);
  }
});

test('the skill front matter is valid YAML for every host', () => {
  const skills = fs.readdirSync(path.join(ROOT, 'skills'));
  assert.deepEqual(skills.sort(), ['enhance', 'swarm']);
  for (const skill of skills) {
    const text = fs.readFileSync(path.join(ROOT, 'skills', skill, 'SKILL.md'), 'utf8');
    assert.equal(/^name: (.*)$/m.exec(text)[1].trim(), skill);
    const description = /^description: (.*)$/m.exec(text)[1].trim();
    // An unquoted value containing ": " is a YAML error, and a host then drops the whole front matter.
    assert.ok(description.startsWith('"') && description.endsWith('"') && !description.slice(1, -1).includes('"'));
  }
});

test('the enhance skill names only agents and queue settings that exist', () => {
  const text = fs.readFileSync(path.join(ROOT, 'skills', 'enhance', 'SKILL.md'), 'utf8');
  for (const [, name] of text.matchAll(/(dotswarm-[a-z]+)/g)) assert.ok(fs.existsSync(path.join(ROOT, 'agents', `${name}.md`)), name);
  const queue = /name: 'swarm_queue_add'[\s\S]*?name: 'swarm_queue_status'/.exec(fs.readFileSync(path.join(ROOT, 'src', 'server.mjs'), 'utf8'))[0];
  for (const setting of ['mode', 'permission_mode', 'reasoning_effort', 'brief_words', 'concurrency', 'max_minutes', 'context', 'acceptance_criteria']) {
    assert.ok(text.includes(`\`${setting}\``), setting);
    assert.match(queue, new RegExp(`\\b${setting}: \\{`), setting);
  }
});
