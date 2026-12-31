#!/usr/bin/env node
// setup | doctor | smoke --live [workspace] | profile-dump | halt [reason] | unhalt
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROFILE_NAME } from './config.mjs';
import { clearHalt, clearProviderHold, liveSlots, setHalt } from './control.mjs';
import { runDsh } from './profile.mjs';
import { runDoctor, runSetup } from './setup.mjs';
import { SwarmManager } from './swarm-manager.mjs';

const [command = 'doctor', ...rest] = process.argv.slice(2);
const flags = new Set(rest.filter((a) => a.startsWith('--')));
const positional = rest.filter((a) => !a.startsWith('--'));

function print(rows) {
  for (const r of rows) console.log(`${r.ok ? 'OK' : '!!'}  ${r.label}${r.detail ? `  ${r.detail}` : ''}`);
}

async function smoke() {
  if (!flags.has('--live')) {
    console.log('smoke needs --live (it spends DeepSeek tokens). It starts a 1-teammate swarm in a temp directory.');
    return;
  }
  const workspace = positional[0] ? path.resolve(positional[0]) : fs.mkdtempSync(path.join(os.tmpdir(), 'dotswarm-smoke-'));
  if (!positional[0]) fs.writeFileSync(path.join(workspace, 'README.md'), '# smoke\n');
  console.log(`workspace: ${workspace}`);
  const manager = new SwarmManager();
  const swarm = await manager.start({
    objective: 'Test delegation. Create one task on the shared board and have one named teammate create hello.txt containing the single line "hello from the swarm". Verify it with a shell command.',
    acceptance_criteria: ['hello.txt exists in the workspace with exactly that line'],
    workspace,
    max_agents: 1,
    isolate: false,
  });
  console.log(`started ${swarm.id}`);
  const run = async (s) => {
    const deadline = Date.now() + 10 * 60_000;
    while (s.phase !== 'idle' && s.alive && Date.now() < deadline) {
      await s.waitForChange(20_000);
      const now = s.status();
      console.log(`[${now.elapsedSeconds}s] ${now.phase} roster=${now.roster.map((r) => `${r.name}:${r.phase ?? r.status}`).join(',')} tasks=${JSON.stringify(now.tasks.counts)} messages=${now.messages} tokens=${JSON.stringify(now.cost.swarmTokens)}`);
    }
    return s.result();
  };
  const first = await run(swarm);
  console.log(JSON.stringify(first, null, 2));
  const read = () => { try { return fs.readFileSync(path.join(workspace, 'hello.txt'), 'utf8'); } catch { return null; } };
  const checks = [
    ['the Lead finished with a report', first.complete],
    ['hello.txt has the line', /^hello from the swarm\r?\n?$/.test(read() ?? '')],
    ['a named teammate did the work', swarm.status().roster.length === 2],
    ['the task board was used', first.tasks.completed >= 1],
  ];
  // Stop the runtime and reopen the same Lead session: the wire contract's resume, end to end.
  await swarm.stop();
  const again = await manager.resume(swarm.id, { instruction: 'Have the teammate you already have append a second line "resumed" to hello.txt, then verify the file has exactly two lines.' });
  console.log(`resumed as ${again.id}: ${JSON.stringify(again.resumed)}`);
  const second = await run(again);
  console.log(JSON.stringify({ report: second.report, tasks: second.tasks, roster: again.status().roster, cost: second.cost.swarmTokens }, null, 2));
  checks.push(
    ['the Lead session was reopened', again.resumed?.kind === 'reattached'],
    ['the reopened Lead finished with a report', second.complete],
    ['hello.txt gained the second line', /^hello from the swarm\r?\nresumed\r?\n?$/.test(read() ?? '')],
    ['no second teammate was needed', again.status().roster.length === 2],
  );
  await again.stop();
  print(checks.map(([label, ok]) => ({ label, ok: Boolean(ok) })));
  if (!checks.every(([, ok]) => ok)) {
    // The workspace is the evidence of what went wrong, so it stays.
    process.exitCode = 1;
  } else if (!positional[0]) {
    // One we made is scratch; one the caller named is theirs to keep.
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

try {
  if (command === 'doctor') {
    const report = await runDoctor();
    print(report.checks);
    console.log(`    data dir ${report.dataDir}`);
    console.log(`    key file ${report.keyFile}`);
    process.exitCode = report.ok ? 0 : 1;
  } else if (command === 'setup') {
    const report = await runSetup({ reinstall: flags.has('--reinstall'), log: (line) => console.log(line) });
    if (!report.ok) process.exitCode = 1;
    else console.log('\nSetup complete.');
  } else if (command === 'smoke') {
    await smoke();
  } else if (command === 'halt') {
    // The kill switch from outside any session: every server process on this machine sees the file.
    const halt = setHalt(positional.join(' ') || 'halted from the command line');
    console.log(`DotSwarm is halted since ${halt.since}. ${liveSlots().length} running swarm(s) stop within seconds; nothing starts until: npm run unhalt`);
  } else if (command === 'unhalt') {
    const was = clearHalt();
    clearProviderHold();
    console.log(was ? `The halt set at ${was.since} is lifted. Queues carry on; continue a stopped swarm with swarm_resume.` : 'DotSwarm was not halted.');
  } else if (command === 'profile-dump') {
    const r = await runDsh(['--profile', PROFILE_NAME, '--dump-config'], { timeout: 120_000 });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
  } else {
    console.log('usage: node src/cli.mjs <setup [--reinstall]|doctor|smoke --live [workspace]|profile-dump|halt [reason]|unhalt>');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
