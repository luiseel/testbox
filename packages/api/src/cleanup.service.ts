import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import {
  cleanupExpired,
  deleteSessionData,
  expireSessionLeases,
  isFinalSession,
  isTerminal,
  JobStore,
  listAllSessions,
} from '@testbox/shared';
import { APP_OPTIONS, JOB_STORE, type AppOptions } from './options';

@Injectable()
export class CleanupService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    @Inject(APP_OPTIONS) private readonly options: AppOptions,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(
      () => {
        void this.runOnce().catch(() => undefined);
      },
      60 * 60 * 1000,
    );
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(now = Date.now()): Promise<{ removed: string[] }> {
    const removed = await cleanupExpired(this.options.dataDir, now);
    const jobs = await this.store.listAllJobs();
    for (const job of jobs) {
      if (!isTerminal(job.state)) continue;
      if (job.retentionUntil > now) continue;
      await this.store.deleteJobData(job.id);
      removed.removed.push(`redis/${job.id}`);
    }
    for (const session of await listAllSessions(this.store)) {
      if (!isFinalSession(session.state) || session.retentionUntil > now) continue;
      // Not cleaned yet: the worker runs the teardown when it starts again, and needs this record for it.
      // A worker that is gone for good (no record) never comes back, so its sessions go.
      if (session.cleanedAt === null && (await this.store.getWorker(session.workerId))) continue;
      await deleteSessionData(this.store, session.id);
      removed.removed.push(`redis/${session.id}`);
    }
    return removed;
  }
}

@Injectable()
export class LeaseSweeper implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    @Inject(APP_OPTIONS) private readonly options: AppOptions,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.store.expireLeases(Date.now()).catch(() => undefined);
      void expireSessionLeases(this.store, Date.now()).catch(() => undefined);
    }, this.options.sweeperMs);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
