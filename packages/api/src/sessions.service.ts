import { Inject, Injectable } from '@nestjs/common';
import {
  AppError,
  backgroundNames,
  claimBackgroundName,
  createId,
  createSessionInSlot,
  getSession,
  isFinalSession,
  isTerminal,
  JobStore,
  listSessionJobs,
  publishSession,
  sessionGoneReason,
  sessionLockName,
  updateSession,
  type JobRecord,
  type JobSource,
  type Principal,
  type SessionIgnore,
  type SessionRecord,
  type SnapshotRecord,
} from '@testbox/shared';
import { JobsService } from './jobs.service';
import { APP_OPTIONS, JOB_STORE, type AppOptions } from './options';

export const SESSION_IDLE_MS = { min: 60_000, max: 60 * 60_000, default: 10 * 60_000 };
export const SESSION_MAX_MS = { min: 5 * 60_000, max: 24 * 60 * 60_000, default: 2 * 60 * 60_000 };
/** The time a setup or teardown command can run. */
export const SESSION_SETUP_TIMEOUT_MS = 30 * 60_000;
/** Background execs of one session that can run at the same time. */
export const SESSION_MAX_BACKGROUND = 8;

export interface CreateSessionInput {
  workspaceId: string;
  snapshotId: string;
  targetWorkerId: string;
  profile: string;
  requires: string[];
  setup: string | null;
  teardown: string | null;
  idleMs?: number;
  maxMs?: number;
  ignore: SessionIgnore;
  source?: JobSource;
}

export interface ExecInput {
  command: string;
  timeoutMs?: number;
  pull?: string[];
  background?: string;
  snapshotId?: string;
}

/** The view of a session for its owner. It never has the session env: that stays on the worker. */
export interface SessionView {
  session: SessionRecord;
  background: { name: string; jobId: string; state: string | null }[];
  /** Where the CLI syncs for `exec --sync`: the session's worker, never another one. */
  worker: { id: string; sshHost: string | null };
}

/** 404 for an unknown session or one of another user, the same answer for both. */
function notFound(): AppError {
  return new AppError('SESSION_GONE', 'no session with this id', 404, 'not_found');
}

/**
 * The timeout of an exec. A background process lives as long as the session can;
 * a foreground exec has its own timeout, 30 minutes by default.
 */
export function execTimeoutMs(
  session: Pick<SessionRecord, 'expiresAt'>,
  input: { background?: string; timeoutMs?: number },
  now: number,
): number {
  if (input.background) return Math.max(1000, session.expiresAt - now);
  return input.timeoutMs ?? 30 * 60_000;
}

function gone(session: SessionRecord): AppError {
  const reason = sessionGoneReason(session);
  const detail = session.error ? ` (${session.error})` : '';
  const what = isFinalSession(session.state) ? `the session is ${session.state}${detail}` : 'the session is stopping';
  return new AppError('SESSION_GONE', what, 410, reason);
}

@Injectable()
export class SessionsService {
  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    @Inject(JobsService) private readonly jobs: JobsService,
    @Inject(APP_OPTIONS) private readonly options: AppOptions,
  ) {}

  async create(owner: Principal, input: CreateSessionInput): Promise<{ session: SessionRecord; setupJobId: string }> {
    const workspace = await this.jobs.getWorkspace(input.workspaceId, owner.id);
    const snapshot = await this.ownSnapshot(owner.id, workspace.id, input.snapshotId);
    const now = Date.now();
    const idleMs = input.idleMs ?? SESSION_IDLE_MS.default;
    const maxMs = input.maxMs ?? SESSION_MAX_MS.default;
    const id = createId('sess');
    const setup = this.jobs.buildJob(
      owner.id,
      workspace.id,
      snapshot,
      {
        command: input.setup ?? 'true',
        profile: null,
        artifactGlobs: [],
        requires: input.requires,
        targetWorkerId: input.targetWorkerId,
        priority: 0,
        timeoutMs: SESSION_SETUP_TIMEOUT_MS,
      },
      input.source ?? null,
      { sessionId: id, sessionSync: false, sessionBackground: null },
    );
    const session: SessionRecord = {
      id,
      ownerId: owner.id,
      workspaceId: workspace.id,
      workerId: input.targetWorkerId,
      profile: input.profile,
      requires: input.requires,
      state: 'starting',
      reason: null,
      error: null,
      idleMs,
      maxMs,
      createdAt: now,
      claimedAt: null,
      expiresAt: now + maxMs,
      idleExpiresAt: null,
      leaseExpiresAt: now + this.options.leaseMs,
      stopRequested: false,
      snapshotId: snapshot.id,
      workDir: snapshot.workDir ?? null,
      syncedAt: now,
      ignore: input.ignore,
      setupJobId: setup.id,
      teardownJobId: null,
      teardown: input.teardown,
      endedAt: null,
      cleanedAt: null,
      retentionUntil: now + maxMs + this.options.retentionMs,
    };
    const placed = await createSessionInSlot(this.store, session, setup, Date.now, this.options.heartbeatTtlMs);
    if (!placed.ok) {
      throw new AppError(placed.code, placed.message, 503, placed.reason);
    }
    await this.store.audit({ at: now, actorId: owner.id, action: 'session.create', subject: id });
    return { session, setupJobId: setup.id };
  }

  async get(ownerId: string, id: string): Promise<SessionView> {
    const session = await this.own(ownerId, id);
    const names = await backgroundNames(this.store, id);
    const background = [];
    for (const [name, jobId] of Object.entries(names)) {
      background.push({ name, jobId, state: (await this.store.getJob(jobId))?.state ?? null });
    }
    const worker = await this.store.getWorker(session.workerId);
    return { session, background, worker: { id: session.workerId, sshHost: worker?.sshHost ?? null } };
  }

  /** Queue a command in the session. Under the session lock, so a stop never misses a new exec. */
  async exec(owner: Principal, id: string, input: ExecInput): Promise<JobRecord> {
    return this.store.withLock(sessionLockName(id), async () => {
      const session = await this.own(owner.id, id);
      if (isFinalSession(session.state) || session.state === 'stopping' || session.stopRequested) throw gone(session);
      // At its max life the worker ends the session: an exec from now on would only be cancelled.
      if (Date.now() >= session.expiresAt) {
        throw new AppError('SESSION_GONE', 'the session reached its max life', 410, 'expired');
      }
      const sync = input.snapshotId !== undefined;
      const snapshot = await this.ownSnapshot(owner.id, session.workspaceId, input.snapshotId ?? session.snapshotId);
      const background = input.background ?? null;
      if (background && (sync || (input.pull?.length ?? 0) > 0)) {
        throw new AppError('BAD_REQUEST', 'a background exec takes no snapshot and no pull', 400);
      }
      const timeoutMs = execTimeoutMs(session, input, Date.now());
      const job = this.jobs.buildJob(
        owner.id,
        session.workspaceId,
        snapshot,
        {
          command: input.command,
          profile: null,
          artifactGlobs: input.pull ?? [],
          requires: session.requires,
          targetWorkerId: session.workerId,
          priority: 0,
          timeoutMs,
        },
        null,
        { sessionId: id, sessionSync: sync, sessionBackground: background },
      );
      if (background) {
        const running = (await listSessionJobs(this.store, id)).filter(
          (entry) => entry.sessionBackground && !isTerminal(entry.state),
        );
        if (running.length >= SESSION_MAX_BACKGROUND) {
          throw new AppError('CONFLICT', `a session runs at most ${SESSION_MAX_BACKGROUND} background execs`, 409);
        }
        if (!(await claimBackgroundName(this.store, id, background, job.id))) {
          throw new AppError('CONFLICT', `a background exec named ${background} still runs in this session`, 409);
        }
      }
      // First in, first out: an exec queued in the same millisecond as the last one still comes after it.
      const last = Math.max(0, ...(await listSessionJobs(this.store, id)).map((entry) => entry.createdAt));
      job.createdAt = Math.max(job.createdAt, last + 1);
      await this.store.createJob(job);
      await publishSession(this.store, session);
      return job;
    });
  }

  /** Ask the worker to stop the session. A session that is already final is returned as it is. */
  async stop(owner: Principal, id: string): Promise<SessionRecord> {
    return this.store.withLock(sessionLockName(id), async () => {
      const session = await this.own(owner.id, id);
      if (isFinalSession(session.state)) return session;
      await updateSession(this.store, id, { stopRequested: true });
      const updated = (await getSession(this.store, id)) ?? session;
      await publishSession(this.store, updated);
      await this.store.audit({ at: Date.now(), actorId: owner.id, action: 'session.stop', subject: id });
      return updated;
    });
  }

  private async own(ownerId: string, id: string): Promise<SessionRecord> {
    const session = await getSession(this.store, id);
    if (!session || session.ownerId !== ownerId) throw notFound();
    return session;
  }

  private async ownSnapshot(ownerId: string, workspaceId: string, snapshotId: string): Promise<SnapshotRecord> {
    const snapshot = await this.store.getSnapshot(snapshotId);
    if (!snapshot || snapshot.ownerId !== ownerId) throw new AppError('NOT_FOUND', 'snapshot not found', 404);
    if (snapshot.workspaceId !== workspaceId) {
      throw new AppError('CONFLICT', 'the snapshot is of another workspace than the session', 409);
    }
    return snapshot;
  }
}
