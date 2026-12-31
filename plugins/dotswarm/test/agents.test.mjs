import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-codex-home-'));
process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-agents-test-'));
const agentsModule = await import('../src/agents.mjs');
const { agentsStatus, codexHome, installAgents, MANAGED_MARKER } = agentsModule;

const agentPath = (name) => path.join(codexHome(), 'agents', `${name}.toml`);

test('setup installs the subagents, refreshes its own, and never touches the user files', () => {
  assert.deepEqual(agentsStatus().map((a) => a.state), Array(6).fill('missing'));

  const installed = installAgents();
  assert.deepEqual(installed.map((a) => a.name), ['dotswarm-builder', 'dotswarm-designer', 'dotswarm-imager', 'dotswarm-judge', 'dotswarm-reviewer', 'dotswarm-writer']);
  assert.deepEqual(installed.map((a) => a.state), Array(6).fill('installed'));
  for (const agent of installed) assert.ok(fs.readFileSync(agent.path, 'utf8').startsWith(MANAGED_MARKER));
  assert.match(fs.readFileSync(agentPath('dotswarm-imager'), 'utf8'), /image generation tool/);

  // Running setup again changes nothing.
  assert.deepEqual(installAgents().map((a) => a.state), Array(6).fill('current'));

  // A stale managed copy is refreshed.
  fs.writeFileSync(agentPath('dotswarm-designer'), `${MANAGED_MARKER}\nname = "dotswarm-designer"\n`);
  assert.equal(agentsStatus().find((a) => a.name === 'dotswarm-designer').state, 'outdated');
  assert.equal(installAgents().find((a) => a.name === 'dotswarm-designer').state, 'updated');
  assert.match(fs.readFileSync(agentPath('dotswarm-designer'), 'utf8'), /You are the designer/);

  // A file the user took ownership of is left exactly as it is.
  const mine = 'name = "dotswarm-writer"\nmodel = "my-model"\n';
  fs.writeFileSync(agentPath('dotswarm-writer'), mine);
  assert.equal(agentsStatus().find((a) => a.name === 'dotswarm-writer').state, 'user-owned');
  assert.equal(installAgents().find((a) => a.name === 'dotswarm-writer').state, 'user-owned');
  assert.equal(fs.readFileSync(agentPath('dotswarm-writer'), 'utf8'), mine);
});

test('model choices in agents.json are applied and survive a refresh; the files stay managed', () => {
  const { overridesFile } = agentsModule;
  assert.match(fs.readFileSync(agentPath('dotswarm-designer'), 'utf8'), /^model = "gpt-6.3-astra"$/m);
  fs.rmSync(agentPath('dotswarm-writer'));
  assert.equal(installAgents().find((a) => a.name === 'dotswarm-writer').model, 'gpt-6.2-sol', 'the writer ships on the current Sol');

  fs.mkdirSync(path.dirname(overridesFile()), { recursive: true });
  fs.writeFileSync(overridesFile(), JSON.stringify({
    'dotswarm-writer': { model: 'my-model', reasoning_effort: 'medium' },
    'dotswarm-imager': { model: 'bad"\nsandbox_mode = "danger-full-access' },
  }));
  assert.deepEqual(agentsStatus().filter((a) => a.state !== 'current').map((a) => [a.name, a.state]), [['dotswarm-writer', 'outdated']]);
  const writer = installAgents().find((a) => a.name === 'dotswarm-writer');
  assert.deepEqual([writer.state, writer.model], ['updated', 'my-model']);
  const text = fs.readFileSync(agentPath('dotswarm-writer'), 'utf8');
  assert.ok(text.startsWith(MANAGED_MARKER));
  assert.match(text, /^model = "my-model"$/m);
  assert.match(text, /^model_reasoning_effort = "medium"$/m);
  assert.match(text, /You are the writer/);
  // Later server starts leave the choice in place, and a value that is not a plain model name is ignored.
  assert.deepEqual(installAgents().map((a) => a.state), Array(6).fill('current'));
  assert.match(fs.readFileSync(agentPath('dotswarm-imager'), 'utf8'), /^model = "gpt-6-luna"$/m);
});

test('the judge and the builder of the enhance skill have the same instructions on both hosts and no swarm tools', () => {
  const read = (file) => fs.readFileSync(path.join(agentsModule.templatesDir(), file), 'utf8').replace(/\r\n/g, '\n');
  for (const [name, claude, codex] of [['dotswarm-judge', 'fable', 'gpt-6.3-astra'], ['dotswarm-builder', 'opus', 'gpt-6.2-sol']]) {
    const [md, toml] = [read(`${name}.md`), read(`${name}.toml`)];
    const body = md.split(/^---$/m)[2].trim();
    assert.equal(body, /"""\n([\s\S]*?)\n"""/.exec(toml)[1]);
    assert.match(md, new RegExp(`^model: ${claude}$`, 'm'));
    assert.match(toml, new RegExp(`^model = "${codex}"$`, 'm'));
    assert.doesNotMatch(body, /swarm_/);
    assert.match(md, /^tools: Read, Grep, Glob, Bash, Write, Edit$/m, `${name} starts no agents or swarms`);
    assert.match(toml, /^\[features\]\n(?:\w+ = \w+\n)*plugins = false$/m, `${name} loads no plugin tools`);
  }
});

test('the final review judges quality, foresight, the vision and drift, not only whether it works', () => {
  const judge = fs.readFileSync(path.join(agentsModule.templatesDir(), 'dotswarm-judge.md'), 'utf8');
  const review = judge.split('REVIEWING THE IMPROVEMENTS')[1];
  const skill = fs.readFileSync(new URL('../skills/enhance/SKILL.md', import.meta.url), 'utf8');
  for (const question of [/is it correct/i, /is it good code/i, /does it look ahead/i, /does it serve the vision/i]) {
    assert.match(review, question);
    assert.match(skill, question);
  }
  assert.match(review, /Drift that these changes introduced is a must fix even when everything works/);
  for (const text of [judge.split('REVIEWING THE IMPROVEMENTS')[0], review, skill]) assert.match(text, /shape of the code/i);
});

test('the designer, reviewer and writer share a team ledger on both hosts, and nothing else of the swarm', () => {
  const dir = agentsModule.templatesDir();
  const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
  const body = (text) => /"""\n([\s\S]*?)\n"""/.exec(text)?.[1] ?? text.split(/^---$/m)[2].trim();
  for (const name of ['dotswarm-designer', 'dotswarm-reviewer', 'dotswarm-writer']) {
    const [md, toml] = [read(`${name}.md`), read(`${name}.toml`)];
    assert.equal(body(md), body(toml), `${name} has the same instructions on both hosts`);
    assert.match(body(md), /swarm_ledger/);
    assert.match(body(md), /own agent name/);
    assert.doesNotMatch(toml, /^plugins = false$/m, 'the ledger tool comes from the plugin');
    assert.doesNotMatch(body(md), /swarm_(steer|start|stop|review|answer)/);
  }
  assert.match(read('dotswarm-reviewer.md'), /^tools: Read, Grep, Glob, mcp__plugin_dotswarm_dotswarm__swarm_ledger$/m, 'the reviewer stays read-only and gains only the ledger');
  for (const name of ['dotswarm-designer', 'dotswarm-writer']) {
    assert.match(read(`${name}.md`), /^tools: Read, Grep, Glob, Bash, Write, Edit, WebSearch, WebFetch, mcp__plugin_dotswarm_dotswarm__swarm_ledger$/m, `${name} starts no agents and no swarms`);
  }
  assert.match(read('dotswarm-imager.toml'), /^plugins = false$/m);
});
