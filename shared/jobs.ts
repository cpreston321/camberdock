export type ScopedJob = { status: string; scope?: string[] }

// Exports and restores are heavy on the server, so only this many run side by side.
export const MAX_JOBS = 3

/** The running job that shares an instance with `scope`. A job without a scope may touch the whole fleet, so it clashes with everything. */
export function clashingJob<T extends ScopedJob>(jobs: T[], scope?: string[]): T | undefined {
  return jobs.find((job) => job.status === 'running' && (!scope || !job.scope || job.scope.some((id) => scope.includes(id))))
}

/** What stops a job with this scope from starting now: a clash, or no free slot. */
export function blockingJob<T extends ScopedJob>(jobs: T[], scope?: string[]): T | undefined {
  const running = jobs.filter((job) => job.status === 'running')
  return clashingJob(running, scope) ?? (running.length >= MAX_JOBS ? running[0] : undefined)
}
