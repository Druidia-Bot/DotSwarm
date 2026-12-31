import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-config-test-'));
const config = await import('../src/config.mjs');
const { harnessLockCurrent } = await import('../src/setup.mjs');
const { PROFILE_PATCH, profileCurrent, profileManifest, profileRows, writeProfileFiles } = await import('../src/profile.mjs');

test('the team does not inherit secrets other than its own key', () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, {
      DEEPSEEK_API_KEY: 'sk-deepseek', OPENAI_API_KEY: 'sk-openai', GITHUB_TOKEN: 'ghp', AWS_SECRET_ACCESS_KEY: 'aws',
      DB_PASSWORD: 'pw', NPM_TOKEN: 'npm', TOKENIZERS_PARALLELISM: 'false', KEYBOARD_LAYOUT: 'us',
    });
    delete process.env.DOTSWARM_ENV_ALLOW;
    for (const name of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'DB_PASSWORD', 'NPM_TOKEN']) {
      assert.ok(config.withheldEnvNames().includes(name), name);
    }
    const env = config.dshEnv({ SWARM_ID: 'sw-1' });
    assert.equal(env.DEEPSEEK_API_KEY, 'sk-deepseek');
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    assert.equal(env.TOKENIZERS_PARALLELISM, 'false', 'a name that only resembles a secret passes');
    assert.equal(env.KEYBOARD_LAYOUT, 'us');
    assert.equal(env.SWARM_ID, 'sw-1');
    assert.equal(env.DSH_TELEMETRY_DISABLED, '1');
    assert.equal(env.DSH_AGENTS_HOME, config.agentsHome(), 'the team reads an agents home of ours, not the user\'s instructions and skills');
    assert.ok(config.agentsHome().startsWith(config.dshHome()));

    // A build that needs a token names it; * hands everything over.
    process.env.DOTSWARM_ENV_ALLOW = 'npm_token, GITHUB_TOKEN';
    assert.equal(config.dshEnv().NPM_TOKEN, 'npm');
    assert.equal(config.dshEnv().GITHUB_TOKEN, 'ghp');
    assert.equal(config.dshEnv().OPENAI_API_KEY, undefined);
    process.env.DOTSWARM_ENV_ALLOW = '*';
    assert.deepEqual(config.withheldEnvNames(), []);
    assert.equal(config.dshEnv().OPENAI_API_KEY, 'sk-openai');
  } finally {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  }
});

test('names with KEY or PAT as a word and URLs with a password are withheld too', () => {
  const env = {
    SUPABASE_SERVICE_ROLE_KEY: 'x', ENCRYPTION_KEY: 'x', JWT_KEY: 'x', SIGNING_KEY: 'x', GH_PAT: 'x',
    DATABASE_URL: 'postgres://user:pass@host/db', CACHE: 'redis://:pass@host:6379',
    REPLICA_URL: 'postgres://user@host:5432/db', HOMEPAGE: 'http://localhost:8080/@me',
    SSH_AUTH_SOCK: '/tmp/agent', PATH: '/bin', KEYBOARD_LAYOUT: 'us', APIKEY: 'x', DEEPSEEK_API_KEY: 'x',
  };
  const withheld = ['APIKEY', 'CACHE', 'DATABASE_URL', 'ENCRYPTION_KEY', 'GH_PAT', 'JWT_KEY', 'SIGNING_KEY', 'SUPABASE_SERVICE_ROLE_KEY'];
  assert.deepEqual(config.withheldEnvNames(env), withheld);
  const proxies = Object.fromEntries(['HTTPS_PROXY', 'http_proxy', 'ALL_PROXY'].map((name) => [name, 'http://u:p@proxy:8080']));
  assert.deepEqual(config.withheldEnvNames({ ...env, ...proxies }), withheld, 'the harness reaches the provider through these');
  assert.deepEqual(config.withheldEnvNames({ ...env, DOTSWARM_ENV_ALLOW: 'database_url' }), withheld.filter((name) => name !== 'DATABASE_URL'));
});

test('only a key file with a value in it counts as a configured key', () => {
  const saved = { DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY, DOTSWARM_HOME: process.env.DOTSWARM_HOME };
  delete process.env.DEEPSEEK_API_KEY;
  process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-key-test-'));
  try {
    fs.mkdirSync(config.dshHome(), { recursive: true });
    const source = (text) => { fs.writeFileSync(config.keyFile(), text); return config.deepseekKeySource(); };
    for (const text of ['', 'DEEPSEEK_API_KEY=\nOTHER=1\n', 'DEEPSEEK_API_KEY=""\n', '# DEEPSEEK_API_KEY=not-a-real-key\n']) assert.equal(source(text), null, JSON.stringify(text));
    for (const text of ['DEEPSEEK_API_KEY=not-a-real-key\n', 'OTHER=1\r\nexport DEEPSEEK_API_KEY="not-a-real-key"\r\n']) assert.equal(source(text), 'dsh-home/.env', JSON.stringify(text));
  } finally {
    process.env.DOTSWARM_HOME = saved.DOTSWARM_HOME;
    if (saved.DEEPSEEK_API_KEY !== undefined) process.env.DEEPSEEK_API_KEY = saved.DEEPSEEK_API_KEY;
  }
});

test('the profile check reads the rows of the composed tree', () => {
  const dump = (manager) => `- id: agent-team  \n  name: x\n  config:\n    defaultEnabled: true\n- id: tool-plugin-manager\n  name: y\n${manager}- id: last\n  disabled: true\n`;
  const off = profileRows(dump('  disabled: true\n'));
  assert.deepEqual([off.agentTeam, off.teamModeOn, off.pluginManagerOff], [true, true, true]);
  assert.equal(profileRows(dump('')).pluginManagerOff, false);
});

test('the shipped lockfile is for the pinned harness', () => {
  assert.ok(fs.existsSync(config.harnessLockFile()));
  assert.equal(harnessLockCurrent(), true, 'regenerate harness-lock.json when DSH_VERSION changes');
});

test('the harness sets which Node versions a swarm can run on', () => {
  for (const version of [...config.NODE_FLOORS, '24.22.4', '24.24.0', '26.14.0', '26.15.1', '27.0.0']) {
    assert.equal(config.nodeSupported(version), true, version);
  }
  for (const version of ['22.22.3', '24.13.1', '24.22.2', '25.9.0', '26.0.0', '26.13.0']) {
    assert.equal(config.nodeSupported(version), false, version);
  }
  const [first, second] = config.NODE_FLOORS;
  const range = `^${first} || >=${second}`;
  const engines = (file) => JSON.parse(fs.readFileSync(path.join(config.ROOT, file), 'utf8'));
  assert.equal(engines('package.json').engines.node, range);
  assert.equal(engines('harness-lock.json').packages[`node_modules/${config.DSH_PACKAGE}`].engines.node, range, 'the range the pinned harness declares');
  for (const file of ['README.md', 'install-codex.sh', 'install-codex.ps1']) {
    const text = fs.readFileSync(path.join(config.ROOT, '..', '..', file), 'utf8');
    for (const floor of config.NODE_FLOORS) assert.ok(text.includes(floor), `${file} names Node ${floor}`);
  }
});

test('a harness or profile left by an older release is not taken for the current one', () => {
  const place = (dir, name, version) => {
    const target = path.join(dir, 'node_modules', ...name.split('/'));
    fs.mkdirSync(path.join(target, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(target, 'lib', 'bin.js'), '');
  };
  const saved = process.env.DOTSWARM_DSH_BIN;
  delete process.env.DOTSWARM_DSH_BIN;
  try {
    assert.equal(config.dshCurrent(), false);
    place(config.harnessDir(), config.DSH_PACKAGE, '0.0.1');
    assert.equal(config.dshInstalled(), true);
    assert.equal(config.installedDshVersion(), '0.0.1');
    assert.equal(config.dshCurrent(), false, 'installed, but not the version this release pins');
    place(config.harnessDir(), config.DSH_PACKAGE, config.DSH_VERSION);
    assert.equal(config.dshCurrent(), true);

    // Releases before 1.9.0 installed an Agent Teams bundle into the profile with pnpm.
    const profile = config.profileDir();
    place(profile, '@deepseek-ai/dsh-experimental-agent-team-profile', '0.1.5-alpha.2');
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), '');
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dependencies: { old: '1' } }));
    fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '# an older layer\n');
    assert.equal(profileCurrent(), false);
    writeProfileFiles();
    assert.equal(profileCurrent(), true);
    assert.deepEqual(fs.readdirSync(profile).sort(), ['cordis.patch.yml', 'package.json'], 'what the old bundle left is removed');
    assert.deepEqual(profileManifest().dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-sdk-app'], 'only bundles the harness ships');
    assert.equal(profileManifest().dependencies, undefined, 'nothing to install');
    assert.match(PROFILE_PATCH, /- id: agent-team\n  config:\n    defaultEnabled: true/, 'Team mode is off upstream for new sessions');
    assert.match(PROFILE_PATCH, /- id: session-log-deepseek\n  config:\n    enabled: false/);
    for (const id of ['progress-updates', 'action-cards', 'creation-recommendations', 'plugin-recommendations', 'tool-cordis', 'tool-plugin-manager']) {
      assert.ok(PROFILE_PATCH.includes(`- id: ${id}\n  disabled: true\n`), `${id} is for a person at a screen, not a team`);
    }
    assert.ok(fs.existsSync(config.agentsHome()));
  } finally {
    if (saved !== undefined) process.env.DOTSWARM_DSH_BIN = saved;
  }
});
