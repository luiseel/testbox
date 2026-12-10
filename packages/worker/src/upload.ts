import { readFile } from 'fs/promises';

export async function uploadArtifacts(opts: {
  apiUrl: string;
  token: string;
  jobId: string;
  files: { relPath: string; absPath: string }[];
  fetchImpl?: typeof fetch;
  /** Upload the other files after a failure, and return the failed paths, instead of throwing. */
  continueOnError?: boolean;
}): Promise<{ failed: string[] }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const failed: string[] = [];
  for (const file of opts.files) {
    try {
      await uploadOne(opts.apiUrl, opts.token, opts.jobId, file, fetchImpl);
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
): Promise<void> {
  const body = await readFile(file.absPath);
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, '')}/v1/jobs/${jobId}/artifacts`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/octet-stream',
      'x-artifact-path': file.relPath,
    },
    body,
  });
  if (!response.ok) {
    throw new Error(`artifact upload failed for ${file.relPath}: ${response.status}`);
  }
}
