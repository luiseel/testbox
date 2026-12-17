import { readFile } from 'fs/promises';

export async function uploadArtifacts(opts: {
  apiUrl: string;
  token: string;
  jobId: string;
  files: { relPath: string; absPath: string }[];
  fetchImpl?: typeof fetch;
  /** Upload the other files after a failure, and return the failed paths, instead of throwing. */
  continueOnError?: boolean;
  /** Stop: the current request is aborted, and the files after it are not sent (they count as failed). */
  signal?: AbortSignal;
}): Promise<{ failed: string[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const failed: string[] = [];
  for (const file of opts.files) {
    if (opts.signal?.aborted) {
      failed.push(file.relPath);
      continue;
    }
    try {
      await uploadOne(opts.apiUrl, opts.token, opts.jobId, file, fetchImpl, opts.signal);
    } catch (err) {
      if (!opts.continueOnError) throw err;
      failed.push(file.relPath);
    }
  }
  return { failed };
}

async function uploadOne(
  apiUrl: string,
  token: string,
  jobId: string,
  file: { relPath: string; absPath: string },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<void> {
  const body = await readFile(file.absPath, { signal });
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, '')}/v1/jobs/${jobId}/artifacts`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-artifact-path': file.relPath,
    },
    body,
    signal,
  });
  if (!response.ok) {
    throw new Error(`artifact upload failed for ${file.relPath}: ${response.status}`);
  }
}
