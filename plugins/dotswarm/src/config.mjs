// Paths, defaults, and environment resolution for DotSwarm.
// The plugin directory is read-only (Codex caches it); everything generated
// lives in a per-user data directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The plugin directory: this file's parent. */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export const PROFILE_NAME = 'swarm';
export const DSH_PACKAGE = '@deepseek-ai/dsh';
export const DSH_VERSION = '0.4.0-rc.2';
// The harness refuses other Node versions; the runtime is started with the Node that runs this server.
// Oldest release per supported major, ascending. Majors between them are refused, later ones accepted.
export const NODE_FLOORS = Object.freeze(['24.22.3', '26.13.1']);
export const NODE_NEEDED = `Node ${NODE_FLOORS[0]} or a newer 24.x, or Node ${NODE_FLOORS[1]} or newer`;

export const DEFAULTS = Object.freeze({
  provider: 'deepseek-official',
  // Reads images natively, so design swarms need no separate model.
  model: 'deepseek-flash',
  // build: implement a spec. brief: read sources and condense them for the coordinator.
  // verify: check the requested work and fix mechanical defects. refactor: resolve an audit list.
  modes: ['build', 'brief', 'verify', 'refactor'],
  briefWords: 12_000,
  briefWordsCap: 30_000,
  maxAgents: 1,
  maxAgentsCap: 7,
  // workspace-write blocks spawning native toolchain binaries on Windows (esbuild, workerd).
  permissionMode: 'danger-full-access',
  permissionModes: ['danger-full-access', 'workspace-write', 'read-only'],
  initializeTimeoutMs: 120_000,
  requestTimeoutMs: 30_000,
});

/** Per-user data directory: DOTSWARM_HOME, else %LOCALAPPDATA%\DotSwarm on Windows or ~/.dotswarm. */
export function dataDir() {
  if (process.env.DOTSWARM_HOME) return path.resolve(process.env.DOTSWARM_HOME);
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'DotSwarm');
  }
  return path.join(os.homedir(), '.dotswarm');
}

export function harnessDir() {
  return path.join(dataDir(), 'harness');
}

export function dshHome() {
  return path.join(dataDir(), 'dsh-home');
}

export function swarmsDir() {
  return path.join(dataDir(), 'swarms');
}

/** One directory per job queue: the queue file and nothing else. */
export function queuesDir() {
  return path.join(dataDir(), 'queues');
}

/** Small files every DotSwarm server process on this machine shares: halt switch, runtime slots, provider hold. */
export function controlDir() {
  return path.join(dataDir(), 'control');
}

/**
 * Limits DotSwarm enforces itself, because the harness has no token cap, no teammate cap, and no
 * request throttle of its own. The job defaults come from 243 real swarm logs: half used under
 * 32 million tokens and nine in ten under 140 million (almost all of it cached prompt reads), and
 * nine in ten finished inside 110 minutes.
 */
export const LIMITS = Object.freeze({
  // Runtimes open at once on this machine, across every server process. Each is a Node process.
  maxSwarms: 8,
  queueConcurrency: 4,
  queueMaxAttempts: 2,
  queueMaxJobs: 500,
  // A lease not renewed for this long means the process running the job is gone.
  queueLeaseMs: 60_000,
  // Per queue job unless the queue says otherwise; 0 means no cap.
  jobTokenBudget: 200_000_000,
  jobMaxMinutes: 120,
  // The Lead is told to wrap up once this share of a limit is used.
  warnRatio: 0.8,
});

function positiveInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** How many runtimes may be open on this machine at once: DOTSWARM_MAX_SWARMS, else 8. */
export function maxSwarms() {
  return positiveInt(process.env.DOTSWARM_MAX_SWARMS) ?? LIMITS.maxSwarms;
}

/**
 * A limit as the caller gave it, else the user's default from the environment, else `fallback`.
 * Zero from the caller means no limit. Returns null for no limit.
 */
export function limitOf(value, envName, fallback = null) {
  if (value !== undefined && value !== null && value !== '') return positiveInt(value);
  return positiveInt(process.env[envName]) ?? fallback;
}

/** A setting that must be one of a few values: `fallback` when absent, an error when it is anything else. */
export function oneOf(value, name, allowed, fallback) {
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) throw new Error(`${name} must be one of ${allowed.join(', ')}`);
  return value;
}

/** The directory a team works in, as the caller named it: never the one this server happens to run from. */
export function requireWorkspace(value) {
  const given = String(value ?? '').trim();
  if (!path.isAbsolute(given)) throw new Error('workspace is required: the absolute path of the directory the team works in');
  const workspace = path.resolve(given);
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error(`workspace does not exist: ${workspace}`);
  return workspace;
}

/** An empty agents home of our own: the team must not load the user's global instructions or skills. */
export function agentsHome() {
  return path.join(dshHome(), 'agents-home');
}

/** Whether the Node running this process can run the pinned harness. */
export function nodeSupported(version = process.versions.node) {
  const [major, minor = 0, patch = 0] = version.split('.').map(Number);
  const floors = NODE_FLOORS.map((floor) => floor.split('.').map(Number));
  if (major > floors.at(-1)[0]) return true;
  const floor = floors.find(([m]) => m === major);
  return Boolean(floor) && (minor > floor[1] || (minor === floor[1] && patch >= floor[2]));
}

export function profileDir() {
  return path.join(dshHome(), 'profiles', PROFILE_NAME);
}

/** The dsh launcher script, run through the current node executable. */
export function dshBin() {
  const override = process.env.DOTSWARM_DSH_BIN;
  if (override) return path.resolve(override);
  return path.join(harnessDir(), 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
}

export function dshInstalled() {
  return fs.existsSync(dshBin());
}

/** Version of an installed package, or null when it is absent or unreadable. */
export function packageVersion(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

/** The harness version actually installed. A DOTSWARM_DSH_BIN override is the user's own and has none. */
export function installedDshVersion() {
  if (process.env.DOTSWARM_DSH_BIN) return null;
  return packageVersion(path.join(harnessDir(), 'node_modules', ...DSH_PACKAGE.split('/')));
}

/** Whether the harness is present and is the pinned version (an override is taken as is). */
export function dshCurrent() {
  if (!dshInstalled()) return false;
  return Boolean(process.env.DOTSWARM_DSH_BIN) || (installedDshVersion() === DSH_VERSION && !fs.existsSync(installMarker()));
}

/** There while npm installs the harness. One left behind means the install was cut short: the version is right and packages are missing. */
export function installMarker() {
  return path.join(harnessDir(), 'installing');
}

/** npm lockfile for the pinned harness, shipped with the plugin so its whole dependency tree is pinned. */
export function harnessLockFile() {
  return path.join(ROOT, 'harness-lock.json');
}

export function findingsServerPath() {
  return path.join(ROOT, 'src', 'findings-server.mjs');
}

export function keyFile() {
  return path.join(dshHome(), '.env');
}

/** Whether a DeepSeek key is discoverable by dsh (env, DSH_HOME .env, or credentials file). */
export function deepseekKeySource() {
  if (process.env.DEEPSEEK_API_KEY) return 'environment';
  const home = dshHome();
  for (const [file, label, configured] of [
    [path.join(home, '.credentials.yaml'), 'dsh-home/.credentials.yaml', /DEEPSEEK_API_KEY/],
    // An empty or commented line is a key nobody has filled in yet.
    [path.join(home, '.env'), 'dsh-home/.env', /^\s*(export\s+)?DEEPSEEK_API_KEY[ \t]*=[ \t]*["']?[^\s"'#]/m],
  ]) {
    try {
      if (configured.test(fs.readFileSync(file, 'utf8'))) return label;
    } catch { /* absent */ }
  }
  return null;
}

const SECRET_NAME = /(^|_)((API|ACCESS|PRIVATE)?KEY|PAT|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIALS?)(_|$)/i;
const URL_WITH_PASSWORD = /^\s*[a-z][a-z0-9+.-]*:\/\/[^\s/?#:]*:[^\s/?#]+@/i;
// The harness routes its own model requests through these, so a team without them cannot reach the provider.
const PROXY_NAME = /^(https?|all)_proxy$/i;

/**
 * Names of environment variables that look like secrets, by their name or because the value is a
 * URL with a password in it, and are therefore not handed to the team: it runs with full access by
 * default and reads untrusted material. DEEPSEEK_API_KEY and the standard proxy variables always
 * pass; DOTSWARM_ENV_ALLOW names others a build needs (comma-separated), or * for everything.
 */
export function withheldEnvNames(env = process.env) {
  const allow = String(env.DOTSWARM_ENV_ALLOW ?? '').split(',').map((name) => name.trim().toUpperCase()).filter(Boolean);
  if (allow.includes('*')) return [];
  const allowed = new Set(['DEEPSEEK_API_KEY', ...allow]);
  return Object.entries(env)
    .filter(([name, value]) => (SECRET_NAME.test(name) || (URL_WITH_PASSWORD.test(value) && !PROXY_NAME.test(name))) && !allowed.has(name.toUpperCase()))
    .map(([name]) => name).sort();
}

/** Environment handed to every dsh subprocess. Telemetry off, home pinned, other secrets withheld. */
export function dshEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of withheldEnvNames(env)) delete env[name];
  return {
    ...env,
    DSH_HOME: dshHome(),
    DSH_AGENTS_HOME: agentsHome(),
    DSH_TELEMETRY_MODE: 'DISABLED',
    DSH_TELEMETRY_DISABLED: '1',
    ...extra,
  };
}

/** Tool-result error codes that are the harness's own guards working, not team failures. */
export const BENIGN_TOOL_ERRORS = new Set([
  'FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'FS_EDIT_NOT_FOUND', 'FS_NOT_FOUND', 'SEARCH_FAILED',
]);

/** Optional USD per million tokens for the cost line; unset means tokens only. */
export function tokenPrices() {
  const input = Number(process.env.DOTSWARM_PRICE_INPUT_PER_M);
  const output = Number(process.env.DOTSWARM_PRICE_OUTPUT_PER_M);
  if (!(Number.isFinite(input) && Number.isFinite(output) && (input > 0 || output > 0))) return null;
  // Prompt tokens served from the provider cache bill at their own, much lower rate.
  const cacheRead = process.env.DOTSWARM_PRICE_CACHE_READ_PER_M ? Number(process.env.DOTSWARM_PRICE_CACHE_READ_PER_M) : NaN;
  return { input, output, ...(Number.isFinite(cacheRead) && cacheRead >= 0 ? { cacheRead } : {}) };
}

export function toPosix(p) {
  return p.split(path.sep).join('/');
}
