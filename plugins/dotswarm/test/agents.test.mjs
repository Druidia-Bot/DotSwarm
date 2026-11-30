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
  assert.deepEqual(agentsStatus().map((a) => a.state), ['missing', 'missing', 'missing']);

  const installed = installAgents();
  assert.deepEqual(installed.map((a) => a.name), ['dotswarm-designer', 'dotswarm-imager', 'dotswarm-writer']);
  assert.deepEqual(installed.map((a) => a.state), ['installed', 'installed', 'installed']);
  for (const agent of installed) assert.ok(fs.readFileSync(agent.path, 'utf8').startsWith(MANAGED_MARKER));
  assert.match(fs.readFileSync(agentPath('dotswarm-imager'), 'utf8'), /image generation tool/);

  // Running setup again changes nothing.
  assert.deepEqual(installAgents().map((a) => a.state), ['current', 'current', 'current']);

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
  assert.match(fs.readFileSync(agentPath('dotswarm-designer'), 'utf8'), /^model = "gpt-6.2-astra"$/m);
  fs.rmSync(agentPath('dotswarm-writer'));
  assert.equal(installAgents().find((a) => a.name === 'dotswarm-writer').model, 'gpt-6.2-sol', 'the writer ships on the current Sol');

  fs.mkdirSync(path.dirname(overridesFile()), { recursive: true });
  fs.writeFileSync(overridesFile(), JSON.stringify({
    'dotswarm-writer': { model: 'my-model', reasoning_effort: 'medium' },
    'dotswarm-imager': { model: 'bad"\nsandbox_mode = "danger-full-access' },
  }));
  assert.deepEqual(agentsStatus().map((a) => a.state), ['current', 'current', 'outdated']);
  const writer = installAgents().find((a) => a.name === 'dotswarm-writer');
  assert.deepEqual([writer.state, writer.model], ['updated', 'my-model']);
  const text = fs.readFileSync(agentPath('dotswarm-writer'), 'utf8');
  assert.ok(text.startsWith(MANAGED_MARKER));
  assert.match(text, /^model = "my-model"$/m);
  assert.match(text, /^model_reasoning_effort = "medium"$/m);
  assert.match(text, /You are the writer/);
  // Later server starts leave the choice in place, and a value that is not a plain model name is ignored.
  assert.deepEqual(installAgents().map((a) => a.state), ['current', 'current', 'current']);
  assert.match(fs.readFileSync(agentPath('dotswarm-imager'), 'utf8'), /^model = "gpt-6-luna"$/m);
});
