import { readFile } from 'fs/promises';

/** The largest session env file the worker reads. A larger file is a mistake, not data. */
export const SESSION_ENV_MAX_BYTES = 64 * 1024;

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Keys that a session env file cannot set: they belong to Testbox, to mise, or to the worker. */
export function reservedSessionKey(key: string): boolean {
  return key.startsWith('TESTBOX_') || key.startsWith('MISE_') || key === 'REDIS_URL';
}

/**
 * Parse the `KEY=value` lines that the commands of a session wrote to `$TESTBOX_SESSION_ENV`.
 * A later line wins. `dropped` has the key (never the value) of each line that is not used.
 */
export function parseSessionEnv(text: string): { env: Record<string, string>; dropped: string[] } {
  const env: Record<string, string> = {};
  const dropped: string[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const at = line.indexOf('=');
    const key = at > 0 ? line.slice(0, at) : line;
    if (at <= 0 || !KEY.test(key)) {
      dropped.push(key.slice(0, 80));
      continue;
    }
    if (reservedSessionKey(key)) {
      dropped.push(key);
      continue;
    }
    env[key] = line.slice(at + 1);
  }
  return { env, dropped };
}

/** Read and parse the session env file. A missing file is empty; a file over the limit is not used. */
export async function readSessionEnv(
  file: string,
): Promise<{ env: Record<string, string>; dropped: string[]; tooLarge: boolean }> {
  let raw: Buffer;
  try {
    raw = await readFile(file);
  } catch {
    return { env: {}, dropped: [], tooLarge: false };
  }
  if (raw.length > SESSION_ENV_MAX_BYTES) return { env: {}, dropped: [], tooLarge: true };
  return { ...parseSessionEnv(raw.toString('utf8')), tooLarge: false };
}
