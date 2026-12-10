import { Body, Controller, Get, Inject, Param, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { JOB_SOURCE_MAX_LENGTH, SAFE_SEGMENT } from '@testbox/shared';
import type { AuthedRequest } from './auth.guard';
import { parse, publicJob } from './controllers';
import { SESSION_IDLE_MS, SESSION_MAX_MS, SessionsService } from './sessions.service';

const ignoreList = z.array(
  z
    .string()
    .max(1000)
    .refine((value) => !/[\n\0]/.test(value), 'illegal ignore pattern'),
);

const createBody = z.object({
  workspaceId: z.string().min(1),
  snapshotId: z.string().regex(/^snap_[a-f0-9]{24}$/),
  targetWorkerId: z.string().min(1).max(200),
  profile: z.string().min(1).max(100),
  requires: z.array(z.string()).optional(),
  setup: z.string().min(1).max(10_000).nullable().optional(),
  teardown: z.string().min(1).max(10_000).nullable().optional(),
  idleMs: z.number().int().min(SESSION_IDLE_MS.min).max(SESSION_IDLE_MS.max).optional(),
  maxMs: z.number().int().min(SESSION_MAX_MS.min).max(SESSION_MAX_MS.max).optional(),
  ignore: z.object({
    main: ignoreList,
    links: z.array(z.object({ name: z.string().regex(SAFE_SEGMENT), ignore: ignoreList })).optional(),
  }),
  source: z
    .object({
      path: z.string().min(1).max(JOB_SOURCE_MAX_LENGTH),
      branch: z.string().max(JOB_SOURCE_MAX_LENGTH).optional(),
      commit: z.string().max(JOB_SOURCE_MAX_LENGTH).optional(),
      dirty: z.boolean().optional(),
    })
    .passthrough()
    .optional(),
});

@Controller('sessions')
export class SessionsController {
  constructor(@Inject(SessionsService) private readonly sessions: SessionsService) {}

  @Post()
  async create(@Req() req: AuthedRequest, @Body() body: unknown) {
    const input = parse(createBody, body);
    return this.sessions.create(req.principal, {
      ...input,
      requires: input.requires ?? [],
      setup: input.setup ?? null,
      teardown: input.teardown ?? null,
      ignore: { main: input.ignore.main, links: input.ignore.links ?? [] },
    });
  }

  @Get(':id')
  async get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.sessions.get(req.principal.id, id);
  }

  @Post(':id/exec')
  async exec(@Req() req: AuthedRequest, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(
      z.object({
        command: z.string().min(1).max(10_000),
        timeoutMs: z
          .number()
          .int()
          .min(1000)
          .max(24 * 60 * 60 * 1000)
          .optional(),
        pull: z.array(z.string().min(1).max(1000)).max(50).optional(),
        background: z
          .string()
          .regex(SAFE_SEGMENT, { message: `a background name must match ${SAFE_SEGMENT.source}` })
          .optional(),
        snapshotId: z
          .string()
          .regex(/^snap_[a-f0-9]{24}$/)
          .optional(),
      }),
      body,
    );
    return { job: publicJob(await this.sessions.exec(req.principal, id, input)) };
  }

  @Post(':id/stop')
  async stop(@Req() req: AuthedRequest, @Param('id') id: string) {
    return { session: await this.sessions.stop(req.principal, id) };
  }
}
