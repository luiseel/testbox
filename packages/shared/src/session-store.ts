import type { JobStore } from './job-store';
import { rankQueuedJobs } from './schedule';
import { isFinalSession, sessionGoneReason } from './session-states';
import { SESSION_JOB_ERRORS } from './exit-codes';
import { isTerminal } from './states';
import type { JobRecord, SessionIgnore, SessionRecord, SessionState } from './types';

/**
 * Sessions in Redis. A session is a hash `session:<id>`; its jobs are in the set `session:<id>:jobs`
 * (written by `JobStore.createJob`); its background names in the hash `session:<id>:bg`.
 * `sessions:live` has the ids of sessions that are not final; `sessions:all` has every id until cleanup.
 */

const FINAL = "state == 'stopped' or state == 'expired' or state == 'failed'";

const SESSION_TRANSITION_LUA = `
local key = KEYS[1]
local fromCsv = ARGV[1]
local toState = ARGV[2]
local n = tonumber(ARGV[3])
local state = redis.call('HGET', key, 'state')
if not state then
  return {'missing', ''}
end
if ${FINAL} then
  return {'final', state}
end
local allowed = false
for part in string.gmatch(fromCsv, '[^,]+') do
  if part == state then
    allowed = true
    break
  end
end
if not allowed then
  return {'mismatch', state}
end
redis.call('HSET', key, 'state', toState)
for i = 1, n do
  redis.call('HSET', key, ARGV[3 + (i - 1) * 2 + 1], ARGV[3 + (i - 1) * 2 + 2])
end
return {'ok', toState}
`;

/** Set fields of a session that is not final. A final session is a record of what happened: it does not change. */
const SESSION_UPDATE_LUA = `
local key = KEYS[1]
local n = tonumber(ARGV[1])
local state = redis.call('HGET', key, 'state')
if not state then
  return {'missing', ''}
end
if ${FINAL} then
  return {'final', state}
end
for i = 1, n do
  redis.call('HSET', key, ARGV[1 + (i - 1) * 2 + 1], ARGV[1 + (i - 1) * 2 + 2])
end
return {'ok', state}
`;

const SESSION_RENEW_LUA = `
local key = KEYS[1]
local state = redis.call('HGET', key, 'state')
if not state then
  return {'missing', ''}
end
if ${FINAL} then
  return {'final', state}
end
if redis.call('HGET', key, 'workerId') ~= ARGV[1] then
  return {'mismatch', state}
end
redis.call('HSET', key, 'leaseExpiresAt', ARGV[2])
return {'ok', state}
`;

/**
 * Expire a session whose lease ended, in one step: the lease is read again here, so a renewal that
 * came after the sweep read the session wins.
 */
const SESSION_EXPIRE_LUA = `
local key = KEYS[1]
local state = redis.call('HGET', key, 'state')
if not state then
  return {'missing', ''}
end
if ${FINAL} then
  return {'final', state}
end
local lease = tonumber(redis.call('HGET', key, 'leaseExpiresAt') or '0')
if lease > tonumber(ARGV[1]) then
  return {'alive', state}
end
redis.call('HSET', key, 'state', 'expired', 'reason', 'expired', 'error', 'worker lost', 'endedAt', ARGV[1])
return {'ok', 'expired'}
`;

type Patch = Partial<Record<keyof SessionRecord, string | number | boolean | null | SessionIgnore>>;

function nullableNum(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function encodeValue(value: string | number | boolean | null | SessionIgnore | string[]): string {
  if (value === null) return '';
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function encodeSession(session: SessionRecord): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(session)) out[key] = encodeValue(value as never);
  return out;
}

function decodeSession(raw: Record<string, string>): SessionRecord | null {
  if (!raw.id || !raw.state) return null;
  return {
    id: raw.id,
    ownerId: raw.ownerId,
    workspaceId: raw.workspaceId,
    workerId: raw.workerId,
    profile: raw.profile,
    requires: JSON.parse(raw.requires || '[]') as string[],
    state: raw.state as SessionState,
    reason: (raw.reason || null) as SessionRecord['reason'],
    error: raw.error || null,
    idleMs: Number(raw.idleMs || 0),
    maxMs: Number(raw.maxMs || 0),
    createdAt: Number(raw.createdAt || 0),
    claimedAt: nullableNum(raw.claimedAt),
    expiresAt: Number(raw.expiresAt || 0),
    idleExpiresAt: nullableNum(raw.idleExpiresAt),
    leaseExpiresAt: Number(raw.leaseExpiresAt || 0),
    stopRequested: raw.stopRequested === '1',
    snapshotId: raw.snapshotId,
    workDir: raw.workDir || null,
    syncedAt: Number(raw.syncedAt || 0),
    ignore: raw.ignore ? (JSON.parse(raw.ignore) as SessionIgnore) : { main: [], links: [] },
    setupJobId: raw.setupJobId,
    teardownJobId: raw.teardownJobId || null,
    teardown: raw.teardown || null,
    endedAt: nullableNum(raw.endedAt),
    cleanedAt: nullableNum(raw.cleanedAt),
    retentionUntil: Number(raw.retentionUntil || 0),
  };
}

function flatten(patch: Patch): string[] {
  const flat: string[] = [];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    flat.push(key, encodeValue(value));
  }
  return flat;
}

export function sessionKey(store: JobStore, id: string): string {
  return store.k(`session:${id}`);
}

export function sessionLockName(id: string): string {
  return `session:${id}`;
}

export async function createSession(store: JobStore, session: SessionRecord): Promise<void> {
  await store.redis.hset(sessionKey(store, session.id), encodeSession(session));
  await store.redis.sadd(store.k('sessions:all'), session.id);
  if (!isFinalSession(session.state)) await store.redis.sadd(store.k('sessions:live'), session.id);
  await publishSession(store, session);
}

export async function getSession(store: JobStore, id: string): Promise<SessionRecord | null> {
  return decodeSession(await store.redis.hgetall(sessionKey(store, id)));
}

export async function transitionSession(
  store: JobStore,
  id: string,
  from: SessionState[],
  to: SessionState,
  patch: Patch = {},
): Promise<{ ok: boolean; reason: string }> {
  const flat = flatten(patch);
  const result = (await store.redis.eval(
    SESSION_TRANSITION_LUA,
    1,
    sessionKey(store, id),
    from.join(','),
    to,
    String(flat.length / 2),
    ...flat,
  )) as [string, string];
  if (result[0] !== 'ok') return { ok: false, reason: result[0] === 'mismatch' ? result[1] : result[0] };
  if (isFinalSession(to)) await store.redis.srem(store.k('sessions:live'), id);
  const session = await getSession(store, id);
  if (session) await publishSession(store, session);
  return { ok: true, reason: to };
}

/** Change fields of a session that is not final. Returns false for a final or missing session. */
export async function updateSession(store: JobStore, id: string, patch: Patch): Promise<boolean> {
  const flat = flatten(patch);
  const result = (await store.redis.eval(
    SESSION_UPDATE_LUA,
    1,
    sessionKey(store, id),
    String(flat.length / 2),
    ...flat,
  )) as [string, string];
  return result[0] === 'ok';
}

export async function renewSessionLease(
  store: JobStore,
  id: string,
  workerId: string,
  leaseExpiresAt: number,
): Promise<{ ok: boolean; state: string }> {
  const result = (await store.redis.eval(
    SESSION_RENEW_LUA,
    1,
    sessionKey(store, id),
    workerId,
    String(leaseExpiresAt),
  )) as [string, string];
  return { ok: result[0] === 'ok', state: result[1] };
}

async function sessionsIn(store: JobStore, setName: string): Promise<SessionRecord[]> {
  const ids = await store.redis.smembers(store.k(setName));
  const sessions: SessionRecord[] = [];
  for (const id of ids) {
    const session = await getSession(store, id);
    if (session) sessions.push(session);
  }
  return sessions;
}

/** The sessions that use a slot. */
export async function listLiveSessions(store: JobStore): Promise<SessionRecord[]> {
  return (await sessionsIn(store, 'sessions:live')).filter((session) => !isFinalSession(session.state));
}

export async function listAllSessions(store: JobStore): Promise<SessionRecord[]> {
  return sessionsIn(store, 'sessions:all');
}

export async function listSessionJobs(store: JobStore, sessionId: string): Promise<JobRecord[]> {
  const ids = await store.redis.smembers(store.k(`session:${sessionId}:jobs`));
  const jobs: JobRecord[] = [];
  for (const id of ids) {
    const job = await store.getJob(id);
    if (job) jobs.push(job);
  }
  return rankQueuedJobs(jobs);
}

/** The queued jobs of a session, first in, first out (priority is always 0 for session jobs). */
export async function nextSessionJobs(store: JobStore, sessionId: string): Promise<JobRecord[]> {
  return (await listSessionJobs(store, sessionId)).filter((job) => job.state === 'queued');
}

/**
 * Give a background exec its name. A name is free when no job has it, or when its job ended.
 * The caller holds the session lock.
 */
export async function claimBackgroundName(
  store: JobStore,
  sessionId: string,
  name: string,
  jobId: string,
): Promise<boolean> {
  const key = store.k(`session:${sessionId}:bg`);
  if ((await store.redis.hsetnx(key, name, jobId)) === 1) return true;
  const holder = await store.redis.hget(key, name);
  const job = holder ? await store.getJob(holder) : null;
  if (job && !isTerminal(job.state)) return false;
  await store.redis.hset(key, name, jobId);
  return true;
}

export async function backgroundNames(store: JobStore, sessionId: string): Promise<Record<string, string>> {
  return store.redis.hgetall(store.k(`session:${sessionId}:bg`));
}

/** End the queued jobs of a session with `error`. Returns their ids. */
export async function cancelQueuedSessionJobs(store: JobStore, sessionId: string, error: string): Promise<string[]> {
  const cancelled: string[] = [];
  // The teardown is queued for a moment before the worker takes it: it must run, also after an end.
  const teardownJobId = (await getSession(store, sessionId))?.teardownJobId ?? null;
  for (const job of await nextSessionJobs(store, sessionId)) {
    if (job.id === teardownJobId) continue;
    const result = await store.transition(job.id, ['queued'], 'cancelled', { endedAt: Date.now(), error });
    if (result.ok) cancelled.push(job.id);
  }
  return cancelled;
}

/**
 * The API side of a lost worker: a live session whose lease ended becomes `expired`, and its queued
 * jobs end. Running jobs end through their own lease. The worker owns idle time and max life.
 * Also ends a queued job of a session that is already final, for a job created in a race with the end.
 */
export async function expireSessionLeases(store: JobStore, now: number): Promise<string[]> {
  const expired: string[] = [];
  for (const session of await listLiveSessions(store)) {
    if (session.leaseExpiresAt > now) continue;
    // Under the session lock, as an exec is created: no exec can be queued between the end and the cancel.
    const ended = await store.withLock(sessionLockName(session.id), async () => {
      if (!(await expireIfLeaseEnded(store, session.id, now))) return false;
      await cancelQueuedSessionJobs(store, session.id, SESSION_JOB_ERRORS.expired);
      return true;
    });
    if (ended) expired.push(session.id);
  }
  // A safety net for a job queued in a race with an end: only the sessions that ended in the last minute.
  for (const session of await listAllSessions(store)) {
    if (!isFinalSession(session.state)) continue;
    if (session.endedAt !== null && session.endedAt < now - RECENT_END_MS) continue;
    await cancelQueuedSessionJobs(store, session.id, SESSION_JOB_ERRORS[sessionGoneReason(session)]);
  }
  return expired;
}

/**
 * Set `expired` (worker lost) when the lease of the session ended at `now`. The lease is read in the
 * same Redis step as the change, so a renewal that came after an earlier read keeps the session.
 */
export async function expireIfLeaseEnded(store: JobStore, id: string, now: number): Promise<boolean> {
  const result = (await store.redis.eval(SESSION_EXPIRE_LUA, 1, sessionKey(store, id), String(now))) as [
    string,
    string,
  ];
  if (result[0] !== 'ok') return false;
  await store.redis.srem(store.k('sessions:live'), id);
  const session = await getSession(store, id);
  if (session) await publishSession(store, session);
  return true;
}

/** How long after its end the lease sweep still looks for queued jobs of a session. */
const RECENT_END_MS = 60_000;

/** Remove a final session and its indexes. Its jobs are removed by the job cleanup. */
export async function deleteSessionData(store: JobStore, id: string): Promise<void> {
  const session = await getSession(store, id);
  if (!session || !isFinalSession(session.state)) return;
  await store.redis.del(sessionKey(store, id), store.k(`session:${id}:jobs`), store.k(`session:${id}:bg`));
  await store.redis.srem(store.k('sessions:all'), id);
  await store.redis.srem(store.k('sessions:live'), id);
}

/** Mark that the worker ran the teardown and removed the folder. Also for a session that is already final. */
export async function markSessionCleaned(store: JobStore, id: string, at: number): Promise<void> {
  if ((await store.redis.exists(sessionKey(store, id))) === 0) return;
  await store.redis.hset(sessionKey(store, id), 'cleanedAt', String(at));
}

/** Name the teardown job of a session, also when the session is already final (the API expired it). */
export async function setTeardownJob(store: JobStore, id: string, jobId: string): Promise<void> {
  if ((await store.redis.exists(sessionKey(store, id))) === 0) return;
  await store.redis.hset(sessionKey(store, id), 'teardownJobId', jobId);
}

export async function publishSession(store: JobStore, session: SessionRecord): Promise<void> {
  await store.publish({ type: 'session', sessionId: session.id, workerId: session.workerId, state: session.state });
}
