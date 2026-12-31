// Codex subagents that pair with swarms: the designer (taste), the imager (image generation,
// which the DeepSeek harness cannot do), the reviewer and the writer, and the judge and the builder
// of the enhance skill.
// A Codex plugin cannot ship agents directly, so the server copies the .toml templates into the
// Codex home. The .md files beside them are the same agents, without the imager, for a host that
// loads plugin agents itself.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, dataDir } from './config.mjs';

export const MANAGED_MARKER = '# managed-by: dotswarm';

/** Codex's home directory: CODEX_HOME when set, else ~/.codex. */
export function codexHome() {
  return process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex');
}

export function templatesDir() {
  return path.join(ROOT, 'agents');
}

function templates() {
  try {
    return fs.readdirSync(templatesDir()).filter((f) => f.endsWith('.toml')).sort();
  } catch {
    return [];
  }
}

const normalize = (text) => text.replace(/\r\n/g, '\n');

/** Optional per-user model choices: <data dir>/agents.json, { "<agent>": { "model", "reasoning_effort" } }. */
export function overridesFile() {
  return path.join(dataDir(), 'agents.json');
}

const SAFE_VALUE = /^[\w.:/-]{1,80}$/;

function overrides() {
  try {
    const parsed = JSON.parse(fs.readFileSync(overridesFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const setting = (text, key) => new RegExp(`^${key} = "(.*)"$`, 'm').exec(text)?.[1] ?? null;

/**
 * The shipped template with the user's model and reasoning effort applied. The file stays managed,
 * so a release that improves the instructions still reaches it while the user's model is kept.
 */
function render(file, chosen) {
  let text = normalize(fs.readFileSync(path.join(templatesDir(), file), 'utf8'));
  const mine = chosen[file.replace(/\.toml$/, '')] ?? {};
  for (const [key, value] of [['model', mine.model], ['model_reasoning_effort', mine.reasoning_effort]]) {
    if (typeof value === 'string' && SAFE_VALUE.test(value)) text = text.replace(new RegExp(`^${key} = ".*"$`, 'm'), `${key} = "${value}"`);
  }
  return text;
}

/**
 * Where each DotSwarm agent stands in the Codex home.
 * @returns {Array<{name: string, path: string, model: string|null, state: 'missing'|'current'|'outdated'|'user-owned'}>}
 */
export function agentsStatus() {
  const dir = path.join(codexHome(), 'agents');
  const chosen = overrides();
  return templates().map((file) => {
    const target = path.join(dir, file);
    const name = file.replace(/\.toml$/, '');
    const wanted = render(file, chosen);
    if (!fs.existsSync(target)) return { name, path: target, model: setting(wanted, 'model'), state: 'missing' };
    const installed = normalize(fs.readFileSync(target, 'utf8'));
    if (!installed.startsWith(MANAGED_MARKER)) return { name, path: target, model: setting(installed, 'model'), state: 'user-owned' };
    return { name, path: target, model: setting(wanted, 'model'), state: installed === wanted ? 'current' : 'outdated' };
  });
}

/**
 * Write missing agents and refresh outdated ones, with the user's model choices applied. A file
 * without the managed marker belongs to the user and is never overwritten.
 */
export function installAgents() {
  const dir = path.join(codexHome(), 'agents');
  fs.mkdirSync(dir, { recursive: true });
  const chosen = overrides();
  return agentsStatus().map((agent) => {
    if (agent.state === 'missing' || agent.state === 'outdated') {
      fs.writeFileSync(agent.path, render(`${agent.name}.toml`, chosen));
      return { ...agent, state: agent.state === 'missing' ? 'installed' : 'updated' };
    }
    return agent;
  });
}
