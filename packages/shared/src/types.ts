import type { JobSource } from './source';
import type { JobState } from './states';

export type PrincipalRole = 'admin' | 'user' | 'worker';

export interface Principal {
  id: string;
  role: PrincipalRole;
  name: string;
}

export interface UserRecord {
  id: string;
  name: string;
  role: Exclude<PrincipalRole, 'worker'>;
  createdAt: number;
}

export interface WorkerRecord {
  id: string;
  hostname: string;
  os: string;
  arch: string;
  labels: string[];
  capacity: number;
  lastSeen: number;
  /** SSH destination for Mutagen, for example `testbox@builder-1`. */
  sshHost: string | null;
}

export interface WorkspaceRecord {
  id: string;
  project: string;
  ownerId: string;
  stagingRel: string;
  createdAt: number;
}

export interface SnapshotRecord {
  id: string;
  workspaceId: string;
  ownerId: string;
  relPath: string;
  digest: string;
  /** The folder of the main tree in the snapshot (the job cwd). Set only when the snapshot has links. */
  workDir?: string;
  createdAt: number;
}

export interface JobRecord {
  id: string;
  workspaceId: string;
  snapshotId: string;
  snapshotRelPath: string;
  snapshotDigest: string;
  /** The job cwd inside the snapshot; null when the snapshot root is the cwd (no links). */
  snapshotWorkDir: string | null;
  ownerId: string;
  command: string;
  profile: string | null;
  artifactGlobs: string[];
  requires: string[];
  priority: number;
  timeoutMs: number;
  state: JobState;
  createdAt: number;
  assignedAt: number | null;
  startedAt: number | null;
  endedAt: number | null;
  workerId: string | null;
  /** When set, only this worker may run the job (the snapshot lives on its disk). */
  targetWorkerId: string | null;
  /** The checkout the CLI sent the job from; null for jobs without it. */
  source: JobSource | null;
  attemptId: string | null;
  exitCode: number | null;
  error: string | null;
  cancelRequested: boolean;
  leaseExpiresAt: number | null;
  pgid: number | null;
  retentionUntil: number;
  queueKey: string;
  /** The session this job runs in (setup, exec, or teardown); null for a normal job. */
  sessionId: string | null;
  /** An exec that applies its snapshot to the session tree before the command runs. */
  sessionSync: boolean;
  /** The name of a background exec; null for a foreground one. */
  sessionBackground: string | null;
  /** Files of `artifactGlobs` that the worker did not upload. */
  skipped: SkippedFile[];
}

export interface SkippedFile {
  path: string;
  reason: 'too_large' | 'no_api' | 'upload_failed';
}

export type SessionState = 'starting' | 'ready' | 'stopping' | 'stopped' | 'expired' | 'failed';

/** Why a session is gone, as the CLI reports it. */
export type SessionGoneReason = 'not_found' | 'expired' | 'stopped';

export interface SessionIgnore {
  main: string[];
  links: { name: string; ignore: string[] }[];
}

export interface SessionRecord {
  id: string;
  ownerId: string;
  workspaceId: string;
  workerId: string;
  profile: string;
  requires: string[];
  state: SessionState;
  /** Set when the state is final. */
  reason: Exclude<SessionGoneReason, 'not_found'> | null;
  /** The detail of a final state: idle, max life, worker lost, setup failed. */
  error: string | null;
  idleMs: number;
  maxMs: number;
  createdAt: number;
  /** When the worker took the session; null until then. */
  claimedAt: number | null;
  /** The end of the max life. */
  expiresAt: number;
  /** The end of the idle time; null while a foreground exec is queued or runs. */
  idleExpiresAt: number | null;
  leaseExpiresAt: number;
  stopRequested: boolean;
  /** The snapshot that is in the tree now. */
  snapshotId: string;
  /** The folder of the main tree in the session tree; null when the snapshot has no links. */
  workDir: string | null;
  syncedAt: number;
  ignore: SessionIgnore;
  setupJobId: string;
  teardownJobId: string | null;
  teardown: string | null;
  endedAt: number | null;
  /** When the worker finished the teardown and removed the session folder. */
  cleanedAt: number | null;
  retentionUntil: number;
}

export interface LogLine {
  offset: number;
  stream: 'stdout' | 'stderr';
  line: string;
}

export type JobEvent =
  | ({ jobId: string; type: 'log' } & LogLine)
  | {
      jobId: string;
      type: 'state';
      state: JobState;
      exitCode: number | null;
      error: string | null;
    }
  | { jobId: string; type: 'cancel' }
  /** A session changed: a worker reads it to start, stop, or run the jobs of its sessions. */
  | { type: 'session'; sessionId: string; workerId: string; state: SessionState };

export interface AuditEntry {
  at: number;
  actorId: string;
  action: string;
  subject?: string;
}
