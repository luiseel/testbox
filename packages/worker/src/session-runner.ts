import { execFile } from 'child_process';
import { access, chmod, mkdir, readdir, rename, rm, writeFile } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import {
  buildShellSpawn,
  cancelQueuedSessionJobs,
  createId,
  directoryDigest,
  fingerprintDigest,
  fingerprintFromDirectory,
  getSession,
  isFinalSession,
  isTerminal,
  sessionGoneReason,
  listAllSessions,
  listLiveSessions,
  listSessionJobs,
  markSessionCleaned,
  renewSessionLease,
  resolveInside,
  retentionFile,
  SESSION_JOB_ERRORS,
  sessionLockName,
  setTeardownJob,
  SYNC_FAILED,
  transitionSession,
  updateSession,
  type JobRecord,
  type JobState,
  type SessionRecord,
  type SkippedFile,
} from '@testbox/shared';
import { collectArtifacts } from './artifacts';
import type { Daemon } from './daemon';
import { ARTIFACT_MAX_BYTES, nextState, skippedLine } from './job-result';
import { buildJobEnv, secretsFromEnv } from './env';
import { killProcessGroup, processStillOwnsJob, runCommand } from './executor';
import { hasMiseConfig, miseEnv, miseExecArgv } from './mise';
import { probeRuntime } from './probe';
import { readSessionEnv } from './session-env';
import { uploadArtifacts } from './upload';

const execFileAsync = promisify(execFile);

/** How a session ends: its final state, the reason the CLI reports, and the detail. */
interface Ending {
  state: 'stopped' | 'expired' | 'failed';
  reason: 'stopped' | 'expired';
  error: string | null;
}

/** Where a session lives on the worker: `<dataDir>/sessions/<id>/tree` (the files) and `meta` (the env file). */
export function sessionDir(dataDir: string, id: string): string {
  return resolveInside(dataDir, path.posix.join('sessions', id));
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** A sync that failed. `treeChanged`: the tree was already changed, so the session cannot go on. */
class SyncFailure extends Error {
  constructor(
    message: string,
    readonly treeChanged = false,
  ) {
    super(message);
  }
}

/**
 * The sessions of one worker. For each live session of this worker: take it (`claimedAt`), hold one slot,
 * renew its lease, run its setup, then its jobs (one foreground job at a time, first in, first out;
 * background jobs at once), and end it on stop, idle end, max life, or a lost lease, with the teardown.
 * The worker owns idle time and max life; the API owns only the lease.
 */
export class SessionRunner {
  private readonly runs = new Map<string, SessionRun>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking: Promise<void> | null = null;
  private again = false;

  constructor(readonly daemon: Daemon) {}

  get pollMs(): number {
    return this.daemon.opts.sessionPollMs ?? 2_000;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(() => this.wake(), this.pollMs);
    this.wake();
  }

  /** Look at the sessions now: on a session event, a new job, or the poll. */
  wake(): void {
    if (!this.running) return;
    if (this.ticking) {
      this.again = true;
      return;
    }
    this.ticking = this.tick()
      .catch(() => undefined)
      .finally(() => {
        this.ticking = null;
        if (this.again) {
          this.again = false;
          this.wake();
        }
      });
  }

  /**
   * Stop all work at once: no teardown, no more writes; the next start of the worker runs it (reap).
   * `kill` false leaves the processes running, as a real crash of the worker process does.
   */
  crash(kill = true): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const run of this.runs.values()) run.crash(kill);
  }

  /** Wait for the jobs that `crash` aborted. */
  async drain(): Promise<void> {
    await this.ticking;
    await Promise.allSettled([...this.runs.values()].map((run) => run.settled()));
    this.runs.clear();
  }

  private async tick(): Promise<void> {
    const workerId = this.daemon.opts.workerId;
    for (const session of await listLiveSessions(this.daemon.store)) {
      if (session.workerId !== workerId || this.runs.has(session.id)) continue;
      // Taken by an earlier process of this worker: reap ends it at start, not this loop.
      if (session.claimedAt !== null) continue;
      if (!this.running) return;
      const run = new SessionRun(this, session);
      this.runs.set(session.id, run);
      run.start();
    }
    // A run can end (and leave the map) during its tick: a Map iterator skips entries deleted on the way.
    for (const run of this.runs.values()) await run.tick();
  }

  forget(id: string): void {
    this.runs.delete(id);
  }

  /**
   * Before the pump starts: end each session that an earlier process of this worker took and did not
   * clean (kill its process groups, run its teardown, remove its folder), then remove session folders
   * that no live session owns.
   */
  async reap(): Promise<void> {
    const store = this.daemon.store;
    const workerId = this.daemon.opts.workerId;
    const sessions = await listAllSessions(store);
    for (const session of sessions) {
      if (session.workerId !== workerId || session.claimedAt === null || session.cleanedAt !== null) continue;
      for (const job of await listSessionJobs(store, session.id)) {
        // Also for a job that the API already ended: its process can still run, and the teardown must not
        // overlap it. The ownership check keeps a reused process id safe.
        if (job.pgid && (await processStillOwnsJob(job.pgid, job.id))) {
          try {
            killProcessGroup(job.pgid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
        if (isTerminal(job.state)) continue;
        if (job.state === 'queued') {
          await store.transition(job.id, ['queued'], 'cancelled', {
            endedAt: Date.now(),
            error: SESSION_JOB_ERRORS.expired,
          });
        } else {
          // The worker process stopped while it ran: the session ends, so the job ends with it (exit 22).
          await store.transition(job.id, ['assigned', 'running'], 'cancelled', {
            endedAt: Date.now(),
            error: SESSION_JOB_ERRORS.expired,
          });
        }
      }
      const run = new SessionRun(this, session);
      await run.end({ state: 'expired', reason: 'expired', error: 'worker restarted' }, { slotHeld: false });
    }
    const root = path.join(this.daemon.opts.dataDir, 'sessions');
    let dirs: string[] = [];
    try {
      dirs = await readdir(root);
    } catch {
      return;
    }
    const live = new Set(
      sessions.filter((session) => !isFinalSession(session.state) || session.cleanedAt === null).map((s) => s.id),
    );
    for (const dir of dirs) {
      if (!live.has(dir)) await rm(path.join(root, dir), { recursive: true, force: true });
    }
  }
}

/** One session on this worker. */
class SessionRun {
  private readonly jobs = new Map<string, Promise<void>>();
  private foreground: string | null = null;
  private renew: NodeJS.Timeout | null = null;
  private ending: Ending | null = null;
  private endPromise: Promise<void> | null = null;
  private dead = false;
  private ready = false;
  private mise = false;
  private modules = false;
  private fingerprint: string | null = null;
  private slotHeld = false;
  /** The slot and the lease timer are held: set by the start, before any tick acts on the session. */
  private claimed = false;
  /** mise and the dependencies of the tree are known (the setup ran in this process). */
  private prepared = false;
  /** The setup job while it runs: an end waits for it. */
  private setupRun: Promise<JobState | null> | null = null;

  constructor(
    private readonly runner: SessionRunner,
    private session: SessionRecord,
  ) {}

  private get daemon(): Daemon {
    return this.runner.daemon;
  }

  private get dir(): string {
    return sessionDir(this.daemon.opts.dataDir, this.session.id);
  }

  private get tree(): string {
    return path.join(this.dir, 'tree');
  }

  private get envFile(): string {
    return path.join(this.dir, 'meta', 'env');
  }

  /** Where the commands run: the tree, or its main folder when the snapshot has links. */
  private get cwd(): string {
    return this.session.workDir ? path.join(this.tree, this.session.workDir) : this.tree;
  }

  /** The start of the session (claim, setup, ready), kept so that a shutdown can wait for it. */
  private started: Promise<void> | null = null;

  start(): void {
    this.started = this.begin().catch(() => undefined);
  }

  private async begin(): Promise<void> {
    try {
      await this.claimAndSetup();
    } catch {
      // A failure of the worker itself (Redis, disk): end the session, so its slot and timers are freed.
      await this.end({ state: 'failed', reason: 'stopped', error: 'setup failed' });
    }
  }

  private async claimAndSetup(): Promise<void> {
    const store = this.daemon.store;
    const now = Date.now();
    if (!(await updateSession(store, this.session.id, { claimedAt: now }))) {
      this.runner.forget(this.session.id);
      return;
    }
    this.session = { ...this.session, claimedAt: now };
    this.daemon.holdSlot();
    this.slotHeld = true;
    const leaseMs = this.daemon.leaseMs;
    const renew = async () => {
      if (this.dead) return;
      const renewed = await renewSessionLease(store, this.session.id, this.daemon.opts.workerId, Date.now() + leaseMs);
      // A crash while the renewal was out: no writes after it.
      if (this.dead) return;
      // The API expired the session (this worker was too slow): end it here too.
      if (!renewed.ok) void this.end({ state: 'expired', reason: 'expired', error: 'worker lost' });
    };
    this.renew = setInterval(() => void renew().catch(() => undefined), Math.max(50, Math.floor(leaseMs / 3)));
    // Only now can a tick end the session: the slot and the timer exist, so the end frees both.
    this.claimed = true;
    await renew().catch(() => undefined);
    const setup = await store.getJob(this.session.setupJobId);
    if (!setup) {
      await this.end({ state: 'failed', reason: 'stopped', error: 'setup failed' });
      return;
    }
    this.setupRun = this.runJob(setup, 'setup');
    const state = await this.setupRun;
    if (this.ending) return;
    if (state !== 'succeeded') {
      await this.end({ state: 'failed', reason: 'stopped', error: 'setup failed' });
      return;
    }
    const ready = await transitionSession(store, this.session.id, ['starting'], 'ready', {
      idleExpiresAt: Date.now() + this.session.idleMs,
    });
    if (!ready.ok) return;
    this.ready = true;
    this.runner.wake();
  }

  /** Check stop, max life, and idle time; start the next foreground job and every queued background job. */
  async tick(): Promise<void> {
    if (!this.claimed || this.ending || this.dead) return;
    const store = this.daemon.store;
    const session = await getSession(store, this.session.id);
    if (!session) return;
    this.session = session;
    const now = Date.now();
    if (isFinalSession(session.state)) {
      return void this.end({
        state: session.state as Ending['state'],
        reason: sessionGoneReason(session),
        error: session.error,
      });
    }
    if (session.stopRequested) return void this.end({ state: 'stopped', reason: 'stopped', error: null });
    if (now >= session.expiresAt) return void this.end({ state: 'expired', reason: 'expired', error: 'max life' });
    if (!this.ready) return;

    const jobs = (await listSessionJobs(store, session.id)).filter(
      (job) => job.id !== session.setupJobId && job.id !== session.teardownJobId,
    );
    const queued = jobs.filter((job) => job.state === 'queued');
    const foregroundBusy =
      this.foreground !== null || jobs.some((job) => !job.sessionBackground && !isTerminal(job.state));
    // The idle clock stops while a foreground job is queued or runs: a long exec never expires its session.
    if (foregroundBusy) {
      if (session.idleExpiresAt !== null) await updateSession(store, session.id, { idleExpiresAt: null });
    } else if (session.idleExpiresAt === null) {
      await updateSession(store, session.id, { idleExpiresAt: now + session.idleMs });
    } else if (now >= session.idleExpiresAt) {
      return void this.expireIfIdle();
    }

    for (const job of queued) {
      if (job.sessionBackground && !this.jobs.has(job.id)) this.launch(job, 'background');
    }
    if (this.foreground === null) {
      const next = queued.find((job) => !job.sessionBackground);
      if (next) {
        this.foreground = next.id;
        this.launch(next, 'exec');
      }
    }
  }

  /**
   * End the session for idle time, under the lock that the API takes to accept an exec: an exec that
   * came after the last look keeps the session alive. The session is `stopping` before the lock is
   * released, so the API refuses any exec after it.
   */
  private async expireIfIdle(): Promise<void> {
    const store = this.daemon.store;
    const id = this.session.id;
    const idle = await store.withLock(sessionLockName(id), async () => {
      const session = await getSession(store, id);
      if (!session || session.idleExpiresAt === null || Date.now() < session.idleExpiresAt) return false;
      const busy = (await listSessionJobs(store, id)).some(
        (job) =>
          !job.sessionBackground &&
          job.id !== session.setupJobId &&
          job.id !== session.teardownJobId &&
          !isTerminal(job.state),
      );
      if (busy) return false;
      return (await transitionSession(store, id, ['ready'], 'stopping')).ok;
    });
    if (idle) await this.end({ state: 'expired', reason: 'expired', error: 'idle' });
  }

  private launch(job: JobRecord, kind: 'exec' | 'background'): void {
    const run = this.runJob(job, kind)
      .then(async () => {
        if (kind === 'exec') {
          this.foreground = null;
          if (!this.ending && !this.dead) {
            await updateSession(this.daemon.store, this.session.id, {
              idleExpiresAt: Date.now() + this.session.idleMs,
            });
          }
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.jobs.delete(job.id);
        this.runner.wake();
      });
    this.jobs.set(job.id, run);
  }

  /** Run one job of the session to its terminal state. Returns that state, or null when it was not taken. */
  private async runJob(job: JobRecord, kind: 'setup' | 'exec' | 'background' | 'teardown'): Promise<JobState | null> {
    const daemon = this.daemon;
    const store = daemon.store;
    const workerId = daemon.opts.workerId;
    const assignedAt = Date.now();
    const claimed = await store.transition(job.id, ['queued'], 'assigned', {
      workerId,
      attemptId: `attempt_${job.id}`,
      assignedAt,
      leaseExpiresAt: assignedAt + daemon.leaseMs,
    });
    if (!claimed.ok) return null;
    const abort = new AbortController();
    daemon.aborts.set(job.id, abort);
    if (this.dead || (this.ending && kind !== 'teardown')) abort.abort('session');
    const renew = setInterval(
      () => {
        void store
          .renewLease(job.id, workerId, Date.now() + daemon.leaseMs)
          .then(async (renewed) => {
            if (!renewed.ok) abort.abort(renewed.state === 'cancelled' ? 'cancel' : 'lease');
            else if ((await store.getJob(job.id))?.cancelRequested) abort.abort('cancel');
          })
          .catch(() => undefined);
      },
      Math.max(50, Math.floor(daemon.leaseMs / 3)),
    );
    const log = daemon.logWriter(job.id);
    try {
      const running = await store.transition(job.id, ['assigned'], 'running', {
        startedAt: Date.now(),
        leaseExpiresAt: Date.now() + daemon.leaseMs,
      });
      if (!running.ok) return (await store.getJob(job.id))?.state ?? null;
      if (kind === 'setup') await this.prepareTree(job, abort.signal);
      if (kind === 'exec' && job.sessionSync) await this.sync(job, abort.signal);
      // Stopped during the preparation: do not start the command.
      if (abort.signal.aborted) return await this.endAborted(job, abort.signal.reason);
      const env = await this.commandEnv(job);
      const result = await runCommand({
        cwd: (await exists(this.cwd)) ? this.cwd : this.dir,
        env,
        timeoutMs: job.timeoutMs,
        graceMs: daemon.graceMs,
        abortSignal: abort.signal,
        secrets: secretsFromEnv(daemon.env),
        shell: this.mise ? { argv: miseExecArgv(shellArgv(job)) } : { command: job.command },
        jobId: job.id,
        onSpawn: (pgid) => {
          void store.setPgid(job.id, pgid);
        },
        onLog: (event) => log.write(event.stream, event.text),
      });
      await log.flush();
      if (job.artifactGlobs.length > 0) await store.setSkipped(job.id, await this.pull(job, abort.signal));
      const latest = await store.getJob(job.id);
      if (!latest || isTerminal(latest.state)) return latest?.state ?? null;
      const next = this.endedBySession(abort.signal.reason) ?? nextState(result, latest.cancelRequested);
      await store.transition(job.id, ['running'], next.state, {
        endedAt: Date.now(),
        exitCode: result.exitCode,
        error: next.error,
      });
      return next.state;
    } catch (err) {
      await log.flush();
      if (abort.signal.aborted) return await this.endAborted(job, abort.signal.reason);
      const message = err instanceof Error ? err.message : 'job failed';
      const error = err instanceof SyncFailure ? `${SYNC_FAILED}: ${message}` : message;
      await daemon.noteLog(job.id, 'stderr', error).catch(() => undefined);
      await store.transition(job.id, ['assigned', 'running'], 'failed', { endedAt: Date.now(), error });
      // The tree changed but its dependencies did not install: a later exec would run on a broken tree.
      if (err instanceof SyncFailure && err.treeChanged) {
        void this.end({ state: 'failed', reason: 'stopped', error: 'sync failed' });
      }
      return 'failed';
    } finally {
      clearInterval(renew);
      daemon.aborts.delete(job.id);
    }
  }

  /** End a job that was stopped before its command ran (during the preparation or the sync). */
  private async endAborted(job: JobRecord, reason: unknown): Promise<JobState | null> {
    const store = this.daemon.store;
    const next =
      this.endedBySession(reason) ??
      nextState({ exitCode: null, timedOut: reason !== 'cancel', cancelled: reason === 'cancel' }, false);
    const ended = await store.transition(job.id, ['assigned', 'running'], next.state, {
      endedAt: Date.now(),
      error: next.error,
    });
    return ended.ok ? next.state : ((await store.getJob(job.id))?.state ?? null);
  }

  /**
   * The end of a job that its session stopped: on a session end, with the reason of the end; on a stop
   * of the worker process, as expired (the session ends when the worker starts again). Not a timeout.
   */
  private endedBySession(abortReason: unknown): { state: 'cancelled'; error: string } | null {
    if (abortReason === 'session' && this.ending) {
      return { state: 'cancelled', error: SESSION_JOB_ERRORS[this.ending.reason] };
    }
    if (abortReason === 'shutdown') return { state: 'cancelled', error: SESSION_JOB_ERRORS.expired };
    return null;
  }

  /** The env of a session command: the job env, the session id and env file path, then the env file. */
  private async commandEnv(job: JobRecord): Promise<NodeJS.ProcessEnv> {
    const env = buildJobEnv(this.daemon.env, [], job.id);
    const read = await readSessionEnv(this.envFile);
    if (read.tooLarge) {
      await this.daemon.noteLog(job.id, 'stderr', 'session env: the file is over 64 KiB; it is not used');
    }
    if (read.dropped.length > 0) {
      await this.daemon.noteLog(job.id, 'stderr', `session env: lines not used: ${read.dropped.join(', ')}`);
    }
    const merged: NodeJS.ProcessEnv = { ...env, ...read.env, TESTBOX_JOB_ID: job.id };
    merged.TESTBOX_SESSION_ID = this.session.id;
    merged.TESTBOX_SESSION_ENV = this.envFile;
    return this.mise ? miseEnv(merged, this.daemon.opts.dataDir) : merged;
  }

  /** The setup job moves the snapshot into the session folder, then installs tools and dependencies. */
  private async prepareTree(job: JobRecord, signal: AbortSignal): Promise<void> {
    const dataDir = this.daemon.opts.dataDir;
    const snapshot = resolveInside(dataDir, job.snapshotRelPath);
    if ((await directoryDigest(snapshot)) !== job.snapshotDigest) throw new Error('snapshot digest mismatch');
    await rm(this.dir, { recursive: true, force: true });
    await mkdir(this.dir, { recursive: true });
    await rename(snapshot, this.tree);
    await rm(retentionFile(dataDir, 'snapshots', job.snapshotId), { force: true });
    await mkdir(path.dirname(this.envFile), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(this.envFile), 0o700);
    await writeFile(this.envFile, '', { mode: 0o600 });
    await this.install(job, signal);
  }

  private async install(job: JobRecord, signal: AbortSignal): Promise<void> {
    const { mise } = await this.daemon.prepareTree(job, this.cwd, signal);
    this.mise = mise;
    this.modules = await exists(path.join(this.cwd, 'node_modules'));
    this.fingerprint = fingerprintDigest(await fingerprintFromDirectory(this.cwd, await probeRuntime()));
    this.prepared = true;
  }

  /**
   * Apply the snapshot of an exec to the tree: each tree with `rsync --delete` and its own excludes, so the
   * ignored paths (build output, caches) stay. Installed `node_modules` always stay. Dependencies install
   * again only when the lockfiles or the runtime changed.
   */
  private async sync(job: JobRecord, signal: AbortSignal): Promise<void> {
    const dataDir = this.daemon.opts.dataDir;
    let snapshot: string;
    try {
      snapshot = resolveInside(dataDir, job.snapshotRelPath);
      if ((await directoryDigest(snapshot)) !== job.snapshotDigest) throw new Error('snapshot digest mismatch');
    } catch (err) {
      throw new SyncFailure(err instanceof Error ? err.message : String(err));
    }
    const trees = this.session.workDir
      ? [
          { from: path.join(snapshot, this.session.workDir), to: this.cwd, ignore: this.session.ignore.main },
          ...this.session.ignore.links.map((link) => ({
            from: path.join(snapshot, link.name),
            to: path.join(this.tree, link.name),
            ignore: link.ignore,
          })),
        ]
      : [{ from: snapshot, to: this.tree, ignore: this.session.ignore.main }];
    // From here the tree changes: a failure leaves it unusable, and the session ends (see runJob).
    try {
      for (const tree of trees) {
        const excludes = new Set(tree.ignore);
        if (this.modules) excludes.add('node_modules');
        // `-c`: compare content, not size and time. An edit of the same size in the same second is still copied.
        // The digest check above already read every file, so this costs about the same.
        const args = ['-a', '-c', '--delete'];
        for (const pattern of excludes) {
          if (pattern.includes('\n') || pattern.includes('\0')) throw new Error('illegal ignore pattern');
          args.push(`--exclude=${pattern}`);
        }
        await mkdir(tree.to, { recursive: true });
        args.push(`${tree.from}/`, `${tree.to}/`);
        await execFileAsync('rsync', args);
      }
    } catch (err) {
      throw new SyncFailure(err instanceof Error ? err.message.split('\n')[0]! : String(err), true);
    }
    await rm(snapshot, { recursive: true, force: true });
    await rm(retentionFile(dataDir, 'snapshots', job.snapshotId), { force: true });
    const digest = fingerprintDigest(await fingerprintFromDirectory(this.cwd, await probeRuntime()));
    if (digest !== this.fingerprint) {
      await this.daemon.noteLog(job.id, 'stderr', 'the lockfiles changed: installing dependencies again');
      try {
        await this.install(job, signal);
      } catch (err) {
        if (signal.aborted) throw err;
        const message = err instanceof Error ? err.message : String(err);
        throw new SyncFailure(`dependency install failed: ${message}`, true);
      }
    }
    // Only a tree that is complete (files and dependencies) is the snapshot of the session.
    await updateSession(this.daemon.store, this.session.id, { snapshotId: job.snapshotId, syncedAt: Date.now() });
  }

  /** Upload the files of `--pull`. A file that does not reach the API is in `skipped`; the command result stays. */
  private async pull(job: JobRecord, signal: AbortSignal): Promise<SkippedFile[]> {
    const { apiUrl, workerToken } = this.daemon.opts;
    const { files, skipped } = await collectArtifacts(this.cwd, job.artifactGlobs, ARTIFACT_MAX_BYTES);
    const all = [...skipped];
    if (!apiUrl || !workerToken) {
      all.push(...files.map((file) => ({ path: file.relPath, reason: 'no_api' as const })));
    } else {
      const { failed } = await uploadArtifacts({
        apiUrl,
        token: workerToken,
        jobId: job.id,
        files,
        continueOnError: true,
        signal,
      });
      all.push(...failed.map((file) => ({ path: file, reason: 'upload_failed' as const })));
    }
    for (const file of all) await this.daemon.noteLog(job.id, 'stderr', skippedLine(file.path, file.reason));
    return all;
  }

  /**
   * End the session: stop new work, end the queued jobs, abort the running ones, run the teardown,
   * remove the folder, and set the final state (unless the API already did) and `cleanedAt`.
   */
  end(ending: Ending, opts: { slotHeld?: boolean } = {}): Promise<void> {
    if (this.endPromise) return this.endPromise;
    this.ending = ending;
    if (opts.slotHeld === false) this.slotHeld = false;
    this.endPromise = this.finish(ending)
      .catch(() => undefined)
      .finally(() => {
        if (this.renew) clearInterval(this.renew);
        if (this.slotHeld) this.daemon.releaseSlot();
        this.slotHeld = false;
        this.runner.forget(this.session.id);
      });
    return this.endPromise;
  }

  private async finish(ending: Ending): Promise<void> {
    const store = this.daemon.store;
    const id = this.session.id;
    await store.withLock(sessionLockName(id), async () => {
      await transitionSession(store, id, ['starting', 'ready'], 'stopping');
    });
    if (this.dead) return;
    await cancelQueuedSessionJobs(store, id, SESSION_JOB_ERRORS[ending.reason]);
    for (const jobId of this.jobs.keys()) this.daemon.aborts.get(jobId)?.abort('session');
    const setup = this.daemon.aborts.get(this.session.setupJobId);
    setup?.abort('session');
    await Promise.allSettled([...this.jobs.values(), this.setupRun ?? Promise.resolve(null)]);
    if (this.dead) return;
    const session = (await getSession(store, id)) ?? this.session;
    if (session.teardown && (await exists(this.tree))) await this.teardown(session);
    try {
      await rm(this.dir, { recursive: true, force: true });
    } catch (err) {
      // Still end the session and free the slot. The next start of the worker removes the folder
      // (no live session owns it), without a second teardown.
      process.stderr.write(`session ${this.session.id}: cannot remove ${this.dir}: ${String(err)}\n`);
    }
    if (!isFinalSession(session.state)) {
      await transitionSession(store, id, ['stopping', 'starting', 'ready'], ending.state, {
        reason: ending.reason,
        error: ending.error,
        endedAt: Date.now(),
      });
    }
    await markSessionCleaned(store, id, Date.now());
  }

  private async teardown(session: SessionRecord): Promise<void> {
    const store = this.daemon.store;
    const setup = await store.getJob(session.setupJobId);
    if (!setup || !session.teardown) return;
    const job: JobRecord = {
      ...setup,
      id: createId('job'),
      command: session.teardown,
      state: 'queued',
      createdAt: Date.now(),
      assignedAt: null,
      startedAt: null,
      endedAt: null,
      workerId: null,
      attemptId: null,
      exitCode: null,
      error: null,
      cancelRequested: false,
      leaseExpiresAt: null,
      pgid: null,
      timeoutMs: this.daemon.opts.teardownTimeoutMs ?? 120_000,
      artifactGlobs: [],
      skipped: [],
      sessionSync: false,
      sessionBackground: null,
      source: null,
    };
    // Name the teardown first: a sweep that ends the queued jobs of the session skips it.
    await setTeardownJob(store, session.id, job.id);
    await store.createJob(job);
    this.session = { ...session, teardownJobId: job.id };
    // After a restart the setup ran in an earlier process: find out again if the commands run under mise.
    if (!this.prepared) {
      this.mise = this.daemon.opts.labels.includes('mise') && (await hasMiseConfig(this.cwd));
    }
    await this.runJob(job, 'teardown');
  }

  /** The process is going away: stop every timer, and abort every job when `kill`; the next start reaps the session. */
  crash(kill: boolean): void {
    this.dead = true;
    if (this.renew) clearInterval(this.renew);
    if (!kill) return;
    for (const jobId of this.jobs.keys()) this.daemon.aborts.get(jobId)?.abort('shutdown');
    this.daemon.aborts.get(this.session.setupJobId)?.abort('shutdown');
  }

  /** Wait for everything this run still does: its start, its jobs, and its end. Used at shutdown. */
  async settled(): Promise<void> {
    await Promise.allSettled([
      ...this.jobs.values(),
      this.setupRun ?? Promise.resolve(null),
      this.started ?? Promise.resolve(),
      this.endPromise ?? Promise.resolve(),
    ]);
  }
}

/** The job shell, with the job marker as `$0`, for `mise exec`. */
function shellArgv(job: JobRecord): string[] {
  const spec = buildShellSpawn(job.command, job.id);
  return [spec.file, ...spec.args];
}
