import { once } from 'events';
import { mkdir, appendFile } from 'fs/promises';
import path from 'path';
import { setTimeout as delay } from 'timers/promises';
import IORedis from 'ioredis';
import {
  buildShellSpawn,
  claimNextJob,
  DEFAULT_RETENTION_MS,
  directoryDigest,
  ensureDependencies,
  fingerprintFromDirectory,
  formatJobSource,
  isTerminal,
  JobStore,
  resolveInside,
  writeRetention,
  type JobEvent,
  type JobRecord,
  type SkippedFile,
} from '@testbox/shared';
import { collectArtifacts } from './artifacts';
import { buildJobEnv, secretsFromEnv } from './env';
import { processStillOwnsJob, runCommand, killProcessGroup } from './executor';
import { hasMiseConfig, miseEnv, miseExecArgv } from './mise';
import { probeRuntime } from './probe';
import { ARTIFACT_MAX_BYTES, ARTIFACT_UPLOAD_TIMEOUT_MS, nextState, skippedLine, stopIfEnded } from './job-result';
import { SessionRunner } from './session-runner';
import { uploadArtifacts } from './upload';

/** A log write still unanswered after this is on a connection that stopped answering: give up on it. */
const LOG_WRITE_TIMEOUT_MS = 5 * 60 * 1000;
/** How long shutdown waits for jobs to end; launchd kills a LaunchAgent 20 s after SIGTERM. */
const SHUTDOWN_DRAIN_MS = 15_000;
/** How long shutdown waits for a connection to close cleanly before it drops it. */
const QUIT_TIMEOUT_MS = 2_000;
const TIMED_OUT = Symbol('timed out');
/** How long a line written after a stop (the artifact summary) may wait for the log connection. */
const LATE_LINE_MS = 2_000;

export interface DaemonOptions {
  redisUrl: string;
  keyPrefix: string;
  dataDir: string;
  workerId: string;
  labels: string[];
  hostname?: string;
  capacity?: number;
  sshHost?: string | null;
  leaseMs?: number;
  heartbeatMs?: number;
  heartbeatTtlMs?: number;
  pollMs?: number;
  graceMs?: number;
  logWriteTimeoutMs?: number;
  /** How long a session teardown command can run. */
  teardownTimeoutMs?: number;
  /** How often the session runner looks at its sessions when no event comes. */
  sessionPollMs?: number;
  retentionMs?: number;
  apiUrl?: string;
  workerToken?: string;
  processImmediately?: boolean;
  install?: (cwd: string, storeDir: string) => Promise<number>;
  env?: NodeJS.ProcessEnv;
}

export class Daemon {
  readonly store: JobStore;
  /**
   * Job log writes, on their own connection: a build that prints thousands of lines queues thousands
   * of them, and a heartbeat or lease renewal stuck behind them misses its deadline.
   */
  readonly logs: JobStore;
  private readonly logsRedis: IORedis;
  readonly sessions: SessionRunner;
  private readonly redis: IORedis;
  private sub: IORedis | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private processing = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private pumpPromise: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private inflight = 0;
  /** Running jobs by id, the jobs of sessions too: a cancel event aborts the one with its id. */
  readonly aborts = new Map<string, AbortController>();
  private readonly renewals = new Map<string, () => void>();
  private readonly running = new Set<Promise<void>>();
  readonly env: NodeJS.ProcessEnv;
  private lastRedisError = '';
  private lastRedisErrorAt = 0;

  constructor(readonly opts: DaemonOptions) {
    this.redis = new IORedis(opts.redisUrl, { maxRetriesPerRequest: null });
    this.redis.on('error', (err: Error) => this.redisError(err));
    this.store = new JobStore(this.redis, opts.keyPrefix);
    // Default retries: while Redis is unreachable, log writes fail instead of waiting forever.
    this.logsRedis = new IORedis(opts.redisUrl);
    this.logsRedis.on('error', (err: Error) => this.redisError(err));
    this.logs = new JobStore(this.logsRedis, opts.keyPrefix);
    this.env = opts.env ?? process.env;
    this.sessions = new SessionRunner(this);
  }

  get graceMs(): number {
    return this.opts.graceMs ?? 2_000;
  }

  /** A session holds one slot for its life, so the pump does not give that slot to a job. */
  holdSlot(): void {
    this.inflight += 1;
  }

  releaseSlot(): void {
    this.inflight -= 1;
    this.wake?.();
  }

  get leaseMs(): number {
    return this.opts.leaseMs ?? 30_000;
  }

  get capacity(): number {
    return Math.max(1, this.opts.capacity ?? 1);
  }

  get heartbeatTtlMs(): number {
    return this.opts.heartbeatTtlMs ?? 15_000;
  }

  async ready(): Promise<void> {
    await this.heartbeatOnce();
  }

  async start(): Promise<void> {
    await this.ready();
    this.heartbeatTimer = setInterval(() => {
      void this.heartbeatOnce().catch(() => undefined);
    }, this.opts.heartbeatMs ?? 5_000);
    await this.subscribe();
    if (this.opts.processImmediately !== false) {
      await this.startProcessing();
    }
    await this.reapOrphans();
  }

  async startProcessing(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    // Sessions of an earlier process of this worker end first (teardown), before any slot is given.
    await this.sessions.reap();
    this.sessions.start();
    this.pumpPromise = this.pump();
  }

  /** Stop lease renewal without completing the job, as if this process crashed. */
  simulateCrash(): void {
    for (const stop of this.renewals.values()) stop();
    this.renewals.clear();
    // The session processes stay, as after a real crash: the reaper of the next start must stop them.
    this.sessions.crash(false);
  }

  async reapOrphans(): Promise<void> {
    const jobs = await this.store.listAllJobs();
    for (const job of jobs) {
      if (!job.pgid) continue;
      if (job.state !== 'timed_out' && job.state !== 'cancelled' && job.state !== 'failed') continue;
      if (await processStillOwnsJob(job.pgid, job.id)) {
        try {
          killProcessGroup(job.pgid, 'SIGKILL');
        } catch {
          // already gone, or not our process
        }
      }
    }
  }

  /**
   * Run one queued job if this worker is allowed to claim it.
   * The pump is the normal path; this remains for a direct re-entry after a terminal state.
   */
  async handleJob(jobId: string): Promise<void> {
    const existing = await this.store.getJob(jobId);
    if (!existing || existing.state !== 'queued') return;
    // A job of a session runs in the slot of its session, through the session runner.
    if (existing.sessionId) return;
    const worker = await this.store.getWorker(this.opts.workerId);
    if (worker && existing.requires.some((label) => !worker.labels.includes(label))) return;
    if (existing.targetWorkerId && existing.targetWorkerId !== this.opts.workerId) return;
    const now = Date.now();
    const claimed = await this.store.transition(jobId, ['queued'], 'assigned', {
      workerId: this.opts.workerId,
      attemptId: `attempt_${jobId}`,
      assignedAt: now,
      leaseExpiresAt: now + this.leaseMs,
    });
    if (!claimed.ok) return;
    await this.store.setWorkspaceAffinity(existing.workspaceId, this.opts.workerId);
    await this.runAssigned(jobId);
  }

  /** Stop the daemon. A second call waits for the first: the Redis clients close once. */
  stop(): Promise<void> {
    this.stopPromise ??= this.shutdown();
    return this.stopPromise;
  }

  private async shutdown(): Promise<void> {
    this.stopping = true;
    this.processing = false;
    this.wake?.();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    for (const stopRenew of this.renewals.values()) stopRenew();
    this.renewals.clear();
    // No teardown here: the service manager can kill this process at any time. The next start runs it.
    this.sessions.crash();
    for (const abort of this.aborts.values()) abort.abort('shutdown');
    const drained = (async () => {
      if (this.pumpPromise) await this.pumpPromise;
      await this.sessions.drain();
      await Promise.allSettled(this.running);
    })().catch(() => undefined);
    // With Redis down, the jobs wait for it forever. Past the bound, dropping the connections fails what still waits.
    await Promise.race([drained, delay(SHUTDOWN_DRAIN_MS, undefined, { ref: false })]);
    const clients = [this.sub, this.redis, this.logsRedis].filter((client) => client !== null);
    this.sub = null;
    // quit() waits for Redis, forever when it is down: give it a moment, then drop the connection.
    await Promise.allSettled(
      clients.map(async (client) => {
        await Promise.race([client.quit().catch(() => undefined), delay(QUIT_TIMEOUT_MS, undefined, { ref: false })]);
        client.disconnect();
      }),
    );
  }

  private async pump(): Promise<void> {
    while (this.processing) {
      let claimed = false;
      try {
        while (this.processing && this.inflight < this.capacity) {
          const job = await claimNextJob(this.store, this.opts.workerId, Date.now, this.heartbeatTtlMs, this.leaseMs);
          if (!job) break;
          claimed = true;
          this.launch(job);
        }
      } catch {
        claimed = false;
      }
      if (!this.processing) break;
      if (!claimed) await this.sleep(this.opts.pollMs ?? 80);
    }
  }

  private launch(job: JobRecord): void {
    this.inflight += 1;
    // After shutdown closes Redis, a run can still reject on it: nothing is left to tell.
    const run = this.runAssigned(job.id)
      .catch(() => undefined)
      .finally(() => {
        this.inflight -= 1;
        this.wake?.();
      });
    this.running.add(run);
    void run.finally(() => {
      this.running.delete(run);
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private async runAssigned(jobId: string): Promise<void> {
    const abort = new AbortController();
    this.aborts.set(jobId, abort);
    if (this.stopping) abort.abort('shutdown');
    const renew = setInterval(
      () => {
        void this.renew(jobId, abort).catch(() => undefined);
      },
      Math.max(50, Math.floor(this.leaseMs / 3)),
    );
    const stopRenew = () => clearInterval(renew);
    this.renewals.set(jobId, stopRenew);
    // The claim can end close to its lease on a slow link; do not wait a full interval.
    void this.renew(jobId, abort).catch(() => undefined);

    try {
      const job = await this.requireJob(jobId);
      if (job.cancelRequested) {
        await this.store.transition(jobId, ['assigned'], 'cancelled', {
          endedAt: Date.now(),
          error: 'cancelled',
        });
        return;
      }
      if (job.source) await this.noteLog(job.id, 'stderr', formatJobSource(job.source));
      const { mise } = await this.prepare(job);
      const running = await this.store.transition(jobId, ['assigned'], 'running', {
        startedAt: Date.now(),
        leaseExpiresAt: Date.now() + this.leaseMs,
      });
      if (!running.ok) return;

      const log = this.logWriter(job.id);
      const result = await runCommand({
        cwd: jobCwd(this.opts.dataDir, job),
        env: this.jobEnv(job.id, mise),
        timeoutMs: job.timeoutMs,
        graceMs: this.opts.graceMs ?? 2_000,
        abortSignal: abort.signal,
        secrets: secretsFromEnv(this.env),
        shell: mise ? { argv: miseExecArgv(jobShellArgv(job)) } : { command: job.command },
        jobId: job.id,
        onSpawn: (pgid) => {
          void this.store.setPgid(job.id, pgid);
        },
        onLog: (event) => log.write(event.stream, event.text),
      });

      await log.flush();
      if (job.artifactGlobs.length > 0) {
        await this.stopIfEnded(jobId, abort);
        await this.uploadJobArtifacts(job, jobCwd(this.opts.dataDir, job), abort.signal);
      }
      const latest = await this.store.getJob(jobId);
      if (!latest || isTerminal(latest.state)) return;
      const next = nextState(result, latest.cancelRequested);
      await this.store.transition(jobId, ['running'], next.state, {
        endedAt: Date.now(),
        exitCode: result.exitCode,
        error: next.error,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'job failed';
      await this.store.transition(jobId, ['assigned', 'running'], 'failed', {
        endedAt: Date.now(),
        error: message,
      });
    } finally {
      stopRenew();
      this.renewals.delete(jobId);
      this.aborts.delete(jobId);
    }
  }

  jobEnv(jobId: string, mise: boolean): NodeJS.ProcessEnv {
    const env = buildJobEnv(this.env, [], jobId);
    return mise ? miseEnv(env, this.opts.dataDir) : env;
  }

  private async prepare(job: JobRecord): Promise<{ mise: boolean }> {
    // The digest covers the whole snapshot, links included; the job runs in its work dir.
    const actual = await directoryDigest(resolveInside(this.opts.dataDir, job.snapshotRelPath));
    if (actual !== job.snapshotDigest) {
      throw new Error('snapshot digest mismatch');
    }
    return this.prepareTree(job, jobCwd(this.opts.dataDir, job));
  }

  /** mise tools and `node_modules` for a tree, with the log in `job`. A session tree uses it too. */
  async prepareTree(job: JobRecord, cwd: string, signal?: AbortSignal): Promise<{ mise: boolean }> {
    const mise = await this.useMise(job, cwd);
    if (mise) await this.miseInstall(job, cwd, signal);
    if (signal?.aborted) throw new Error('cancelled during preparation');
    const fingerprint = await fingerprintFromDirectory(cwd, await probeRuntime());
    const withMise = (argv: string[]) => (mise ? miseExecArgv(argv) : argv);
    const install =
      this.opts.install ??
      (async (dir: string, storeDir: string) => {
        const installed = await runCommand({
          cwd: dir,
          env: this.jobEnv(job.id, mise),
          timeoutMs: 15 * 60 * 1000,
          graceMs: this.opts.graceMs ?? 2_000,
          secrets: secretsFromEnv(this.env),
          abortSignal: signal,
          shell: { argv: withMise(['pnpm', 'install', '--frozen-lockfile', '--store-dir', storeDir]) },
        });
        return installed.exitCode ?? 1;
      });
    await ensureDependencies({
      snapshotDir: cwd,
      cacheDir: path.join(this.opts.dataDir, 'cache'),
      workspaceKey: job.workspaceId,
      fingerprint,
      install,
    });
    if (signal?.aborted) throw new Error('cancelled during preparation');
    return { mise };
  }

  /** Use mise only when the snapshot has a mise config and this worker has mise on `PATH`. */
  async useMise(job: JobRecord, cwd: string): Promise<boolean> {
    if (!(await hasMiseConfig(cwd))) return false;
    if (this.opts.labels.includes('mise')) return true;
    await this.noteLog(job.id, 'stderr', 'mise config found, but this worker has no mise; using worker tools');
    return false;
  }

  private async miseInstall(job: JobRecord, cwd: string, signal?: AbortSignal): Promise<void> {
    const log = this.logWriter(job.id);
    await this.noteLog(job.id, 'stderr', 'mise install');
    const result = await runCommand({
      cwd,
      env: this.jobEnv(job.id, true),
      timeoutMs: 15 * 60 * 1000,
      graceMs: this.opts.graceMs ?? 2_000,
      secrets: secretsFromEnv(this.env),
      shell: { argv: ['mise', 'install'] },
      abortSignal: signal,
      onLog: (event) => log.write(event.stream, event.text),
    });
    await log.flush();
    if (result.exitCode !== 0) {
      const message = `mise install failed with exit ${result.exitCode ?? 'null'}`;
      await this.noteLog(job.id, 'stderr', message);
      throw new Error(message);
    }
  }

  /** Abort a job that ended or was cancelled; a failed read leaves it running (the upload is best effort). */
  async stopIfEnded(jobId: string, abort: AbortController): Promise<void> {
    if (abort.signal.aborted) return;
    // A stop (shutdown, cancel) must not wait on a read that Redis may never answer.
    const job = await Promise.race([
      this.store.getJob(jobId).catch(() => undefined),
      once(abort.signal, 'abort').then(() => undefined),
    ]);
    if (job !== undefined) stopIfEnded(job, abort);
  }

  /**
   * Upload a job's artifacts from `cwd`, best effort: nothing here fails the job. Returns the files
   * not uploaded. A stop (cancel, lost lease, shutdown) or the ARTIFACT_UPLOAD_TIMEOUT_MS deadline
   * ends the walk, the upload and the per-file log lines at once, with one summary line instead.
   */
  async uploadJobArtifacts(job: JobRecord, cwd: string, signal: AbortSignal): Promise<SkippedFile[]> {
    // One write at a time (hundreds of files must not open hundreds of descriptors), and none fails the job.
    // A write gives up at `until`: a stuck log connection must not hold a stopped job.
    const write = (text: string, until: AbortSignal) => this.noteLog(job.id, 'stderr', text, until).catch(() => false);
    const deadline = AbortSignal.timeout(ARTIFACT_UPLOAD_TIMEOUT_MS);
    const stop = AbortSignal.any([signal, deadline]);
    const notUploaded: SkippedFile[] = [];
    // True when the stop came before every file got its line.
    const note = async (files: SkippedFile[]): Promise<boolean> => {
      for (const file of files) notUploaded.push(file); // not push(...files): too many arguments for a huge list
      for (const file of files) {
        if (stop.aborted) return true;
        // A stop that cut this line short also gets the summary.
        if (!(await write(skippedLine(file.path, file.reason), stop)) && stop.aborted) return true;
      }
      return false;
    };
    // True when the stop or the deadline cut the work short.
    const run = async (): Promise<boolean> => {
      const { files, skipped } = await collectArtifacts(cwd, job.artifactGlobs, ARTIFACT_MAX_BYTES, stop);
      if (stop.aborted) {
        for (const file of skipped) notUploaded.push(file);
        for (const file of files) notUploaded.push({ path: file.relPath, reason: 'upload_failed' });
        return true;
      }
      // Upload first: lines for skipped files on a slow log connection must not use up the deadline.
      if (files.length === 0) return note(skipped);
      const { apiUrl, workerToken } = this.opts;
      if (!apiUrl || !workerToken)
        return note([...skipped, ...files.map((file) => ({ path: file.relPath, reason: 'no_api' as const }))]);
      const { failed } = await uploadArtifacts({
        apiUrl,
        token: workerToken,
        jobId: job.id,
        files,
        continueOnError: true,
        signal: stop,
      });
      return note([...skipped, ...failed.map((file) => ({ path: file, reason: 'upload_failed' as const }))]);
    };
    let cutShort = false;
    try {
      cutShort = await run();
    } catch (err) {
      await write(
        `artifacts not uploaded: ${err instanceof Error ? err.message : String(err)}`,
        AbortSignal.timeout(LATE_LINE_MS),
      );
    }
    const late = AbortSignal.timeout(LATE_LINE_MS);
    if (cutShort && signal.aborted)
      await write(`artifacts not uploaded: the job was stopped (${String(signal.reason)})`, late);
    else if (cutShort) await write('artifacts not uploaded: the upload took longer than 10 minutes', late);
    return notUploaded;
  }

  /** Writes log lines without waiting; `flush` waits for all of them, so a job ends with its full log. */
  logWriter(jobId: string): {
    write: (stream: 'stdout' | 'stderr', text: string) => void;
    flush: () => Promise<void>;
  } {
    const pending = new Set<Promise<void>>();
    return {
      write: (stream, text) => {
        const write: Promise<void> = this.noteLog(jobId, stream, text)
          .catch(() => undefined)
          .then(() => {
            pending.delete(write);
          });
        pending.add(write);
      },
      flush: async () => {
        await Promise.all(pending);
      },
    };
  }

  /** Best effort: a Redis failure loses the line from the job log, never the job, and the worker's file keeps it. */
  /** True when the line reached the job log. */
  async noteLog(jobId: string, stream: 'stdout' | 'stderr', text: string, signal?: AbortSignal): Promise<boolean> {
    // First, before any await: the lines of a job get their offsets in the order they were written.
    const appended = await this.logWrite(this.logs.appendLog(jobId, stream, text), signal);
    const dir = path.join(this.opts.dataDir, 'logs', jobId);
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, stream === 'stdout' ? 'stdout.log' : 'stderr.log'), `${text}\n`);
    // Unknown when Redis fails: keep the file for the default time rather than forever.
    const read = appended ? await this.logWrite(this.logs.getJob(jobId), signal) : null;
    const job = read ? read.value : { retentionUntil: 0 };
    if (job) {
      await writeRetention(
        this.opts.dataDir,
        'logs',
        jobId,
        job.retentionUntil || Date.now() + (this.opts.retentionMs ?? DEFAULT_RETENTION_MS),
      );
    }
    return appended !== null;
  }

  /**
   * The result of a call on the log connection, or null when it failed or passed its deadline. A late
   * call is on a connection that stopped answering, which ioredis does not notice: start a new one.
   * `signal` gives up on the call sooner (null), without resetting the connection.
   */
  private async logWrite<T>(call: Promise<T>, signal?: AbortSignal): Promise<{ value: T } | null> {
    const cancel = new AbortController();
    const timeout = delay(this.opts.logWriteTimeoutMs ?? LOG_WRITE_TIMEOUT_MS, TIMED_OUT, {
      ref: false,
      signal: signal ? AbortSignal.any([cancel.signal, signal]) : cancel.signal,
    }).catch(() => null);
    const result = await Promise.race([
      call.then(
        (value) => ({ value }),
        () => null,
      ),
      timeout,
    ]);
    cancel.abort();
    if (result !== TIMED_OUT) return result;
    if (this.logsRedis.status === 'ready') this.logsRedis.disconnect(true);
    return null;
  }

  private async renew(jobId: string, abort: AbortController): Promise<void> {
    const renewed = await this.store.renewLease(jobId, this.opts.workerId, Date.now() + this.leaseMs);
    if (!renewed.ok) {
      abort.abort(renewed.state === 'cancelled' ? 'cancel' : 'lease');
      return;
    }
    const job = await this.store.getJob(jobId);
    if (job?.cancelRequested) abort.abort('cancel');
  }

  private async heartbeatOnce(): Promise<void> {
    await this.store.upsertWorker({
      id: this.opts.workerId,
      hostname: this.opts.hostname ?? 'localhost',
      os: process.platform,
      arch: process.arch,
      labels: this.opts.labels,
      capacity: this.capacity,
      lastSeen: Date.now(),
      sshHost: this.opts.sshHost ?? null,
    });
  }

  private async subscribe(): Promise<void> {
    this.sub = new IORedis(this.opts.redisUrl, { maxRetriesPerRequest: null });
    this.sub.on('error', (err: Error) => this.redisError(err));
    await this.sub.subscribe(this.store.k('events'));
    this.sub.on('message', (_channel: string, message: string) => {
      let event: JobEvent;
      try {
        event = JSON.parse(message) as JobEvent;
      } catch {
        return;
      }
      if (event.type === 'cancel') {
        this.aborts.get(event.jobId)?.abort('cancel');
      }
      if (event.type === 'state' && event.state === 'queued') {
        this.wake?.();
        this.sessions.wake();
      }
      if (event.type === 'session' && event.workerId === this.opts.workerId) {
        this.sessions.wake();
      }
    });
  }

  /**
   * ioredis reconnects by itself. Without a listener it prints a stack trace
   * for each attempt; print one line, and again only when the error changes
   * or a minute has passed.
   */
  private redisError(err: Error): void {
    // The local port in "connect EHOSTUNREACH a:6379 - Local (b:56921)" changes on each try.
    const message = err.message.replace(/ - Local \(.*\)$/, '');
    const now = Date.now();
    if (message === this.lastRedisError && now - this.lastRedisErrorAt < 60_000) return;
    this.lastRedisError = message;
    this.lastRedisErrorAt = now;
    process.stderr.write(`redis: ${message}\n`);
  }

  private async requireJob(id: string): Promise<JobRecord> {
    const job = await this.store.getJob(id);
    if (!job) throw new Error(`missing job ${id}`);
    return job;
  }
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const daemon = new Daemon(opts);
  await daemon.start();
  return daemon;
}

/** The job shell under `mise exec`, with the job marker as `$0` like the plain path. */
/** Where the job runs: the snapshot root, or its main tree when the snapshot has links. */
export function jobCwd(dataDir: string, job: JobRecord): string {
  return resolveInside(dataDir, path.posix.join(job.snapshotRelPath, job.snapshotWorkDir ?? ''));
}

function jobShellArgv(job: JobRecord): string[] {
  const spec = buildShellSpawn(job.command, job.id);
  return [spec.file, ...spec.args];
}
