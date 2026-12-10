import { mkdir, writeFile } from 'fs/promises';
import path from 'path';
import {
  ExitCode,
  exitCodeForSessionJob,
  isFinalSession,
  isTerminal,
  loadRepoConfig,
  quoteShellArg,
  sessionGoneReason,
  type JobState,
} from '@testbox/shared';
import { CliApiError, type HttpApi, type JobPayload, type SessionView } from './api-client';
import { readWorkspaceState, type UserConfig } from './config-store';
import { jobLinkNames, profileOrThrow, TestboxApp, UsageError, type CommonFlags, type LoadedConfig } from './commands';
import { watchDetach } from './interrupt';
import { parseLinkFlags, resolveLinks, type LinkedCheckout } from './links';
import { withSnapshotLocks } from './lock';
import type { Output, Summary } from './output';
import { RemoteUnavailable } from './remote';

export interface SessionStartFlags extends CommonFlags {
  idleTimeout?: string;
  maxLife?: string;
}

export interface ExecFlags {
  sync?: boolean;
  link?: string[];
  pull?: string[];
  timeout?: string;
  background?: boolean;
  name?: string;
  quiet?: boolean;
  sshHost?: string;
}

/** The hint of exit 11 when the worker is up but all its slots are in use (decision D4). */
export const NO_SLOT_HINT = 'all slots are in use: wait, or see testbox workers';

/** How long `session stop` waits for the teardown before it returns. */
const STOP_WAIT_MS = 5 * 60_000;
/** How long `exec --background` waits for its process to start. */
const BACKGROUND_WAIT_MS = 60_000;

/**
 * `testbox session start|status|stop|logs` and `testbox exec`. A session keeps a worker slot and a folder
 * between commands; each exec is a job of the session, with its own log, exit code, and pulled files.
 */
export class SessionApp extends TestboxApp {
  async sessionStart(flags: SessionStartFlags): Promise<number> {
    const output = this.out(flags);
    try {
      const loaded = await loadRepoConfig(this.io.cwd);
      const profileName = flags.profile ?? '';
      const profile = profileOrThrow(loaded, profileName);
      const idleMs = secondsFlag(flags.idleTimeout, '--idle-timeout') ?? toMs(profile.idleTimeout);
      const maxMs = secondsFlag(flags.maxLife, '--max-life') ?? toMs(profile.maxLife);
      const configDir = path.dirname(loaded.file);
      const links = await this.linksOf(loaded, profileName, flags.link);
      const user = (await this.requireUser(false)) as UserConfig;
      const api = this.api(user);
      // A SIGTERM during the sync and snapshot is kept: the session starts, then the CLI detaches.
      const watch = watchDetach(this.io.signals);
      let created: Awaited<ReturnType<HttpApi['createSession']>>;
      try {
        created = await withSnapshotLocks([configDir, ...links.map((link) => link.dir)], async () => {
          const snapped = await this.syncAndSnapshot({ loaded, links, user, api, profile, flags, output });
          if (!snapped.worker) {
            throw new RemoteUnavailable('no worker with these labels has an SSH host; run testbox doctor');
          }
          return api.createSession({
            workspaceId: snapped.state.id,
            snapshotId: snapped.snapshotId,
            targetWorkerId: snapped.worker.id,
            profile: profileName,
            requires: profile.requires,
            setup: profile.setup ?? null,
            teardown: profile.teardown ?? null,
            idleMs,
            maxMs,
            ignore: {
              main: loaded.config.ignore,
              links: links.map((link) => ({ name: link.name, ignore: link.loaded.config.ignore })),
            },
            source: snapped.source,
          });
        });
      } catch (err) {
        watch.dispose();
        throw err;
      }
      const { session, setupJobId } = created;
      output.event({ type: 'session', sessionId: session.id, state: session.state, workerId: session.workerId });
      if (!this.json) output.info(`session ${session.id} on ${session.workerId}: setup runs`);
      const followed = await this.followStream(api, setupJobId, output, this.logFile(configDir, setupJobId), watch);
      if (!followed.terminal) {
        output.summary({
          sessionId: session.id,
          jobId: setupJobId,
          state: 'detached',
          exitCode: null,
          exit: ExitCode.Pass,
          logFile: followed.submitDetached ? undefined : followed.logFile,
          hint: `the setup continues on the worker: testbox session status ${session.id}`,
        });
        return ExitCode.Pass;
      }
      const setupPassed = followed.terminal.state === 'succeeded';
      // After a failed setup the worker runs the teardown, then sets the final state: wait for it.
      const view = setupPassed ? await api.getSession(session.id) : await this.waitFinal(api, session.id);
      const { exit, reason } = exitCodeForSessionJob(followed.terminal.state as JobState, followed.terminal.error);
      // The worker sets `ready` just after the setup job ends; do not report the short gap as `starting`.
      const state = isFinalSession(view.session.state) || !setupPassed ? view.session.state : 'ready';
      const setupFailed = followed.terminal.state === 'failed';
      output.summary({
        ...sessionFields(view),
        state,
        jobId: setupJobId,
        exitCode: followed.terminal.exitCode,
        error: setupPassed ? null : (view.session.error ?? followed.terminal.error),
        exit,
        ...(reason ? { reason } : {}),
        logFile: followed.logFile,
        // A failed setup is the setup command; a cancel, a timeout, or a gone session keeps the hint of its exit.
        ...(setupFailed ? { hint: 'the setup failed: read the log of the setup job and fix the setup command' } : {}),
      });
      return exit;
    } catch (err) {
      return this.sessionFail(output, err);
    }
  }

  async exec(sessionId: string, words: string[], flags: ExecFlags): Promise<number> {
    const output = this.out({ quiet: flags.quiet });
    try {
      if (words.length === 0) throw new UsageError('pass the command after --: testbox exec <session-id> -- <command>');
      // One argument is a shell line as it is; more arguments are one command, each argument quoted.
      const command = words.length === 1 ? words[0]! : words.map((word) => quoteShellArg(word)).join(' ');
      const pull = flags.pull ?? [];
      if (flags.background && !flags.name) throw new UsageError('--background needs --name <name>');
      if (flags.name && !flags.background) throw new UsageError('--name is only for --background');
      if (flags.background && (flags.sync || pull.length > 0)) {
        throw new UsageError('a background exec takes no --sync and no --pull: run them in a foreground exec');
      }
      const timeoutMs = flags.timeout ? this.timeoutMs({ timeout: flags.timeout }) : undefined;
      const user = (await this.requireUser(false)) as UserConfig;
      const api = this.api(user);
      // From here a SIGTERM (a tool's time limit) is kept: the sync and the submit finish, then the CLI detaches.
      const watch = watchDetach(this.io.signals);
      let job: JobPayload;
      let snapshotId: string | undefined;
      try {
        snapshotId = flags.sync ? await this.syncForExec(api, user, sessionId, flags, output) : undefined;
        ({ job } = await api.execSession(sessionId, {
          command,
          timeoutMs,
          pull: pull.length > 0 ? pull : undefined,
          background: flags.background ? flags.name : undefined,
          snapshotId,
        }));
      } catch (err) {
        watch.dispose();
        throw err;
      }
      output.event({ type: 'status', state: job.state, jobId: job.id, sessionId });
      if (flags.background) {
        try {
          return await this.backgroundStarted(api, sessionId, job, flags.name!, output, watch);
        } finally {
          watch.dispose();
        }
      }
      const configDir = await this.configDirOrNull();
      const log = configDir ? this.logFile(configDir, job.id) : null;
      const followed = await this.followStream(api, job.id, output, log, watch);
      if (!followed.terminal) {
        output.summary({
          sessionId,
          jobId: job.id,
          state: 'detached',
          exitCode: null,
          exit: ExitCode.Pass,
          logFile: followed.submitDetached ? undefined : followed.logFile,
          hint: `the exec continues in the session: testbox logs ${job.id} --follow, or testbox status ${job.id}`,
        });
        return ExitCode.Pass;
      }
      const { job: final } = await api.getJob(job.id);
      const files = pull.length > 0 ? await this.download(api, sessionId, job.id) : [];
      const view = await api.getSession(sessionId).catch(() => null);
      const { exit, reason } = exitCodeForSessionJob(final.state, final.error);
      output.summary({
        sessionId,
        jobId: job.id,
        state: final.state,
        exitCode: final.exitCode,
        error: final.error,
        exit,
        ...(reason ? { reason } : {}),
        waitedMs: waited(final),
        // Applied by the worker, not only sent: a sync that failed on the worker (exit 10) is not synced.
        synced: snapshotId !== undefined && view?.session.snapshotId === snapshotId,
        snapshot: view?.session.snapshotId ?? null,
        syncedAt: view?.session.syncedAt ?? null,
        files,
        skipped: final.skipped ?? [],
        logFile: followed.logFile,
      });
      return exit;
    } catch (err) {
      return this.sessionFail(output, err, sessionId);
    }
  }

  async sessionStatus(sessionId: string): Promise<number> {
    const output = this.out();
    try {
      const user = (await this.requireUser(false)) as UserConfig;
      const view = await this.api(user).getSession(sessionId);
      output.summary({ ...sessionFields(view), exitCode: 0, exit: ExitCode.Pass, background: view.background });
      return ExitCode.Pass;
    } catch (err) {
      return this.sessionFail(output, err, sessionId);
    }
  }

  async sessionStop(sessionId: string): Promise<number> {
    const output = this.out();
    try {
      const user = (await this.requireUser(false)) as UserConfig;
      const api = this.api(user);
      const { session } = await api.stopSession(sessionId);
      const already = isFinalSession(session.state);
      if (!this.json) {
        output.info(
          already
            ? `session ${sessionId} already ended (${session.state})`
            : `session ${sessionId}: the worker ends it and runs its teardown`,
        );
      }
      // Stream the teardown log, then wait for the final state: the slot is free when this command returns.
      const view = already ? await api.getSession(sessionId) : await this.waitFinal(api, sessionId, output);
      const done = isFinalSession(view.session.state);
      output.summary({
        ...sessionFields(view),
        state: done ? view.session.state : 'stopping',
        exitCode: 0,
        exit: ExitCode.Pass,
        ...(done ? {} : { hint: `the worker still runs the teardown: testbox session status ${sessionId}` }),
      });
      return ExitCode.Pass;
    } catch (err) {
      return this.sessionFail(output, err, sessionId);
    }
  }

  async sessionLogs(sessionId: string, name: string, follow: boolean): Promise<number> {
    const output = this.out();
    let jobId: string | undefined;
    try {
      const user = (await this.requireUser(false)) as UserConfig;
      const view = await this.api(user).getSession(sessionId);
      jobId = view.background.find((entry) => entry.name === name)?.jobId;
      if (!jobId) {
        const names = view.background.map((entry) => entry.name);
        throw new UsageError(
          `no background exec named ${name} in session ${sessionId}${names.length ? `; the names are: ${names.join(', ')}` : ''}`,
        );
      }
    } catch (err) {
      return this.sessionFail(output, err, sessionId);
    }
    return this.logs(jobId, follow);
  }

  /**
   * Wait until the session is final (at most 5 minutes). With `output`, stream the log of its teardown
   * job on the way, and write it to `.testbox/logs/<job-id>.log` when this is a checkout with testbox.yml.
   */
  private async waitFinal(api: HttpApi, sessionId: string, output?: Output): Promise<SessionView> {
    const deadline = Date.now() + STOP_WAIT_MS;
    let view = await api.getSession(sessionId);
    let followed = false;
    while (!isFinalSession(view.session.state) && Date.now() < deadline) {
      const teardown = view.session.teardownJobId;
      if (output && teardown && !followed) {
        followed = true;
        const configDir = await this.configDirOrNull();
        await this.followStream(api, teardown, output, configDir ? this.logFile(configDir, teardown) : null);
      } else {
        await delay(500);
      }
      view = await api.getSession(sessionId);
    }
    return view;
  }

  /** The snapshot for `exec --sync`: this checkout, synced to the worker of the session, never another one. */
  private async syncForExec(
    api: HttpApi,
    user: UserConfig,
    sessionId: string,
    flags: ExecFlags,
    output: Output,
  ): Promise<string> {
    const view = await api.getSession(sessionId);
    if (isFinalSession(view.session.state) || view.session.state === 'stopping' || view.session.stopRequested) {
      const reason = sessionGoneReason(view.session);
      throw new CliApiError(`the session is ${view.session.state}`, 'SESSION_GONE', 410, reason);
    }
    const loaded = await loadRepoConfig(this.io.cwd);
    const configDir = path.dirname(loaded.file);
    const state = await readWorkspaceState(configDir);
    if (!state || state.configDir !== configDir || state.id !== view.session.workspaceId) {
      throw new UsageError(
        `this checkout is not the workspace of session ${sessionId}: run exec --sync in the checkout that started it`,
      );
    }
    const profile = profileOrThrow(loaded, view.session.profile);
    const links = await this.linksOf(loaded, view.session.profile, flags.link);
    assertSameLayout(view, loaded, links);
    if (!view.worker.sshHost)
      throw new RemoteUnavailable(`worker ${view.worker.id} has no SSH host; run testbox doctor`);
    const worker = { id: view.worker.id, sshHost: view.worker.sshHost };
    const snapped = await withSnapshotLocks([configDir, ...links.map((link) => link.dir)], () =>
      this.syncAndSnapshot({ loaded, links, user, api, profile, flags: { sshHost: flags.sshHost }, output }, worker),
    );
    return snapped.snapshotId;
  }

  private async linksOf(loaded: LoadedConfig, profileName: string, linkFlags?: string[]): Promise<LinkedCheckout[]> {
    const configDir = path.dirname(loaded.file);
    const profile = profileOrThrow(loaded, profileName);
    const overrides = parseLinkFlags(linkFlags, this.io.cwd);
    const names = jobLinkNames(loaded.config.project, profileName, profile, overrides);
    return resolveLinks(configDir, loaded.config.project, names, overrides);
  }

  /** Wait until a background exec runs (or ends at once), then return. It continues in the session. */
  private async backgroundStarted(
    api: HttpApi,
    sessionId: string,
    job: JobPayload,
    name: string,
    output: Output,
    watch: { requested: () => boolean },
  ): Promise<number> {
    const deadline = Date.now() + BACKGROUND_WAIT_MS;
    let current = job;
    // A SIGTERM stops the wait, not the process: the summary below says it runs in the background.
    while (current.state !== 'running' && !isTerminal(current.state) && Date.now() < deadline && !watch.requested()) {
      await delay(200);
      current = (await api.getJob(job.id)).job;
    }
    if (isTerminal(current.state)) {
      const { exit, reason } = exitCodeForSessionJob(current.state, current.error);
      output.summary({
        sessionId,
        jobId: job.id,
        name,
        state: current.state,
        exitCode: current.exitCode,
        error: current.error,
        exit,
        ...(reason ? { reason } : {}),
      });
      return exit;
    }
    output.summary({
      sessionId,
      jobId: job.id,
      name,
      state: 'background',
      exitCode: null,
      exit: ExitCode.Pass,
      hint: `it runs until it exits or the session ends: testbox session logs ${sessionId} ${name} --follow`,
    });
    return ExitCode.Pass;
  }

  /** Download the pulled files of an exec into `.testbox/<session id>/`. */
  private async download(api: HttpApi, sessionId: string, jobId: string): Promise<{ path: string; local: string }[]> {
    const dest = path.join(this.io.cwd, '.testbox', sessionId);
    const files: { path: string; local: string }[] = [];
    for (const file of await api.listArtifacts(jobId)) {
      const bytes = await api.downloadArtifact(jobId, file.path);
      const target = path.join(dest, file.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, bytes);
      files.push({ path: file.path, local: path.relative(this.io.cwd, target) });
    }
    return files;
  }

  private async configDirOrNull(): Promise<string | null> {
    try {
      return path.dirname((await loadRepoConfig(this.io.cwd)).file);
    } catch {
      return null;
    }
  }

  /**
   * A failure of a session command. A gone session exits 22 with its `reason`; a request the API refuses
   * as wrong (400, 409) exits 2; a busy worker at `session start` exits 11 with its own hint.
   */
  private sessionFail(output: Output, err: unknown, sessionId?: string): number {
    if (err instanceof CliApiError) {
      const base: Summary = { state: 'error', exitCode: null, error: err.message, exit: ExitCode.JobFailed };
      if (sessionId) base.sessionId = sessionId;
      if (err.code === 'SESSION_GONE') {
        output.summary({ ...base, exit: ExitCode.SessionGone, reason: err.reason ?? 'not_found' });
        if (!this.json) output.info(`session ${sessionId ?? ''} is gone (${err.reason ?? 'not_found'})`);
        return ExitCode.SessionGone;
      }
      if (err.code === 'NO_WORKER' && err.reason === 'no_slot') {
        output.summary({ ...base, exit: ExitCode.NoWorker, hint: NO_SLOT_HINT, canStartNow: false });
        return ExitCode.NoWorker;
      }
      if (err.status === 400 || err.status === 409) {
        output.summary({ ...base, exit: ExitCode.Usage });
        return ExitCode.Usage;
      }
    }
    return this.fail(output, err);
  }
}

/**
 * `exec --sync` sends the trees and the ignore lists of now; the worker applies them with the layout and
 * the ignore lists of the session start. When they differ, `rsync --delete` would remove files that the
 * session made, or put the main tree in the wrong folder. Refuse the call instead (exit 2).
 */
function assertSameLayout(view: SessionView, loaded: LoadedConfig, links: LinkedCheckout[]): void {
  const stored = view.session.ignore;
  const before = stored.links.map((link) => link.name).sort();
  const now = links.map((link) => link.name).sort();
  if (before.join('\0') !== now.join('\0')) {
    throw new UsageError(
      `the links changed since session ${view.session.id} started (then: ${before.join(', ') || 'none'}; now: ${now.join(', ') || 'none'}): start a new session`,
    );
  }
  const changed: string[] = [];
  if (!sameList(stored.main, loaded.config.ignore)) changed.push(loaded.config.project);
  for (const link of links) {
    const then = stored.links.find((entry) => entry.name === link.name)?.ignore ?? [];
    if (!sameList(then, link.loaded.config.ignore)) changed.push(link.name);
  }
  if (changed.length > 0) {
    throw new UsageError(
      `the ignore list of ${changed.join(', ')} changed since session ${view.session.id} started: restore it, or start a new session`,
    );
  }
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function sessionFields(view: SessionView): Summary {
  const session = view.session;
  return {
    sessionId: session.id,
    state: session.state,
    exitCode: null,
    exit: ExitCode.Pass,
    workerId: session.workerId,
    snapshot: session.snapshotId,
    syncedAt: session.syncedAt,
    idleExpiresAt: session.idleExpiresAt,
    expiresAt: session.expiresAt,
    ...(session.reason ? { reason: session.reason } : {}),
    ...(session.error ? { error: session.error } : {}),
  };
}

/** The time an exec waited in the queue of its session: from its creation to its start. */
function waited(job: JobPayload): number | null {
  if (job.createdAt === undefined || job.startedAt === undefined || job.startedAt === null) return null;
  return Math.max(0, job.startedAt - job.createdAt);
}

function secondsFlag(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new UsageError(`invalid ${flag}: pass a number of seconds above 0`);
  return Math.round(seconds * 1000);
}

function toMs(seconds: number | undefined): number | undefined {
  return seconds === undefined ? undefined : seconds * 1000;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
