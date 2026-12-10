import type { INestApplication } from '@nestjs/common';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimNextJob,
  createId,
  createSnapshot,
  getSession,
  JobStore,
  nextSessionJobs,
  transitionSession,
  writeRetention,
  type JobRecord,
} from '@testbox/shared';
import { Daemon, startDaemon } from '@testbox/worker';
import { CleanupService } from '../src/cleanup.service';
import { createApp } from '../src/create-app';
import { JOB_STORE } from '../src/options';

const redisUrl = process.env.TESTBOX_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379';

describe('queue and execution', () => {
  const open: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    while (open.length) {
      const ctx = open.pop();
      if (ctx) await ctx.close();
    }
  });

  it('rejects missing auth and hides other users workspaces', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const anon = await call(ctx, '', 'GET', '/v1/users/me');
    expect(anon.status).toBe(401);
    const alice = await user(ctx, 'alice');
    const bob = await user(ctx, 'bob');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    expect(ws.status).toBe(201);
    expect(ws.json.stagingRel).toBe(`workspaces/${alice.id}/demo/${ws.json.id}`);
    const hidden = await call(ctx, bob.token, 'GET', `/v1/workspaces/${ws.json.id}`);
    expect(hidden.status).toBe(404);
    const denied = await call(ctx, '', 'POST', '/v1/jobs', {});
    expect(denied.status).toBe(401);
  });

  it('lets only an admin find a user by name', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const me = await call(ctx, alice.token, 'GET', '/v1/users/me');
    const found = await call(ctx, ctx.admin, 'GET', `/v1/users?name=${me.json.name as string}`);
    expect(found.status).toBe(200);
    expect(found.json.users).toEqual([{ id: alice.id, name: me.json.name, role: 'user' }]);
    const missing = await call(ctx, ctx.admin, 'GET', '/v1/users?name=nobody');
    expect(missing.json.users).toEqual([]);
    const denied = await call(ctx, alice.token, 'GET', '/v1/users?name=nobody');
    expect(denied.status).toBe(403);
  });

  it('returns no worker when nothing is heartbeating', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const submitted = await submit(ctx, alice.token, { command: 'true', profile: 'unit' });
    expect(submitted.status).toBe(503);
    expect(submitted.json.error.code).toBe('NO_WORKER');
  });

  it('reports the slots of a worker, and the typical duration of the caller only', async () => {
    const ctx = await boot({ capacity: 1 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const bob = await user(ctx, 'bob');
    const workerId = `worker-${ctx.prefix}`;
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const first = await submit(ctx, alice.token, {
      command: 'sleep 1',
      profile: 'unit',
      targetWorkerId: workerId,
      workspace: { id: ws.json.id as string, stagingRel: ws.json.stagingRel as string },
    });
    const second = await submit(ctx, alice.token, { command: 'true', targetWorkerId: workerId });
    expect([first.status, second.status]).toEqual([201, 201]);

    const queued = await call(ctx, alice.token, 'GET', '/v1/workers');
    expect(queued.json).toMatchObject({
      workers: [{ id: workerId, healthy: true, capacity: 1, active: 0, waiting: 2, freeSlots: 0 }],
      typicalDurationMs: null,
    });

    await ctx.daemon?.startProcessing();
    await waitFor(async () => {
      const { json } = await call(ctx, alice.token, 'GET', '/v1/workers');
      const worker = (json.workers as Json[])[0];
      return worker?.active === 1 && worker.waiting === 1 && worker.freeSlots === 0;
    });

    expect((await waitJob(ctx, alice.token, first.json.job.id as string)).state).toBe('succeeded');
    expect((await waitJob(ctx, alice.token, second.json.job.id as string)).state).toBe('succeeded');

    const query = '/v1/workers?project=demo&profile=unit';
    const mine = await call(ctx, alice.token, 'GET', query);
    expect(mine.json).toMatchObject({ workers: [{ active: 0, waiting: 0, freeSlots: 1 }] });
    expect(mine.json.typicalDurationMs).toEqual(expect.any(Number));
    expect((await call(ctx, bob.token, 'GET', query)).json.typicalDurationMs).toBeNull();
    expect(
      (await call(ctx, alice.token, 'GET', '/v1/workers?project=demo&profile=other')).json.typicalDurationMs,
    ).toBeNull();
  });

  it('runs queued jobs in order unless priority or latest-wins applies', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const order = path.join(ctx.dataDir, 'order.txt');
    const low = await submit(ctx, alice.token, {
      command: `echo A >> ${shellQuote(order)}; sleep 0.4; echo A >> ${shellQuote(order)}`,
      profile: 'alpha',
      priority: 0,
    });
    const high = await submit(ctx, alice.token, {
      command: `echo B >> ${shellQuote(order)}`,
      profile: 'beta',
      priority: 10,
    });
    expect(low.status).toBe(201);
    expect(high.status).toBe(201);
    await ctx.daemon?.startProcessing();
    const highJob = await waitJob(ctx, alice.token, high.json.job.id);
    const lowJob = await waitJob(ctx, alice.token, low.json.job.id);
    expect(highJob.state).toBe('succeeded');
    expect(lowJob.state).toBe('succeeded');
    const text = await readFile(order, 'utf8');
    expect(text).toBe('B\nA\nA\n');
  });

  it('keeps fifo order for equal priority and cancels older queued profiles', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const order = path.join(ctx.dataDir, 'fifo.txt');
    const first = await submit(ctx, alice.token, {
      command: `echo A >> ${shellQuote(order)}; sleep 0.3; echo A >> ${shellQuote(order)}`,
      profile: 'alpha',
    });
    const second = await submit(ctx, alice.token, {
      command: `echo B >> ${shellQuote(order)}`,
      profile: 'beta',
    });
    const unitWorkspace = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'unitproj' });
    const older = await submit(ctx, alice.token, {
      command: `echo NO >> ${shellQuote(order)}`,
      profile: 'unit',
      workspace: { id: unitWorkspace.json.id as string, stagingRel: unitWorkspace.json.stagingRel as string },
    });
    const newer = await submit(ctx, alice.token, {
      command: `echo YES >> ${shellQuote(order)}`,
      profile: 'unit',
      workspace: { id: unitWorkspace.json.id as string, stagingRel: unitWorkspace.json.stagingRel as string },
    });
    expect(newer.json.superseded).toContain(older.json.job.id);
    const supersededNow = await call(ctx, alice.token, 'GET', `/v1/jobs/${older.json.job.id}`);
    expect(supersededNow.json.job.state).toBe('cancelled');
    expect(supersededNow.json.job.error).toBe('superseded');
    await ctx.daemon?.startProcessing();
    await waitJob(ctx, alice.token, first.json.job.id);
    await waitJob(ctx, alice.token, second.json.job.id);
    await waitJob(ctx, alice.token, newer.json.job.id);
    expect(await readFile(order, 'utf8')).toBe('A\nA\nB\nYES\n');
    const superseded = await call(ctx, alice.token, 'GET', `/v1/jobs/${older.json.job.id}`);
    expect(superseded.json.job.state).toBe('cancelled');
  });

  it('runs the submitted snapshot after the staging tree changes', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const staging = path.join(ctx.dataDir, ws.json.stagingRel);
    await mkdir(staging, { recursive: true });
    await writeFile(path.join(staging, 'hello.txt'), 'v1\n');
    const snapshotId = createId('snap');
    const snap = await createSnapshot({
      dataDir: ctx.dataDir,
      stagingRel: ws.json.stagingRel,
      snapshotId,
      ignore: ['node_modules', '.git', '.env'],
      retentionMs: 60_000,
    });
    await writeFile(path.join(staging, 'hello.txt'), 'v2\n');
    const registered = await call(ctx, alice.token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
      id: snapshotId,
      digest: snap.digest,
    });
    expect(registered.status).toBe(201);
    const events = collectSse(ctx, alice.token, '');
    const created = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: ws.json.id,
      snapshotId,
      command: 'cat hello.txt',
      profile: 'cat',
      artifactGlobs: ['hello.txt'],
    });
    const stream = collectSse(ctx, alice.token, created.json.job.id);
    await ctx.daemon?.startProcessing();
    const job = await waitJob(ctx, alice.token, created.json.job.id);
    expect(job.state).toBe('succeeded');
    const sse = await stream;
    expect(sse.logs.join('\n')).toContain('v1');
    expect(sse.logs.join('\n')).not.toContain('v2');
    const artifacts = await call(ctx, alice.token, 'GET', `/v1/jobs/${job.id}/artifacts`);
    expect(artifacts.json.files.map((file: { path: string }) => file.path)).toContain('hello.txt');
    const download = await fetch(
      `${ctx.base}/v1/jobs/${job.id}/artifacts/content?path=${encodeURIComponent('hello.txt')}`,
      { headers: { authorization: `Bearer ${alice.token}` } },
    );
    expect(await download.text()).toBe('v1\n');
    expect(events).toBeDefined();
  });

  it('has every log line, in the store and in the stream, when the job ends', async () => {
    // A Redis on the network is slow; the job's last lines must still be in before it ends.
    const appendLog = JobStore.prototype.appendLog;
    const slow = vi.spyOn(JobStore.prototype, 'appendLog').mockImplementation(async function (this: JobStore, ...args) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return appendLog.apply(this, args);
    });
    open.push({ close: async () => slow.mockRestore() });
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'fast' });
    const staging = path.join(ctx.dataDir, ws.json.stagingRel);
    await mkdir(staging, { recursive: true });
    const snapshotId = createId('snap');
    const snap = await createSnapshot({
      dataDir: ctx.dataDir,
      stagingRel: ws.json.stagingRel,
      snapshotId,
      ignore: [],
      retentionMs: 60_000,
    });
    await call(ctx, alice.token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
      id: snapshotId,
      digest: snap.digest,
    });
    const created = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: ws.json.id,
      snapshotId,
      command: 'seq 1 300',
      profile: 'fast',
    });
    const stream = collectSse(ctx, alice.token, created.json.job.id);
    await ctx.daemon?.startProcessing();
    const job = await waitJob(ctx, alice.token, created.json.job.id);
    expect(job.state).toBe('succeeded');
    const stored = await call(ctx, alice.token, 'GET', `/v1/jobs/${job.id}/logs`);
    expect(stored.json.lines.map((l: { line: string }) => l.line).filter((l: string) => /^\d+$/.test(l))).toHaveLength(
      300,
    );
    const sse = await stream;
    expect(sse.done).not.toBe('');
    expect(sse.logs.filter((l) => /^\d+$/.test(l))).toEqual(Array.from({ length: 300 }, (_, i) => String(i + 1)));
  });

  it('runs a job with links in its work dir, next to the linked tree, and keeps the work dir and links', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'interface' });
    const api = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'api' });
    await mkdir(path.join(ctx.dataDir, ws.json.stagingRel), { recursive: true });
    await writeFile(path.join(ctx.dataDir, ws.json.stagingRel, 'app.txt'), 'app\n');
    await mkdir(path.join(ctx.dataDir, api.json.stagingRel, 'client'), { recursive: true });
    await writeFile(path.join(ctx.dataDir, api.json.stagingRel, 'client', 'Package.swift'), 'linked\n');
    const snapshotId = createId('snap');
    const snap = await createSnapshot({
      dataDir: ctx.dataDir,
      stagingRel: ws.json.stagingRel,
      snapshotId,
      ignore: [],
      retentionMs: 60_000,
      workDir: 'interface',
      links: [{ name: 'api', stagingRel: api.json.stagingRel, ignore: [] }],
    });
    const bad = await call(ctx, alice.token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
      id: snapshotId,
      digest: snap.digest,
      workDir: '../x',
    });
    expect(bad.status).toBe(400);
    const registered = await call(ctx, alice.token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
      id: snapshotId,
      digest: snap.digest,
      workDir: snap.workDir,
    });
    expect(registered.status).toBe(201);
    const source = {
      path: '/code/interface_TGN-821',
      branch: 'TGN-821',
      links: [{ name: 'api', path: '/code/api_TGN-821', branch: 'TGN-821', commit: '91ab2c0', dirty: true }],
    };
    const badSource = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: ws.json.id,
      snapshotId,
      command: 'true',
      source: { path: '/code/x', links: [{ name: '../api', path: '/code/api' }] },
    });
    expect(badSource.status).toBe(400);
    const created = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: ws.json.id,
      snapshotId,
      command: 'cat app.txt ../api/client/Package.swift',
      artifactGlobs: ['app.txt'],
      source,
    });
    expect(created.status).toBe(201);
    expect(created.json.job).toMatchObject({ snapshotWorkDir: 'interface', source });
    await ctx.daemon?.startProcessing();
    const job = await waitJob(ctx, alice.token, created.json.job.id);
    expect(job.state).toBe('succeeded');
    const logs = await call(ctx, alice.token, 'GET', `/v1/jobs/${job.id}/logs`);
    const lines = (logs.json.lines as { line: string }[]).map((entry) => entry.line);
    expect(lines[0]).toBe('source: /code/interface_TGN-821 TGN-821 +api:TGN-821@91ab2c0(dirty)');
    expect(lines).toEqual(expect.arrayContaining(['app', 'linked']));
    const artifacts = await call(ctx, alice.token, 'GET', `/v1/jobs/${job.id}/artifacts`);
    expect(artifacts.json.files.map((file: { path: string }) => file.path)).toEqual(['app.txt']);

    // The digest covers the linked tree too: a change there after the register fails the next job.
    await writeFile(path.join(ctx.dataDir, snap.relPath, 'api', 'client', 'Package.swift'), 'changed\n');
    const again = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: ws.json.id,
      snapshotId,
      command: 'true',
    });
    expect(again.status).toBe(201);
    const failed = await waitJob(ctx, alice.token, again.json.job.id);
    expect(failed).toMatchObject({ state: 'failed', error: 'snapshot digest mismatch' });
  });

  it('fails a job whose snapshot changed after submission and does not run it', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const marker = path.join(ctx.dataDir, 'should-not-run.txt');
    const created = await submit(ctx, alice.token, {
      command: `echo RAN > ${shellQuote(marker)}`,
      profile: 'guard',
      mutateSnapshot: true,
    });
    await ctx.daemon?.startProcessing();
    const job = await waitJob(ctx, alice.token, created.json.job.id);
    expect(job.state).toBe('failed');
    expect(job.error).toContain('snapshot digest mismatch');
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  });

  it('cancels a running job by killing its process tree and then accepts another job', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const marker = path.join(ctx.dataDir, 'cancel.txt');
    const created = await submit(ctx, alice.token, {
      command: `echo ran > ${shellQuote(marker)}; sleep 30`,
      profile: 'slow',
    });
    await ctx.daemon?.startProcessing();
    await waitFor(async () => {
      const job = await call(ctx, alice.token, 'GET', `/v1/jobs/${created.json.job.id}`);
      return job.json.job?.state === 'running' && Boolean(await readFile(marker, 'utf8').catch(() => ''));
    });
    const running = await call(ctx, alice.token, 'GET', `/v1/jobs/${created.json.job.id}`);
    const pgid = running.json.job.pgid as number;
    expect(pgid).toBeGreaterThan(1);
    const cancelled = await call(ctx, alice.token, 'POST', `/v1/jobs/${created.json.job.id}/cancel`);
    expect(cancelled.status).toBe(201);
    const finished = await waitJob(ctx, alice.token, created.json.job.id);
    expect(finished.state).toBe('cancelled');
    await waitFor(() => !alive(pgid));
    const next = await submit(ctx, alice.token, { command: 'true', profile: 'after' });
    const nextJob = await waitJob(ctx, alice.token, next.json.job.id);
    expect(nextJob.state).toBe('succeeded');
  });

  it('times out a lost worker lease and does not run the command again', async () => {
    const ctx = await boot({ leaseMs: 700, sweeperMs: 100 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const marker = path.join(ctx.dataDir, 'loss.txt');
    const created = await submit(ctx, alice.token, {
      command: `echo RAN >> ${shellQuote(marker)}; sleep 30`,
      profile: 'loss',
    });
    await ctx.daemon?.startProcessing();
    await waitFor(async () => (await readFile(marker, 'utf8').catch(() => '')).includes('RAN'));
    ctx.daemon?.simulateCrash();
    const timedOut = await waitJob(ctx, alice.token, created.json.job.id);
    expect(timedOut.state).toBe('timed_out');
    expect(timedOut.error).toBe('lease_expired');
    const pgid = timedOut.pgid as number;
    await ctx.daemon?.reapOrphans();
    if (pgid) await waitFor(() => !alive(pgid));
    await ctx.daemon?.handleJob(created.json.job.id);
    expect(await readFile(marker, 'utf8')).toBe('RAN\n');
    const after = await call(ctx, alice.token, 'GET', `/v1/jobs/${created.json.job.id}`);
    expect(after.json.job.state).toBe('timed_out');
  });

  it('cleans expired data without touching cache', async () => {
    const ctx = await boot();
    open.push(ctx);
    await mkdir(path.join(ctx.dataDir, 'cache'), { recursive: true });
    await writeFile(path.join(ctx.dataDir, 'cache', 'warm.txt'), 'keep');
    await mkdir(path.join(ctx.dataDir, 'artifacts', 'job_aaaaaaaaaaaaaaaaaaaaaaaa'), { recursive: true });
    await writeFile(path.join(ctx.dataDir, 'artifacts', 'job_aaaaaaaaaaaaaaaaaaaaaaaa', 'x.txt'), 'gone');
    await writeRetention(ctx.dataDir, 'artifacts', 'job_aaaaaaaaaaaaaaaaaaaaaaaa', Date.now() - 5);
    const cleanup = ctx.app.get(CleanupService);
    await cleanup.runOnce();
    expect(await readFile(path.join(ctx.dataDir, 'cache', 'warm.txt'), 'utf8')).toBe('keep');
    await expect(
      readFile(path.join(ctx.dataDir, 'artifacts', 'job_aaaaaaaaaaaaaaaaaaaaaaaa', 'x.txt'), 'utf8'),
    ).rejects.toThrow();
  });

  it('routes a job only to a worker whose labels satisfy the profile', async () => {
    const ctx = await boot({ workerId: 'linux-1', labels: ['linux', 'x64', 'node'] });
    open.push(ctx);
    const mac = await extraDaemon(ctx, {
      workerId: 'mac-1',
      labels: ['macos', 'arm64', 'xcode', 'xcode-16.2', 'ios-simulator'],
    });
    const alice = await user(ctx, 'alice');
    const ios = await submit(ctx, alice.token, {
      command: 'true',
      profile: 'ios',
      requires: ['macos', 'xcode'],
    });
    const unit = await submit(ctx, alice.token, {
      command: 'true',
      profile: 'unit',
      requires: ['linux'],
    });
    expect(ios.status).toBe(201);
    expect(unit.status).toBe(201);
    await ctx.daemon?.startProcessing();
    await mac.startProcessing();
    const iosJob = await waitJob(ctx, alice.token, ios.json.job.id as string);
    const unitJob = await waitJob(ctx, alice.token, unit.json.job.id as string);
    expect(iosJob.state).toBe('succeeded');
    expect(iosJob.workerId).toBe('mac-1');
    expect(unitJob.state).toBe('succeeded');
    expect(unitJob.workerId).toBe('linux-1');
  });

  it('installs mise tools and runs the command under mise exec when the snapshot has mise.toml', async () => {
    const ctx = await boot({ labels: ['linux', 'node', 'mise'], env: await fakeMiseEnv(0) });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const job = await submit(ctx, alice.token, {
      command: [
        'test -f installed.marker',
        'test "$FAKE_MISE_EXEC" = 1',
        'test "$MISE_YES" = 1',
        `test "$MISE_TRUSTED_CONFIG_PATHS" = ${shellQuote(ctx.dataDir)}`,
      ].join(' && '),
      requires: ['mise'],
      files: { 'mise.toml': '[tools]\njava = "temurin-25"\n' },
    });
    expect(job.status).toBe(201);
    await ctx.daemon?.startProcessing();
    const done = await waitJob(ctx, alice.token, job.json.job.id as string);
    expect(done.state).toBe('succeeded');
  });

  it('keeps the job source and logs it as the first line, before mise install', async () => {
    const ctx = await boot({ labels: ['linux', 'node', 'mise'], env: await fakeMiseEnv(0) });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const source = { path: '/Users/ana/code/app', branch: 'TGN-811', commit: '3edf65d', dirty: true };
    const job = await submit(ctx, alice.token, {
      command: 'echo ran',
      requires: ['mise'],
      files: { 'mise.toml': '[tools]\n' },
      source,
    });
    expect(job.status).toBe(201);
    const id = job.json.job.id as string;
    expect((await call(ctx, alice.token, 'GET', `/v1/jobs/${id}`)).json.job.source).toEqual(source);
    await ctx.daemon?.startProcessing();
    expect((await waitJob(ctx, alice.token, id)).state).toBe('succeeded');
    const logs = await call(ctx, alice.token, 'GET', `/v1/jobs/${id}/logs`);
    const lines = (logs.json.lines as { stream: string; line: string }[]).map(
      (entry) => `${entry.stream}: ${entry.line}`,
    );
    expect(lines.slice(0, 2)).toEqual([
      'stderr: source: /Users/ana/code/app TGN-811@3edf65d (dirty)',
      'stderr: mise install',
    ]);
  });

  it('fails the job without running the command when mise install fails', async () => {
    const ctx = await boot({ labels: ['linux', 'node', 'mise'], env: await fakeMiseEnv(3) });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const marker = path.join(ctx.dataDir, 'ran.txt');
    const job = await submit(ctx, alice.token, {
      command: `echo RAN > ${shellQuote(marker)}`,
      files: { '.tool-versions': 'java temurin-25\n' },
    });
    await ctx.daemon?.startProcessing();
    const done = await waitJob(ctx, alice.token, job.json.job.id as string);
    expect(done.state).toBe('failed');
    expect(done.error).toBe('mise install failed with exit 3');
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  });

  it('runs with worker tools when the snapshot has mise.toml but the worker has no mise', async () => {
    const ctx = await boot({ labels: ['linux', 'node'], env: await fakeMiseEnv(0) });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const job = await submit(ctx, alice.token, {
      command: 'test ! -f installed.marker && test -z "$FAKE_MISE_EXEC"',
      files: { 'mise.toml': '[tools]\n' },
    });
    await ctx.daemon?.startProcessing();
    const done = await waitJob(ctx, alice.token, job.json.job.id as string);
    expect(done.state).toBe('succeeded');
  });

  it('rejects a job when no registered worker can ever satisfy its labels', async () => {
    const ctx = await boot({ workerId: 'linux-1', labels: ['linux', 'x64', 'node'] });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const submitted = await submit(ctx, alice.token, {
      command: 'true',
      profile: 'ios',
      requires: ['macos', 'xcode'],
    });
    expect(submitted.status).toBe(503);
    expect(submitted.json.error.code).toBe('NO_WORKER');
    const message = String(submitted.json.error.message);
    expect(message).toContain('no registered worker can satisfy required labels: macos, xcode');
    expect(message).toContain('linux-1');
  });

  it('prefers the worker that already ran the workspace when both are free', async () => {
    const ctx = await boot({ workerId: 'warm', labels: ['linux', 'node', 'warm-cache'] });
    open.push(ctx);
    const cold = await extraDaemon(ctx, { workerId: 'cold', labels: ['linux', 'node'] });
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'affinity' });
    const workspace = { id: ws.json.id as string, stagingRel: ws.json.stagingRel as string };
    await ctx.daemon?.startProcessing();
    await cold.startProcessing();
    const first = await submit(ctx, alice.token, {
      command: 'true',
      profile: 'unit',
      requires: ['warm-cache'],
      workspace,
    });
    const firstJob = await waitJob(ctx, alice.token, first.json.job.id as string);
    const second = await submit(ctx, alice.token, {
      command: 'true',
      profile: 'again',
      requires: ['linux'],
      workspace,
    });
    const secondJob = await waitJob(ctx, alice.token, second.json.job.id as string);
    expect(firstJob.workerId).toBe('warm');
    expect(secondJob.state).toBe('succeeded');
    expect(secondJob.workerId).toBe('warm');
  });

  it('does not rerun a job after its worker is lost while another worker is healthy', async () => {
    const ctx = await boot({
      leaseMs: 700,
      sweeperMs: 100,
      workerId: 'worker-a',
      labels: ['linux', 'pool-a'],
    });
    open.push(ctx);
    const other = await extraDaemon(ctx, {
      workerId: 'worker-b',
      labels: ['linux', 'pool-b'],
      leaseMs: 700,
    });
    const alice = await user(ctx, 'alice');
    const marker = path.join(ctx.dataDir, 'loss-multi.txt');
    const created = await submit(ctx, alice.token, {
      command: `echo RAN >> ${shellQuote(marker)}; sleep 30`,
      profile: 'loss',
      requires: ['pool-a'],
    });
    await ctx.daemon?.startProcessing();
    await other.startProcessing();
    await waitFor(async () => (await readFile(marker, 'utf8').catch(() => '')).includes('RAN'));
    ctx.daemon?.simulateCrash();
    const timedOut = await waitJob(ctx, alice.token, created.json.job.id as string);
    expect(timedOut.state).toBe('timed_out');
    expect(timedOut.error).toBe('lease_expired');
    expect(timedOut.workerId).toBe('worker-a');
    const pgid = timedOut.pgid as number;
    await ctx.daemon?.reapOrphans();
    if (pgid) await waitFor(() => !alive(pgid));
    const next = await submit(ctx, alice.token, { command: 'true', profile: 'after', requires: ['pool-b'] });
    const nextJob = await waitJob(ctx, alice.token, next.json.job.id as string);
    expect(nextJob.state).toBe('succeeded');
    expect(nextJob.workerId).toBe('worker-b');
    expect(await readFile(marker, 'utf8')).toBe('RAN\n');
  });
});

describe('auth and ownership', () => {
  const open: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    while (open.length) await open.pop()?.close();
  });
  const fakeDigest = 'a'.repeat(64);

  it('gives another user 404 on every route of a job', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const bob = await user(ctx, 'bob');
    const id = (await submit(ctx, alice.token, { command: 'true' })).json.job.id as string;
    const uploaded = await fetch(`${ctx.base}/v1/jobs/${id}/artifacts`, {
      method: 'POST',
      headers: { authorization: 'Bearer worker-token-secret-123', 'x-artifact-path': 'a.txt' },
      body: 'secret',
    });
    expect(uploaded.status).toBe(201);
    const routes = [
      ['GET', `/v1/jobs/${id}`],
      ['GET', `/v1/jobs/${id}/logs`],
      ['GET', `/v1/jobs/${id}/events`],
      ['POST', `/v1/jobs/${id}/cancel`],
      ['GET', `/v1/jobs/${id}/artifacts`],
      ['GET', `/v1/jobs/${id}/artifacts/content?path=a.txt`],
    ];
    for (const [method, route] of routes) {
      // Read only the status: an open event stream never ends.
      const response = await fetch(`${ctx.base}${route}`, {
        method,
        headers: { authorization: `Bearer ${bob.token}` },
      });
      await response.body?.cancel();
      expect(response.status, `${method} ${route}`).toBe(404);
    }
    const job = await call(ctx, alice.token, 'GET', `/v1/jobs/${id}`);
    expect(job.json.job.state).toBe('queued');
    const download = await fetch(`${ctx.base}/v1/jobs/${id}/artifacts/content?path=a.txt`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(await download.text()).toBe('secret');
  });

  it('gives another user 404 on a job with a snapshot that is not theirs', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const bob = await user(ctx, 'bob');
    const aliceWs = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const snapshotId = createId('snap');
    await call(ctx, alice.token, 'POST', `/v1/workspaces/${aliceWs.json.id}/snapshots`, {
      id: snapshotId,
      digest: fakeDigest,
    });
    const bobWs = await call(ctx, bob.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const stolen = await call(ctx, bob.token, 'POST', '/v1/jobs', {
      workspaceId: bobWs.json.id,
      snapshotId,
      command: 'true',
    });
    expect(stolen.status).toBe(404);
    // Alice gets past the snapshot check and stops at "no worker".
    const own = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: aliceWs.json.id,
      snapshotId,
      command: 'true',
    });
    expect(own.status).toBe(503);
  });

  it('keeps the worker token off user routes and user tokens off admin routes', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    expect((await call(ctx, 'worker-token-secret-123', 'GET', '/v1/workspaces')).status).toBe(403);
    expect((await call(ctx, alice.token, 'POST', '/v1/users', { name: 'mallory' })).status).toBe(403);
    expect((await call(ctx, alice.token, 'POST', '/v1/admin/cleanup')).status).toBe(403);
    expect((await call(ctx, alice.token, 'GET', '/v1/admin/audit')).status).toBe(403);
  });

  it('rejects a token without the Bearer prefix and a token whose user is gone', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const raw = await fetch(`${ctx.base}/v1/users/me`, { headers: { authorization: alice.token } });
    expect(raw.status).toBe(401);
    expect((await call(ctx, alice.token, 'GET', '/v1/users/me')).status).toBe(200);
    // No route removes a user, so remove the record in the store.
    const store = ctx.app.get<JobStore>(JOB_STORE);
    await store.redis.del(store.k(`user:${alice.id}`));
    expect((await call(ctx, alice.token, 'GET', '/v1/users/me')).status).toBe(401);
  });

  it('gives 404 to a worker upload for a job that does not exist', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const response = await fetch(`${ctx.base}/v1/jobs/job_${'a'.repeat(24)}/artifacts`, {
      method: 'POST',
      headers: { authorization: 'Bearer worker-token-secret-123', 'x-artifact-path': 'a.txt' },
      body: 'x',
    });
    expect(response.status).toBe(404);
  });

  it('gives 409 to a snapshot id registered again with another digest', async () => {
    const ctx = await boot({ withDaemon: false });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const route = `/v1/workspaces/${ws.json.id}/snapshots`;
    const id = createId('snap');
    expect((await call(ctx, alice.token, 'POST', route, { id, digest: fakeDigest })).status).toBe(201);
    expect((await call(ctx, alice.token, 'POST', route, { id, digest: fakeDigest })).status).toBe(201);
    expect((await call(ctx, alice.token, 'POST', route, { id, digest: 'b'.repeat(64) })).status).toBe(409);
  });

  it('returns the same job for a reused idempotency key and 409 for another body', async () => {
    const ctx = await boot();
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const ws = await call(ctx, alice.token, 'POST', '/v1/workspaces', { project: 'demo' });
    const snapshotId = createId('snap');
    await call(ctx, alice.token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
      id: snapshotId,
      digest: fakeDigest,
    });
    const body = { workspaceId: ws.json.id, snapshotId, command: 'true', idempotencyKey: 'key-12345678' };
    const first = await call(ctx, alice.token, 'POST', '/v1/jobs', body);
    const second = await call(ctx, alice.token, 'POST', '/v1/jobs', body);
    expect(first.status).toBe(201);
    expect(second.json.job.id).toBe(first.json.job.id);
    const changed = await call(ctx, alice.token, 'POST', '/v1/jobs', { ...body, command: 'false' });
    expect(changed.status).toBe(409);
  });
});

describe('sessions: routes', () => {
  const open: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    while (open.length) {
      const ctx = open.pop();
      if (ctx) await ctx.close();
    }
  });

  // The daemon heartbeats but does not process: these tests check the API, not the session runner.
  const sessionLabels = ['linux', 'node', 'sessions'];

  it('gives another user 404 SESSION_GONE not_found on every route of a session', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const bob = await user(ctx, 'bob');
    const started = await startSession(ctx, alice.token);
    expect(started.status).toBe(201);
    const id = started.json.session.id as string;
    for (const [method, route, body] of [
      ['GET', `/v1/sessions/${id}`, undefined],
      ['POST', `/v1/sessions/${id}/exec`, { command: 'true' }],
      ['POST', `/v1/sessions/${id}/stop`, undefined],
      ['GET', '/v1/sessions/sess_000000000000000000000000', undefined],
    ] as const) {
      const response = await call(ctx, bob.token, method, route, body);
      expect(response.status).toBe(404);
      expect(response.json.error).toMatchObject({ code: 'SESSION_GONE', reason: 'not_found' });
    }
    const foreign = await call(ctx, bob.token, 'POST', '/v1/sessions', {
      ...(started.body as Json),
    });
    expect(foreign.status).toBe(404);
  });

  it('holds the slot: no second session, no job, and the workers route shows it', async () => {
    const ctx = await boot({ labels: sessionLabels, capacity: 1 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    expect(started.status).toBe(201);
    expect(started.json.session).toMatchObject({ state: 'starting', workerId: `worker-${ctx.prefix}` });
    expect(started.json.setupJobId).toEqual(expect.stringMatching(/^job_/));
    const id = started.json.session.id as string;
    for (let i = 0; i < 3; i++) {
      expect((await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: 'true' })).status).toBe(201);
    }
    const workers = await call(ctx, alice.token, 'GET', '/v1/workers');
    expect(workers.json.workers).toMatchObject([{ active: 1, waiting: 0, freeSlots: 0 }]);

    const second = await startSession(ctx, alice.token);
    expect(second.status).toBe(503);
    expect(second.json.error).toMatchObject({
      code: 'NO_WORKER',
      reason: 'no_slot',
      message: `worker worker-${ctx.prefix} has no free slot`,
    });
    const store = ctx.app.get<JobStore>(JOB_STORE);
    const queued = await submit(ctx, alice.token, { command: 'true', targetWorkerId: `worker-${ctx.prefix}` });
    expect(queued.status).toBe(201);
    expect(await claimNextJob(store, `worker-${ctx.prefix}`, Date.now, 15_000, 15_000)).toBeNull();
  });

  it('refuses a worker that is older than the API', async () => {
    const ctx = await boot({ labels: ['linux', 'node'] });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    expect(started.status).toBe(503);
    expect(started.json.error.message).toBe(
      `worker worker-${ctx.prefix} is older than the API: run testbox admin upgrade`,
    );
  });

  it('answers 410 expired after the lease of the worker ends, and ends the queued execs', async () => {
    const ctx = await boot({ labels: sessionLabels, leaseMs: 300, sweeperMs: 100 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    const id = started.json.session.id as string;
    const exec = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: 'true' });
    await waitFor(
      async () => (await call(ctx, alice.token, 'GET', `/v1/sessions/${id}`)).json.session.state === 'expired',
    );
    expect((await call(ctx, alice.token, 'GET', `/v1/sessions/${id}`)).json.session).toMatchObject({
      reason: 'expired',
      error: 'worker lost',
    });
    const late = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: 'true' });
    expect(late.status).toBe(410);
    expect(late.json.error).toMatchObject({ code: 'SESSION_GONE', reason: 'expired' });
    expect(await waitJob(ctx, alice.token, exec.json.job.id as string)).toMatchObject({
      state: 'cancelled',
      error: 'session_expired',
    });
  });

  it('answers 410 stopped after a stop, and a second stop is not an error', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    const id = started.json.session.id as string;
    const stopped = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/stop`);
    expect(stopped.status).toBe(201);
    expect(stopped.json.session).toMatchObject({ stopRequested: true });
    const late = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: 'true' });
    expect(late.status).toBe(410);
    expect(late.json.error).toMatchObject({ code: 'SESSION_GONE', reason: 'stopped' });
    expect((await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/stop`)).status).toBe(201);
  });

  it('refuses a snapshot of another workspace, a background exec with pull, and a name in use', async () => {
    const ctx = await boot({ labels: sessionLabels, capacity: 2 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    const id = started.json.session.id as string;
    const other = await registerSnapshot(ctx, alice.token);
    const wrong = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: 'true',
      snapshotId: other.snapshotId,
    });
    expect(wrong.status).toBe(409);
    const pull = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: 'true',
      background: 'api',
      pull: ['out/*'],
    });
    expect(pull.status).toBe(400);
    const first = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: 'serve',
      background: 'api',
    });
    expect(first.status).toBe(201);
    expect(first.json.job).toMatchObject({ sessionBackground: 'api', sessionId: id, profile: null });
    const again = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: 'serve',
      background: 'api',
    });
    expect(again.status).toBe(409);
    const view = await call(ctx, alice.token, 'GET', `/v1/sessions/${id}`);
    expect(view.json.background).toEqual([{ name: 'api', jobId: first.json.job.id, state: 'queued' }]);
  });

  it('does not supersede a queued job of the profile of the session', async () => {
    const ctx = await boot({ labels: sessionLabels, capacity: 2 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const snap = await registerSnapshot(ctx, alice.token);
    const verify = await call(ctx, alice.token, 'POST', '/v1/jobs', {
      workspaceId: snap.workspaceId,
      snapshotId: snap.snapshotId,
      command: 'true',
      profile: 'drive',
    });
    expect(verify.status).toBe(201);
    const started = await startSession(ctx, alice.token, { snapshot: snap });
    expect(started.status).toBe(201);
    expect((await call(ctx, alice.token, 'GET', `/v1/jobs/${verify.json.job.id}`)).json.job.state).toBe('queued');
  });

  it('streams the log of an exec like a job, and its pulled file downloads from the API', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token, { setup: 'echo setting up' });
    const id = started.json.session.id as string;
    await ctx.daemon?.startProcessing();
    expect((await waitJob(ctx, alice.token, started.json.setupJobId as string)).state).toBe('succeeded');
    const exec = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: 'mkdir -p out && echo hi > out/a.txt && echo line1 && echo line2 >&2',
      pull: ['out/*'],
    });
    expect(exec.status).toBe(201);
    const jobId = exec.json.job.id as string;
    const sse = await collectSse(ctx, alice.token, jobId);
    expect(sse.logs).toEqual(expect.arrayContaining(['line1', 'line2']));
    expect(JSON.parse(sse.done)).toMatchObject({ state: 'succeeded', exitCode: 0 });
    const logs = await call(ctx, alice.token, 'GET', `/v1/jobs/${jobId}/logs`);
    expect((logs.json.lines as Json[]).map((line) => line.line)).toEqual(expect.arrayContaining(['line1', 'line2']));
    const job = await waitJob(ctx, alice.token, jobId);
    expect(job.skipped).toEqual([]);
    const file = await fetch(`${ctx.base}/v1/jobs/${jobId}/artifacts/content?path=out/a.txt`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(await file.text()).toBe('hi\n');
    // A session job has no profile: it is not in the typical duration of the profile of the session.
    expect(
      (await call(ctx, alice.token, 'GET', `/v1/workers?project=x&profile=drive`)).json.typicalDurationMs,
    ).toBeNull();
  });

  it('keeps the order of execs that the API takes in the same millisecond', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const id = (await startSession(ctx, alice.token)).json.session.id as string;
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        ids.push(
          (await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: `echo ${i}` })).json.job
            .id as string,
        );
      }
      const store = ctx.app.get<JobStore>(JOB_STORE);
      const execs = (await nextSessionJobs(store, id)).filter((job) => job.command.startsWith('echo'));
      expect(execs.map((job) => job.id)).toEqual(ids);
    } finally {
      spy.mockRestore();
    }
  });

  it('answers 410 expired for an exec after the max life of the session', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const id = (await startSession(ctx, alice.token)).json.session.id as string;
    const store = ctx.app.get<JobStore>(JOB_STORE);
    await store.redis.hset(store.k(`session:${id}`), 'expiresAt', String(Date.now() - 1));
    const late = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, { command: 'true' });
    expect(late.status).toBe(410);
    expect(late.json.error).toMatchObject({ code: 'SESSION_GONE', reason: 'expired' });
  });

  it('keeps a final session that its worker did not clean yet, while that worker is registered', async () => {
    const ctx = await boot({ labels: sessionLabels, capacity: 2 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const id = (await startSession(ctx, alice.token)).json.session.id as string;
    const store = ctx.app.get<JobStore>(JOB_STORE);
    await transitionSession(store, id, ['starting'], 'expired', { reason: 'expired', error: 'worker lost' });
    const cleanup = ctx.app.get(CleanupService);
    const later = Date.now() + 365 * 24 * 60 * 60 * 1000;
    await cleanup.runOnce(later);
    expect(await getSession(store, id)).not.toBeNull();
    await store.redis.srem(store.k('workers'), `worker-${ctx.prefix}`);
    await store.redis.del(store.k(`worker:worker-${ctx.prefix}`));
    await cleanup.runOnce(later);
    expect(await getSession(store, id)).toBeNull();
  });

  it('cleans a final session after its retention and keeps a live one', async () => {
    const ctx = await boot({ labels: sessionLabels, capacity: 2 });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const live = (await startSession(ctx, alice.token)).json.session.id as string;
    const done = (await startSession(ctx, alice.token)).json.session.id as string;
    const store = ctx.app.get<JobStore>(JOB_STORE);
    await transitionSession(store, done, ['starting'], 'failed', { reason: 'stopped', error: 'setup failed' });
    // The worker ran the teardown and removed the folder.
    await store.redis.hset(store.k(`session:${done}`), 'cleanedAt', String(Date.now()));
    const cleanup = ctx.app.get(CleanupService);
    await cleanup.runOnce(Date.now() + 365 * 24 * 60 * 60 * 1000);
    expect(await getSession(store, done)).toBeNull();
    expect(await getSession(store, live)).not.toBeNull();
  });
});

describe('sessions: use cases', () => {
  const open: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    while (open.length) {
      const ctx = open.pop();
      if (ctx) await ctx.close();
    }
  });
  const sessionLabels = ['linux', 'node', 'sessions'];

  async function execAndWait(ctx: Ctx, token: string, id: string, body: Json) {
    const exec = await call(ctx, token, 'POST', `/v1/sessions/${id}/exec`, body);
    if (exec.status !== 201) throw new Error(JSON.stringify(exec.json));
    const job = await waitJob(ctx, token, exec.json.job.id as string);
    const logs = await call(ctx, token, 'GET', `/v1/jobs/${job.id}/logs`);
    return { job, lines: (logs.json.lines as Json[]).map((line) => line.line as string) };
  }

  it('a debug loop: each exec with --sync sees the new files and the build output of earlier execs', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const snap = await registerSnapshot(ctx, alice.token, { 'main.txt': 'v1\n' });
    const started = await startSession(ctx, alice.token, { snapshot: snap });
    const id = started.json.session.id as string;
    await ctx.daemon?.startProcessing();
    const build = await execAndWait(ctx, alice.token, id, { command: 'mkdir -p build && echo kept > build/out' });
    expect(build.job.state).toBe('succeeded');
    for (const version of ['v2', 'v3', 'v4']) {
      await writeFile(path.join(ctx.dataDir, snap.stagingRel, 'main.txt'), `${version}\n`);
      const snapshotId = await snapshotOf(ctx, alice.token, snap.workspaceId, snap.stagingRel);
      const run = await execAndWait(ctx, alice.token, id, { command: 'cat main.txt build/out', snapshotId });
      expect(run.job).toMatchObject({ state: 'succeeded', sessionSync: true });
      expect(run.lines).toEqual(expect.arrayContaining([version, 'kept']));
    }
    expect((await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/stop`)).status).toBe(201);
  });

  it('a service: a background server writes its port to the session env, and a later exec reaches it', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const started = await startSession(ctx, alice.token);
    const id = started.json.session.id as string;
    await ctx.daemon?.startProcessing();
    const server = [
      "const s = require('http').createServer((q, r) => r.end('pong'));",
      "s.listen(0, '127.0.0.1', () => require('fs').appendFileSync(process.env.TESTBOX_SESSION_ENV, 'PORT=' + s.address().port + '\\n'));",
    ].join(' ');
    const bg = await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/exec`, {
      command: `node -e ${shellQuote(server)}`,
      background: 'api',
    });
    expect(bg.status).toBe(201);
    const client =
      "fetch('http://127.0.0.1:' + process.env.PORT).then((r) => r.text()).then((t) => console.log(t + ' ' + process.env.PORT))";
    let port = 0;
    await waitFor(async () => {
      const run = await execAndWait(ctx, alice.token, id, {
        command: `test -n "$PORT" && node -e ${shellQuote(client)}`,
      });
      const line = run.lines.find((entry) => entry.startsWith('pong '));
      if (line) port = Number(line.split(' ')[1]);
      return port > 0;
    });
    expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe('pong');
    expect((await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/stop`)).status).toBe(201);
    expect(await waitJob(ctx, alice.token, bg.json.job.id as string)).toMatchObject({
      state: 'cancelled',
      error: 'session_stopped',
    });
    await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
  });

  it('a resource: setup makes it, execs use it through the session env, and teardown removes it', async () => {
    const ctx = await boot({ labels: sessionLabels });
    open.push(ctx);
    const alice = await user(ctx, 'alice');
    const resource = path.join(ctx.dataDir, `resource-${Math.random().toString(16).slice(2)}`);
    const started = await startSession(ctx, alice.token, {
      setup: `mkdir -p ${shellQuote(resource)} && echo "RES=${resource}" >> "$TESTBOX_SESSION_ENV"`,
      teardown: 'rm -rf "$RES"',
    });
    const id = started.json.session.id as string;
    await ctx.daemon?.startProcessing();
    for (let i = 0; i < 2; i++) {
      const use = await execAndWait(ctx, alice.token, id, { command: 'test -d "$RES" && echo used >> "$RES/log"' });
      expect(use.job.state).toBe('succeeded');
    }
    expect(await readFile(path.join(resource, 'log'), 'utf8')).toBe('used\nused\n');
    expect((await call(ctx, alice.token, 'POST', `/v1/sessions/${id}/stop`)).status).toBe(201);
    await waitFor(
      async () => (await call(ctx, alice.token, 'GET', `/v1/sessions/${id}`)).json.session.cleanedAt !== null,
    );
    await expect(readFile(path.join(resource, 'log'), 'utf8')).rejects.toThrow();
  });
});

async function registerSnapshot(
  ctx: Ctx,
  token: string,
  files: Record<string, string> = {},
): Promise<{ workspaceId: string; stagingRel: string; snapshotId: string }> {
  const ws = await call(ctx, token, 'POST', '/v1/workspaces', {
    project: `p${Math.random().toString(16).slice(2, 6)}`,
  });
  const stagingRel = ws.json.stagingRel as string;
  const staging = path.join(ctx.dataDir, stagingRel);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, 'keep.txt'), 'keep\n');
  for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(staging, name)), { recursive: true });
    await writeFile(path.join(staging, name), text);
  }
  const snapshotId = await snapshotOf(ctx, token, ws.json.id as string, stagingRel);
  return { workspaceId: ws.json.id as string, stagingRel, snapshotId };
}

/** Take and register a snapshot of the staging tree of a workspace, as the CLI does over SSH. */
async function snapshotOf(ctx: Ctx, token: string, workspaceId: string, stagingRel: string): Promise<string> {
  const snapshotId = createId('snap');
  const snap = await createSnapshot({
    dataDir: ctx.dataDir,
    stagingRel,
    snapshotId,
    ignore: ['node_modules', '.git', '.env', 'build'],
    retentionMs: 60_000,
  });
  const registered = await call(ctx, token, 'POST', `/v1/workspaces/${workspaceId}/snapshots`, {
    id: snapshotId,
    digest: snap.digest,
  });
  if (registered.status !== 201) throw new Error(JSON.stringify(registered.json));
  return snapshotId;
}

async function startSession(
  ctx: Ctx,
  token: string,
  opts: {
    snapshot?: { workspaceId: string; snapshotId: string };
    setup?: string | null;
    teardown?: string | null;
    idleMs?: number;
    maxMs?: number;
  } = {},
) {
  const snap = opts.snapshot ?? (await registerSnapshot(ctx, token));
  const body = {
    workspaceId: snap.workspaceId,
    snapshotId: snap.snapshotId,
    targetWorkerId: `worker-${ctx.prefix}`,
    profile: 'drive',
    setup: opts.setup ?? null,
    teardown: opts.teardown ?? null,
    idleMs: opts.idleMs,
    maxMs: opts.maxMs,
    ignore: { main: ['node_modules', '.git', '.env', 'build'], links: [] },
  };
  return { ...(await call(ctx, token, 'POST', '/v1/sessions', body)), body };
}

interface Ctx {
  app: INestApplication;
  base: string;
  dataDir: string;
  prefix: string;
  daemon: Daemon | null;
  admin: string;
  leaseMs: number;
  close: () => Promise<void>;
}

async function boot(opts?: {
  withDaemon?: boolean;
  leaseMs?: number;
  sweeperMs?: number;
  workerId?: string;
  labels?: string[];
  capacity?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<Ctx> {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'tb-e2e-'));
  const prefix = `e2e_${Math.random().toString(16).slice(2)}`;
  const app = await createApp({
    redisUrl,
    keyPrefix: prefix,
    dataDir,
    bootstrapToken: 'bootstrap-token-admin-123',
    workerToken: 'worker-token-secret-123',
    leaseMs: opts?.leaseMs ?? 15_000,
    heartbeatTtlMs: 15_000,
    sweeperMs: opts?.sweeperMs ?? 200,
    retentionMs: 7 * 24 * 60 * 60 * 1000,
  });
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address();
  if (!address || typeof address === 'string') throw new Error('missing port');
  const base = `http://127.0.0.1:${address.port}`;
  const daemon =
    opts?.withDaemon === false
      ? null
      : await startDaemon({
          redisUrl,
          keyPrefix: prefix,
          dataDir,
          workerId: opts?.workerId ?? `worker-${prefix}`,
          labels: opts?.labels ?? ['linux', 'node'],
          capacity: opts?.capacity,
          leaseMs: opts?.leaseMs ?? 15_000,
          heartbeatMs: 200,
          graceMs: 200,
          apiUrl: base,
          workerToken: 'worker-token-secret-123',
          processImmediately: false,
          env: opts?.env,
        });
  return {
    app,
    base,
    dataDir,
    prefix,
    daemon,
    leaseMs: opts?.leaseMs ?? 15_000,
    admin: 'bootstrap-token-admin-123',
    close: async () => {
      if (daemon) await daemon.stop();
      await app.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

async function call(ctx: Ctx, token: string, method: string, path: string, body?: unknown) {
  const response = await fetch(`${ctx.base}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const json = (text ? JSON.parse(text) : {}) as Json;
  return { status: response.status, json };
}

type Json = Record<string, Json | string | number | boolean | null | Json[]>;

async function user(ctx: Ctx, name: string): Promise<{ token: string; id: string }> {
  const suffix = Math.random().toString(16).slice(2, 8);
  const created = await call(ctx, ctx.admin, 'POST', '/v1/users', { name: `${name}${suffix}` });
  if (created.status !== 201) throw new Error(JSON.stringify(created.json));
  const token = await call(ctx, ctx.admin, 'POST', `/v1/users/${created.json.id}/tokens`);
  return { token: token.json.token as string, id: created.json.id as string };
}

async function submit(
  ctx: Ctx,
  token: string,
  opts: {
    command: string;
    profile?: string;
    priority?: number;
    requires?: string[];
    targetWorkerId?: string;
    mutateSnapshot?: boolean;
    workspace?: { id: string; stagingRel: string };
    files?: Record<string, string>;
    source?: { path: string; branch?: string; commit?: string; dirty?: boolean };
  },
) {
  const ws = opts.workspace
    ? { status: 201, json: { id: opts.workspace.id, stagingRel: opts.workspace.stagingRel } }
    : await call(ctx, token, 'POST', '/v1/workspaces', { project: `p${Math.random().toString(16).slice(2, 6)}` });
  if (ws.status !== 201) throw new Error(JSON.stringify(ws.json));
  const staging = path.join(ctx.dataDir, ws.json.stagingRel as string);
  await mkdir(staging, { recursive: true });
  await writeFile(path.join(staging, 'keep.txt'), 'keep\n');
  for (const [name, text] of Object.entries(opts.files ?? {})) {
    await writeFile(path.join(staging, name), text);
  }
  const snapshotId = createId('snap');
  const snap = await createSnapshot({
    dataDir: ctx.dataDir,
    stagingRel: ws.json.stagingRel as string,
    snapshotId,
    ignore: ['node_modules', '.git', '.env'],
    retentionMs: 60_000,
  });
  if (opts.mutateSnapshot) await writeFile(path.join(ctx.dataDir, snap.relPath, 'keep.txt'), 'changed\n');
  const registered = await call(ctx, token, 'POST', `/v1/workspaces/${ws.json.id}/snapshots`, {
    id: snapshotId,
    digest: snap.digest,
  });
  if (registered.status !== 201) throw new Error(JSON.stringify(registered.json));
  return call(ctx, token, 'POST', '/v1/jobs', {
    workspaceId: ws.json.id,
    snapshotId,
    command: opts.command,
    profile: opts.profile ?? null,
    priority: opts.priority ?? 0,
    requires: opts.requires,
    targetWorkerId: opts.targetWorkerId,
    timeoutMs: 20_000,
    source: opts.source,
  });
}

/**
 * Worker env with a fake `mise` first on PATH. `install` leaves a marker in
 * the snapshot and exits with `installExit`; `exec` runs the rest of argv.
 */
async function fakeMiseEnv(installExit: number): Promise<NodeJS.ProcessEnv> {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'tb-mise-'));
  const script = [
    '#!/usr/bin/env bash',
    'case "$1" in',
    `  install) touch installed.marker; exit ${installExit} ;;`,
    '  exec) shift; [ "$1" = -- ] && shift; export FAKE_MISE_EXEC=1; exec "$@" ;;',
    'esac',
    'exit 2',
    '',
  ].join('\n');
  await writeFile(path.join(bin, 'mise'), script);
  await chmod(path.join(bin, 'mise'), 0o755);
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };
}

async function extraDaemon(
  ctx: Ctx,
  opts: { workerId: string; labels: string[]; capacity?: number; leaseMs?: number },
): Promise<Daemon> {
  const daemon = await startDaemon({
    redisUrl,
    keyPrefix: ctx.prefix,
    dataDir: ctx.dataDir,
    workerId: opts.workerId,
    labels: opts.labels,
    capacity: opts.capacity,
    leaseMs: opts.leaseMs ?? ctx.leaseMs,
    heartbeatMs: 200,
    graceMs: 200,
    apiUrl: ctx.base,
    workerToken: 'worker-token-secret-123',
    processImmediately: false,
  });
  const prev = ctx.close;
  ctx.close = async () => {
    await daemon.stop();
    await prev();
  };
  return daemon;
}

async function waitJob(ctx: Ctx, token: string, id: string): Promise<JobRecord> {
  const start = Date.now();
  while (Date.now() - start < 12_000) {
    const response = await call(ctx, token, 'GET', `/v1/jobs/${id}`);
    const job = response.json.job as JobRecord | undefined;
    if (job && ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(job.state)) return job;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for ${id}`);
}

function collectSse(ctx: Ctx, token: string, jobId: string): Promise<{ logs: string[]; done: string }> {
  if (!jobId) return Promise.resolve({ logs: [], done: '' });
  return (async () => {
    const response = await fetch(`${ctx.base}/v1/jobs/${jobId}/events`, {
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    });
    if (!response.ok || !response.body) throw new Error(`sse ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const logs: string[] = [];
    let done = '';
    const timer = setTimeout(() => {
      void reader.cancel();
    }, 8_000);
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          const data: string[] = [];
          for (const line of raw.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).trim());
          }
          if (event === 'log' && data.length) {
            const parsed = JSON.parse(data.join('\n')) as { line?: string };
            if (parsed.line) logs.push(parsed.line);
          }
          if (event === 'done') {
            done = data.join('\n');
            clearTimeout(timer);
            await reader.cancel();
            return { logs, done };
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return { logs, done };
  })();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(fn: () => Promise<boolean> | boolean): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 8_000) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error('condition not met');
}
