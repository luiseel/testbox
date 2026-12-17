import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createId, directoryDigest, isTerminal, queueKeyFor, type JobRecord } from '@testbox/shared';
import { startDaemon, type Daemon, type DaemonOptions } from '../src/daemon';

const redisUrl = process.env.TESTBOX_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';
const OWNER_ID = 'usr_daemon';

describe('daemon', () => {
  const open: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const close of open.splice(0)) await close();
  });

  async function boot(opts: Partial<DaemonOptions> = {}): Promise<Ctx> {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tb-daemon-'));
    const prefix = `daemon_${Math.random().toString(16).slice(2)}`;
    const daemon = await startDaemon({
      redisUrl,
      keyPrefix: prefix,
      dataDir,
      workerId: `worker-${prefix}`,
      labels: ['linux', 'node'],
      heartbeatMs: 200,
      graceMs: 200,
      processImmediately: false,
      install: async () => 0,
      ...opts,
    });
    // The claim loop finds jobs through their owner.
    await daemon.store.createUser({ id: OWNER_ID, name: 'owner', role: 'user', createdAt: Date.now() });
    open.push(async () => {
      await daemon.stop();
      await rm(dataDir, { recursive: true, force: true });
    });
    return { daemon, dataDir, prefix };
  }

  it.each([
    { command: 'exit 0', state: 'succeeded', exitCode: 0, error: null },
    { command: 'exit 3', state: 'failed', exitCode: 3, error: 'exit 3' },
    { command: 'sleep 10', timeoutMs: 300, state: 'timed_out', error: 'timeout' },
  ])('ends `$command` as $state', async ({ command, timeoutMs, state, exitCode, error }) => {
    const ctx = await boot();
    const job = await queueJob(ctx, { command, timeoutMs });
    await ctx.daemon.startProcessing();
    const ended = await waitTerminal(ctx, job.id);
    expect(ended.state).toBe(state);
    expect(ended.error).toBe(error);
    if (exitCode !== undefined) expect(ended.exitCode).toBe(exitCode);
  });

  it('keeps heartbeating and renewing the lease while its log writes are held up', async () => {
    const ctx = await boot({ heartbeatMs: 100, leaseMs: 600 });
    // Output while the log connection is held: its writes queue there, as in a flood.
    const job = await queueJob(ctx, { command: 'for i in $(seq 1 100); do echo tick; sleep 0.05; done' });
    await ctx.daemon.startProcessing();
    await waitFor(async () => (await ctx.daemon.store.getJob(job.id))?.state === 'running');
    // A BLPOP on an empty list holds the log connection, as a flood of log writes does.
    const blocker = `${ctx.prefix}:blocker`;
    const held = ctx.daemon.logs.redis.blpop(blocker, 10);
    const blockedAt = Date.now();
    try {
      await waitFor(async () => {
        const worker = await ctx.daemon.store.getWorker(ctx.daemon.opts.workerId);
        const leased = await ctx.daemon.store.getJob(job.id);
        return (worker?.lastSeen ?? 0) > blockedAt + 1_000 && (leased?.leaseExpiresAt ?? 0) > blockedAt + 1_500;
      }, 5_000);
    } finally {
      await ctx.daemon.store.redis.lpush(blocker, 'go');
      await held;
    }
  });

  it('writes job log lines while its main connection is held up', async () => {
    const ctx = await boot();
    // The job prints only once the main connection is held.
    const job = await queueJob(ctx, {
      command: 'while [ ! -f go.marker ]; do sleep 0.05; done; echo first; echo last; sleep 2',
    });
    await ctx.daemon.startProcessing();
    // The pgid is set once the command runs, after the running transition and its follow-up writes.
    await waitFor(async () => (await ctx.daemon.store.getJob(job.id))?.pgid != null);
    // Heartbeats, leases and transitions use this connection; log writes must not queue behind them.
    const blocker = `${ctx.prefix}:blocker`;
    const held = ctx.daemon.store.redis.blpop(blocker, 10);
    try {
      await writeFile(path.join(ctx.dataDir, job.snapshotRelPath, 'go.marker'), '');
      await waitFor(async () => (await ctx.daemon.logs.readLogs(job.id, 0)).some((row) => row.line === 'last'), 5_000);
      // All of a log write, its retention lookup too, finishes without the main connection.
      const noted = ctx.daemon.noteLog(job.id, 'stderr', 'direct');
      await Promise.race([
        noted,
        delay(2_000).then(() => {
          throw new Error('noteLog waited for the main connection');
        }),
      ]);
    } finally {
      await ctx.daemon.logs.redis.lpush(blocker, 'go');
      await held;
    }
  });

  it('ends a job whose log writes never get an answer', async () => {
    const ctx = await boot({ logWriteTimeoutMs: 200 });
    vi.spyOn(ctx.daemon.logs, 'appendLog').mockImplementation(() => new Promise(() => undefined));
    const job = await queueJob(ctx, { command: 'echo kept' });
    await ctx.daemon.handleJob(job.id);
    expect((await ctx.daemon.store.getJob(job.id))?.state).toBe('succeeded');
    expect(await readFile(path.join(ctx.dataDir, 'logs', job.id, 'stdout.log'), 'utf8')).toBe('kept\n');
  });

  it('ends a running job as cancelled when a cancel is requested', async () => {
    const ctx = await boot();
    const job = await queueJob(ctx, { command: 'sleep 10' });
    await ctx.daemon.startProcessing();
    await waitFor(async () => (await ctx.daemon.store.getJob(job.id))?.state === 'running');
    await ctx.daemon.store.requestCancel(job.id);
    const ended = await waitTerminal(ctx, job.id);
    expect(ended.state).toBe('cancelled');
    expect(ended.error).toBe('cancelled');
  });

  describe('artifacts', () => {
    const api = { apiUrl: 'http://api.test', workerToken: 'token' };

    it('uploads nothing for a job cancelled while it runs, and still ends it as cancelled', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 201 }));
      const ctx = await boot(api);
      const job = await queueJob(ctx, {
        command: 'echo x > out.txt; echo ready; sleep 10',
        artifactGlobs: ['out.txt'],
      });
      await ctx.daemon.startProcessing();
      // Cancel only once the file exists: a cancel before the spawn would leave no artifact to skip.
      await waitFor(async () => (await ctx.daemon.store.readLogs(job.id, 0)).some((log) => log.line === 'ready'));
      await ctx.daemon.store.requestCancel(job.id);
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('cancelled');
      expect(fetchSpy).not.toHaveBeenCalled();
      const lines = (await ctx.daemon.store.readLogs(job.id, 0)).map((log) => log.line);
      expect(lines).toContain('artifacts not uploaded: the job was stopped (cancel)');
    });

    it('stops the upload at a cancel: the request in flight aborts and no later file is sent', async () => {
      let cancel = () => {};
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            cancel();
          }),
      );
      const ctx = await boot(api);
      const job = await queueJob(ctx, { command: 'echo a > a.txt; echo b > b.txt', artifactGlobs: ['a.txt', 'b.txt'] });
      cancel = () => void ctx.daemon.store.requestCancel(job.id);
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('cancelled');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const lines = (await ctx.daemon.store.readLogs(job.id, 0)).map((log) => log.line);
      expect(lines).toContain('artifacts not uploaded: the job was stopped (cancel)');
      expect(lines.filter((line) => line.startsWith('artifact '))).toEqual([]);
    });

    it('ends a cancelled job promptly while its log writes never get an answer', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 201 }));
      const ctx = await boot(api);
      const job = await queueJob(ctx, {
        command: 'echo x > out.txt; echo ready; sleep 10',
        artifactGlobs: ['out.txt'],
      });
      await ctx.daemon.startProcessing();
      await waitFor(async () => (await ctx.daemon.store.readLogs(job.id, 0)).some((log) => log.line === 'ready'));
      vi.spyOn(ctx.daemon.logs, 'appendLog').mockImplementation(() => new Promise(() => undefined));
      await ctx.daemon.store.requestCancel(job.id);
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('cancelled');
      expect(await readFile(path.join(ctx.dataDir, 'logs', job.id, 'stderr.log'), 'utf8')).toContain(
        'artifacts not uploaded: the job was stopped (cancel)',
      );
    });

    it('writes the stop summary when a cancel cuts the last file line short', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
      const ctx = await boot(api);
      const job = await queueJob(ctx, { command: 'echo x > out.txt', artifactGlobs: ['out.txt'] });
      const appendLog = ctx.daemon.logs.appendLog.bind(ctx.daemon.logs);
      vi.spyOn(ctx.daemon.logs, 'appendLog').mockImplementation((id, stream, text) => {
        if (!text.startsWith('artifact ')) return appendLog(id, stream, text);
        void ctx.daemon.store.requestCancel(job.id);
        return new Promise(() => undefined);
      });
      await ctx.daemon.startProcessing();
      await waitTerminal(ctx, job.id);
      expect(await readFile(path.join(ctx.dataDir, 'logs', job.id, 'stderr.log'), 'utf8')).toContain(
        'artifacts not uploaded: the job was stopped (cancel)',
      );
    });

    it('writes the stop summary during shutdown while the read before the upload gets no answer', async () => {
      const ctx = await boot(api);
      const job = await queueJob(ctx, { command: 'echo x > out.txt', artifactGlobs: ['out.txt'] });
      let stopped: Promise<void> | undefined;
      const stopIfEnded = ctx.daemon.stopIfEnded.bind(ctx.daemon);
      vi.spyOn(ctx.daemon, 'stopIfEnded').mockImplementation((id, abort) => {
        vi.spyOn(ctx.daemon.store, 'getJob').mockImplementationOnce(() => new Promise(() => undefined));
        const read = stopIfEnded(id, abort);
        stopped = ctx.daemon.stop();
        return read;
      });
      await ctx.daemon.startProcessing();
      await waitFor(async () => stopped !== undefined);
      await stopped;
      expect(await readFile(path.join(ctx.dataDir, 'logs', job.id, 'stderr.log'), 'utf8')).toContain(
        'artifacts not uploaded: the job was stopped (shutdown)',
      );
    });

    it('uploads the other files after one fails', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValue(new Response(null, { status: 201 }));
      const ctx = await boot(api);
      const job = await queueJob(ctx, { command: 'echo a > a.txt; echo b > b.txt', artifactGlobs: ['a.txt', 'b.txt'] });
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('succeeded');
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const lines = (await ctx.daemon.store.readLogs(job.id, 0)).map((log) => log.line);
      expect(lines.filter((line) => line.endsWith('not uploaded: the upload failed'))).toHaveLength(1);
    });

    it('keeps the exit state of a job whose upload fails, and logs the file', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network down'));
      const ctx = await boot(api);
      const job = await queueJob(ctx, { command: 'echo x > out.txt', artifactGlobs: ['out.txt'] });
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('succeeded');
      const lines = (await ctx.daemon.store.readLogs(job.id, 0)).map((log) => log.line);
      expect(lines).toContain('artifact out.txt not uploaded: the upload failed');
    });
  });

  it('writes every log line before the terminal state, even when the store is slow', async () => {
    const ctx = await boot();
    const appendLog = ctx.daemon.logs.appendLog.bind(ctx.daemon.logs);
    const slow = vi.spyOn(ctx.daemon.logs, 'appendLog').mockImplementation(async (...args) => {
      await delay(150);
      return appendLog(...args);
    });
    const job = await queueJob(ctx, { command: 'for i in $(seq 1 20); do echo line$i; done' });
    await ctx.daemon.handleJob(job.id);
    expect((await ctx.daemon.store.getJob(job.id))?.state).toBe('succeeded');
    const lines = (await ctx.daemon.store.readLogs(job.id, 0)).map((log) => log.line);
    expect(lines.sort()).toEqual(Array.from({ length: 20 }, (_, i) => `line${i + 1}`).sort());
    expect(slow).toHaveBeenCalled();
  });

  it('renews the lease while the job runs and stops renewing when it ends', async () => {
    const leaseMs = 300;
    const ctx = await boot({ leaseMs });
    const renewLease = vi.spyOn(ctx.daemon.store, 'renewLease');
    const job = await queueJob(ctx, { command: 'sleep 1.2' });
    const run = ctx.daemon.handleJob(job.id);
    await waitFor(async () => (await ctx.daemon.store.getJob(job.id))?.state === 'running');
    await delay(leaseMs * 2);
    const running = await ctx.daemon.store.getJob(job.id);
    expect(running?.state).toBe('running');
    expect(running?.leaseExpiresAt).toBeGreaterThan(Date.now());
    await run;
    expect((await ctx.daemon.store.getJob(job.id))?.state).toBe('succeeded');
    const calls = renewLease.mock.calls.length;
    await delay(leaseMs);
    expect(renewLease.mock.calls.length).toBe(calls);
  });

  it('renews the lease as soon as it takes a job, before the first interval', async () => {
    const ctx = await boot({ leaseMs: 60_000 });
    const renewLease = vi.spyOn(ctx.daemon.store, 'renewLease');
    const job = await queueJob(ctx, { command: 'sleep 0.3' });
    const run = ctx.daemon.handleJob(job.id);
    await waitFor(async () => renewLease.mock.calls.length > 0, 2_000);
    await run;
    expect((await ctx.daemon.store.getJob(job.id))?.state).toBe('succeeded');
  });

  describe('a claimed job that cannot start fails without running its command', () => {
    it('when the snapshot changed after submission', async () => {
      const ctx = await boot();
      const job = await queueJob(ctx, { command: 'touch ran.marker' });
      await writeFile(path.join(ctx.dataDir, job.snapshotRelPath, 'keep.txt'), 'changed\n');
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('failed');
      expect(ended.error).toBe('snapshot digest mismatch');
      expect(await exists(path.join(ctx.dataDir, job.snapshotRelPath, 'ran.marker'))).toBe(false);
    });

    it('when the dependency install fails', async () => {
      const ctx = await boot({ install: async () => 7 });
      const job = await queueJob(ctx, {
        command: 'touch ran.marker',
        files: { 'package.json': '{}\n', 'pnpm-lock.yaml': "lockfileVersion: '9.0'\n" },
      });
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('failed');
      expect(ended.error).toBe('dependency install failed with exit 7');
      expect(await exists(path.join(ctx.dataDir, job.snapshotRelPath, 'ran.marker'))).toBe(false);
    });

    it('when mise install fails', async () => {
      const ctx = await boot({ labels: ['linux', 'node', 'mise'], env: await fakeMiseEnv(5) });
      const job = await queueJob(ctx, { command: 'touch ran.marker', files: { 'mise.toml': '[tools]\n' } });
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('failed');
      expect(ended.error).toBe('mise install failed with exit 5');
      expect(await exists(path.join(ctx.dataDir, job.snapshotRelPath, 'ran.marker'))).toBe(false);
    });

    it('ends a job cancelled before it started as cancelled', async () => {
      const ctx = await boot();
      const job = await queueJob(ctx, { command: 'touch ran.marker', cancelRequested: true });
      await ctx.daemon.startProcessing();
      const ended = await waitTerminal(ctx, job.id);
      expect(ended.state).toBe('cancelled');
      expect(await exists(path.join(ctx.dataDir, job.snapshotRelPath, 'ran.marker'))).toBe(false);
    });
  });
});

interface Ctx {
  daemon: Daemon;
  dataDir: string;
  prefix: string;
}

/** Writes a snapshot under the data dir and queues a job for it. */
async function queueJob(
  ctx: Ctx,
  opts: {
    command: string;
    timeoutMs?: number;
    cancelRequested?: boolean;
    files?: Record<string, string>;
    artifactGlobs?: string[];
  },
): Promise<JobRecord> {
  const id = createId('job');
  const snapshotId = createId('snap');
  const snapshotRelPath = `snapshots/${snapshotId}`;
  const dir = path.join(ctx.dataDir, snapshotRelPath);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'keep.txt'), 'keep\n');
  for (const [name, text] of Object.entries(opts.files ?? {})) {
    await writeFile(path.join(dir, name), text);
  }
  const workspaceId = createId('ws');
  const record: JobRecord = {
    id,
    workspaceId,
    snapshotId,
    snapshotRelPath,
    snapshotDigest: await directoryDigest(dir),
    snapshotWorkDir: null,
    ownerId: OWNER_ID,
    command: opts.command,
    profile: 'unit',
    artifactGlobs: opts.artifactGlobs ?? [],
    requires: [],
    priority: 0,
    timeoutMs: opts.timeoutMs ?? 20_000,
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
    cancelRequested: opts.cancelRequested ?? false,
    leaseExpiresAt: null,
    pgid: null,
    retentionUntil: Date.now() + 60_000,
    queueKey: queueKeyFor(ctx.prefix, workspaceId, 'unit'),
  };
  await ctx.daemon.store.createJob(record);
  return record;
}

async function waitTerminal(ctx: Ctx, id: string): Promise<JobRecord> {
  let job: JobRecord | null = null;
  await waitFor(async () => {
    job = await ctx.daemon.store.getJob(id);
    return job !== null && isTerminal(job.state);
  });
  return job as unknown as JobRecord;
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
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

/** Worker env with a fake `mise` first on PATH whose `install` exits with `installExit`. */
async function fakeMiseEnv(installExit: number): Promise<NodeJS.ProcessEnv> {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'tb-mise-'));
  const script = [
    '#!/usr/bin/env bash',
    `[ "$1" = install ] && exit ${installExit}`,
    '[ "$1" = exec ] && { shift; [ "$1" = -- ] && shift; exec "$@"; }',
    'exit 2',
    '',
  ].join('\n');
  await writeFile(path.join(bin, 'mise'), script);
  await chmod(path.join(bin, 'mise'), 0o755);
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
}
