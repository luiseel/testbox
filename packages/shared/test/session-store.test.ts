import IORedis from 'ioredis';
import { describe, expect, it } from 'vitest';
import {
  backgroundNames,
  claimBackgroundName,
  claimNextJob,
  createId,
  createSession,
  createSessionInSlot,
  cancelQueuedSessionJobs,
  deleteSessionData,
  expireIfLeaseEnded,
  expireSessionLeases,
  freeSlots,
  getSession,
  JobStore,
  listLiveSessions,
  listSessionJobs,
  nextSessionJobs,
  queueKeyFor,
  renewSessionLease,
  SESSIONS_LABEL,
  toPlacementWorkers,
  transitionSession,
  updateSession,
  type JobRecord,
  type SessionRecord,
  type WorkerRecord,
} from '../src';

const workspaceId = 'ws_sessiontest000000000000';

function job(prefix: string, patch: Partial<JobRecord> = {}): JobRecord {
  const profile = patch.profile === undefined ? 'unit' : patch.profile;
  return {
    id: createId('job'),
    workspaceId,
    snapshotId: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
    snapshotRelPath: 'snapshots/snap_aaaaaaaaaaaaaaaaaaaaaaaa',
    snapshotDigest: 'ab'.repeat(32),
    snapshotWorkDir: null,
    ownerId: 'usr_test',
    command: 'true',
    profile,
    artifactGlobs: [],
    requires: [],
    priority: 0,
    timeoutMs: 30_000,
    state: 'queued',
    createdAt: Date.now(),
    assignedAt: null,
    startedAt: null,
    endedAt: null,
    workerId: null,
    targetWorkerId: null,
    source: null,
    attemptId: null,
    exitCode: null,
    error: null,
    cancelRequested: false,
    leaseExpiresAt: null,
    pgid: null,
    retentionUntil: Date.now() + 60_000,
    queueKey: profile ? queueKeyFor(prefix, workspaceId, profile) : '',
    sessionId: null,
    sessionSync: false,
    sessionBackground: null,
    skipped: [],
    ...patch,
  };
}

/** A job of a session: no profile and no queue key, so it never supersedes; pinned to the session worker. */
function sessionJob(prefix: string, sessionId: string, patch: Partial<JobRecord> = {}): JobRecord {
  return job(prefix, { profile: null, queueKey: '', sessionId, targetWorkerId: 'w1', ...patch });
}

function session(patch: Partial<SessionRecord> = {}): SessionRecord {
  const now = Date.now();
  return {
    id: createId('sess'),
    ownerId: 'usr_test',
    workspaceId,
    workerId: 'w1',
    profile: 'drive',
    requires: [],
    state: 'ready',
    reason: null,
    error: null,
    idleMs: 600_000,
    maxMs: 7_200_000,
    createdAt: now,
    claimedAt: now,
    expiresAt: now + 7_200_000,
    idleExpiresAt: now + 600_000,
    leaseExpiresAt: now + 30_000,
    stopRequested: false,
    snapshotId: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
    workDir: null,
    syncedAt: now,
    ignore: { main: ['node_modules'], links: [] },
    setupJobId: createId('job'),
    teardownJobId: null,
    teardown: './down.sh',
    endedAt: null,
    cleanedAt: null,
    retentionUntil: now + 60_000,
    ...patch,
  };
}

function workerRecord(patch: Partial<WorkerRecord> = {}): WorkerRecord {
  return {
    id: 'w1',
    hostname: 'h',
    os: 'darwin',
    arch: 'arm64',
    labels: ['macos', SESSIONS_LABEL],
    capacity: 1,
    lastSeen: Date.now(),
    sshHost: null,
    ...patch,
  };
}

async function openStore(): Promise<{ store: JobStore; close: () => Promise<void> }> {
  const prefix = `sess_${Math.random().toString(16).slice(2)}`;
  const client = new IORedis(process.env.TESTBOX_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379', {
    maxRetriesPerRequest: null,
  });
  const store = new JobStore(client, prefix);
  await store.createUser({ id: 'usr_test', name: `u_${prefix}`, role: 'user', createdAt: Date.now() });
  return { store, close: async () => void (await client.quit()) };
}

describe('slots of sessions', () => {
  it('counts a live session as one active slot, and its jobs in neither active nor waiting', () => {
    const live = session({ state: 'ready' });
    const jobs = [
      sessionJob('p', live.id, { state: 'running', workerId: 'w1' }),
      sessionJob('p', live.id),
      sessionJob('p', live.id),
      sessionJob('p', live.id),
    ];
    const [placement] = toPlacementWorkers([workerRecord({ capacity: 2 })], jobs, [live]);
    expect(placement).toMatchObject({ active: 1, waiting: 0 });
    expect(freeSlots(placement!)).toBe(1);
  });

  it('frees the slot of a session in a final state', () => {
    const [placement] = toPlacementWorkers([workerRecord({ capacity: 2 })], [], [session({ state: 'stopped' })]);
    expect(placement).toMatchObject({ active: 0, waiting: 0 });
  });

  it('never claims a job of a session through the queue, but claims a normal job in the free slot', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ capacity: 2 }));
      const live = session();
      await createSession(store, live);
      const exec = sessionJob(store.prefix, live.id);
      await store.createJob(exec);
      const normal = job(store.prefix, { createdAt: exec.createdAt + 1 });
      await store.createJob(normal);
      const claimed = await claimNextJob(store, 'w1', Date.now, 60_000, 30_000);
      expect(claimed?.id).toBe(normal.id);
      expect(await claimNextJob(store, 'w1', Date.now, 60_000, 30_000)).toBeNull();
      expect((await store.getJob(exec.id))?.state).toBe('queued');
    } finally {
      await close();
    }
  });

  it('does not give a normal job the only slot of a worker while a session holds it', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ capacity: 1 }));
      await createSession(store, session());
      await store.createJob(job(store.prefix, { targetWorkerId: 'w1' }));
      expect(await claimNextJob(store, 'w1', Date.now, 60_000, 30_000)).toBeNull();
    } finally {
      await close();
    }
  });
});

describe('creating a session in a slot', () => {
  it('writes the session and its setup job when a slot is free, and refuses the next one', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ capacity: 1 }));
      const first = session({ state: 'starting', claimedAt: null });
      const setup = sessionJob(store.prefix, first.id, { id: first.setupJobId });
      expect(await createSessionInSlot(store, first, setup, Date.now, 60_000)).toEqual({ ok: true });
      expect((await getSession(store, first.id))?.state).toBe('starting');
      expect((await listSessionJobs(store, first.id)).map((entry) => entry.id)).toEqual([setup.id]);

      const second = session({ state: 'starting', claimedAt: null });
      expect(await createSessionInSlot(store, second, sessionJob(store.prefix, second.id), Date.now, 60_000)).toEqual({
        ok: false,
        code: 'NO_WORKER',
        message: 'worker w1 has no free slot',
        reason: 'no_slot',
      });
      expect(await getSession(store, second.id)).toBeNull();
    } finally {
      await close();
    }
  });

  it('does not give the last slot to a session when a job already holds it', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ capacity: 1 }));
      await store.createJob(job(store.prefix));
      expect((await claimNextJob(store, 'w1', Date.now, 60_000, 30_000))?.state).toBe('assigned');
      const late = session({ state: 'starting' });
      const result = await createSessionInSlot(store, late, sessionJob(store.prefix, late.id), Date.now, 60_000);
      expect(result).toMatchObject({ ok: false, message: 'worker w1 has no free slot' });
    } finally {
      await close();
    }
  });

  it('refuses a worker without the sessions label, with the labels of requires, or without a heartbeat', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ labels: ['macos'] }));
      const old = session();
      expect(await createSessionInSlot(store, old, sessionJob(store.prefix, old.id), Date.now, 60_000)).toMatchObject({
        ok: false,
        message: 'worker w1 is older than the API: run testbox admin upgrade',
      });
      await store.upsertWorker(workerRecord());
      const linux = session({ requires: ['linux'] });
      expect(
        await createSessionInSlot(store, linux, sessionJob(store.prefix, linux.id), Date.now, 60_000),
      ).toMatchObject({ ok: false, message: 'worker w1 cannot satisfy required labels: linux' });
      await store.upsertWorker(workerRecord({ lastSeen: Date.now() - 120_000 }));
      const down = session();
      expect(await createSessionInSlot(store, down, sessionJob(store.prefix, down.id), Date.now, 60_000)).toMatchObject(
        { ok: false, message: 'worker w1 is not heartbeating' },
      );
    } finally {
      await close();
    }
  });

  it('leaves a queued job of the same profile alone: session jobs never supersede', async () => {
    const { store, close } = await openStore();
    try {
      await store.upsertWorker(workerRecord({ capacity: 2 }));
      const verify = job(store.prefix, { profile: 'drive' });
      await store.createJob(verify);
      const started = session({ profile: 'drive' });
      await createSessionInSlot(store, started, sessionJob(store.prefix, started.id), Date.now, 60_000);
      expect((await store.getJob(verify.id))?.state).toBe('queued');
    } finally {
      await close();
    }
  });
});

describe('session records', () => {
  it('does not change a final session, and frees its place in the live set', async () => {
    const { store, close } = await openStore();
    try {
      const record = session();
      await createSession(store, record);
      expect(await transitionSession(store, record.id, ['ready'], 'stopping')).toEqual({
        ok: true,
        reason: 'stopping',
      });
      expect(await transitionSession(store, record.id, ['stopping'], 'stopped', { reason: 'stopped' })).toMatchObject({
        ok: true,
      });
      expect(await listLiveSessions(store)).toEqual([]);
      expect(await transitionSession(store, record.id, ['stopped', 'ready'], 'ready')).toEqual({
        ok: false,
        reason: 'final',
      });
      expect(await updateSession(store, record.id, { idleExpiresAt: 5 })).toBe(false);
      expect(await renewSessionLease(store, record.id, 'w1', Date.now() + 1000)).toEqual({
        ok: false,
        state: 'stopped',
      });
      expect(await getSession(store, record.id)).toMatchObject({ state: 'stopped', reason: 'stopped' });
    } finally {
      await close();
    }
  });

  it('keeps every field, and an idle end of null while an exec runs', async () => {
    const { store, close } = await openStore();
    try {
      const record = session({
        workDir: 'interface',
        idleExpiresAt: null,
        ignore: { main: ['a'], links: [{ name: 'api', ignore: ['b'] }] },
      });
      await createSession(store, record);
      expect(await getSession(store, record.id)).toEqual(record);
    } finally {
      await close();
    }
  });

  it('renews the lease only for the worker of the session', async () => {
    const { store, close } = await openStore();
    try {
      const record = session({ leaseExpiresAt: 1000 });
      await createSession(store, record);
      expect(await renewSessionLease(store, record.id, 'w2', 9000)).toEqual({ ok: false, state: 'ready' });
      expect(await renewSessionLease(store, record.id, 'w1', 9000)).toEqual({ ok: true, state: 'ready' });
      expect((await getSession(store, record.id))?.leaseExpiresAt).toBe(9000);
    } finally {
      await close();
    }
  });

  it('gives a background name to one job at a time, and frees it when that job ends', async () => {
    const { store, close } = await openStore();
    try {
      const record = session();
      await createSession(store, record);
      const first = sessionJob(store.prefix, record.id, { sessionBackground: 'api' });
      const second = sessionJob(store.prefix, record.id, { sessionBackground: 'api' });
      await store.createJob(first);
      await store.createJob(second);
      const results = await Promise.all([
        claimBackgroundName(store, record.id, 'api', first.id),
        claimBackgroundName(store, record.id, 'api', second.id),
      ]);
      expect(results.filter(Boolean)).toHaveLength(1);
      const winner = results[0] ? first : second;
      expect(await backgroundNames(store, record.id)).toEqual({ api: winner.id });
      await store.transition(winner.id, ['queued'], 'cancelled', { endedAt: Date.now() });
      const loser = winner === first ? second : first;
      expect(await claimBackgroundName(store, record.id, 'api', loser.id)).toBe(true);
      expect(await backgroundNames(store, record.id)).toEqual({ api: loser.id });
    } finally {
      await close();
    }
  });

  it('lists the queued jobs of a session in order, and removes a deleted job from the index', async () => {
    const { store, close } = await openStore();
    try {
      const record = session();
      await createSession(store, record);
      const a = sessionJob(store.prefix, record.id, { createdAt: 1 });
      const b = sessionJob(store.prefix, record.id, { createdAt: 2 });
      await store.createJob(b);
      await store.createJob(a);
      expect((await nextSessionJobs(store, record.id)).map((entry) => entry.id)).toEqual([a.id, b.id]);
      await store.transition(a.id, ['queued'], 'cancelled', { endedAt: 3 });
      await store.deleteJobData(a.id);
      expect((await listSessionJobs(store, record.id)).map((entry) => entry.id)).toEqual([b.id]);
    } finally {
      await close();
    }
  });
});

describe('lost workers', () => {
  it('expires a session whose lease ended, and ends its queued jobs; a session with a live lease stays', async () => {
    const { store, close } = await openStore();
    try {
      const lost = session({ leaseExpiresAt: 1000 });
      const alive = session({ leaseExpiresAt: 9000 });
      await createSession(store, lost);
      await createSession(store, alive);
      const queued = sessionJob(store.prefix, lost.id);
      const other = sessionJob(store.prefix, alive.id);
      await store.createJob(queued);
      await store.createJob(other);
      expect(await expireSessionLeases(store, 5000)).toEqual([lost.id]);
      expect(await getSession(store, lost.id)).toMatchObject({
        state: 'expired',
        reason: 'expired',
        error: 'worker lost',
        endedAt: 5000,
      });
      expect(await store.getJob(queued.id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
      expect((await getSession(store, alive.id))?.state).toBe('ready');
      expect((await store.getJob(other.id))?.state).toBe('queued');
    } finally {
      await close();
    }
  });

  it('does not expire a session whose lease was renewed after the sweep read it', async () => {
    const { store, close } = await openStore();
    try {
      const record = session({ leaseExpiresAt: 1000 });
      await createSession(store, record);
      // The sweep read the old lease (1000); the worker renews before the sweep acts.
      await renewSessionLease(store, record.id, 'w1', 9000);
      expect(await expireIfLeaseEnded(store, record.id, 5000)).toBe(false);
      expect((await getSession(store, record.id))?.state).toBe('ready');
      expect(await expireIfLeaseEnded(store, record.id, 9000)).toBe(true);
      expect(await getSession(store, record.id)).toMatchObject({
        state: 'expired',
        reason: 'expired',
        error: 'worker lost',
      });
      expect(await listLiveSessions(store)).toEqual([]);
    } finally {
      await close();
    }
  });

  it('never cancels the queued teardown of a session', async () => {
    const { store, close } = await openStore();
    try {
      const record = session({ state: 'expired', reason: 'expired' });
      await createSession(store, record);
      const teardown = sessionJob(store.prefix, record.id);
      const exec = sessionJob(store.prefix, record.id);
      await store.redis.hset(store.k(`session:${record.id}`), 'teardownJobId', teardown.id);
      await store.createJob(teardown);
      await store.createJob(exec);
      expect(await cancelQueuedSessionJobs(store, record.id, 'session_expired')).toEqual([exec.id]);
      expect((await store.getJob(teardown.id))?.state).toBe('queued');
    } finally {
      await close();
    }
  });

  it('ends a session job whose lease expired as session_expired (exit 22), a normal job as timed_out', async () => {
    const { store, close } = await openStore();
    try {
      const record = session();
      await createSession(store, record);
      const exec = sessionJob(store.prefix, record.id);
      const normal = job(store.prefix);
      for (const entry of [exec, normal]) {
        await store.createJob(entry);
        await store.transition(entry.id, ['queued'], 'assigned', { workerId: 'w1', leaseExpiresAt: 1000 });
      }
      await store.expireLeases(5000);
      expect(await store.getJob(exec.id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
      expect(await store.getJob(normal.id)).toMatchObject({ state: 'timed_out', error: 'lease_expired' });
    } finally {
      await close();
    }
  });

  it('ends a queued job of a session that ended in the last minute, and leaves older sessions alone', async () => {
    const { store, close } = await openStore();
    try {
      const now = Date.now();
      const stopped = session({ state: 'stopped', reason: 'stopped', leaseExpiresAt: 9e15, endedAt: now - 1000 });
      const old = session({ state: 'stopped', reason: 'stopped', leaseExpiresAt: 9e15, endedAt: now - 120_000 });
      await createSession(store, stopped);
      await createSession(store, old);
      const late = sessionJob(store.prefix, stopped.id);
      const ancient = sessionJob(store.prefix, old.id);
      await store.createJob(late);
      await store.createJob(ancient);
      await expireSessionLeases(store, now);
      expect(await store.getJob(late.id)).toMatchObject({ state: 'cancelled', error: 'session_stopped' });
      expect((await store.getJob(ancient.id))?.state).toBe('queued');
    } finally {
      await close();
    }
  });

  it('deletes only a final session', async () => {
    const { store, close } = await openStore();
    try {
      const live = session();
      const done = session({ state: 'expired', reason: 'expired' });
      await createSession(store, live);
      await createSession(store, done);
      await deleteSessionData(store, live.id);
      await deleteSessionData(store, done.id);
      expect(await getSession(store, live.id)).not.toBeNull();
      expect(await getSession(store, done.id)).toBeNull();
    } finally {
      await close();
    }
  });
});
