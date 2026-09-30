// Setup and doctor as data: used by the CLI and by the swarm_setup / swarm_doctor tools.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULTS, DSH_PACKAGE, DSH_VERSION, TEAM_PROFILE_PACKAGE, TEAM_PROFILE_VERSION, dataDir, deepseekKeySource, dshBin, dshCurrent, dshHome,
  dshInstalled, harnessDir, harnessLockFile, installedDshVersion, keyFile, profileDir, withheldEnvNames,
} from './config.mjs';
import { agentsStatus, codexHome, installAgents } from './agents.mjs';
import { installTeamBundle, runDsh, teamBundleCurrent, teamBundleInstalled, teamBundleVersion, verifyProfile, writeProfileFiles } from './profile.mjs';

const execFileAsync = promisify(execFile);

async function commandExists(name) {
  try {
    await execFileAsync(process.platform === 'win32' ? 'where' : 'which', [name], { windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/** Whether the shipped lockfile is for the harness version this release pins. */
export function harnessLockCurrent() {
  try {
    const lock = JSON.parse(fs.readFileSync(harnessLockFile(), 'utf8'));
    return lock.packages?.[`node_modules/${DSH_PACKAGE}`]?.version === DSH_VERSION;
  } catch {
    return false;
  }
}

/**
 * Install the pinned harness into the data directory with npm. With the shipped lockfile the whole
 * dependency tree is the one this release was tested with; if npm cannot honour it on this
 * platform, fall back to resolving the tree with only the harness itself pinned.
 */
export async function installHarness() {
  const dir = harnessDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: 'dotswarm-harness',
    private: true,
    description: 'Pinned DeepSeek Harness executable installed by DotSwarm. Nothing of DotSwarm lives here.',
    dependencies: { [DSH_PACKAGE]: DSH_VERSION },
  }, null, 2) + '\n');
  // npm is a .cmd shim on Windows, which Node refuses to spawn without a shell; one
  // fixed command string keeps the shell path free of interpolated arguments.
  const npm = (command) => execFileAsync(command, [], {
    cwd: dir, windowsHide: true, shell: true, maxBuffer: 32 * 1024 * 1024, timeout: 15 * 60_000,
  });
  const lock = path.join(dir, 'package-lock.json');
  if (harnessLockCurrent()) {
    fs.copyFileSync(harnessLockFile(), lock);
    try {
      await npm('npm ci --ignore-scripts --no-audit --no-fund');
      return { locked: true };
    } catch { /* fall through to an unlocked install */ }
  }
  fs.rmSync(lock, { force: true });
  await npm('npm install --ignore-scripts --no-audit --no-fund --save-exact');
  return { locked: false };
}

/**
 * Idempotent setup: harness, profile, Agent Teams bundle, composition check.
 * A harness or bundle left by an older release is replaced when this release pins another version.
 * @param {object} [options]
 * @param {boolean} [options.agents] install the Codex subagents; false on a host that has its own
 * @returns {Promise<{ok: boolean, steps: Array<{label: string, ok: boolean, detail?: string}>, keyFile: string, dataDir: string}>}
 */
export async function runSetup({ reinstall = false, agents: withAgents = true, log = () => {} } = {}) {
  const steps = [];
  const step = (label, ok, detail = '') => { steps.push({ label, ok, ...(detail ? { detail } : {}) }); log(`${ok ? 'OK' : '!!'}  ${label}${detail ? `  ${detail}` : ''}`); };
  try {
    // The subagents are plain Codex agents: they work with or without DeepSeek, so install them first.
    if (withAgents) {
      const agents = installAgents();
      step('Codex subagents in ' + codexHome(), agents.every((a) => a.state !== 'missing'),
        agents.map((a) => `${a.name} (${a.model}): ${a.state}`).join(', '));
    }

    let locked = null;
    if (!dshCurrent() || (reinstall && !process.env.DOTSWARM_DSH_BIN)) {
      const had = installedDshVersion();
      log(`Installing ${DSH_PACKAGE}@${DSH_VERSION} into ${harnessDir()}${had ? ` (replacing ${had})` : ''} (a few minutes) ...`);
      ({ locked } = await installHarness());
    }
    step(`harness ${DSH_PACKAGE}@${DSH_VERSION}`, dshCurrent(),
      `${dshBin()}${locked === false ? ' (installed without the shipped lockfile)' : ''}`);
    if (!dshCurrent()) throw new Error(`harness install did not produce ${DSH_PACKAGE}@${DSH_VERSION} (found ${installedDshVersion() ?? 'nothing'})`);

    fs.mkdirSync(dshHome(), { recursive: true });
    writeProfileFiles();
    if (!teamBundleCurrent() || reinstall) {
      if (!(await commandExists('pnpm'))) throw new Error('pnpm is required to install the Agent Teams bundle into the profile (npm install -g pnpm)');
      log(`Installing ${TEAM_PROFILE_PACKAGE} into the swarm profile with pnpm ...`);
      const result = await installTeamBundle();
      if (!result.ok) throw new Error(`profile install failed: ${result.stderr.slice(-2000)}`);
    }
    step(`profile ${profileDir()} with ${TEAM_PROFILE_PACKAGE}@${TEAM_PROFILE_VERSION}`, teamBundleCurrent(), teamBundleCurrent() ? '' : `found ${teamBundleVersion() ?? 'nothing'}`);

    const profile = await verifyProfile();
    step('profile composes with sdk server + agent team rows', profile.ok, JSON.stringify(profile.rows));
    if (!profile.ok) throw new Error(`profile verification failed: ${profile.tail.slice(-2000)}`);

    const key = deepseekKeySource();
    step('DEEPSEEK_API_KEY', Boolean(key), key ? `from ${key}` : `add DEEPSEEK_API_KEY=... to ${keyFile()}`);
    return { ok: steps.every((s) => s.ok), steps, keyFile: keyFile(), dataDir: dataDir() };
  } catch (error) {
    step('setup', false, error.message.slice(0, 2000));
    return { ok: false, steps, keyFile: keyFile(), dataDir: dataDir() };
  }
}

/** Read-only health report. `agents: false` leaves the Codex subagents out, for a host that has its own. */
export async function runDoctor({ agents: withAgents = true } = {}) {
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok, ...(detail ? { detail } : {}) });
  const major = Number(process.versions.node.split('.')[0]);
  check(`node ${process.versions.node}`, major >= 22, major >= 22 ? '' : 'needs 22+');
  check('pnpm on PATH', await commandExists('pnpm'), 'needed once, to install the Agent Teams bundle');
  check(`dsh executable`, dshInstalled(), dshInstalled() ? dshBin() : 'run swarm_setup');
  if (dshInstalled()) {
    const v = await runDsh(['--version'], { timeout: 60_000 });
    check(`dsh --version ${v.stdout.trim()}`, v.ok, v.ok ? '' : v.stderr.slice(-300));
  }
  if (dshInstalled() && !process.env.DOTSWARM_DSH_BIN) {
    check(`harness is the pinned ${DSH_VERSION}`, dshCurrent(), dshCurrent() ? '' : `found ${installedDshVersion() ?? 'an unreadable install'}; run swarm_setup`);
  }
  check(`${TEAM_PROFILE_PACKAGE}@${TEAM_PROFILE_VERSION} in profile`, teamBundleCurrent(),
    teamBundleCurrent() ? profileDir() : `${teamBundleInstalled() ? `found ${teamBundleVersion()}; ` : ''}run swarm_setup`);
  if (withAgents) {
    const agents = agentsStatus();
    check('Codex subagents (designer, imager, writer)', agents.every((a) => a.state !== 'missing'),
      agents.length ? agents.map((a) => `${a.name} (${a.model}): ${a.state}`).join(', ') : 'no templates found; reinstall the plugin');
  }
  const withheld = withheldEnvNames();
  check('secrets withheld from the team', true, withheld.length
    ? `${withheld.join(', ')}; name any a build needs in DOTSWARM_ENV_ALLOW`
    : 'no other secret-looking variables in this environment');

  const key = deepseekKeySource();
  check('DEEPSEEK_API_KEY', Boolean(key), key ? `from ${key}` : `add DEEPSEEK_API_KEY=... to ${keyFile()}`);
  if (dshInstalled() && teamBundleInstalled()) {
    const profile = await verifyProfile();
    check('profile composes with sdk server + agent team rows', profile.ok, JSON.stringify(profile.rows));
  }
  return {
    ok: checks.every((c) => c.ok),
    checks,
    dataDir: dataDir(),
    keyFile: keyFile(),
    defaults: { model: DEFAULTS.model, visionModel: DEFAULTS.visionModel, provider: DEFAULTS.provider },
  };
}
