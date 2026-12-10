import type { SessionRecord, SessionState } from './types';

export const SESSION_STATES = [
  'starting',
  'ready',
  'stopping',
  'stopped',
  'expired',
  'failed',
] as const satisfies readonly SessionState[];

/** A session in one of these states is gone: no exec, and no slot. */
export const FINAL_SESSION_STATES: ReadonlySet<SessionState> = new Set(['stopped', 'expired', 'failed']);

/**
 * The worker moves a session through starting, ready, and stopping, and sets the final
 * state after teardown. The API sets `expired` only when the worker lost the lease.
 */
const SESSION_TRANSITIONS: Record<SessionState, readonly SessionState[]> = {
  starting: ['ready', 'stopping', 'expired', 'failed'],
  ready: ['stopping', 'expired'],
  stopping: ['stopped', 'expired', 'failed'],
  stopped: [],
  expired: [],
  failed: [],
};

export function isFinalSession(state: SessionState): boolean {
  return FINAL_SESSION_STATES.has(state);
}

/** A live session uses a slot of its worker. */
export function sessionUsesSlot(state: SessionState): boolean {
  return !isFinalSession(state);
}

/** Why a final session no longer takes an exec, as the CLI reports it. A failed setup counts as stopped. */
export function sessionGoneReason(session: Pick<SessionRecord, 'reason'>): 'stopped' | 'expired' {
  return session.reason === 'expired' ? 'expired' : 'stopped';
}

export function canTransitionSession(from: SessionState, to: SessionState): boolean {
  return SESSION_TRANSITIONS[from].includes(to);
}
