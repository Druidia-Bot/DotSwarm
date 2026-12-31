// Generate and verify the `swarm` dsh profile under our private DSH_HOME.
// Layers: dsh-base + dsh-sdk-app, both shipped inside the harness. Agent Teams is part of
// dsh-base; our patch turns Team mode on for every new Lead session.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { PROFILE_NAME, agentsHome, dshBin, dshEnv, dshHome, findingsServerPath, profileDir, toPosix } from './config.mjs';

const execFileAsync = promisify(execFile);

export const BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'];

export const PROFILE_PATCH = `# DotSwarm profile layer. The per-swarm patch adds the findings server.
# Privacy defaults: never contribute session logs or plugin inventory to upstream requests.
- id: session-log-deepseek
  config:
    enabled: false
- id: plugin-package-inventory-deepseek
  config:
    enabled: false
# Team mode (the shared task board) is off for new sessions upstream; a swarm always uses it.
- id: agent-team
  config:
    defaultEnabled: true
# The Lead may stop a teammate that is stuck.
- id: tool-subagent-control
  config:
    interrupt: true
# Parts of the shipped bundles meant for a person at a screen: progress notes to the user, offers
# to build pages or install plugins, and the tool for inspecting the harness itself.
- id: progress-updates
  disabled: true
- id: action-cards
  disabled: true
- id: creation-recommendations
  disabled: true
- id: plugin-recommendations
  disabled: true
- id: tool-cordis
  disabled: true
# Every swarm on this machine shares this profile, and what the plugin manager installs runs outside
# the sandbox: a team must not be able to change it.
- id: tool-plugin-manager
  disabled: true
`;

export function profileManifest() {
  return {
    name: `dsh-profile-${PROFILE_NAME}`,
    private: true,
    dsh: { profile: { bundles: BUNDLES, patchReload: 'startup' } },
  };
}

/**
 * Write manifest and patch. Releases before 1.9.0 installed the experimental Agent Teams bundle
 * into the profile with pnpm; what that left behind is removed so the profile is only our two files.
 */
export function writeProfileFiles() {
  const dir = profileDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(agentsHome(), { recursive: true });
  for (const leftover of ['node_modules', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    try { fs.rmSync(path.join(dir, leftover), { recursive: true, force: true }); } catch { /* best effort */ }
  }
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(profileManifest(), null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), PROFILE_PATCH);
  return dir;
}

/** Whether the profile on disk is the one this release writes. */
export function profileCurrent() {
  try {
    const dir = profileDir();
    return fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8') === PROFILE_PATCH
      && fs.readFileSync(path.join(dir, 'package.json'), 'utf8') === JSON.stringify(profileManifest(), null, 2) + '\n';
  } catch {
    return false;
  }
}

export async function runDsh(args, { timeout = 300_000 } = {}) {
  const bin = dshBin();
  if (!fs.existsSync(bin)) throw new Error(`dsh is not installed at ${bin}; run swarm_setup or: npm run setup`);
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [bin, ...args], {
      env: dshEnv(), cwd: dshHome(), windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr };
  } catch (error) {
    return { ok: false, stdout: error.stdout ?? '', stderr: (error.stderr ?? '') + (error.message ?? ''), code: error.code };
  }
}

/** One row of the composed tree, from its id line to the next row. */
function row(text, id) {
  const start = text.search(new RegExp(`^- id: ${id}\\s*$`, 'm'));
  if (start < 0) return null;
  const next = text.slice(start + 1).search(/^- id: /m);
  return next < 0 ? text.slice(start) : text.slice(start, start + 1 + next);
}

/** Whether each row of the composed tree we depend on is as this release needs it. */
export function profileRows(text) {
  const live = (id) => { const r = row(text, id); return r !== null && !/^\s+disabled:\s*true/m.test(r); };
  return {
    sdkServer: /sdk-jsonrpc-server/.test(text),
    agentTeam: live('agent-team'),
    teamModeOn: /defaultEnabled:\s*true/.test(row(text, 'agent-team') ?? ''),
    teamTools: live('tool-agent-team'),
    subagentTools: live('tool-subagent') && live('tool-subagent-control'),
    sessionStorage: live('session-persistence-jsonl'),
    pluginManagerOff: !live('tool-plugin-manager'),
  };
}

/** Compose the profile tree without booting it and check the rows we depend on. */
export async function verifyProfile() {
  const result = await runDsh(['--profile', PROFILE_NAME, '--dump-config'], { timeout: 120_000 });
  const text = (result.stdout + '\n' + result.stderr).replace(/\r\n/g, '\n');
  const rows = profileRows(text);
  const lines = result.stderr.split(/\r?\n/).filter((line) => line.trim());
  const cause = result.ok
    ? `not as this release needs: ${Object.keys(rows).filter((name) => !rows[name]).join(', ')}`
    : (lines.find((line) => /error/i.test(line)) ?? lines[0] ?? 'it did not start').trim().slice(0, 500);
  return { ok: result.ok && Object.values(rows).every(Boolean), rows, cause };
}

/** Per-swarm patch layered over the profile: the findings ledger MCP server with literal paths. */
export function swarmPatch({ findingsFile, swarmId }) {
  const q = (s) => JSON.stringify(s);
  return [
    '# Generated per swarm. Findings ledger MCP server for every team member.',
    '- insert:',
    '    - id: mcp-findings',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: findings',
    '        transport: stdio',
    `        command: ${q(toPosix(process.execPath))}`,
    `        args: [${q(toPosix(findingsServerPath()))}]`,
    '        env:',
    `          SWARM_FINDINGS_FILE: ${q(toPosix(findingsFile))}`,
    `          SWARM_ID: ${q(swarmId)}`,
    '        failOnStartupError: true',
    '',
  ].join('\n');
}
