// Setup and doctor as data: used by the CLI and by the swarm_setup / swarm_doctor tools.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULTS, DSH_PACKAGE, DSH_VERSION, NODE_NEEDED, VERSION, dataDir, deepseekKeySource, dshBin, dshCurrent, dshHome,
  dshInstalled, harnessDir, harnessLockFile, installMarker, installedDshVersion, keyFile, maxSwarms, nodeSupported, profileDir, withheldEnvNames,
} from './config.mjs';
import { liveSlots, readHalt, readSetup, recordSetup, withSetup } from './control.mjs';
import { agentsStatus, codexHome, installAgents } from './agents.mjs';
import { profileCurrent, runDsh, verifyProfile, writeProfileFiles } from './profile.mjs';

const execFileAsync = promisify(execFile);
// Below the 11 minutes a host waits for one tool call.
const ANSWER_WITHIN_MS = 9 * 60_000;
/** A reason to wait that says nothing about the work: a queue keeps the job and its attempt. */
const notReady = (message) => Object.assign(new Error(message), { code: 'NOT_SET_UP' });
const SETS_ITSELF_UP = 'the next swarm sets this up; swarm_setup does it now';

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
  fs.writeFileSync(installMarker(), '');
  const locked = await npmInstall(dir);
  fs.rmSync(installMarker());
  return { locked };
}

/** @returns {Promise<boolean>} whether the shipped lockfile was used */
async function npmInstall(dir) {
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
      return true;
    } catch { /* fall through to an unlocked install */ }
  }
  fs.rmSync(lock, { force: true });
  await npm('npm install --ignore-scripts --no-audit --no-fund --save-exact');
  return false;
}

/**
 * Idempotent setup: harness, profile, composition check. One runs at a time on this computer.
 * A harness left by an older release is replaced when this release pins another version.
 * @param {object} [options]
 * @param {boolean} [options.agents] install the Codex subagents; false on a host that has its own
 * @returns {Promise<{ok: boolean, steps: Array<{label: string, ok: boolean, detail?: string}>, keyFile: string, dataDir: string}>}
 */
export async function runSetup(options) {
  const { error: _shownInSteps, ...report } = await withSetup(() => setUp(options));
  return report;
}

async function setUp({ reinstall = false, agents: withAgents = true, log = () => {} } = {}) {
  const steps = [];
  const step = (label, ok, detail = '') => { steps.push({ label, ok, ...(detail ? { detail } : {}) }); log(`${ok ? 'OK' : '!!'}  ${label}${detail ? `  ${detail}` : ''}`); };
  try {
    // The subagents are plain Codex agents: they work with or without DeepSeek, so install them first.
    if (withAgents) {
      const agents = installAgents();
      step('Codex subagents in ' + codexHome(), agents.length > 0 && agents.every((a) => a.state !== 'missing'),
        agents.map((a) => `${a.name} (${a.model}): ${a.state}`).join(', '));
    }

    if (!nodeSupported()) throw new Error(`the DeepSeek Harness needs ${NODE_NEEDED}; this server runs on Node ${process.versions.node}. Update Node, restart the session, and run setup again`);
    let locked = null;
    const install = !dshCurrent() || (reinstall && !process.env.DOTSWARM_DSH_BIN);
    const had = installedDshVersion();
    const open = liveSlots();
    if (install && had && open.length) {
      throw notReady(`${open.length} running swarm(s) still use the installed harness ${had}: ${open.join(', ')}. Wait until they finish or stop them, then try again`);
    }
    recordSetup(VERSION, false);
    if (install) {
      log(`Installing ${DSH_PACKAGE}@${DSH_VERSION} into ${harnessDir()}${had ? ` (replacing ${had})` : ''} (a few minutes) ...`);
      ({ locked } = await installHarness());
    }
    step(`harness ${DSH_PACKAGE}@${DSH_VERSION}`, dshCurrent(),
      `${dshBin()}${locked === false ? ' (installed without the shipped lockfile)' : ''}`);
    if (!dshCurrent()) throw new Error(`harness install did not produce ${DSH_PACKAGE}@${DSH_VERSION} (found ${installedDshVersion() ?? 'nothing'})`);

    fs.mkdirSync(dshHome(), { recursive: true });
    writeProfileFiles();
    step(`profile ${profileDir()}`, profileCurrent());

    const profile = await verifyProfile();
    step('profile composes with the sdk server and Agent Teams switched on', profile.ok, JSON.stringify(profile.rows));
    if (!profile.ok) throw new Error(`the swarm profile does not work with the harness: ${profile.cause}. If the harness is damaged, swarm_setup with reinstall true replaces it`);
    recordSetup(VERSION, true);

    const key = deepseekKeySource();
    step('DEEPSEEK_API_KEY', Boolean(key), key ? `from ${key}` : `add DEEPSEEK_API_KEY=... to ${keyFile()}`);
    return { ok: steps.every((s) => s.ok), steps, keyFile: keyFile(), dataDir: dataDir() };
  } catch (error) {
    step('setup', false, error.message.slice(0, 2000));
    return { ok: false, error, steps, keyFile: keyFile(), dataDir: dataDir() };
  }
}

const older = (a, b) => a.localeCompare(b, undefined, { numeric: true }) < 0;

/** Whether this release, or a newer one that left everything as this one needs it, has set the computer up. */
function setUpForUs() {
  const { release, complete } = readSetup();
  return complete && !older(release, VERSION) && dshCurrent() && profileCurrent();
}

/**
 * Set this computer up when that has not been done for this release, so nobody has to ask for it
 * after an install or an update. An older session that is still open never undoes a newer setup.
 * One that takes longer than a host waits for a tool carries on by itself, and nothing starts yet.
 * @returns {Promise<string|null>} what was done, for the coordinator to pass on; null when nothing was
 */
export async function ensureSetup({ answerWithinMs = ANSWER_WITHIN_MS } = {}) {
  if (!readSetup().busy && setUpForUs()) return null;
  const work = withSetup(async () => {
    // Another session may have done it while this one waited.
    if (setUpForUs()) return null;
    const { release } = readSetup();
    if (release && older(VERSION, release)) {
      throw notReady(`DotSwarm ${release} has set this computer up, and this session still runs ${VERSION}. Start a new session so the updated plugin loads. Call swarm_setup only if the user went back to ${VERSION} on purpose.`);
    }
    const report = await setUp({ agents: false });
    if (report.error) {
      throw Object.assign(new Error(`DotSwarm could not set itself up: ${report.error.message.slice(0, 2000)}. The next swarm tries again.`), { code: report.error.code });
    }
    return `DotSwarm set itself up for release ${VERSION} first; that happens once per release.`;
  });
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(notReady('DotSwarm is still setting itself up, which goes on in the background. Nothing was started; make the same call again in a few minutes.')), answerWithinMs);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The key is the one thing only the user can add, so this also makes the folder its file goes in. */
export function requireKey() {
  if (deepseekKeySource()) return;
  fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
  throw new Error(`No DEEPSEEK_API_KEY found in the environment or in ${keyFile()}. Ask the user to put DEEPSEEK_API_KEY=... in that file, then retry; the rest of the setup runs by itself.`);
}

/** Read-only health report. `agents: false` leaves the Codex subagents out, for a host that has its own. */
export async function runDoctor({ agents: withAgents = true } = {}) {
  const checks = [];
  const check = (label, ok, detail = '') => checks.push({ label, ok, ...(detail ? { detail } : {}) });
  check(`node ${process.versions.node}`, nodeSupported(), nodeSupported() ? '' : `the DeepSeek Harness needs ${NODE_NEEDED}`);
  check(`dsh executable`, dshInstalled(), dshInstalled() ? dshBin() : SETS_ITSELF_UP);
  if (dshInstalled()) {
    const v = await runDsh(['--version'], { timeout: 60_000 });
    check(`dsh --version ${v.stdout.trim()}`, v.ok, v.ok ? '' : v.stderr.slice(-300));
  }
  if (dshInstalled() && !process.env.DOTSWARM_DSH_BIN) {
    check(`harness is the pinned ${DSH_VERSION}`, dshCurrent(), dshCurrent() ? '' : `found ${installedDshVersion() ?? 'an unreadable install'}; ${SETS_ITSELF_UP}`);
  }
  check('swarm profile is the one this release writes', profileCurrent(), profileCurrent() ? profileDir() : SETS_ITSELF_UP);
  if (withAgents) {
    const agents = agentsStatus();
    check('Codex subagents', agents.length > 0 && agents.every((a) => a.state !== 'missing'),
      agents.length ? agents.map((a) => `${a.name} (${a.model}): ${a.state}`).join(', ') : 'no templates found; reinstall the plugin');
  }
  const withheld = withheldEnvNames();
  check('secrets withheld from the team', true, withheld.length
    ? `${withheld.join(', ')}; name any a build needs in DOTSWARM_ENV_ALLOW`
    : 'no other secret-looking variables in this environment');

  const halt = readHalt();
  check(`swarm runtimes open on this machine: ${liveSlots().length} of ${maxSwarms()}`, !halt, halt
    ? `halted since ${halt.since}${halt.reason ? ` (${halt.reason})` : ''}; nothing starts until swarm_halt is called with on false`
    : 'raise the limit with DOTSWARM_MAX_SWARMS');

  const key = deepseekKeySource();
  check('DEEPSEEK_API_KEY', Boolean(key), key ? `from ${key}` : `add DEEPSEEK_API_KEY=... to ${keyFile()}`);
  if (dshInstalled() && profileCurrent()) {
    const profile = await verifyProfile();
    check('profile composes with the sdk server and Agent Teams switched on', profile.ok, JSON.stringify(profile.rows));
  }
  return {
    ok: checks.every((c) => c.ok),
    checks,
    dataDir: dataDir(),
    keyFile: keyFile(),
    defaults: { model: DEFAULTS.model, provider: DEFAULTS.provider },
  };
}
