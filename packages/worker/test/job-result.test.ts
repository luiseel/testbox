import { describe, expect, it } from 'vitest';
import type { JobRecord } from '@testbox/shared';
import { stopIfEnded } from '../src/job-result';

describe('stopIfEnded', () => {
  const reason = (job: Partial<JobRecord> | null) => {
    const abort = new AbortController();
    stopIfEnded(job as JobRecord | null, abort);
    return abort.signal.aborted ? abort.signal.reason : null;
  };

  it('stops a job that is gone, has ended, or was cancelled, and leaves a running one', () => {
    expect(reason(null)).toBe('lease');
    expect(reason({ state: 'timed_out', cancelRequested: false })).toBe('lease');
    expect(reason({ state: 'running', cancelRequested: true })).toBe('cancel');
    expect(reason({ state: 'running', cancelRequested: false })).toBeNull();
  });
});
