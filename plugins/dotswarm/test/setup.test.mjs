import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

process.env.DOTSWARM_MAX_SWARMS = '';
const { DSH_PACKAGE, DSH_VERSION, VERSION, controlDir, dshBin, dshCurrent, harnessDir, installMarker, profileDir } = await import('../src/config.mjs');
const { readSetup } = await import('../src/control.mjs');
const { profileCurrent } = await import('../src/profile.mjs');
const { ensureSetup, runSetup } = await import('../src/setup.mjs');
const { QueueManager } = await import('../src/queue-runner.mjs');
const { SwarmManager } = await import('../src/swarm-manager.mjs');

const fake = fileURLToPath(new URL('./fixtures/fake-dsh.mjs', import.meta.url));
const setupFile = () => path.join(controlDir(), 'setup.json');
const write = (file, data) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(data)); };
/** A claim or slot as another live process on this computer would leave it. */
const elsewhere = (age = 0) => ({ pid: process.ppid, heartbeatAt: new Date(Date.now() - age).toISOString() });

beforeEach(() => {
  process.env.DOTSWARM_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-setup-'));
  process.env.DOTSWARM_DSH_BIN = fake;
  delete process.env.FAKE_DSH_MODE;
});

test('setup runs once per release, for everyone who asks at the same time', async () => {
  const notes = await Promise.all([ensureSetup(), ensureSetup(), ensureSetup()]);
  assert.equal(notes.filter(Boolean).length, 1);
  assert.deepEqual(readSetup(), { release: VERSION, complete: true, busy: false });
  assert.equal(profileCurrent(), true);
  assert.equal(await ensureSetup(), null);
  // A profile someone changed is put back.
  fs.appendFileSync(path.join(profileDir(), 'cordis.patch.yml'), '- id: extra\n');
  assert.match(await ensureSetup(), /set itself up/);
  // An update runs it again.
  write(setupFile(), { release: '1.0.0', complete: true });
  assert.match(await ensureSetup(), /set itself up/);
});

test('a setup in another session is waited for, and one that died is taken over', async () => {
  await ensureSetup();
  write(setupFile(), { release: VERSION, complete: false, claim: elsewhere() });
  assert.equal(readSetup().busy, true);
  let done = false;
  const waiting = ensureSetup().then((note) => { done = true; return note; });
  await new Promise((resolve) => { setTimeout(resolve, 700); });
  assert.equal(done, false);
  write(setupFile(), { release: VERSION, complete: true });
  assert.equal(await waiting, null, 'the other session did the work');
  write(setupFile(), { release: VERSION, complete: false, claim: elsewhere(10 * 60_000) });
  assert.match(await ensureSetup(), /set itself up/);
});

test('an older session never undoes a newer setup, and a compatible one just works', async () => {
  await ensureSetup();
  write(setupFile(), { release: '99.10.0', complete: true });
  assert.equal(await ensureSetup(), null, 'the newer release left what this one needs');
  fs.appendFileSync(path.join(profileDir(), 'cordis.patch.yml'), '- id: newer\n');
  await assert.rejects(ensureSetup(), /99\.10\.0 has set this computer up, and this session still runs .* Start a new session/);
  assert.equal(profileCurrent(), false, 'nothing was changed');
  assert.equal(readSetup().release, '99.10.0');
  // Nor one that was cut short.
  write(setupFile(), { release: '99.10.0', complete: false });
  await assert.rejects(ensureSetup(), { code: 'NOT_SET_UP' });
  // Going back on purpose stays possible.
  await runSetup({ agents: false });
  assert.equal(readSetup().release, VERSION);
});

test('the harness is not replaced under a running swarm', async () => {
  delete process.env.DOTSWARM_DSH_BIN;
  const installed = path.join(harnessDir(), 'node_modules', ...DSH_PACKAGE.split('/'), 'package.json');
  write(installed, { version: '0.0.1' });
  write(setupFile(), { release: '1.0.0', complete: true });
  write(path.join(controlDir(), 'slots', 'sw-other.json'), elsewhere());
  await assert.rejects(ensureSetup(), /1 running swarm\(s\) still use the installed harness 0\.0\.1: sw-other/);
  assert.equal(JSON.parse(fs.readFileSync(installed, 'utf8')).version, '0.0.1');
  assert.deepEqual(readSetup(), { release: '1.0.0', complete: true, busy: false });
});

test('a setup that fails starts nothing and is tried again', async () => {
  process.env.FAKE_DSH_MODE = 'bad-profile';
  let launched = 0;
  const manager = new SwarmManager({ prepare: ensureSetup, launch: () => { launched += 1; throw new Error('not in this test'); } });
  await assert.rejects(manager.start({ objective: 'x', workspace: os.tmpdir() }), /could not set itself up: the swarm profile does not work with the harness: not as this release needs: agentTeam, teamModeOn/);
  assert.equal(launched, 0);
  assert.equal(readSetup().complete, false);
  delete process.env.FAKE_DSH_MODE;
  assert.match(await ensureSetup(), /set itself up/);
});

test('an install that was cut short is repaired', async (t) => {
  delete process.env.DOTSWARM_DSH_BIN;
  // The right version number, a program that starts, and the marker of an install that never finished.
  const dsh = path.join(harnessDir(), 'node_modules', ...DSH_PACKAGE.split('/'));
  write(path.join(dsh, 'package.json'), { version: DSH_VERSION, type: 'module' });
  fs.mkdirSync(path.dirname(dshBin()), { recursive: true });
  fs.copyFileSync(fake, dshBin());
  assert.equal(dshCurrent(), true);
  fs.writeFileSync(installMarker(), '');
  assert.equal(dshCurrent(), false);
  // An npm that puts a working one there.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-npm-'));
  const script = path.join(bin, 'npm.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; fs.copyFileSync(${JSON.stringify(fake)}, ${JSON.stringify(dshBin())}); fs.appendFileSync(${JSON.stringify(path.join(bin, 'calls'))}, 'x');`);
  fs.writeFileSync(path.join(bin, 'npm.cmd'), `@"${process.execPath}" "${script}"`);
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\nexec "${process.execPath}" "${script}"`, { mode: 0o755 });
  const { PATH } = process.env;
  process.env.PATH = bin + path.delimiter + PATH;
  t.after(() => { process.env.PATH = PATH; });
  assert.match(await ensureSetup(), /set itself up/);
  assert.equal(fs.readFileSync(path.join(bin, 'calls'), 'utf8'), 'x', 'installed once');
  assert.equal(dshCurrent(), true);
});

test('a setup slower than a tool call carries on by itself and starts nothing', async () => {
  await assert.rejects(ensureSetup({ answerWithinMs: 1 }), { code: 'NOT_SET_UP', message: /still setting itself up/ });
  while (readSetup().busy) await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.equal(await ensureSetup(), null);
});

test('a queue keeps its jobs and their attempts while another release has the computer', async (t) => {
  await ensureSetup();
  write(setupFile(), { release: '99.0.0', complete: true });
  fs.appendFileSync(path.join(profileDir(), 'cordis.patch.yml'), '- id: newer\n');
  const swarms = new SwarmManager({ prepare: ensureSetup, launch: () => { throw new Error('not in this test'); } });
  const queues = new QueueManager(swarms, { tickMs: 50, retryDelayMs: 10 });
  t.after(() => queues.shutdownAll());
  const { runner } = queues.create({ workspace: os.tmpdir(), mode: 'brief', jobs: [{ objective: 'a' }, { objective: 'b' }] });
  await new Promise((resolve) => { setTimeout(resolve, 600); });
  assert.deepEqual(runner.queue.read().jobs.map((job) => [job.state, job.attempts]), [['pending', 0], ['pending', 0]]);
  assert.match(runner.status().runnerError, /Start a new session/);
});
