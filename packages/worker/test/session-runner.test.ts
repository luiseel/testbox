import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import IORedis from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createId,
  createSession,
  directoryDigest,
  expireSessionLeases,
  getSession,
  isTerminal,
  JobStore,
  publishSession,
  queueKeyFor,
  type JobRecord,
  type SessionRecord,
} from '@testbox/shared';
import { startDaemon, type Daemon, type DaemonOptions } from '../src/daemon';
import { parseSessionEnv } from '../src/session-env';
import { sessionDir } from '../src/session-runner';

const redisUrl = process.env.TESTBOX_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const OWNER_ID = 'usr_session';

interface Ctx {
  daemon: Daemon;
  dataDir: string;
  prefix: string;
  workerId: string;
  /** A folder outside the session tree, for markers that must outlive the session. */
  outside: string;
}

describe('session runner', () => {
  const open: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of open.splice(0).reverse()) await close();
  });

  async function boot(opts: Partial<DaemonOptions> & { reuse?: Ctx } = {}): Promise<Ctx> {
    const dataDir = opts.reuse?.dataDir ?? (await mkdtemp(path.join(os.tmpdir(), 'tb-sess-')));
    const outside = opts.reuse?.outside ?? (await mkdtemp(path.join(os.tmpdir(), 'tb-sess-out-')));
    const prefix = opts.reuse?.prefix ?? `sess_${Math.random().toString(16).slice(2)}`;
    const workerId = `worker-${prefix}`;
    const daemon = await startDaemon({
      redisUrl,
      keyPrefix: prefix,
      dataDir,
      workerId,
      labels: ['linux', 'node', 'sessions'],
      heartbeatMs: 200,
      graceMs: 200,
      leaseMs: 3_000,
      sessionPollMs: 50,
      processImmediately: false,
      install: async () => 0,
      ...opts,
    });
    if (!opts.reuse) {
      await daemon.store.createUser({ id: OWNER_ID, name: `owner-${prefix}`, role: 'user', createdAt: Date.now() });
    }
    open.push(async () => {
      await daemon.stop();
      if (!opts.reuse) {
        await rm(dataDir, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    });
    return { daemon, dataDir, prefix, workerId, outside };
  }

  it('runs foreground execs one at a time, first in, first out', async () => {
    const ctx = await boot();
    const session = await startSession(ctx);
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const a = await exec(ctx, session, 'echo A >> order; sleep 0.3; echo A >> order');
    const b = await exec(ctx, session, 'echo B >> order; echo B >> order');
    const [first, second] = [await waitTerminal(ctx, a.id), await waitTerminal(ctx, b.id)];
    expect([first.state, second.state]).toEqual(['succeeded', 'succeeded']);
    expect(await readFile(path.join(treeOf(ctx, session), 'order'), 'utf8')).toBe('A\nA\nB\nB\n');
    expect(second.startedAt!).toBeGreaterThanOrEqual(first.endedAt!);
  });

  it('keeps a background exec running during a foreground one, and ends it on stop', async () => {
    const ctx = await boot();
    const session = await startSession(ctx);
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const server = await exec(ctx, session, 'sleep 30', { background: 'server' });
    await waitFor(async () => (await ctx.daemon.store.getJob(server.id))?.pgid !== null);
    const quick = await exec(ctx, session, 'true');
    expect((await waitTerminal(ctx, quick.id)).state).toBe('succeeded');
    const running = await ctx.daemon.store.getJob(server.id);
    expect(running?.state).toBe('running');
    await stop(ctx, session);
    await waitSession(ctx, session.id, (s) => s.state === 'stopped');
    expect(await waitTerminal(ctx, server.id)).toMatchObject({ state: 'cancelled', error: 'session_stopped' });
    expect(alive(running!.pgid!)).toBe(false);
  });

  it('gives each command the session env, drops reserved keys, and logs only their names', async () => {
    const ctx = await boot();
    const out = ctx.outside;
    const session = await startSession(ctx, {
      setup: `echo "$TESTBOX_SESSION_ID" > ${out}/setup.id`,
      teardown: `echo "$A|$TESTBOX_SESSION_ID" > ${out}/teardown.out`,
    });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const write = await exec(
      ctx,
      session,
      'printf "A=1\\nTESTBOX_X=hiddenvalue2\\nbad key=hiddenvalue3\\n" >> "$TESTBOX_SESSION_ENV"',
    );
    expect((await waitTerminal(ctx, write.id)).state).toBe('succeeded');
    const read = await exec(
      ctx,
      session,
      `echo "$A|\${TESTBOX_X:-none}|$TESTBOX_JOB_ID|$TESTBOX_SESSION_ID" > ${out}/exec.out`,
    );
    expect((await waitTerminal(ctx, read.id)).state).toBe('succeeded');
    expect(await readFile(path.join(out, 'exec.out'), 'utf8')).toBe(`1|none|${read.id}|${session.id}\n`);
    const log = (await ctx.daemon.store.readLogs(read.id, 1)).map((line) => line.line).join('\n');
    // The bad line is named by its number: it could be a value alone, so its text is never logged.
    expect(log).toContain('session env: lines not used: TESTBOX_X, line 3');
    expect(log).not.toContain('hiddenvalue');

    await stop(ctx, session);
    await waitSession(ctx, session.id, (s) => s.state === 'stopped' && s.cleanedAt !== null);
    expect(await readFile(path.join(out, 'setup.id'), 'utf8')).toBe(`${session.id}\n`);
    expect(await readFile(path.join(out, 'teardown.out'), 'utf8')).toBe(`1|${session.id}\n`);
  });

  it('does not count a running foreground exec as idle, and ends an idle session with its teardown', async () => {
    const ctx = await boot();
    const session = await startSession(ctx, { idleMs: 400, teardown: `touch ${ctx.outside}/teardown.marker` });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const long = await exec(ctx, session, 'sleep 1');
    expect((await waitTerminal(ctx, long.id)).state).toBe('succeeded');
    expect((await getSession(ctx.daemon.store, session.id))?.state).toBe('ready');
    const ended = await waitSession(ctx, session.id, (s) => s.state === 'expired' && s.cleanedAt !== null);
    expect(ended).toMatchObject({ reason: 'expired', error: 'idle' });
    expect(await exists(path.join(ctx.outside, 'teardown.marker'))).toBe(true);
    expect(await exists(sessionDir(ctx.dataDir, session.id))).toBe(false);
  });

  it('ends a running exec at the max life of the session', async () => {
    const ctx = await boot();
    const session = await startSession(ctx, { maxMs: 1_200 });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const long = await exec(ctx, session, 'sleep 20');
    expect(await waitTerminal(ctx, long.id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
    expect(await waitSession(ctx, session.id, (s) => s.state === 'expired')).toMatchObject({ error: 'max life' });
  });

  it('on stop ends queued execs, runs the teardown, removes the folder, and gives the slot back', async () => {
    const ctx = await boot({ capacity: 1 });
    const session = await startSession(ctx, { teardown: `touch ${ctx.outside}/teardown.marker` });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const running = await exec(ctx, session, 'sleep 20');
    const queued = await exec(ctx, session, 'true');
    const normal = await queueNormalJob(ctx, 'true');
    await waitFor(async () => (await ctx.daemon.store.getJob(running.id))?.state === 'running');
    await delay(300);
    expect((await ctx.daemon.store.getJob(normal.id))?.state).toBe('queued');
    await stop(ctx, session);
    expect(await waitTerminal(ctx, queued.id)).toMatchObject({ state: 'cancelled', error: 'session_stopped' });
    expect(await waitTerminal(ctx, running.id)).toMatchObject({ state: 'cancelled', error: 'session_stopped' });
    await waitSession(ctx, session.id, (s) => s.state === 'stopped' && s.cleanedAt !== null);
    expect(await exists(path.join(ctx.outside, 'teardown.marker'))).toBe(true);
    expect(await exists(sessionDir(ctx.dataDir, session.id))).toBe(false);
    expect((await waitTerminal(ctx, normal.id)).state).toBe('succeeded');
  });

  it('ends a session whose setup job is missing, and gives its slot back', async () => {
    const ctx = await boot({ capacity: 1 });
    const session = await startSession(ctx);
    await ctx.daemon.store.redis.del(ctx.daemon.store.k(`job:${session.setupJobId}`));
    const normal = await queueNormalJob(ctx, 'true');
    await ctx.daemon.startProcessing();
    expect(await waitSession(ctx, session.id, (s) => s.cleanedAt !== null)).toMatchObject({
      state: 'failed',
      error: 'setup failed',
    });
    expect((await waitTerminal(ctx, normal.id)).state).toBe('succeeded');
  });

  it('fails the session when its setup fails, and still runs the teardown', async () => {
    const ctx = await boot();
    const session = await startSession(ctx, { setup: 'exit 3', teardown: `touch ${ctx.outside}/teardown.marker` });
    await ctx.daemon.startProcessing();
    const ended = await waitSession(ctx, session.id, (s) => s.state === 'failed' && s.cleanedAt !== null);
    expect(ended).toMatchObject({ reason: 'stopped', error: 'setup failed' });
    expect(await ctx.daemon.store.getJob(session.setupJobId)).toMatchObject({ state: 'failed', exitCode: 3 });
    expect(await exists(path.join(ctx.outside, 'teardown.marker'))).toBe(true);
  });

  it('after a crash, the next start kills the processes, runs the teardown, and starts new sessions', async () => {
    const first = await boot();
    const session = await startSession(first, { teardown: `touch ${first.outside}/teardown.marker` });
    await first.daemon.startProcessing();
    await waitSession(first, session.id, (s) => s.state === 'ready');
    const server = await exec(first, session, 'sleep 30', { background: 'server' });
    await waitFor(async () => (await first.daemon.store.getJob(server.id))?.pgid !== null);
    const pgid = (await first.daemon.store.getJob(server.id))!.pgid!;
    first.daemon.simulateCrash();
    // As after a real crash, the process of the session still runs: the next start must stop it.
    await delay(300);
    expect(alive(pgid)).toBe(true);
    await expireSessionLeases(first.daemon.store, Date.now() + 60_000);
    // The API already ended the job (its lease): the process still runs, and the reaper must stop it.
    await first.daemon.store.expireLeases(Date.now() + 60_000);
    expect(await first.daemon.store.getJob(server.id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
    expect(alive(pgid)).toBe(true);
    const fresh = await startSession(first);

    const second = await boot({ reuse: first });
    await second.daemon.startProcessing();
    const reaped = await waitSession(second, session.id, (s) => s.cleanedAt !== null);
    expect(reaped.state).toBe('expired');
    expect(await exists(path.join(first.outside, 'teardown.marker'))).toBe(true);
    await waitFor(async () => !alive(pgid));
    // Exit 22 for a caller that follows it, not a timeout.
    expect(await waitTerminal(second, server.id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
    expect(await exists(sessionDir(first.dataDir, session.id))).toBe(false);
    expect((await waitSession(second, fresh.id, (s) => s.state === 'ready')).claimedAt).not.toBeNull();
  });

  it('ends the running jobs of a session as session_expired when the worker process stops', async () => {
    const ctx = await boot();
    const session = await startSession(ctx);
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const server = await exec(ctx, session, 'sleep 30', { background: 'server' });
    const long = await exec(ctx, session, 'sleep 30');
    await waitFor(async () => (await ctx.daemon.store.getJob(long.id))?.state === 'running');
    await waitFor(async () => (await ctx.daemon.store.getJob(server.id))?.state === 'running');
    await ctx.daemon.stop();
    const store = new JobStore(new IORedis(redisUrl, { maxRetriesPerRequest: null }), ctx.prefix);
    try {
      for (const id of [long.id, server.id]) {
        expect(await store.getJob(id)).toMatchObject({ state: 'cancelled', error: 'session_expired' });
      }
    } finally {
      await store.redis.quit();
    }
  });

  it('applies a synced snapshot: changes and deletes files, keeps ignored paths and installed modules', async () => {
    const install = async (cwd: string) => {
      await mkdir(path.join(cwd, 'node_modules', 'dep'), { recursive: true });
      await writeFile(path.join(cwd, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
      return 0;
    };
    const ctx = await boot({ install });
    const base = { 'package.json': '{}', 'pnpm-lock.yaml': 'lockfileVersion: 9\n' };
    const session = await startSession(ctx, {
      files: { ...base, 'src.txt': 'v1\n', 'gone.txt': 'x\n' },
      ignore: ['build'],
    });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const tree = treeOf(ctx, session);
    const make = await exec(
      ctx,
      session,
      'mkdir -p build old/build && echo out > build/out && echo o > old/build/x && echo g > gen.txt',
    );
    expect((await waitTerminal(ctx, make.id)).state).toBe('succeeded');

    const next = await snapshot(ctx, { ...base, 'src.txt': 'v2\n' });
    const synced = await exec(ctx, session, 'cat src.txt', { sync: next });
    expect((await waitTerminal(ctx, synced.id)).state).toBe('succeeded');
    expect(await readFile(path.join(tree, 'src.txt'), 'utf8')).toBe('v2\n');
    expect(await exists(path.join(tree, 'gone.txt'))).toBe(false);
    expect(await exists(path.join(tree, 'gen.txt'))).toBe(false);
    expect(await readFile(path.join(tree, 'build', 'out'), 'utf8')).toBe('out\n');
    expect(await exists(path.join(tree, 'node_modules', 'dep', 'index.js'))).toBe(true);
    expect(await exists(path.join(ctx.dataDir, next.relPath))).toBe(false);
    expect(await getSession(ctx.daemon.store, session.id)).toMatchObject({ snapshotId: next.id });

    const bad = await snapshot(ctx, { ...base, 'src.txt': 'v3\n' });
    const broken = await exec(ctx, session, `touch ${ctx.outside}/ran.marker`, {
      sync: { ...bad, digest: '00'.repeat(32) },
    });
    const failed = await waitTerminal(ctx, broken.id);
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/^sync_failed: /);
    expect(await exists(path.join(ctx.outside, 'ran.marker'))).toBe(false);
    expect(await readFile(path.join(tree, 'src.txt'), 'utf8')).toBe('v2\n');
  });

  it('reports a pulled file that it does not upload, and keeps the result of the command', async () => {
    const ctx = await boot();
    const session = await startSession(ctx);
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const job = await exec(
      ctx,
      session,
      `mkdir -p out && echo hi > out/small.txt && dd if=/dev/zero of=out/big.bin bs=1 count=0 seek=${50 * 1024 * 1024 + 1} 2>/dev/null`,
      { pull: ['out/*'] },
    );
    const ended = await waitTerminal(ctx, job.id);
    expect(ended.state).toBe('succeeded');
    expect(ended.skipped).toEqual(
      expect.arrayContaining([
        { path: 'out/big.bin', reason: 'too_large' },
        { path: 'out/small.txt', reason: 'no_api' },
      ]),
    );
    const log = (await ctx.daemon.store.readLogs(job.id, 1)).map((line) => line.line).join('\n');
    expect(log).toContain('artifact out/big.bin not uploaded: it is larger than 50 MB');
  });

  it('keeps the result of the command when the list of files not uploaded cannot be saved', async () => {
    const ctx = await boot();
    const session = await startSession(ctx);
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    vi.spyOn(ctx.daemon.store, 'setSkipped').mockRejectedValue(new Error('redis down'));
    const job = await exec(ctx, session, 'echo hi > out.txt', { pull: ['out.txt'] });
    expect((await waitTerminal(ctx, job.id)).state).toBe('succeeded');
  });
});

describe('session runner: cancel and failed sync', () => {
  const open: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of open.splice(0).reverse()) await close();
  });

  async function bootWith(install: (cwd: string) => Promise<number>): Promise<Ctx> {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tb-sess-'));
    const outside = await mkdtemp(path.join(os.tmpdir(), 'tb-sess-out-'));
    const prefix = `sess_${Math.random().toString(16).slice(2)}`;
    const workerId = `worker-${prefix}`;
    const daemon = await startDaemon({
      redisUrl,
      keyPrefix: prefix,
      dataDir,
      workerId,
      labels: ['linux', 'node', 'sessions'],
      heartbeatMs: 200,
      graceMs: 200,
      leaseMs: 3_000,
      sessionPollMs: 50,
      processImmediately: false,
      install,
    });
    await daemon.store.createUser({ id: OWNER_ID, name: `owner-${prefix}`, role: 'user', createdAt: Date.now() });
    open.push(async () => {
      await daemon.stop();
      await rm(dataDir, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    });
    return { daemon, dataDir, prefix, workerId, outside };
  }

  const lockfiles = { 'package.json': '{}', 'pnpm-lock.yaml': 'lockfileVersion: 9\n' };

  it('does not start the setup command when the session stops during the dependency install', async () => {
    const ctx = await bootWith(async () => {
      await delay(1500);
      return 0;
    });
    const session = await startSession(ctx, { files: lockfiles, setup: `touch ${ctx.outside}/setup.marker` });
    await ctx.daemon.startProcessing();
    await waitFor(async () => (await ctx.daemon.store.getJob(session.setupJobId))?.state === 'running');
    await stop(ctx, session);
    expect(await waitTerminal(ctx, session.setupJobId)).toMatchObject({ state: 'cancelled', error: 'session_stopped' });
    await waitSession(ctx, session.id, (s) => s.cleanedAt !== null);
    expect(await exists(path.join(ctx.outside, 'setup.marker'))).toBe(false);
  });

  it('ends the session when the dependency install after a sync fails: no exec runs on a broken tree', async () => {
    let installs = 0;
    const ctx = await bootWith(async (cwd) => {
      installs += 1;
      if (installs > 1) return 1;
      await mkdir(path.join(cwd, 'node_modules'), { recursive: true });
      return 0;
    });
    const session = await startSession(ctx, { files: lockfiles });
    await ctx.daemon.startProcessing();
    await waitSession(ctx, session.id, (s) => s.state === 'ready');
    const next = await snapshot(ctx, { ...lockfiles, 'pnpm-lock.yaml': 'lockfileVersion: 9\n# changed\n' });
    const synced = await exec(ctx, session, 'true', { sync: next });
    const failed = await waitTerminal(ctx, synced.id);
    expect(failed.state).toBe('failed');
    expect(failed.error).toMatch(/^sync_failed: dependency install failed/);
    expect(await waitSession(ctx, session.id, (s) => s.cleanedAt !== null)).toMatchObject({
      state: 'failed',
      reason: 'stopped',
      error: 'sync failed',
    });
    expect((await getSession(ctx.daemon.store, session.id))?.snapshotId).not.toBe(next.id);
  });
});

describe('session env file', () => {
  it('never names the text of a line that is not KEY=value', () => {
    const { dropped } = parseSessionEnv('=hunter2\nhunter2-secret\n9KEY=x\n');
    expect(dropped).toEqual(['line 1', 'line 2', 'line 3']);
    expect(dropped.join(' ')).not.toContain('hunter2');
  });

  it('keeps KEY=value lines, a later line wins, and drops reserved and bad keys', () => {
    expect(
      parseSessionEnv('A=1\n# note\n\nB=x=y\nA=2\nTESTBOX_X=1\nMISE_Y=1\nREDIS_URL=r\nbad key=1\nnoequals\n'),
    ).toEqual({ env: { A: '2', B: 'x=y' }, dropped: ['TESTBOX_X', 'MISE_Y', 'REDIS_URL', 'line 9', 'line 10'] });
  });
});

function treeOf(ctx: Ctx, session: SessionRecord): string {
  return path.join(sessionDir(ctx.dataDir, session.id), 'tree');
}

async function snapshot(
  ctx: Ctx,
  files: Record<string, string>,
): Promise<{ id: string; relPath: string; digest: string }> {
  const id = createId('snap');
  const relPath = `snapshots/${id}`;
  const dir = path.join(ctx.dataDir, relPath);
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), text);
  }
  return { id, relPath, digest: await directoryDigest(dir) };
}

const WORKSPACE = 'ws_sessionrunner00000000000';

function sessionJob(
  ctx: Ctx,
  sessionId: string,
  snap: { id: string; relPath: string; digest: string },
  patch: Partial<JobRecord>,
): JobRecord {
  return {
    id: createId('job'),
    workspaceId: WORKSPACE,
    snapshotId: snap.id,
    snapshotRelPath: snap.relPath,
    snapshotDigest: snap.digest,
    snapshotWorkDir: null,
    ownerId: OWNER_ID,
    command: 'true',
    profile: null,
    artifactGlobs: [],
    requires: [],
    priority: 0,
    timeoutMs: 20_000,
    state: 'queued',
    createdAt: Date.now(),
    assignedAt: null,
    startedAt: null,
    endedAt: null,
    workerId: null,
    targetWorkerId: ctx.workerId,
    source: null,
    attemptId: null,
    exitCode: null,
    error: null,
    cancelRequested: false,
    leaseExpiresAt: null,
    pgid: null,
    retentionUntil: Date.now() + 60_000,
    queueKey: '',
    sessionId,
    sessionSync: false,
    sessionBackground: null,
    skipped: [],
    ...patch,
  };
}

/** Write a session and its setup job, as the API does. */
async function startSession(
  ctx: Ctx,
  opts: {
    setup?: string;
    teardown?: string;
    idleMs?: number;
    maxMs?: number;
    files?: Record<string, string>;
    ignore?: string[];
  } = {},
): Promise<SessionRecord> {
  const snap = await snapshot(ctx, opts.files ?? { 'keep.txt': 'keep\n' });
  const id = createId('sess');
  const setup = sessionJob(ctx, id, snap, { command: opts.setup ?? 'true' });
  const now = Date.now();
  const session: SessionRecord = {
    id,
    ownerId: OWNER_ID,
    workspaceId: WORKSPACE,
    workerId: ctx.workerId,
    profile: 'drive',
    requires: [],
    state: 'starting',
    reason: null,
    error: null,
    idleMs: opts.idleMs ?? 60_000,
    maxMs: opts.maxMs ?? 600_000,
    createdAt: now,
    claimedAt: null,
    expiresAt: now + (opts.maxMs ?? 600_000),
    idleExpiresAt: null,
    leaseExpiresAt: now + 30_000,
    stopRequested: false,
    snapshotId: snap.id,
    workDir: null,
    syncedAt: now,
    ignore: { main: opts.ignore ?? ['node_modules', 'build'], links: [] },
    setupJobId: setup.id,
    teardownJobId: null,
    teardown: opts.teardown ?? null,
    endedAt: null,
    cleanedAt: null,
    retentionUntil: now + 60_000,
  };
  await createSession(ctx.daemon.store, session);
  await ctx.daemon.store.createJob(setup);
  return session;
}

async function exec(
  ctx: Ctx,
  session: SessionRecord,
  command: string,
  opts: { background?: string; sync?: { id: string; relPath: string; digest: string }; pull?: string[] } = {},
): Promise<JobRecord> {
  const current = (await getSession(ctx.daemon.store, session.id))!;
  const snap = opts.sync ?? { id: current.snapshotId, relPath: `snapshots/${current.snapshotId}`, digest: '' };
  const job = sessionJob(ctx, session.id, snap, {
    command,
    sessionBackground: opts.background ?? null,
    sessionSync: opts.sync !== undefined,
    artifactGlobs: opts.pull ?? [],
  });
  await ctx.daemon.store.createJob(job);
  await publishSession(ctx.daemon.store, current);
  return job;
}

async function stop(ctx: Ctx, session: SessionRecord): Promise<void> {
  await ctx.daemon.store.redis.hset(ctx.daemon.store.k(`session:${session.id}`), 'stopRequested', '1');
  await publishSession(ctx.daemon.store, session);
}

async function queueNormalJob(ctx: Ctx, command: string): Promise<JobRecord> {
  const snap = await snapshot(ctx, { 'keep.txt': 'keep\n' });
  const job = sessionJob(ctx, '', snap, {
    command,
    profile: 'unit',
    queueKey: queueKeyFor(ctx.prefix, WORKSPACE, 'unit'),
    sessionId: null,
    targetWorkerId: null,
  });
  await ctx.daemon.store.createJob(job);
  return job;
}

async function waitSession(
  ctx: Ctx,
  id: string,
  check: (session: SessionRecord) => boolean,
  timeoutMs = 15_000,
): Promise<SessionRecord> {
  let found: SessionRecord | null = null;
  await waitFor(async () => {
    found = await getSession(ctx.daemon.store, id);
    return found !== null && check(found);
  }, timeoutMs);
  return found as unknown as SessionRecord;
}

async function waitTerminal(ctx: Ctx, id: string): Promise<JobRecord> {
  let job: JobRecord | null = null;
  await waitFor(async () => {
    job = await ctx.daemon.store.getJob(id);
    return job !== null && isTerminal(job.state);
  });
  return job as unknown as JobRecord;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error('timed out waiting');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}
