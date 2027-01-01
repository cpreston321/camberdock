// Decides when an instance's memory and CPU limits should change, from what it actually used.
// Pure functions only, so the rules can be tested without Docker or Coolify.

export type Part = 'backend' | 'postgres'
export type Resource = 'memory' | 'cpus'
export type Limits = { backendCpus: string; backendMemory: string; postgresCpus: string; postgresMemory: string }
// One 5-minute sample of a container: the most memory it could not give back, its average CPU in
// percent of one core, and the share of CPU periods in which its limit held it back.
export type Reading = { time: number; working: number | null; cpu: number | null; throttled: number | null }
export type Change = { part: Part; resource: Resource; from: number; to: number; why: string }
export type Plan = { changes: Change[]; urgent: boolean; grow: boolean }
export type SizingInput = {
  now: number
  limits: Limits
  readings: Record<Part, Reading[]>
  // Killed by the kernel for running out of memory since the limits last changed.
  oom: Partial<Record<Part, boolean>>
  lastChange: number
  host: { memory: number | null; cpus: number | null }
}

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const MINUTE = 60_000
const DAY = 86_400_000

export const HEADROOM = 1.5
export const FLOOR: Record<Part, Record<Resource, number>> = { backend: { memory: GiB, cpus: 1 }, postgres: { memory: 512 * MiB, cpus: 0.5 } }
const CEILING: Record<Part, { memory: number; share: number }> = { backend: { memory: 16 * GiB, share: 0.5 }, postgres: { memory: 8 * GiB, share: 0.25 } }

export function parseMemory(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?i?b?$/i.exec(value.trim())
  if (!match) return null
  return Math.round(Number(match[1]) * ({ k: 1024, m: MiB, g: GiB }[(match[2] ?? '').toLowerCase() as 'k' | 'm' | 'g'] ?? 1))
}

export const formatMemory = (bytes: number) => (bytes % GiB === 0 ? `${bytes / GiB}G` : `${Math.round(bytes / MiB)}M`)
export const describeMemory = (bytes: number) => (bytes >= GiB ? `${+(bytes / GiB).toFixed(bytes % GiB === 0 ? 0 : 1)} GB` : `${Math.round(bytes / MiB)} MB`)

// Small limits move in 256 MB steps, larger ones in 512 MB steps.
const step = (bytes: number) => (bytes <= 2 * GiB ? 256 * MiB : 512 * MiB)
export const roundMemory = (bytes: number) => Math.ceil(bytes / step(bytes)) * step(bytes)
export const roundCpus = (cpus: number) => Math.ceil(cpus * 2) / 2

// Least-squares slope of the daily peaks, in bytes per day, and the latest peak.
function dailyTrend(readings: { time: number; working: number }[], now: number) {
  const peaks = new Map<number, number>()
  for (const reading of readings) {
    const day = Math.floor((now - reading.time) / DAY)
    peaks.set(day, Math.max(peaks.get(day) ?? 0, reading.working))
  }
  const points = [...peaks].map(([day, peak]) => ({ x: -day, y: peak }))
  if (points.length < 4) return null
  const meanX = points.reduce((sum, point) => sum + point.x, 0) / points.length
  const meanY = points.reduce((sum, point) => sum + point.y, 0) / points.length
  const slope = points.reduce((sum, point) => sum + (point.x - meanX) * (point.y - meanY), 0) / points.reduce((sum, point) => sum + (point.x - meanX) ** 2, 0)
  return { slope, latest: peaks.get(0) ?? peaks.get(1) ?? meanY }
}

export function ceilingFor(part: Part, hostMemory: number | null) {
  const share = hostMemory ? Math.floor((hostMemory * CEILING[part].share) / (512 * MiB)) * 512 * MiB : Infinity
  return Math.max(FLOOR[part].memory, Math.min(CEILING[part].memory, share))
}

function memoryChange(part: Part, limit: number, readings: Reading[], input: SizingInput): (Change & { urgent: boolean }) | null {
  const { now, lastChange } = input
  const ceiling = ceilingFor(part, input.host.memory)
  // The ceiling only bounds raises: a limit set above it by hand is never pushed down below what was used.
  const sized = (base: number) => Math.min(Math.max(ceiling, limit), Math.max(FLOOR[part].memory, roundMemory(base * HEADROOM)))
  const known = readings.filter((reading): reading is Reading & { working: number } => reading.working != null)
  const label = describeMemory(limit)
  const grow = (to: number, why: string, urgent: boolean) => (to > limit ? { part, resource: 'memory' as const, from: limit, to, why, urgent } : null)

  if (input.oom[part]) {
    const peak = known.length ? Math.max(...known.map((reading) => reading.working)) : limit
    return grow(Math.min(ceiling, Math.max(sized(peak), roundMemory(limit * HEADROOM))), `It was stopped for running out of its ${label}.`, true)
  }
  if (!known.length) return null
  const recent = known.filter((reading) => reading.time > now - 16 * MINUTE)
  const settled = now - lastChange > 30 * MINUTE
  if (settled && recent.length >= 3 && recent.every((reading) => reading.working >= 0.9 * limit)) {
    const busiest = Math.max(...recent.map((reading) => reading.working))
    return grow(Math.min(ceiling, Math.max(sized(busiest), roundMemory(limit * 1.25))), `It has used over 90% of its ${label} for the last 15 minutes.`, true)
  }
  const sinceChange = known.filter((reading) => reading.time > lastChange)
  const trend = dailyTrend(sinceChange, now)
  if (trend && trend.slope > 0) {
    const inThreeDays = trend.latest + trend.slope * 3
    if (inThreeDays >= 0.85 * limit) return grow(sized(inThreeDays), `Its daily peak grows by about ${describeMemory(trend.slope)} a day and would reach its limit within 3 days.`, false)
  }
  // Shrinking waits for a full week of data since the last change, so a weekly busy day is seen.
  // Readings on every day, so a week with holes in it (stopped, or the panel was down) does not count.
  if (now - lastChange >= 7 * DAY && known[0].time <= now - 7 * DAY + 30 * MINUTE && new Set(sinceChange.map((reading) => Math.floor((now - reading.time) / DAY))).size >= 7) {
    // The highest reading, not a percentile: a weekly job may only run for an hour.
    const peak = Math.max(...sinceChange.map((reading) => reading.working))
    const to = sized(peak)
    if (to <= 0.6 * limit && limit - to >= 512 * MiB) return { part, resource: 'memory', from: limit, to, why: `Its busiest moment this week used ${describeMemory(peak)}, so ${describeMemory(to)} still leaves half as much again.`, urgent: false }
  }
  return null
}

// CPU limits are only raised: unused CPU is shared by every container anyway, so a lower limit frees nothing.
function cpuChange(part: Part, cpus: number, readings: Reading[], input: SizingInput): (Change & { urgent: boolean }) | null {
  const recent = readings.filter((reading) => reading.time > input.now - 16 * MINUTE && reading.throttled != null).map((reading) => reading.throttled!)
  if (input.now - input.lastChange <= 30 * MINUTE || recent.length < 3) return null
  const held = recent.reduce((sum, value) => sum + value, 0) / recent.length
  if (held < 0.25) return null
  const to = Math.min(roundCpus(cpus * HEADROOM), input.host.cpus ?? Infinity)
  return to > cpus ? { part, resource: 'cpus', from: cpus, to, why: `Its ${cpus}-core limit held it back ${Math.round(held * 100)}% of the time in the last 15 minutes.`, urgent: true } : null
}

export function planSizing(input: SizingInput): Plan | null {
  const changes: (Change & { urgent: boolean })[] = []
  for (const part of ['backend', 'postgres'] as Part[]) {
    const memory = parseMemory(input.limits[`${part}Memory`])
    const cpus = Number(input.limits[`${part}Cpus`])
    if (!memory || !(cpus > 0)) return null
    const readings = input.readings[part]
    const byMemory = memoryChange(part, memory, readings, input)
    const byCpu = cpuChange(part, cpus, readings, input)
    if (byMemory) changes.push(byMemory)
    if (byCpu) changes.push(byCpu)
  }
  const urgent = changes.some((change) => change.urgent)
  // An urgent raise goes out on its own; anything that can wait goes with the next quiet hour.
  const chosen = urgent ? changes.filter((change) => change.urgent) : changes
  if (!chosen.length) return null
  return { changes: chosen.map(({ urgent: _, ...change }) => change), urgent, grow: chosen.every((change) => change.to > change.from) }
}

export const describeChange = (change: Change) =>
  `${change.part === 'backend' ? 'Backend' : 'Postgres'} ${change.resource === 'memory' ? `memory ${describeMemory(change.from)} to ${describeMemory(change.to)}` : `CPU ${change.from} to ${change.to} cores`}`

export function applyPlan(limits: Limits, plan: Plan): Limits {
  const next = { ...limits }
  for (const change of plan.changes) {
    if (change.resource === 'memory') next[`${change.part}Memory`] = formatMemory(change.to)
    else next[`${change.part}Cpus`] = String(change.to)
  }
  return next
}
