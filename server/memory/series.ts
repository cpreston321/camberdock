// The memory history behind /api/memory/history: readings for ranges up to 7 days, stored daily peaks
// for 30 days. Pure, so it is tested without the watch around it.
import { bucketFor, bucketPeaks, type InstanceHistory, type MemoryHistory, type MemoryPoint, type MemoryRange, type MemoryReading, RANGE_SPEC } from '../../shared/memory-history'
import { DAY, dayStart } from './analysis'

export type SeriesInstance = { uuid: string; name: string; server: string | null; stopped: boolean; measured: boolean; limits: { backend: number | null; postgres: number | null } }
export type SeriesDeps = {
  range: MemoryRange
  now: number
  intervalMs: number
  instances: SeriesInstance[]
  readings: (uuid: string) => MemoryReading[]
  days: (uuid: string) => Record<string, { backend: number | null; postgres: number | null }> | undefined
}

export function buildMemoryHistory({ range, now, intervalMs, instances, readings, days }: SeriesDeps): MemoryHistory {
  const spec = RANGE_SPEC[range]
  const bucketMs = bucketFor(range, intervalMs)
  // A daily range starts at a day boundary, so the oldest day is whole rather than cut off mid-day.
  const from = spec.source === 'days' ? Math.floor((now - spec.span) / DAY) * DAY + DAY : now - spec.span
  const pointsOf = (uuid: string): MemoryPoint[] => {
    if (spec.source === 'readings') return bucketPeaks(readings(uuid), from, now, bucketMs)
    return Object.entries(days(uuid) ?? {})
      .map(([day, entry]): MemoryPoint => [dayStart(day), entry.backend, entry.postgres])
      .filter(([time, backend, postgres]) => time >= from && time <= now && (backend != null || postgres != null))
      .sort((a, b) => a[0] - b[0])
  }
  return {
    range,
    from,
    to: now,
    bucketMs,
    generatedAt: now,
    instances: instances.map((inst): InstanceHistory => ({ ...inst, points: inst.measured ? pointsOf(inst.uuid) : [] })).sort((a, b) => a.name.localeCompare(b.name)),
  }
}
