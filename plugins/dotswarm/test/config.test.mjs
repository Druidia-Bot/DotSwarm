import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-config-test-'));
const config = await import('../src/config.mjs');
const { harnessLockCurrent } = await import('../src/setup.mjs');
const { teamBundleCurrent } = await import('../src/profile.mjs');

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

test('a harness or bundle left by an older release is not taken for the pinned one', () => {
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

    place(config.profileDir(), config.TEAM_PROFILE_PACKAGE, '0.0.1');
    assert.equal(teamBundleCurrent(), false);
    place(config.profileDir(), config.TEAM_PROFILE_PACKAGE, config.TEAM_PROFILE_VERSION);
    assert.equal(teamBundleCurrent(), true);
  } finally {
    if (saved !== undefined) process.env.DOTSWARM_DSH_BIN = saved;
  }
});
