import type { DiskForecast } from '../../shared/monitoring'

const DAY = 86_400_000

// Least-squares slope in units per day, or null when the points cover too little time to mean anything.
export function slopePerDay(points: [time: number, value: number][], minSpanMs = 6 * 3_600_000): number | null {
  const real = points.filter(([, value]) => Number.isFinite(value))
  if (real.length < 2) return null
  const span = real.at(-1)![0] - real[0][0]
  if (span < minSpanMs) return null
  const t0 = real[0][0]
  const xs = real.map(([time]) => (time - t0) / DAY)
  const ys = real.map(([, value]) => value)
  const mx = xs.reduce((sum, x) => sum + x, 0) / xs.length
  const my = ys.reduce((sum, y) => sum + y, 0) / ys.length
  let num = 0
  let den = 0
  for (let index = 0; index < xs.length; index++) {
    num += (xs[index] - mx) * (ys[index] - my)
    den += (xs[index] - mx) ** 2
  }
  return den ? num / den : null
}

export function diskForecast(samples: [time: number, used: number, total: number][], now: number, windowDays = 7): DiskForecast | null {
  const last = samples.at(-1)
  if (!last) return null
  const [, used, total] = last
  const recent = samples.filter(([time]) => time > now - windowDays * DAY).map(([time, value]): [number, number] => [time, value])
  const perDay = slopePerDay(recent)
  const free = Math.max(0, total - used)
  return { usedPct: total ? (used / total) * 100 : 0, free, total, perDay, daysLeft: perDay && perDay > 0 ? free / perDay : null }
}

export type ContainerStart = { part: string; startedAt: string; restartCount: number; restarting: boolean; oomKilled: boolean }
export type StartLog = Record<string, { startedAt: string; restartCount: number; starts: number[] }>

/**
 * Counts container starts from successive inspections. Docker's RestartCount only moves for restarts
 * made by its restart policy; a start made by Coolify shows as a new StartedAt, so both are watched.
 */
export function trackStarts(log: StartLog, uuid: string, seen: ContainerStart[], now: number, windowMs: number) {
  let restarting = false
  let oom = false
  for (const container of seen) {
    const key = `${uuid}:${container.part}`
    const before = log[key]
    const entry = before ?? { startedAt: container.startedAt, restartCount: container.restartCount, starts: [] }
    if (before) {
      const policyRestarts = Math.max(0, container.restartCount - before.restartCount)
      const newStart = container.startedAt !== before.startedAt ? 1 : 0
      for (let count = Math.max(policyRestarts, newStart); count > 0; count--) entry.starts.push(now)
    }
    entry.startedAt = container.startedAt
    entry.restartCount = container.restartCount
    entry.starts = entry.starts.filter((time) => time > now - windowMs)
    log[key] = entry
    restarting ||= container.restarting
    oom ||= container.oomKilled
  }
  const counts = seen.map((container) => ({ part: container.part, starts: log[`${uuid}:${container.part}`].starts.length }))
  return { counts, restarting, oom }
}
