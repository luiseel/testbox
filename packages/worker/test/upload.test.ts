import { mkdtemp, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { uploadArtifacts } from '../src/upload';

describe('artifact upload', () => {
  it('sends nothing more after the signal aborts, and counts the files that were not sent as failed', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tb-up-'));
    try {
      const files = ['a.txt', 'b.txt'].map((name) => ({ relPath: name, absPath: path.join(dir, name) }));
      for (const file of files) await writeFile(file.absPath, 'x');
      const controller = new AbortController();
      const sent: string[] = [];
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        sent.push(String((init.headers as Record<string, string>)['x-artifact-path']));
        controller.abort();
        return new Response('{}', { status: 201 });
      }) as unknown as typeof fetch;
      const result = await uploadArtifacts({
        apiUrl: 'http://api.test',
        token: 't',
        jobId: 'job_1',
        files,
        fetchImpl,
        continueOnError: true,
        signal: controller.signal,
      });
      expect(sent).toEqual(['a.txt']);
      expect(result.failed).toEqual(['b.txt']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('passes the signal to the request, so a slow upload stops at once', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'tb-up-'));
    try {
      await writeFile(path.join(dir, 'a.txt'), 'x');
      const controller = new AbortController();
      const fetchImpl = ((_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          setTimeout(() => controller.abort(), 10);
        })) as unknown as typeof fetch;
      const result = await uploadArtifacts({
        apiUrl: 'http://api.test',
        token: 't',
        jobId: 'job_1',
        files: [{ relPath: 'a.txt', absPath: path.join(dir, 'a.txt') }],
        fetchImpl,
        continueOnError: true,
        signal: controller.signal,
      });
      expect(result.failed).toEqual(['a.txt']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
