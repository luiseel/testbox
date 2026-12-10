import { EventEmitter } from 'events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_IGNORE } from '@testbox/shared';
import { writeWorkspaceState } from '../src/config-store';
import { runCli } from '../src/main';
import type { CommandResult, RemoteRunner } from '../src/remote';

/**
 * The --json contract of the session commands: `session start|status|stop|logs` and `exec`.
 * The API is a fake; the tests check what the CLI sends and the summary it prints.
 */

type Line = Record<string, unknown> & { type: string };

interface FakeJob {
  id: string;
  sessionId?: string | null;
  state: string;
  exitCode: number | null;
  error: string | null;
  createdAt?: number;
  startedAt?: number | null;
  skipped?: { path: string; reason: string }[];
}

interface Fake {
  seen: string[];
  bodies: Record<string, unknown>;
  /** Answer of POST /v1/sessions: a status and an error body, or the created session. */
  create: { status: number; error?: Record<string, unknown> };
  session: Record<string, unknown>;
  /** Answers of GET /v1/sessions/:id before `session`, one for each call: the state changes between calls. */
  sessionQueue: Record<string, unknown>[];
  background: { name: string; jobId: string; state: string | null }[];
  workerHost: string;
  exec: { status: number; error?: Record<string, unknown>; job?: FakeJob };
  jobs: Record<string, FakeJob>;
  artifacts: Record<string, { path: string; text: string }[]>;
  /** The /events stream of these job ids stays open until the CLI aborts it. */
  hang: Set<string>;
  onHang: () => void;
  /** The worker applies the snapshot of an exec --sync (false: the sync failed on the worker). */
  applySync: boolean;
}

function newFake(): Fake {
  return {
    seen: [],
    bodies: {},
    create: { status: 201 },
    session: {
      id: 'sess_1',
      state: 'ready',
      workerId: 'mac-1',
      workspaceId: 'ws_new',
      profile: 'drive',
      snapshotId: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
      syncedAt: 1000,
      idleExpiresAt: 61_000,
      expiresAt: 7_201_000,
      reason: null,
      error: null,
      stopRequested: false,
      ignore: { main: [...DEFAULT_IGNORE], links: [] },
    },
    sessionQueue: [],
    background: [],
    workerHost: 'dev@10.0.0.9',
    exec: { status: 201, job: { id: 'job_exec', state: 'queued', exitCode: null, error: null } },
    jobs: {
      job_setup: { id: 'job_setup', state: 'succeeded', exitCode: 0, error: null },
      job_exec: {
        id: 'job_exec',
        state: 'succeeded',
        exitCode: 0,
        error: null,
        createdAt: 5000,
        startedAt: 5250,
        skipped: [],
      },
    },
    artifacts: {},
    hang: new Set(),
    onHang: () => undefined,
    applySync: true,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function fakeFetch(fake: Fake): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const route = `${method} ${url.pathname}`;
    fake.seen.push(route);
    if (init?.body) fake.bodies[route] = JSON.parse(String(init.body));
    if (route === 'POST /v1/workspaces') {
      return json({ id: 'ws_new', project: 'demo', stagingRel: 'workspaces/usr_1/demo/ws_new' }, 201);
    }
    if (route === 'GET /v1/workspaces/ws_new') {
      return json({ id: 'ws_new', project: 'demo', stagingRel: 'workspaces/usr_1/demo/ws_new' });
    }
    if (route === 'POST /v1/workers/select') {
      return json({ worker: { id: 'mac-1', sshHost: 'dev@10.0.0.5', labels: ['macos', 'sessions'] } });
    }
    if (route.endsWith('/snapshots')) return json({ id: 'snap', digest: 'ab'.repeat(32) }, 201);
    if (route === 'POST /v1/sessions') {
      if (fake.create.status !== 201) return json({ error: fake.create.error }, fake.create.status);
      return json({ session: { ...fake.session, state: 'starting' }, setupJobId: 'job_setup' }, 201);
    }
    const sessionRoute = /^(GET|POST) \/v1\/sessions\/([^/]+)(\/(exec|stop))?$/.exec(route);
    if (sessionRoute) {
      const action = sessionRoute[4];
      if (action === 'exec') {
        if (fake.exec.status !== 201) return json({ error: fake.exec.error }, fake.exec.status);
        // As a worker that applied it: the session now has the snapshot of the exec.
        const sent = (fake.bodies[route] as { snapshotId?: string }).snapshotId;
        if (sent && fake.applySync) fake.session = { ...fake.session, snapshotId: sent };
        return json({ job: fake.exec.job }, 201);
      }
      if (action === 'stop') {
        // As the API: a live session is returned with stopRequested; the worker ends it later. A final one stays (D6).
        const answer = { ...fake.session };
        if (!['stopped', 'expired', 'failed'].includes(String(fake.session.state))) {
          answer.stopRequested = true;
          fake.session = { ...fake.session, state: 'stopped', reason: 'stopped' };
        }
        return json({ session: answer }, 201);
      }
      const view = fake.sessionQueue.shift() ?? fake.session;
      return json({
        session: view,
        background: fake.background,
        worker: { id: fake.session.workerId, sshHost: fake.workerHost },
      });
    }
    const jobRoute = /^GET \/v1\/jobs\/([^/]+)(\/[a-z]+)?$/.exec(route);
    if (jobRoute) {
      const job = fake.jobs[jobRoute[1]!]!;
      if (jobRoute[2] === '/events') {
        if (fake.hang.has(job.id)) {
          const signal = init?.signal;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('event: log\ndata: {"stream":"stdout","line":"x","offset":1}\n\n'),
              );
              signal?.addEventListener('abort', () =>
                controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })),
              );
            },
          });
          setTimeout(fake.onHang, 0);
          return new Response(body, { status: 200 });
        }
        const done = JSON.stringify({ state: job.state, exitCode: job.exitCode, error: job.error });
        return new Response(
          `event: log\ndata: {"stream":"stdout","line":"out of ${job.id}","offset":1}\n\nevent: done\ndata: ${done}\n\n`,
          { status: 200 },
        );
      }
      if (jobRoute[2] === '/artifacts') {
        return json({
          files: (fake.artifacts[job.id] ?? []).map((file) => ({ path: file.path, size: file.text.length })),
        });
      }
      if (jobRoute[2] === '/logs')
        return json({ lines: [{ offset: 1, stream: 'stdout', line: 'served' }], state: job.state });
      return json({ job });
    }
    if (route.startsWith('GET /v1/jobs/') && url.pathname.endsWith('/artifacts/content')) {
      const id = url.pathname.split('/')[3]!;
      const file = (fake.artifacts[id] ?? []).find((entry) => entry.path === url.searchParams.get('path'));
      return new Response(file?.text ?? '', { status: file ? 200 : 404 });
    }
    return json({});
  }) as typeof fetch;
}

function recordingRemote(calls: string[]): RemoteRunner {
  return {
    async run(file, args): Promise<CommandResult> {
      calls.push(`${file} ${args.join(' ')}`);
      if (file === 'mutagen' && args[1] === 'list') return { code: 0, stdout: '[]', stderr: '' };
      const command = args.at(-1) ?? '';
      if (command.includes('snapshot-cli')) {
        return {
          code: 0,
          stdout: `${JSON.stringify({ digest: 'ab'.repeat(32), relPath: 'snapshots/snap' })}\n`,
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
  };
}

let home: string;
let project: string;
let fake: Fake;
let calls: string[];
let stdout: string[];
let stderr: string[];
let signals: EventEmitter;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'tb-home-'));
  project = await mkdtemp(path.join(os.tmpdir(), 'tb-proj-'));
  await mkdir(path.join(home, '.config', 'testbox'), { recursive: true });
  await writeFile(
    path.join(home, '.config', 'testbox', 'config.json'),
    JSON.stringify({ apiUrl: 'http://api.test', token: 'user-token-123456', remoteRoot: '~/testbox' }),
  );
  await writeFile(
    path.join(project, 'testbox.yml'),
    'project: demo\nprofiles:\n  drive:\n    requires: [macos]\n    setup: ./up.sh\n    teardown: ./down.sh\n    idleTimeout: 300\n',
  );
  fake = newFake();
  calls = [];
  stdout = [];
  stderr = [];
  signals = new EventEmitter();
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  await rm(project, { recursive: true, force: true });
});

function cli(args: string[]): Promise<number> {
  return runCli(args, {
    homeDir: home,
    cwd: project,
    stdout: { write: (chunk: string) => stdout.push(chunk) },
    stderr: { write: (chunk: string) => stderr.push(chunk) },
    remote: recordingRemote(calls),
    isTTY: false,
    signals,
    prompt: async () => 'c',
    fetchImpl: fakeFetch(fake),
  });
}

function lines(): Line[] {
  return stdout
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

function summary(): Line {
  const all = lines();
  const last = all.at(-1)!;
  expect(last.type).toBe('summary');
  return last;
}

/** This checkout is the workspace of the session, on the worker of the session. */
async function sameWorkspace(id = 'ws_new'): Promise<void> {
  await writeWorkspaceState(project, {
    id,
    project: 'demo',
    sessionName: 'testbox-demo-old',
    stagingRel: `workspaces/usr_1/demo/${id}`,
    sshHost: 'dev@10.0.0.9',
    remoteRoot: '~/testbox',
    direct: false,
    configDir: project,
  });
}

describe('session start', () => {
  it('starts a session of the profile and reports it when the setup passed', async () => {
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(0);
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      state: 'ready',
      jobId: 'job_setup',
      workerId: 'mac-1',
      snapshot: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
      syncedAt: 1000,
      idleExpiresAt: 61_000,
      expiresAt: 7_201_000,
      exitCode: 0,
      exit: 0,
    });
    expect(fake.bodies['POST /v1/sessions']).toMatchObject({
      workspaceId: 'ws_new',
      targetWorkerId: 'mac-1',
      profile: 'drive',
      requires: ['macos'],
      setup: './up.sh',
      teardown: './down.sh',
      idleMs: 300_000,
      ignore: { links: [] },
    });
  });

  it('takes --idle-timeout and --max-life in seconds, and refuses a bad one before any request', async () => {
    expect(
      await cli(['session', 'start', '--profile', 'drive', '--idle-timeout', '90', '--max-life', '600', '--json']),
    ).toBe(0);
    expect(fake.bodies['POST /v1/sessions']).toMatchObject({ idleMs: 90_000, maxMs: 600_000 });
    fake.seen.length = 0;
    stdout.length = 0;
    expect(await cli(['session', 'start', '--profile', 'drive', '--idle-timeout', 'soon', '--json'])).toBe(2);
    expect(summary()).toMatchObject({ exit: 2 });
    expect(fake.seen).toEqual([]);
  });

  it('exits 1 with the exit code of a failed setup', async () => {
    fake.jobs.job_setup = { id: 'job_setup', state: 'failed', exitCode: 3, error: 'exit 3' };
    fake.session = { ...fake.session, state: 'failed', reason: 'stopped', error: 'setup failed' };
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(1);
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      state: 'failed',
      exitCode: 3,
      error: 'setup failed',
      exit: 1,
    });
  });

  it('sends a session event when the API made the session', async () => {
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(0);
    expect(lines().find((line) => line.type === 'session')).toEqual({
      type: 'session',
      sessionId: 'sess_1',
      state: 'starting',
      workerId: 'mac-1',
    });
  });

  it('waits for the final state after a failed setup, while the worker runs the teardown', async () => {
    fake.jobs.job_setup = { id: 'job_setup', state: 'failed', exitCode: 3, error: 'exit 3' };
    fake.sessionQueue = [
      { ...fake.session, state: 'stopping' },
      { ...fake.session, state: 'stopping' },
    ];
    fake.session = { ...fake.session, state: 'failed', reason: 'stopped', error: 'setup failed' };
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(1);
    expect(summary()).toMatchObject({ state: 'failed', error: 'setup failed', exit: 1 });
    expect(fake.sessionQueue).toEqual([]);
  });

  it('keeps the exit, reason, and hint of a setup that the session ended, not the setup-failed hint', async () => {
    fake.jobs.job_setup = { id: 'job_setup', state: 'cancelled', exitCode: null, error: 'session_stopped' };
    fake.session = { ...fake.session, state: 'stopped', reason: 'stopped' };
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(22);
    expect(summary()).toMatchObject({
      state: 'stopped',
      exit: 22,
      reason: 'stopped',
      hint: 'the session is gone: start a new one with testbox session start',
    });
  });

  it('exits 11 with its own hint when the worker has no free slot', async () => {
    fake.create = {
      status: 503,
      error: { code: 'NO_WORKER', message: 'worker mac-1 has no free slot', reason: 'no_slot' },
    };
    expect(await cli(['session', 'start', '--profile', 'drive', '--json'])).toBe(11);
    expect(summary()).toMatchObject({
      exit: 11,
      error: 'worker mac-1 has no free slot',
      hint: 'all slots are in use: wait, or see testbox workers',
      canStartNow: false,
    });
  });

  it('exits 2 for an unknown profile', async () => {
    expect(await cli(['session', 'start', '--profile', 'nope', '--json'])).toBe(2);
    expect(summary()).toMatchObject({ exit: 2 });
  });

  it('prints one session line in text mode', async () => {
    expect(await cli(['session', 'start', '--profile', 'drive'])).toBe(0);
    expect(stdout.join('')).toContain('session sess_1 ready job job_setup exit=0\n');
  });
});

describe('exec', () => {
  it('runs a command in the session and reports its wait, the snapshot, and no sync', async () => {
    expect(await cli(['exec', 'sess_1', '--json', '--', 'make test'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toEqual({ command: 'make test' });
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      jobId: 'job_exec',
      state: 'succeeded',
      exitCode: 0,
      exit: 0,
      waitedMs: 250,
      synced: false,
      snapshot: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
      syncedAt: 1000,
      files: [],
      skipped: [],
    });
    expect(lines().some((line) => line.type === 'log' && line.line === 'out of job_exec')).toBe(true);
    expect(lines().find((line) => line.type === 'status')).toEqual({
      type: 'status',
      state: 'queued',
      jobId: 'job_exec',
      sessionId: 'sess_1',
    });
  });

  it.each([
    [{ state: 'failed', exitCode: 7, error: 'exit 7' }, 1, undefined],
    [{ state: 'cancelled', exitCode: null, error: 'session_stopped' }, 22, 'stopped'],
    [{ state: 'cancelled', exitCode: null, error: 'session_expired' }, 22, 'expired'],
    [{ state: 'cancelled', exitCode: null, error: 'cancelled' }, 13, undefined],
    [{ state: 'timed_out', exitCode: null, error: 'timeout' }, 12, undefined],
    [{ state: 'failed', exitCode: null, error: 'sync_failed: digest mismatch' }, 10, undefined],
  ])('an exec that ends %j exits %i', async (end, exit, reason) => {
    fake.jobs.job_exec = { ...fake.jobs.job_exec!, ...end };
    expect(await cli(['exec', 'sess_1', '--json', '--', 'true'])).toBe(exit);
    const last = summary();
    expect(last).toMatchObject({ exit, exitCode: end.exitCode });
    if (reason)
      expect(last).toMatchObject({ reason, hint: 'the session is gone: start a new one with testbox session start' });
    else expect(last.reason).toBeUndefined();
  });

  it.each([
    [410, { code: 'SESSION_GONE', message: 'the session is expired (idle)', reason: 'expired' }, 22, 'expired'],
    [404, { code: 'SESSION_GONE', message: 'no session with this id', reason: 'not_found' }, 22, 'not_found'],
  ])('exits 22 with the reason when the API answers %i', async (status, error, exit, reason) => {
    fake.exec = { status, error };
    expect(await cli(['exec', 'sess_1', '--json', '--', 'true'])).toBe(exit);
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      state: 'error',
      exit,
      reason,
      hint: 'the session is gone: start a new one with testbox session start',
    });
  });

  it('keeps --json after -- in the command, and quotes the words of a command of more than one word', async () => {
    expect(await cli(['exec', 'sess_1', '--', 'tool', '--json', 'x'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toEqual({ command: "'tool' '--json' 'x'" });
    expect(() => JSON.parse(stdout.join('').split('\n')[0]!)).toThrow();
    stdout.length = 0;
    expect(await cli(['exec', 'sess_1', '--json', '--', 'echo', 'a b'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toEqual({ command: "'echo' 'a b'" });
    expect(summary()).toMatchObject({ exit: 0 });
    expect(await cli(['exec', 'sess_1', '--json', '--', 'echo a && echo b'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toEqual({ command: 'echo a && echo b' });
  });

  it('syncs this checkout to the worker of the session, not to a selected one', async () => {
    await sameWorkspace();
    expect(await cli(['exec', 'sess_1', '--sync', '--json', '--', 'make'])).toBe(0);
    expect(fake.seen).not.toContain('POST /v1/workers/select');
    const snapshotCall = calls.find((call) => call.includes('snapshot-cli'));
    expect(snapshotCall).toContain('dev@10.0.0.9');
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toMatchObject({
      command: 'make',
      snapshotId: expect.stringMatching(/^snap_/),
    });
    expect(summary()).toMatchObject({ synced: true, exit: 0 });
  });

  it('reports synced false when the worker did not apply the snapshot', async () => {
    await sameWorkspace();
    fake.applySync = false;
    fake.jobs.job_exec = { ...fake.jobs.job_exec!, state: 'failed', error: 'sync_failed: snapshot digest mismatch' };
    expect(await cli(['exec', 'sess_1', '--sync', '--json', '--', 'make'])).toBe(10);
    expect(summary()).toMatchObject({ synced: false, exit: 10 });
  });

  it.each([
    [
      'a link that the session does not have',
      'project: demo\nprofiles:\n  drive:\n    setup: x\n    links: [api]\n',
      'the links changed',
    ],
    [
      'another ignore list',
      'project: demo\nignore: [results]\nprofiles:\n  drive:\n    setup: x\n',
      'the ignore list of demo changed',
    ],
  ])('exits 2 for --sync with %s, before any sync', async (_what, yml, message) => {
    await sameWorkspace();
    await writeFile(path.join(project, 'testbox.yml'), yml);
    if (yml.includes('links')) {
      const api = path.join(path.dirname(project), `${path.basename(project)}-api`);
      await mkdir(api, { recursive: true });
      await writeFile(path.join(api, 'testbox.yml'), 'project: api\n');
      await writeFile(path.join(project, 'testbox.yml'), yml);
      expect(await cli(['exec', 'sess_1', '--sync', '--link', `api=${api}`, '--json', '--', 'make'])).toBe(2);
      await rm(api, { recursive: true, force: true });
    } else {
      expect(await cli(['exec', 'sess_1', '--sync', '--json', '--', 'make'])).toBe(2);
    }
    expect(summary().error).toContain(message);
    expect(calls.some((call) => call.includes('snapshot-cli'))).toBe(false);
    expect(fake.seen).not.toContain('POST /v1/sessions/sess_1/exec');
  });

  it('keeps a SIGTERM that arrives during exec --sync: the exec is queued, then the CLI detaches', async () => {
    await sameWorkspace();
    const remote = recordingRemote(calls);
    const code = await runCli(['exec', 'sess_1', '--sync', '--json', '--', 'make'], {
      homeDir: home,
      cwd: project,
      stdout: { write: (chunk: string) => stdout.push(chunk) },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
      remote: {
        async run(file, args) {
          if (String(args.at(-1)).includes('snapshot-cli')) signals.emit('SIGTERM');
          return remote.run(file, args);
        },
      },
      isTTY: false,
      signals,
      prompt: async () => 'c',
      fetchImpl: fakeFetch(fake),
    });
    expect(code).toBe(0);
    expect(fake.seen).toContain('POST /v1/sessions/sess_1/exec');
    expect(summary()).toMatchObject({ sessionId: 'sess_1', jobId: 'job_exec', state: 'detached', exit: 0 });
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('exits 2 for --sync in a checkout that is not the workspace of the session, before any sync', async () => {
    await sameWorkspace('ws_other');
    expect(await cli(['exec', 'sess_1', '--sync', '--json', '--', 'make'])).toBe(2);
    expect(summary()).toMatchObject({ exit: 2 });
    expect(summary().error).toContain('not the workspace of session sess_1');
    expect(calls.some((call) => call.includes('snapshot-cli'))).toBe(false);
    expect(fake.seen).not.toContain('POST /v1/sessions/sess_1/exec');
  });

  it('downloads pulled files into .testbox/<session id>/ and reports skipped ones', async () => {
    fake.artifacts.job_exec = [{ path: 'out/home.png', text: 'png' }];
    fake.jobs.job_exec = { ...fake.jobs.job_exec!, skipped: [{ path: 'out/run.mov', reason: 'too_large' }] };
    expect(await cli(['exec', 'sess_1', '--pull', 'out/*.png', '--pull', 'out/*.mov', '--json', '--', 'shot'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toMatchObject({ pull: ['out/*.png', 'out/*.mov'] });
    expect(await readFile(path.join(project, '.testbox', 'sess_1', 'out', 'home.png'), 'utf8')).toBe('png');
    expect(summary()).toMatchObject({
      files: [{ path: 'out/home.png', local: path.join('.testbox', 'sess_1', 'out', 'home.png') }],
      skipped: [{ path: 'out/run.mov', reason: 'too_large' }],
    });
  });

  it.each([
    [['--background'], '--background needs --name'],
    [['--background', '--name', 'api', '--sync'], 'no --sync and no --pull'],
    [['--background', '--name', 'api', '--pull', 'x'], 'no --sync and no --pull'],
    [['--name', 'api'], '--name is only for --background'],
  ])('exits 2 for exec %j, before any request', async (flags, message) => {
    expect(await cli(['exec', 'sess_1', ...flags, '--json', '--', 'serve'])).toBe(2);
    expect(summary()).toMatchObject({ exit: 2 });
    expect(summary().error).toContain(message);
    expect(fake.seen).toEqual([]);
  });

  it('returns when a background exec runs, with its name and a hint', async () => {
    fake.exec.job = { id: 'job_bg', state: 'queued', exitCode: null, error: null };
    fake.jobs.job_bg = { id: 'job_bg', state: 'running', exitCode: null, error: null };
    expect(await cli(['exec', 'sess_1', '--background', '--name', 'api', '--json', '--', 'serve'])).toBe(0);
    expect(fake.bodies['POST /v1/sessions/sess_1/exec']).toEqual({ command: 'serve', background: 'api' });
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      jobId: 'job_bg',
      name: 'api',
      state: 'background',
      exit: 0,
      hint: 'it runs until it exits or the session ends: testbox session logs sess_1 api --follow',
    });
  });

  it('exits 2 when the API refuses the call (a name in use)', async () => {
    fake.exec = { status: 409, error: { code: 'CONFLICT', message: 'a background exec named api still runs' } };
    expect(await cli(['exec', 'sess_1', '--background', '--name', 'api', '--json', '--', 'serve'])).toBe(2);
    expect(summary()).toMatchObject({ exit: 2, error: 'a background exec named api still runs' });
  });

  it('detaches on SIGTERM while it follows: exit 0, and the exec is not cancelled', async () => {
    fake.hang.add('job_exec');
    fake.onHang = () => signals.emit('SIGTERM');
    expect(await cli(['exec', 'sess_1', '--json', '--quiet', '--', 'sleep 100'])).toBe(0);
    expect(summary()).toMatchObject({ sessionId: 'sess_1', jobId: 'job_exec', state: 'detached', exit: 0 });
    expect(fake.seen.some((route) => route.endsWith('/cancel'))).toBe(false);
    expect(signals.listenerCount('SIGTERM')).toBe(0);
  });
});

describe('session status, stop, and logs', () => {
  it('lists the session, its times, and its background execs', async () => {
    fake.background = [{ name: 'api', jobId: 'job_bg', state: 'running' }];
    expect(await cli(['session', 'status', 'sess_1', '--json'])).toBe(0);
    expect(summary()).toMatchObject({
      sessionId: 'sess_1',
      state: 'ready',
      workerId: 'mac-1',
      snapshot: 'snap_aaaaaaaaaaaaaaaaaaaaaaaa',
      syncedAt: 1000,
      idleExpiresAt: 61_000,
      expiresAt: 7_201_000,
      background: [{ name: 'api', jobId: 'job_bg', state: 'running' }],
      exit: 0,
    });
  });

  it('stops a session and waits until it is final; a final session stops with exit 0', async () => {
    expect(await cli(['session', 'stop', 'sess_1', '--json'])).toBe(0);
    expect(summary()).toMatchObject({ sessionId: 'sess_1', state: 'stopped', reason: 'stopped', exit: 0 });
    expect(fake.seen).toContain('POST /v1/sessions/sess_1/stop');
    stdout.length = 0;
    fake.session = { ...fake.session, state: 'expired', reason: 'expired', error: 'idle' };
    expect(await cli(['session', 'stop', 'sess_1', '--json'])).toBe(0);
    expect(summary()).toMatchObject({ state: 'expired', reason: 'expired', error: 'idle', exit: 0 });
  });

  it('streams the teardown log while it waits for the end of the session', async () => {
    fake.jobs.job_td = { id: 'job_td', state: 'succeeded', exitCode: 0, error: null };
    fake.sessionQueue = [{ ...fake.session, state: 'stopping', teardownJobId: 'job_td' }];
    expect(await cli(['session', 'stop', 'sess_1', '--json'])).toBe(0);
    expect(lines().some((line) => line.type === 'log' && line.line === 'out of job_td')).toBe(true);
    expect(fake.seen).toContain('GET /v1/jobs/job_td/events');
    expect(summary()).toMatchObject({ state: 'stopped', exit: 0 });
    expect(await readFile(path.join(project, '.testbox', 'logs', 'job_td.log'), 'utf8')).toBe('out of job_td\n');
  });

  it('says in text mode that a session already ended, and does not wait', async () => {
    fake.session = { ...fake.session, state: 'expired', reason: 'expired', error: 'idle' };
    expect(await cli(['session', 'stop', 'sess_1'])).toBe(0);
    expect(stderr.join('')).toContain('session sess_1 already ended (expired)');
    expect(stderr.join('')).not.toContain('runs its teardown');
  });

  it('prints the log of a background exec by name, and exits 2 for an unknown name', async () => {
    fake.background = [{ name: 'api', jobId: 'job_bg', state: 'running' }];
    fake.jobs.job_bg = { id: 'job_bg', state: 'running', exitCode: null, error: null };
    expect(await cli(['session', 'logs', 'sess_1', 'api', '--json'])).toBe(1);
    expect(lines().some((line) => line.type === 'log' && line.line === 'served')).toBe(true);
    stdout.length = 0;
    expect(await cli(['session', 'logs', 'sess_1', 'web', '--json'])).toBe(2);
    expect(summary().error).toContain('no background exec named web in session sess_1; the names are: api');
  });

  it('exits 22 not_found for an unknown session', async () => {
    const fetchImpl = fakeFetch(fake);
    const notFound = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes('/v1/sessions/')
        ? json({ error: { code: 'SESSION_GONE', message: 'no session with this id', reason: 'not_found' } }, 404)
        : fetchImpl(input, init)) as typeof fetch;
    const code = await runCli(['session', 'status', 'sess_x', '--json'], {
      homeDir: home,
      cwd: project,
      stdout: { write: (chunk: string) => stdout.push(chunk) },
      stderr: { write: (chunk: string) => stderr.push(chunk) },
      remote: recordingRemote(calls),
      isTTY: false,
      signals,
      prompt: async () => 'c',
      fetchImpl: notFound,
    });
    expect(code).toBe(22);
    expect(summary()).toMatchObject({ sessionId: 'sess_x', exit: 22, reason: 'not_found' });
  });
});

describe('status and logs of a session job', () => {
  it.each([[['status', 'job_s', '--json']], [['logs', 'job_s', '--json']], [['logs', 'job_s', '--follow', '--json']]])(
    '%j exits 22 with the reason when the session ended the job',
    async (args) => {
      fake.jobs.job_s = {
        id: 'job_s',
        sessionId: 'sess_1',
        state: 'cancelled',
        exitCode: null,
        error: 'session_stopped',
      };
      expect(await cli(args)).toBe(22);
      expect(summary()).toMatchObject({
        jobId: 'job_s',
        state: 'cancelled',
        exit: 22,
        reason: 'stopped',
        hint: 'the session is gone: start a new one with testbox session start',
      });
    },
  );

  it('keeps exit 13 for a cancelled session job that the session did not end, and for a normal job', async () => {
    fake.jobs.job_s = { id: 'job_s', sessionId: 'sess_1', state: 'cancelled', exitCode: null, error: 'cancelled' };
    fake.jobs.job_n = { id: 'job_n', sessionId: null, state: 'cancelled', exitCode: null, error: 'session_stopped' };
    expect(await cli(['status', 'job_s', '--json'])).toBe(13);
    expect(summary().reason).toBeUndefined();
    expect(await cli(['status', 'job_n', '--json'])).toBe(13);
  });
});

describe('start', () => {
  it('names the Mutagen sync a sync, not a session', async () => {
    expect(await cli(['start'])).toBe(0);
    expect(stderr.join('')).toMatch(/sync testbox-/);
    expect(stderr.join('')).not.toMatch(/^session /m);
  });
});
