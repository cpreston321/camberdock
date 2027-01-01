// Memory over time for the fleet dashboard: each instance's Convex backend and Postgres readings,
// folded into peaks per bucket so a chart of any range has a bounded number of points.
export const MEMORY_RANGES = ['1h', '24h', '7d', '30d'] as const
export type MemoryRange = (typeof MEMORY_RANGES)[number]
export const isMemoryRange = (value: unknown): value is MemoryRange => typeof value === 'string' && (MEMORY_RANGES as readonly string[]).includes(value)

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

// 1h keeps every reading; 30d comes from the daily peaks kept for 90 days, the others from the 7 days of readings.
export const RANGE_SPEC: Record<MemoryRange, { span: number; bucket: number | null; label: string; source: 'readings' | 'days' }> = {
  '1h': { span: HOUR, bucket: null, label: '1 hour', source: 'readings' },
  '24h': { span: DAY, bucket: 15 * MINUTE, label: '24 hours', source: 'readings' },
  '7d': { span: 7 * DAY, bucket: HOUR, label: '7 days', source: 'readings' },
  '30d': { span: 30 * DAY, bucket: DAY, label: '30 days', source: 'days' },
}

export const bucketFor = (range: MemoryRange, intervalMs: number) => RANGE_SPEC[range].bucket ?? Math.max(MINUTE, intervalMs)

export type MemoryPoint = [time: number, backend: number | null, postgres: number | null]

export type InstanceHistory = {
  uuid: string
  name: string
  server: string | null
  stopped: boolean
  measured: boolean
  limits: { backend: number | null; postgres: number | null }
  points: MemoryPoint[]
}

export type MemoryHistory = {
  range: MemoryRange
  from: number
  to: number
  bucketMs: number
  generatedAt: number
  instances: InstanceHistory[]
}

export type MemoryReading = { time: number; backend: number | null; postgres: number | null }

const max = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.max(a, b))

// The highest reading of each container in each bucket. A bucket's time is its start.
export function bucketPeaks(readings: MemoryReading[], from: number, to: number, bucketMs: number): MemoryPoint[] {
  const buckets = new Map<number, MemoryPoint>()
  for (const reading of readings) {
    if (reading.time < from || reading.time > to || (reading.backend == null && reading.postgres == null)) continue
    const start = Math.floor(reading.time / bucketMs) * bucketMs
    const point = buckets.get(start) ?? [start, null, null]
    point[1] = max(point[1], reading.backend)
    point[2] = max(point[2], reading.postgres)
    buckets.set(start, point)
  }
  return [...buckets.values()].sort((a, b) => a[0] - b[0])
}

/**
 * Backend and Postgres summed across instances at each bucket. Over buckets longer than a reading this
 * adds each instance's own peak, which can be higher than the fleet ever used at one moment: a safe
 * reading for capacity, and the chart says so.
 */
export function fleetSeries(instances: Pick<InstanceHistory, 'points'>[]): MemoryPoint[] {
  const sums = new Map<number, MemoryPoint>()
  for (const instance of instances)
    for (const [time, backend, postgres] of instance.points) {
      const point = sums.get(time) ?? [time, null, null]
      if (backend != null) point[1] = (point[1] ?? 0) + backend
      if (postgres != null) point[2] = (point[2] ?? 0) + postgres
      sums.set(time, point)
    }
  return [...sums.values()].sort((a, b) => a[0] - b[0])
}

export const pointTotal = (point: MemoryPoint) => (point[1] == null && point[2] == null ? null : (point[1] ?? 0) + (point[2] ?? 0))

// Newest point with any reading, and the highest total in the range.
export function summarize(points: MemoryPoint[]) {
  let latest: MemoryPoint | null = null
  let peak: MemoryPoint | null = null
  for (const point of points) {
    if (pointTotal(point) == null) continue
    latest = point
    if (peak == null || pointTotal(point)! > pointTotal(peak)!) peak = point
  }
  return { latest, peak }
}

/**
 * Adds live readings (from the panel's update stream) after the last stored point of a 1-hour view, so
 * the line moves between the 5-minute samples. Readings at or before the last stored point are dropped.
 */
export function withLive(points: MemoryPoint[], live: MemoryPoint[], from: number): MemoryPoint[] {
  const last = points.at(-1)?.[0] ?? -Infinity
  return [...points, ...live.filter((point) => point[0] > last && point[0] >= from)]
}
