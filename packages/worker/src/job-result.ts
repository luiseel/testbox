import { isTerminal, type JobRecord, type JobState } from '@testbox/shared';

/** The largest file the worker uploads as an artifact; the API refuses a larger one. */
export const ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;

/** How long a job's artifact upload may take, so an unreachable API cannot hold the job and its slot. */
export const ARTIFACT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/** The log line for an artifact the worker did not upload. */
export function skippedLine(file: string, reason: string): string {
  const why =
    reason === 'too_large'
      ? 'it is larger than 50 MB'
      : reason === 'no_api'
        ? 'this worker has no API URL or token'
        : 'the upload failed';
  return `artifact ${file} not uploaded: ${why}`;
}

export function nextState(
  result: { exitCode: number | null; timedOut: boolean; cancelled: boolean },
  cancelRequested: boolean,
): { state: JobState; error: string | null } {
  if (cancelRequested || result.cancelled) return { state: 'cancelled', error: 'cancelled' };
  if (result.timedOut) return { state: 'timed_out', error: 'timeout' };
  if (result.exitCode === 0) return { state: 'succeeded', error: null };
  return { state: 'failed', error: `exit ${result.exitCode ?? 'null'}` };
}

/**
 * Before the artifacts: stop a job whose record says it ended or was cancelled. The cancel event
 * can be missed (pub/sub reconnect), and the API can end a job whose lease it saw expire.
 */
export function stopIfEnded(job: JobRecord | null, abort: AbortController): void {
  if (!job || isTerminal(job.state)) abort.abort('lease');
  else if (job.cancelRequested) abort.abort('cancel');
}
