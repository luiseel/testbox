export type AppErrorCode =
  | 'AUTH'
  | 'NO_WORKER'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'BAD_REQUEST'
  | 'SYNC'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'SESSION_GONE'
  | 'INTERNAL';

export class AppError extends Error {
  constructor(
    readonly code: AppErrorCode,
    message: string,
    readonly status = 400,
    /** Why, for codes that have one (SESSION_GONE: not_found, expired, stopped). */
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
