// A durable queue of jobs, one JSON file per queue under <data dir>/queues. A job is leased to
// the process running it; a lease that is not renewed expires, and the job goes back to pending
// until its attempts run out. Nothing here knows what a job does: queue-runner.mjs turns jobs
// into swarms. Every change is a locked read-modify-write, so two server processes can share a queue.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS, queuesDir } from './config.mjs';
import { pidAlive } from './control.mjs';
import { readJson, withLock, writeJsonAtomic } from './lock.mjs';

export const QUEUE_ID = /^q-[A-Za-z0-9-]+$/;
// Three missed beats: the process driving the queue is gone.
const DRIVER_STALE_MS = 45_000;
const ERROR_CAP = 600;
const iso = (ms) => new Date(ms).toISOString();

function newQueueId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
  return `q-${stamp}-${randomBytes(2).toString('hex')}`;
}

/** Whether the process recorded as driving a queue is still doing so. */
export function driverAlive(driver, now = Date.now()) {
  return Boolean(driver) && now - Date.parse(driver.heartbeatAt) < DRIVER_STALE_MS && pidAlive(driver.pid);
}

export class JobQueue {
  constructor(id) {
    if (!QUEUE_ID.test(String(id))) throw new Error(`unknown queue ${id}`);
    this.id = id;
    this.dir = path.join(queuesDir(), id);
    this.file = path.join(this.dir, 'queue.json');
  }

  /**
   * @param {object} options
   * @param {string} options.workspace the checkout every job works from
   * @param {object} [options.settings] what every job's swarm is started with
   */
  static create({ workspace, settings = {}, concurrency = LIMITS.queueConcurrency, maxAttempts = LIMITS.queueMaxAttempts, leaseMs = LIMITS.queueLeaseMs }) {
    const queue = new JobQueue(newQueueId());
    fs.mkdirSync(queue.dir, { recursive: true });
    writeJsonAtomic(queue.file, {
      id: queue.id, createdAt: iso(Date.now()), workspace, settings, concurrency, maxAttempts, leaseMs,
      state: 'open', driver: null, nextJob: 1, seq: 0, jobs: [],
    });
    return queue;
  }

  static open(id) {
    const queue = new JobQueue(id);
    if (!fs.existsSync(queue.file)) throw new Error(`unknown queue ${id}`);
    return queue;
  }

  /** Ids of every queue on disk, oldest first (an id starts with its creation time). */
  static ids() {
    try { return fs.readdirSync(queuesDir()).filter((d) => QUEUE_ID.test(d)).sort(); } catch { return []; }
  }

  read() {
    const data = readJson(this.file);
    if (!data) throw new Error(`queue ${this.id} cannot be read`);
    return data;
  }

  #update(fn) {
    return withLock(this.file, () => {
      const data = this.read();
      const out = fn(data);
      writeJsonAtomic(this.file, data);
      return out;
    }, { strict: true });
  }

  /** A job leaves its lease: back to pending, or failed for good when its attempts are spent. */
  #requeue(data, job, { error, refund = false, delayMs = 0, final = false, now = Date.now() } = {}) {
    delete job.lease;
    // A failure that says nothing about the job (no free slot, the provider out of balance) costs it no attempt.
    if (refund) job.attempts = Math.max(0, job.attempts - 1);
    if (error) job.lastError = String(error).slice(0, ERROR_CAP);
    if (final || job.attempts >= data.maxAttempts) {
      job.state = 'failed';
      job.seq = ++data.seq;
      job.endedAt = iso(now);
    } else {
      job.state = 'pending';
      if (delayMs > 0) job.notBefore = iso(now + delayMs);
    }
    return job.state;
  }

  #reclaim(data, now, deadOwner) {
    const reclaimed = [];
    for (const job of data.jobs) {
      if (job.state !== 'leased') continue;
      if (!(Date.parse(job.lease.expiresAt) <= now || (deadOwner && job.lease.owner === deadOwner))) continue;
      const expired = Date.parse(job.lease.expiresAt) <= now;
      const state = this.#requeue(data, job, { error: `the process running this job went away${expired ? ' (its lease expired)' : ''}`, now });
      reclaimed.push({ id: job.id, state });
    }
    return reclaimed;
  }

  /** Append jobs; returns their ids. */
  add(jobs) {
    return this.#update((data) => {
      if (data.state !== 'open') throw new Error(`queue ${this.id} is stopped; create a new queue`);
      if (data.jobs.length + jobs.length > LIMITS.queueMaxJobs) throw new Error(`a queue holds at most ${LIMITS.queueMaxJobs} jobs`);
      return jobs.map((job) => {
        const id = `j-${String(data.nextJob++).padStart(3, '0')}`;
        data.jobs.push({ ...job, id, state: 'pending', attempts: 0, swarms: [] });
        return id;
      });
    });
  }

  /** Claim up to `limit` pending jobs for `owner`. Each claim is one attempt. */
  lease(owner, { limit = 1, now = Date.now() } = {}) {
    return this.#update((data) => {
      const leased = [];
      if (data.state !== 'open') return leased;
      for (const job of data.jobs) {
        if (leased.length >= limit) break;
        if (job.state !== 'pending' || (job.notBefore && Date.parse(job.notBefore) > now)) continue;
        delete job.notBefore;
        job.state = 'leased';
        job.attempts += 1;
        job.lease = { owner, expiresAt: iso(now + data.leaseMs) };
        leased.push(structuredClone(job));
      }
      return leased;
    });
  }

  /**
   * Become the queue's driver, unless another live process already is. This is decided under the
   * lock, so two sessions that find the same dead driver cannot both take the queue. Leases the
   * replaced driver held go back at once, without waiting for them to expire.
   * @returns {boolean} whether `owner` drives the queue now
   */
  claim(owner, { now = Date.now() } = {}) {
    return this.#update((data) => {
      if (data.state !== 'open') return false;
      const driver = data.driver;
      // A record with our own pid under another owner was left by an earlier process or runner.
      if (driver && driver.owner !== owner && driver.pid !== process.pid && driverAlive(driver, now)) return false;
      data.driver = { owner, pid: process.pid, heartbeatAt: iso(now) };
      this.#reclaim(data, now, driver && driver.owner !== owner ? driver.owner : undefined);
      return true;
    });
  }

  /**
   * The driver's heartbeat: renew its leases and take back leases that expired.
   * @returns {Array<{id: string, state: string}> | null} jobs taken back, or null when `owner` no
   *   longer drives the queue (another process claimed it, or it was stopped)
   */
  beat(owner, { now = Date.now() } = {}) {
    return this.#update((data) => {
      if (data.driver?.owner !== owner) return null;
      data.driver.heartbeatAt = iso(now);
      for (const job of data.jobs) {
        if (job.state === 'leased' && job.lease.owner === owner) job.lease.expiresAt = iso(now + data.leaseMs);
      }
      return this.#reclaim(data, now);
    });
  }

  /** Record the swarm running a leased job's current attempt. */
  setSwarm(jobId, owner, swarmId) {
    return this.#update((data) => {
      const job = data.jobs.find((j) => j.id === jobId);
      if (!job || job.lease?.owner !== owner) return false;
      if (job.swarms.at(-1) !== swarmId) job.swarms.push(swarmId);
      delete job.fresh;
      return true;
    });
  }

  /** Give a leased job back. Returns its new state, or null when `owner` no longer holds it. */
  release(jobId, owner, options = {}) {
    return this.#update((data) => {
      const job = data.jobs.find((j) => j.id === jobId);
      if (!job || job.state !== 'leased' || job.lease.owner !== owner) return null;
      if (options.tokens) addTokens(job, options.tokens);
      if (options.cancel) {
        // A running job that was cancelled is an outcome the coordinator should see, like a failure.
        delete job.lease;
        job.state = 'cancelled';
        job.lastError = String(options.error ?? 'cancelled').slice(0, ERROR_CAP);
        job.seq = ++data.seq;
        job.endedAt = iso(options.now ?? Date.now());
        return job.state;
      }
      return this.#requeue(data, job, options);
    });
  }

  /**
   * Finish a job. Accepted from the lease holder, and also from the swarm of the latest attempt
   * when the lease lapsed but nobody has taken the job since: the work is done either way.
   */
  complete(jobId, owner, result, { tokens, now = Date.now() } = {}) {
    return this.#update((data) => {
      const job = data.jobs.find((j) => j.id === jobId);
      if (!job) return false;
      const holds = job.state === 'leased' && job.lease.owner === owner;
      const lapsed = job.state === 'pending' && !job.fresh && job.swarms.length > 0
        && typeof result?.swarmId === 'string' && job.swarms.at(-1) === result.swarmId;
      if (!holds && !lapsed) return false;
      delete job.lease;
      delete job.notBefore;
      delete job.lastError;
      if (tokens) addTokens(job, tokens);
      job.state = 'done';
      job.result = result;
      job.seq = ++data.seq;
      job.endedAt = iso(now);
      return true;
    });
  }

  setMerged(jobId, merged) {
    return this.#update((data) => {
      const job = data.jobs.find((j) => j.id === jobId);
      if (job) job.merged = merged;
    });
  }

  /**
   * Put finished jobs back as new work, to be redone from the checkout as it now stands. Used for a
   * job whose patch no longer applies once the others are merged.
   */
  redo(jobIds, { now = Date.now() } = {}) {
    return this.#update((data) => {
      if (data.state !== 'open') throw new Error(`queue ${this.id} is stopped; create a new queue`);
      const redone = [];
      for (const job of data.jobs) {
        if (!jobIds.includes(job.id) || job.state !== 'done') continue;
        job.superseded = [...(job.superseded ?? []), job.result.swarmId];
        delete job.result;
        delete job.merged;
        delete job.seq;
        delete job.endedAt;
        job.state = 'pending';
        job.attempts = 0;
        // Start over from the checkout, not from the old worktree.
        job.fresh = true;
        job.requeuedAt = iso(now);
        redone.push(job.id);
      }
      return redone;
    });
  }

  /**
   * Close the queue: every job that has not finished is cancelled, and nothing more is leased. Jobs
   * that were running are cancelled here too, in the same write, so a process that dies right after
   * cannot leave one leased in a queue nobody drives. Returns the jobs that were running.
   */
  stop() {
    return this.#update((data) => {
      data.state = 'stopped';
      data.driver = null;
      const running = [];
      for (const job of data.jobs) {
        if (job.state === 'pending') { job.state = 'cancelled'; job.lastError = 'the queue was stopped before this job started'; }
        else if (job.state === 'leased') {
          running.push({ id: job.id, owner: job.lease.owner });
          delete job.lease;
          job.state = 'cancelled';
          job.lastError = 'the queue was stopped while this job was running';
        }
      }
      return running;
    });
  }

  /** Add what an attempt spent to its job, whatever state the job is in. */
  noteTokens(jobId, tokens) {
    if (!tokens) return;
    this.#update((data) => {
      const job = data.jobs.find((j) => j.id === jobId);
      if (job) addTokens(job, tokens);
    });
  }

  /** Stop driving without closing the queue: every lease `owner` holds goes back, at no cost in attempts. */
  handBack(owner) {
    return this.#update((data) => {
      for (const job of data.jobs) {
        if (job.state === 'leased' && job.lease.owner === owner) this.#requeue(data, job, { refund: true, error: 'the server driving this queue shut down' });
      }
      if (data.driver?.owner === owner) data.driver = null;
    });
  }
}

function addTokens(job, tokens) {
  const sum = job.tokens ?? { input: 0, output: 0, cacheRead: 0 };
  for (const key of ['input', 'output', 'cacheRead']) sum[key] += tokens[key] ?? 0;
  job.tokens = sum;
}

export function jobCounts(jobs) {
  const counts = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0 };
  for (const job of jobs) counts[job.state === 'leased' ? 'running' : job.state] += 1;
  return counts;
}
