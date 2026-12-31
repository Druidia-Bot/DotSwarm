// A swarm on disk: <data dir>/swarms/<id> with its spec, saved state and event log. This is how another
// server process, or a later one, lists a swarm, reads it and tells whether anyone still runs it.
import fs from 'node:fs';
import path from 'node:path';
import { swarmsDir } from './config.mjs';
import { pidAlive } from './control.mjs';
import { readJson, writeJsonAtomic } from './lock.mjs';
import { SwarmState } from './swarm-state.mjs';

export const OWNER_HEARTBEAT_MS = 30_000;
const OWNER_STALE_MS = 4 * OWNER_HEARTBEAT_MS;
const SWARM_ID = /^sw-[A-Za-z0-9-]+$/;

export const swarmDir = (id) => path.join(swarmsDir(), id);
export const isSwarmId = (id) => SWARM_ID.test(String(id));

/** Ids of every swarm on disk, oldest first (an id starts with its start time). */
export function swarmIds() {
  try { return fs.readdirSync(swarmsDir()).filter(isSwarmId).sort(); } catch { return []; }
}

/**
 * Whether the server process recorded in a swarm's state.json still owns it. The pid must be
 * alive and its heartbeat recent, so a reused pid or a rebooted machine reads as gone. Our own
 * pid never counts: a swarm this process owns is already in its manager.
 */
function ownerAlive(owner, now = Date.now()) {
  const pid = Number(owner?.pid);
  if (pid === process.pid || !(now - Date.parse(owner?.heartbeatAt) < OWNER_STALE_MS)) return false;
  return pidAlive(pid);
}

/** Save what the swarm was started with, once its workspace is settled. */
export function saveSpec(id, spec) {
  fs.writeFileSync(path.join(swarmDir(id), 'spec.json'), JSON.stringify(spec, null, 2));
}

/**
 * Save the state of a swarm this process runs, signed as its owner, which lets another server process
 * tell it from one whose owner is gone. Never seen half written: that process reads this file.
 */
export function saveState(id, state) {
  const now = new Date().toISOString();
  writeJsonAtomic(path.join(swarmDir(id), 'state.json'), { ...state, savedAt: now, owner: { pid: process.pid, heartbeatAt: now } });
}

/** Mark a swarm whose owner is gone as stopped, without signing as its owner. */
export function saveStopped(id) {
  const file = path.join(swarmDir(id), 'state.json');
  const saved = readJson(file, {});
  writeJsonAtomic(file, { ...saved, phase: 'stopped', endedAt: saved.endedAt ?? new Date().toISOString() });
}

/**
 * A swarm's spec and saved state, and its phase seen from this process. A clean end keeps its final
 * phase. Otherwise a swarm whose owner is still alive is running in another server process, and one
 * whose owner died mid-run is detached.
 * @returns {{spec: object, saved: object, phase: string} | null} null when there is no such swarm
 */
export function readRecord(id) {
  const spec = readJson(path.join(swarmDir(id), 'spec.json'));
  if (!spec) return null;
  const saved = readJson(path.join(swarmDir(id), 'state.json'), {});
  const phase = saved.phase === 'stopped' || saved.phase === 'failed' ? saved.phase : ownerAlive(saved.owner) ? 'owned-elsewhere' : 'detached';
  return { spec, saved, phase };
}

/**
 * One list row for a swarm on disk, from its spec and saved state alone. Replaying a log costs
 * time in proportion to its size, and a machine keeps hundreds of them, so listing never does it.
 */
export function summarize(id) {
  const record = readRecord(id);
  if (!record) return null;
  const { spec, saved, phase } = record;
  const ended = saved.endedAt ?? saved.savedAt;
  const end = phase === 'owned-elsewhere' || !ended ? Date.now() : Date.parse(ended);
  const branch = saved.branch ?? spec.branch;
  return {
    swarmId: id, phase, workspace: saved.workspace ?? spec.workspace, ...(branch ? { branch } : {}),
    elapsedSeconds: saved.startedAt ? Math.round((end - Date.parse(saved.startedAt)) / 1000) : 0,
    objective: String(spec.objective ?? '').slice(0, 120),
    ...(spec.resume ? { resumedFrom: spec.resume.fromSwarmId } : {}),
  };
}

/** Replay a swarm's events.jsonl into a SwarmState, for detached swarms and resume packets. */
export function replayEvents(id, rootSessionId) {
  const state = new SwarmState(rootSessionId);
  let text = '';
  try { text = fs.readFileSync(path.join(swarmDir(id), 'events.jsonl'), 'utf8'); } catch { return state; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.kind === 'notification') state.apply(r);
    } catch { /* torn line */ }
  }
  return state;
}

/** The latest lines of the event log, one short row each. */
export function lastEvents(id, limit, nameFor) {
  try {
    const lines = fs.readFileSync(path.join(swarmDir(id), 'events.jsonl'), 'utf8').trim().split('\n');
    return lines.slice(-limit).map((line) => {
      try {
        const r = JSON.parse(line);
        if (r.kind === 'notification' && r.method === 'session.event') {
          return { time: r.time, session: nameFor(r.params.sessionId), type: r.params.event?.type };
        }
        return { time: r.time, kind: r.kind, method: r.method, text: r.text?.slice(0, 200) };
      } catch {
        return { raw: line.slice(0, 200) };
      }
    });
  } catch {
    return [];
  }
}
