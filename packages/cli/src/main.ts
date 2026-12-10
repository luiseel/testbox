#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import type { EventEmitter } from 'events';
import { ExitCode } from '@testbox/shared';
import { AdminApp, DEFAULT_GIT_REF, type AddWorkerFlags, type InitControlPlaneFlags, type UpgradeFlags } from './admin';
import { exitCodeForFailure, TestboxApp, type CliIO } from './commands';
import { DeveloperApp } from './developer';
import { SessionApp, type ExecFlags, type SessionStartFlags } from './session-commands';
import { Output } from './output';
import { defaultSpawn } from './remote';

function defaultPrompt(question: string): Promise<string> {
  process.stderr.write(question);
  return new Promise((resolve) => {
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (data) => resolve(String(data)));
  });
}

/**
 * On macOS a write to a pipe is asynchronous, and process.exit() drops what
 * is still buffered: `testbox verify … | tail` lost the last log lines.
 * Exit only after both streams have flushed.
 */
export function exitAfterFlush(
  code: number,
  streams: { write(chunk: string, cb: () => void): boolean }[] = [process.stdout, process.stderr],
  exit: (code: number) => void = (value) => process.exit(value),
): void {
  let pending = streams.length;
  for (const stream of streams) {
    stream.write('', () => {
      pending -= 1;
      if (pending === 0) exit(code);
    });
  }
}

export async function runCli(argv: string[], io: Partial<CliIO> = {}): Promise<number> {
  // `--json` is a flag of testbox only before `--`: after it, the words are the command of `exec`.
  const end = argv.indexOf('--');
  const head = end < 0 ? argv : argv.slice(0, end);
  const json = head.includes('--json');
  const args = [...head.filter((arg) => arg !== '--json'), ...(end < 0 ? [] : argv.slice(end))];
  const full: CliIO = {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    cwd: io.cwd ?? process.cwd(),
    homeDir: io.homeDir ?? process.env.HOME ?? '',
    isTTY: io.isTTY ?? Boolean(process.stdin.isTTY),
    prompt: io.prompt ?? defaultPrompt,
    signals: io.signals ?? (process as unknown as EventEmitter),
    remote: io.remote ?? { run: defaultSpawn },
    fetchImpl: io.fetchImpl,
  };
  const app = new TestboxApp(full, json);
  const sessionApp = new SessionApp(full, json);
  const adminApp = new AdminApp(full, json);
  const developerApp = new DeveloperApp(full, json);
  let code = 0;
  const program = new Command();
  program.exitOverride();
  program.configureOutput({
    writeOut: (text) => full.stdout.write(text),
    writeErr: (text) => full.stderr.write(text),
  });
  program.name('testbox').description('run builds and tests on a self-hosted worker, from an agent or a terminal');

  const common = (command: Command) =>
    command
      .option('--timeout <seconds>', 'job timeout in seconds')
      .option('--priority <n>', 'higher runs sooner')
      .option('--workspace <id>', 'workspace id')
      .option('--direct', 'flush and run over SSH without the queue')
      .option('--detach', 'submit and return without waiting')
      .option('--quiet', 'do not print the job log; it is still written to .testbox/logs/<job-id>.log')
      .option('--ssh-host <host>', 'ssh config host');

  /** `--link <name>=<path>` on verify and run: where a linked checkout is. Repeatable. */
  const linkFlag = (command: Command) =>
    command.option(
      '--link <name=path>',
      'the checkout of a link (repeatable; a relative path is relative to the current directory)',
      (value: string, previous: string[] = []) => [...previous, value],
    );

  program
    .command('login')
    .description('store the API URL and token (testbox setup does this for you)')
    .requiredOption('--token <token>', 'API token')
    .requiredOption('--api-url <url>', 'API base URL')
    .option('--ssh-host <host>', 'ssh config host')
    .action(async (opts: { token: string; apiUrl: string; sshHost?: string }) => {
      code = await app.login(opts.token, opts.apiUrl, opts.sshHost);
    });

  program
    .command('setup')
    .description('set up this machine: Mutagen, login, SSH key, then testbox doctor')
    .requiredOption('--api-url <url>', 'API base URL (from your admin)')
    .requiredOption('--token <token>', 'API token (from your admin)')
    .action(async (opts: { apiUrl: string; token: string }) => {
      code = await developerApp.setup(opts.apiUrl, opts.token);
    });

  program
    .command('doctor')
    .description('check the API, Mutagen, stale syncs, each worker, and the profiles in testbox.yml')
    .action(async () => {
      code = await developerApp.doctor();
    });

  program
    .command('prune')
    .description('terminate stale testbox syncs: the checkout is deleted, or it does not own the sync')
    .option('--dry-run', 'only print the syncs it would terminate')
    .action(async (opts: { dryRun?: boolean }) => {
      code = await developerApp.prune(Boolean(opts.dryRun));
    });

  program
    .command('init')
    .description('write a starting testbox.yml for this repo')
    .option('--force', 'replace an existing testbox.yml')
    .action(async (opts: { force?: boolean }) => {
      code = await developerApp.init(Boolean(opts.force));
    });

  common(program.command('start').description('start syncing this repo to the workers')).action(async (opts) => {
    code = await app.start(opts);
  });

  program
    .command('stop')
    .description('stop syncing this repo')
    .action(async () => {
      code = await app.stop();
    });

  program
    .command('profiles')
    .description('list the profiles in testbox.yml (--json for a machine-readable list)')
    .action(async () => {
      code = await app.profiles();
    });

  program
    .command('workers')
    .description('show the workers and their free slots (--json for a machine-readable list)')
    .option('--profile <name>', 'only the workers that can run this profile, and if one can start it now')
    .action(async (opts: { profile?: string }) => {
      code = await app.workers(opts.profile);
    });

  linkFlag(
    common(
      program
        .command('run')
        .description('run a command on a worker')
        .argument('<command>', 'command to run')
        .option(
          '--profile <name>',
          'use the requires, artifacts, and links of this profile; the job replaces a queued job of the same profile in this workspace',
        ),
    ),
  ).action(async (command: string, opts) => {
    code = await app.run(command, opts);
  });

  linkFlag(
    common(
      program
        .command('verify')
        .description('run a profile from testbox.yml on a worker')
        .argument('<profile>', 'profile from testbox.yml'),
    ),
  ).action(async (profile: string, opts) => {
    code = await app.verify(profile, opts);
  });

  program
    .command('status')
    .description('show the state of a job')
    .argument('<job-id>')
    .action(async (jobId: string) => {
      code = await app.status(jobId);
    });

  program
    .command('logs')
    .description('print the log of a job')
    .argument('<job-id>')
    .option('--follow', 'stream until the job finishes')
    .action(async (jobId: string, opts: { follow?: boolean }) => {
      code = await app.logs(jobId, Boolean(opts.follow));
    });

  program
    .command('cancel')
    .description('cancel a job')
    .argument('<job-id>')
    .action(async (jobId: string) => {
      code = await app.cancel(jobId);
    });

  program
    .command('artifacts')
    .description('download the artifacts of a job into .testbox/<job-id>/')
    .argument('<job-id>')
    .action(async (jobId: string) => {
      code = await app.artifacts(jobId);
    });

  const session = program
    .command('session')
    .description('a worker slot and folder that stay between commands: start one, run testbox exec in it, stop it');

  linkFlag(
    session
      .command('start')
      .description('start a session of a profile: sync, snapshot, take a slot, and run the setup of the profile')
      .requiredOption('--profile <name>', 'profile from testbox.yml')
      .option('--idle-timeout <seconds>', 'end the session after this long with no exec (default 600)')
      .option('--max-life <seconds>', 'end the session after this long (default 7200)')
      .option('--quiet', 'do not print the setup log; it is still written to .testbox/logs/<job-id>.log')
      .option('--ssh-host <host>', 'ssh config host'),
  ).action(async (opts: SessionStartFlags) => {
    code = await sessionApp.sessionStart(opts);
  });

  session
    .command('status')
    .description('show the state of a session, its times, and its background execs')
    .argument('<session-id>')
    .action(async (id: string) => {
      code = await sessionApp.sessionStatus(id);
    });

  session
    .command('stop')
    .description('end a session: the worker runs its teardown and frees the slot')
    .argument('<session-id>')
    .action(async (id: string) => {
      code = await sessionApp.sessionStop(id);
    });

  session
    .command('logs')
    .description('print the log of a background exec of a session')
    .argument('<session-id>')
    .argument('<name>', 'the --name of the background exec')
    .option('--follow', 'stream until it ends')
    .action(async (id: string, name: string, opts: { follow?: boolean }) => {
      code = await sessionApp.sessionLogs(id, name, Boolean(opts.follow));
    });

  linkFlag(
    program
      .command('exec')
      .description('run a command in a session: testbox exec <session-id> [flags] -- <command>')
      .argument('<session-id>')
      .argument('[command...]', 'the command, after --; one argument is a shell line')
      .option('--sync', 'send the changes of this checkout to the session first')
      .option(
        '--pull <glob>',
        'download the matching files into .testbox/<session-id>/ (repeatable)',
        (value: string, previous: string[] = []) => [...previous, value],
      )
      .option('--timeout <seconds>', 'exec timeout in seconds (default 1800)')
      .option('--background', 'start a process that runs until it exits or the session ends; needs --name')
      .option('--name <name>', 'the name of a background exec')
      .option('--quiet', 'do not print the log; it is still written to .testbox/logs/<job-id>.log')
      .option('--ssh-host <host>', 'ssh config host'),
  ).action(async (id: string, words: string[], opts: ExecFlags) => {
    code = await sessionApp.exec(id, words, opts);
  });

  const admin = program.command('admin').description('set up the control plane, workers, and users over SSH');

  admin
    .command('init-control-plane')
    .description('install or update the API and Redis on a host, then log in')
    .argument('<ssh-host>', 'user@host of the control-plane machine')
    .option('--address <ip>', 'LAN IP that workers and developers use (default: the host in <ssh-host>)')
    .option('--api-port <port>', 'API port', '3000')
    .option('--redis-port <port>', 'Redis port that workers connect to', '6379')
    .option('--repo-dir <dir>', 'checkout on the host', '~/testbox/app')
    .option('--data-dir <dir>', 'API data directory on the host', '~/testbox')
    .option('--git-url <url>', 'repo to clone (default: origin of this checkout)')
    .option('--ref <branch>', 'branch to deploy', DEFAULT_GIT_REF)
    .option('--user <name>', 'your user name on the API (default: your login name)')
    .action(async (sshHost: string, opts: InitControlPlaneFlags) => {
      code = await adminApp.initControlPlane(sshHost, opts);
    });

  admin
    .command('add-worker')
    .description('install or repair a worker on a host, wait for it, and run a test job on it')
    .argument('<ssh-host>', 'user@host of the worker machine')
    .option('--address <ip>', 'LAN IP that developers sync to (default: the host in <ssh-host>)')
    .option('--id <id>', 'worker id (default: <short hostname>-1)')
    .option('--capacity <n>', 'jobs at the same time', '1')
    .option('--labels <list>', 'extra labels, comma-separated')
    .option('--repo-dir <dir>', 'checkout on the host', '~/testbox/app')
    .option('--data-dir <dir>', 'worker data directory on the host', '~/testbox')
    .option('--git-url <url>', 'repo to clone (default: origin of this checkout)')
    .option('--ref <branch>', 'branch to deploy', DEFAULT_GIT_REF)
    .option('--wait <seconds>', 'how long to wait for the first heartbeat', '600')
    .option('--no-smoke', 'skip the test job')
    .action(async (sshHost: string, opts: AddWorkerFlags) => {
      code = await adminApp.addWorker(sshHost, opts);
    });

  admin
    .command('upgrade')
    .description('update the control plane, then pull, build, and restart every worker')
    .option('--git-url <url>', 'repo to pull (default: origin of this checkout)')
    .option('--ref <branch>', 'branch to deploy', DEFAULT_GIT_REF)
    .option('--no-control-plane', 'update the workers only')
    .action(async (opts: UpgradeFlags) => {
      code = await adminApp.upgrade(opts);
    });

  admin
    .command('authorize')
    .description("add a developer's SSH public key to every worker")
    .argument('<public-key>', 'one line, for example the content of ~/.ssh/id_ed25519.pub')
    .action(async (publicKey: string) => {
      code = await adminApp.authorize(publicKey);
    });

  admin
    .command('add-user')
    .description('create a user (or reuse it) and print a new token for them')
    .argument('<name>', 'lower case, for example ana or ci-bot')
    .action(async (name: string) => {
      code = await adminApp.addUser(name);
    });

  try {
    await program.parseAsync(args, { from: 'user' });
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) return 0;
      // Commander already wrote the message to stderr. With --json, also end stdout with the summary line.
      if (json) new Output(true, full.stdout, full.stderr).failure(err.message.trim(), ExitCode.Usage);
      return ExitCode.Usage;
    }
    // An error no command caught: still one summary line, with the exit code of its class.
    const exit = exitCodeForFailure(err);
    new Output(json, full.stdout, full.stderr).failure(err instanceof Error ? err.message : String(err), exit);
    return exit;
  }
  return code;
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((code) => exitAfterFlush(code))
    .catch((err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
