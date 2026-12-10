import { describe, expect, it } from 'vitest';
import {
  canTransitionSession,
  ConfigError,
  exitCodeForSessionJob,
  isFinalSession,
  parseTestboxConfig,
  SESSION_STATES,
  sessionUsesSlot,
  type SessionState,
} from '../src';

describe('session state transitions', () => {
  const allowed: Record<SessionState, SessionState[]> = {
    starting: ['ready', 'stopping', 'expired', 'failed'],
    ready: ['stopping', 'expired'],
    stopping: ['stopped', 'expired', 'failed'],
    stopped: [],
    expired: [],
    failed: [],
  };
  const pairs = SESSION_STATES.flatMap((from) =>
    SESSION_STATES.map((to) => [from, to, allowed[from].includes(to)] as const),
  );

  it.each(pairs)('%s -> %s is allowed: %s', (from, to, ok) => {
    expect(canTransitionSession(from, to)).toBe(ok);
  });

  it('frees the slot only in a final state', () => {
    expect(SESSION_STATES.filter((state) => isFinalSession(state))).toEqual(['stopped', 'expired', 'failed']);
    expect(SESSION_STATES.filter((state) => sessionUsesSlot(state))).toEqual(['starting', 'ready', 'stopping']);
  });
});

describe('exit codes of session jobs', () => {
  it.each([
    ['succeeded', null, 0, undefined],
    ['failed', 'exit 7', 1, undefined],
    ['failed', 'sync_failed: digest mismatch', 10, undefined],
    ['cancelled', 'session_stopped', 22, 'stopped'],
    ['cancelled', 'session_expired', 22, 'expired'],
    ['cancelled', 'cancelled', 13, undefined],
    ['timed_out', 'timeout', 12, undefined],
    ['timed_out', 'lease_expired', 12, undefined],
  ] as const)('a session job that ends %s with error %j exits %i', (state, error, exit, reason) => {
    expect(exitCodeForSessionJob(state, error)).toEqual(reason ? { exit, reason } : { exit });
  });
});

describe('profiles for sessions', () => {
  it('accepts a profile with only setup, and keeps setup, teardown, idleTimeout, and maxLife', () => {
    const config = parseTestboxConfig(
      'project: demo\nprofiles:\n  drive:\n    setup: ./up.sh\n    teardown: ./down.sh\n    idleTimeout: 300\n    maxLife: 3600\n',
    );
    expect(config.profiles.drive).toMatchObject({
      setup: './up.sh',
      teardown: './down.sh',
      idleTimeout: 300,
      maxLife: 3600,
    });
    expect(config.profiles.drive?.cmd).toBeUndefined();
  });

  it('rejects a profile with neither cmd nor setup, and names it', () => {
    expect(() => parseTestboxConfig('project: demo\nprofiles:\n  empty:\n    requires: [macos]\n')).toThrow(
      /profile empty: set cmd/,
    );
    expect(() => parseTestboxConfig('project: demo\nprofiles:\n  empty:\n    requires: [macos]\n')).toThrow(
      ConfigError,
    );
  });

  it('still reads command as an alias of cmd', () => {
    expect(parseTestboxConfig('project: demo\nprofiles:\n  unit:\n    command: pnpm test\n').profiles.unit?.cmd).toBe(
      'pnpm test',
    );
  });

  it('rejects an idle timeout that is not a positive whole number of seconds', () => {
    expect(() => parseTestboxConfig('project: demo\nprofiles:\n  drive:\n    setup: x\n    idleTimeout: 0\n')).toThrow(
      ConfigError,
    );
  });
});
