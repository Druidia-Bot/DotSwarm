import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-config-test-'));
const config = await import('../src/config.mjs');
const { harnessLockCurrent } = await import('../src/setup.mjs');
const { PROFILE_PATCH, profileCurrent, profileManifest, writeProfileFiles } = await import('../src/profile.mjs');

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
    for (const id of ['progress-updates', 'action-cards', 'creation-recommendations', 'plugin-recommendations', 'tool-cordis']) {
      assert.ok(PROFILE_PATCH.includes(`- id: ${id}\n  disabled: true\n`), `${id} is for a person at a screen, not a team`);
    }
    assert.ok(fs.existsSync(config.agentsHome()));
  } finally {
    if (saved !== undefined) process.env.DOTSWARM_DSH_BIN = saved;
  }
});
