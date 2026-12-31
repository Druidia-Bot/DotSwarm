// Limits shared by every DotSwarm server process on this machine, kept as small files under
// <data dir>/control: the halt switch, one slot per open runtime, and the provider hold.
// One coordinator session is one server process; several sessions must still add up to one budget.
import fs from 'node:fs';
import path from 'node:path';
import { controlDir, maxSwarms } from './config.mjs';
import { readJson, withLock, writeJsonAtomic } from './lock.mjs';

const SLOT_STALE_MS = 120_000;
const SETUP_HEARTBEAT_MS = 20_000;
// Longer than the npm install a setup may be waiting for.
const SETUP_WAIT_MS = 16 * 60_000;
// A rate limit holds new work for 20 seconds, doubling each time it recurs, to 160 at most.
const RATE_HOLD_MS = 20_000;
// An empty balance holds it for 10 minutes, then 20, then 30: someone has to top the account up.
const QUOTA_HOLD_MS = 10 * 60_000;
const QUOTA_HOLD_CAP_MS = 30 * 60_000;
const MAX_LEVEL = 4;
// A provider that has been quiet this long after a hold is trusted with full concurrency again.
const HOLD_DECAY_MS = 10 * 60_000;

const haltFile = () => path.join(controlDir(), 'halt.json');
const holdFile = () => path.join(controlDir(), 'hold.json');
const slotsDir = () => path.join(controlDir(), 'slots');
const iso = (ms) => new Date(ms).toISOString();

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// ---- Halt switch ----

/** The halt in force, or null. While it is set nothing starts and every running swarm stops itself. */
export function readHalt() {
  const halt = readJson(haltFile());
  return halt && typeof halt.since === 'string' ? halt : null;
}

export function setHalt(reason) {
  fs.mkdirSync(controlDir(), { recursive: true });
  const halt = { since: iso(Date.now()), reason: String(reason ?? '').trim().slice(0, 500), pid: process.pid };
  writeJsonAtomic(haltFile(), halt);
  return halt;
}

export function clearHalt() {
  const was = readHalt();
  fs.rmSync(haltFile(), { force: true });
  return was;
}

// ---- Runtime slots ----

// Slots this process holds. A slot file carrying our pid that is not here was left by an earlier
// process that happened to have the same pid.
const mine = new Set();

function slotLive(id, now) {
  const slot = readJson(path.join(slotsDir(), `${id}.json`));
  if (!slot) return false;
  if (slot.pid === process.pid) return mine.has(id);
  return now - Date.parse(slot.heartbeatAt) < SLOT_STALE_MS && pidAlive(slot.pid);
}

/** Ids of the swarms whose runtime is open right now, in any server process. Clears what dead ones left. */
export function liveSlots(now = Date.now()) {
  let files;
  try { files = fs.readdirSync(slotsDir()); } catch { return []; }
  const live = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const id = file.slice(0, -5);
    if (slotLive(id, now)) live.push(id);
    else try { fs.rmSync(path.join(slotsDir(), file), { force: true }); } catch { /* another process is clearing it */ }
  }
  return live.sort();
}

function writeSlot(id) {
  // Readers treat an unreadable slot as dead and delete it, so a heartbeat must never be half written.
  writeJsonAtomic(path.join(slotsDir(), `${id}.json`), { pid: process.pid, heartbeatAt: iso(Date.now()) });
}

/**
 * Take a slot for a runtime about to start. Counting and taking happen under one lock, so two
 * server processes cannot both take the last one.
 * @returns {{ok: true} | {ok: false, limit: number, live: string[]}}
 */
export function acquireSlot(id) {
  fs.mkdirSync(slotsDir(), { recursive: true });
  return withLock(slotsDir(), () => {
    if (!mine.has(id)) {
      const live = liveSlots();
      const limit = maxSwarms();
      if (live.length >= limit) return { ok: false, limit, live };
    }
    mine.add(id);
    writeSlot(id);
    return { ok: true };
  }, { strict: true });
}

/** Keep a held slot fresh; called on the swarm's heartbeat. */
export function renewSlot(id) {
  if (!mine.has(id)) return;
  try { writeSlot(id); } catch { /* the next heartbeat tries again */ }
}

export function releaseSlot(id) {
  if (!mine.delete(id)) return;
  try { fs.rmSync(path.join(slotsDir(), `${id}.json`), { force: true }); } catch { /* it goes stale on its own */ }
}

// ---- Setup ----

const setupFile = () => path.join(controlDir(), 'setup.json');
let settingUp = false;

function claimLive(claim, now = Date.now()) {
  if (!claim) return false;
  if (claim.pid === process.pid) return settingUp;
  return now - Date.parse(claim.heartbeatAt) < SLOT_STALE_MS && pidAlive(claim.pid);
}

function updateSetup(change) {
  fs.mkdirSync(controlDir(), { recursive: true });
  return withLock(setupFile(), () => {
    const next = change(readJson(setupFile(), {}));
    if (next) writeJsonAtomic(setupFile(), next);
    return Boolean(next);
  }, { strict: true });
}

/** The release that last finished setting this computer up, and whether a setup is under way. */
export function readSetup() {
  const saved = readJson(setupFile(), {});
  return { release: saved.release ?? null, busy: claimLive(saved.claim) };
}

/** Record the release whose setup is complete, or null while it is being changed. */
export function setSetupRelease(release) {
  updateSetup((saved) => ({ ...saved, release }));
}

/** Run fn as the only setup on this computer, after any other one has finished. */
export async function withSetup(fn) {
  const claim = () => ({ pid: process.pid, heartbeatAt: iso(Date.now()) });
  const deadline = Date.now() + SETUP_WAIT_MS;
  while (!updateSetup((saved) => (claimLive(saved.claim) ? null : { ...saved, claim: claim() }))) {
    if (Date.now() > deadline) throw new Error('another session is still setting DotSwarm up; try again when it has finished');
    await new Promise((resolve) => { setTimeout(resolve, 500); });
  }
  settingUp = true;
  const beat = setInterval(() => {
    try { updateSetup((saved) => ({ ...saved, claim: claim() })); } catch { /* the next heartbeat tries again */ }
  }, SETUP_HEARTBEAT_MS);
  beat.unref();
  try {
    return await fn();
  } finally {
    clearInterval(beat);
    settingUp = false;
    try { updateSetup(({ claim: _done, ...saved }) => saved); } catch { /* it goes stale on its own */ }
  }
}

// ---- Provider hold ----

/**
 * Record that the provider is pushing back: a rate limit ('rate-limit') or an account out of
 * balance ('quota'). New work is held until the hold ends, and concurrency stays halved per level
 * until the provider has been quiet for a while. Signals during a hold are the same incident and
 * do not extend it; a signal soon after one ends raises the level.
 */
export function noteProviderTrouble(kind, now = Date.now()) {
  if (kind !== 'rate-limit' && kind !== 'quota') return null;
  fs.mkdirSync(controlDir(), { recursive: true });
  return withLock(holdFile(), () => {
    const last = readJson(holdFile());
    const until = last ? Date.parse(last.until) : 0;
    if (last && now < until && (last.kind === kind || last.kind === 'quota')) return last;
    const level = last && now - until < HOLD_DECAY_MS ? Math.min(MAX_LEVEL, last.level + 1) : 1;
    const ms = kind === 'quota'
      ? Math.min(QUOTA_HOLD_CAP_MS, QUOTA_HOLD_MS * level)
      : RATE_HOLD_MS * 2 ** (level - 1);
    const hold = { kind, since: iso(now), until: iso(now + ms), level };
    writeJsonAtomic(holdFile(), hold);
    return hold;
  });
}

/**
 * The provider hold as it stands: `active` while new work must wait, and `level` for as long as
 * concurrency stays reduced afterwards. Null once the provider has been quiet long enough.
 */
export function providerHold(now = Date.now()) {
  const hold = readJson(holdFile());
  if (!hold) return null;
  const until = Date.parse(hold.until);
  if (!(now - until < HOLD_DECAY_MS)) return null;
  return { kind: hold.kind, until: hold.until, level: hold.level, active: now < until };
}

export function clearProviderHold() {
  fs.mkdirSync(controlDir(), { recursive: true });
  // Under the same lock as noteProviderTrouble, so a hold recorded at this moment is not lost.
  withLock(holdFile(), () => fs.rmSync(holdFile(), { force: true }));
}

/** Concurrency after the provider's pushback: halved per level, never below one. */
export function throttled(concurrency, hold = providerHold()) {
  return hold ? Math.max(1, Math.floor(concurrency / 2 ** hold.level)) : concurrency;
}
