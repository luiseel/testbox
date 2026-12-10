import { describe, expect, it } from 'vitest';
import { execTimeoutMs } from '../src/sessions.service';

describe('exec timeout', () => {
  it('gives a background exec the rest of the session life, not the 30 minute default', () => {
    expect(execTimeoutMs({ expiresAt: 10_000_000 }, { background: 'api' }, 1_000_000)).toBe(9_000_000);
    expect(execTimeoutMs({ expiresAt: 10_000_000 }, { background: 'api', timeoutMs: 5000 }, 1_000_000)).toBe(9_000_000);
  });

  it('gives a background exec at least one second, also at the end of the session', () => {
    expect(execTimeoutMs({ expiresAt: 1_000_100 }, { background: 'api' }, 1_000_000)).toBe(1000);
  });

  it('gives a foreground exec its own timeout, or 30 minutes', () => {
    expect(execTimeoutMs({ expiresAt: 10_000_000 }, { timeoutMs: 5000 }, 1_000_000)).toBe(5000);
    expect(execTimeoutMs({ expiresAt: 10_000_000 }, {}, 1_000_000)).toBe(30 * 60_000);
  });
});
