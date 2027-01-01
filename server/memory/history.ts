// Daily memory peaks kept far longer than the 7 days of 5-minute readings, so trends and right-sizing
// can look back a month or more. Pure folding functions plus a small store.
import type { MemoryPart } from '../../shared/memory'
import { DAY, dayKey, gapMs, isComplete, type Point } from './analysis'

export type InstanceSample = { time: number; backend: number | null; postgres: number | null }

export type PartCount = { samples: number; maintenance: number }
// One instance on one UTC day. samples counts every reading taken, maintenance the ones left out of the peaks.
// parts counts the readings of each container on its own; days stored without it cannot say which
// container was read, so neither part's day counts as complete.
export type InstanceDay = {
  server: string | null
  samples: number
  maintenance: number
  backend: number | null
  postgres: number | null
  total: number | null
  parts?: Record<MemoryPart, PartCount>
}
export type ServerDay = { samples: number; maintenance: number; peak: number | null }
export type HistoryStore = { version: 1; instances: Record<string, Record<string, InstanceDay>>; servers: Record<string, Record<string, ServerDay>> }

export const KEEP_DAYS = 90
export const emptyHistory = (): HistoryStore => ({ version: 1, instances: {}, servers: {} })

const max = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.max(a, b))

export function rollupInstance(samples: InstanceSample[], server: string | null, inMaintenance: ((time: number) => boolean) | null, from = 0): Record<string, InstanceDay> {
  const days: Record<string, InstanceDay> = {}
  for (const sample of samples) {
    if (sample.time < from || (sample.backend == null && sample.postgres == null)) continue
    const day = dayKey(sample.time)
    const entry = (days[day] ??= { server, samples: 0, maintenance: 0, backend: null, postgres: null, total: null, parts: { backend: { samples: 0, maintenance: 0 }, postgres: { samples: 0, maintenance: 0 } } })
    const held = Boolean(inMaintenance?.(sample.time))
    entry.samples++
    if (held) entry.maintenance++
    for (const part of ['backend', 'postgres'] as const) {
      if (sample[part] == null) continue
      entry.parts![part].samples++
      if (held) entry.parts![part].maintenance++
    }
    if (held) continue
    entry.backend = max(entry.backend, sample.backend)
    entry.postgres = max(entry.postgres, sample.postgres)
    if (sample.backend != null && sample.postgres != null) entry.total = max(entry.total, sample.backend + sample.postgres)
  }
  return days
}

/**
 * Readings older than 7 days are dropped from memory one by one, so a day recomputed from what is left
 * can hold fewer readings than when it was first rolled up. A recomputed day replaces the stored one only
 * when it saw more readings, which also keeps a maintenance window that was pruned since from coming back
 * into a finished day's peak.
 */
export function mergeDays<T extends { samples: number; parts?: unknown }>(stored: Record<string, T> | undefined, fresh: Record<string, T>): Record<string, T> {
  const next = { ...stored }
  for (const [day, entry] of Object.entries(fresh)) {
    const kept = next[day]
    if (!kept || entry.samples > kept.samples || (entry.samples === kept.samples && entry.parts && !kept.parts)) next[day] = entry
  }
  return next
}

// Whether one container was read on at least half the day's intervals, maintenance left out.
export function partComplete(entry: InstanceDay, part: MemoryPart, intervalMs: number) {
  const count = entry.parts?.[part]
  return Boolean(count) && isComplete(count!.samples - count!.maintenance, intervalMs)
}

// Instances and servers that no longer exist keep their history for the retention period, then go.
export function pruneHistory(store: HistoryStore, now: number, keep = KEEP_DAYS) {
  const oldest = dayKey(now - keep * DAY)
  for (const group of [store.instances, store.servers] as Record<string, Record<string, unknown>>[])
    for (const [id, days] of Object.entries(group)) {
      for (const day of Object.keys(days)) if (day < oldest) delete days[day]
      if (!Object.keys(days).length) delete group[id]
    }
}

export type ServerMember = { uuid: string; samples: InstanceSample[]; inMaintenance: ((time: number) => boolean) | null; running: boolean }
export type ServerPoint = Point & { members: number }

/**
 * The memory all instances on one server used, reading by reading. Readings of different instances
 * are matched by interval. An instance is expected in an interval when it has a reading shortly before
 * and shortly after it, or when it runs now and the interval is at or after `expectFrom`; one expected
 * and missing makes the interval a gap, because a sum without it would look like a drop. Older silences
 * longer than a gap on either side mean it was stopped then, and it counts as using nothing.
 * `expectFrom` defaults to one gap before `now`; an alert passes the start of its sustained window, so
 * a running instance with no readings, or none lately, never makes the window look complete and low.
 */
export function serverSeries(members: ServerMember[], intervalMs: number, now: number, expectFrom = now - gapMs(intervalMs)): ServerPoint[] {
  const gap = gapMs(intervalMs)
  const slot = (time: number) => Math.round(time / intervalMs)
  const indexed = members.map((member) => {
    const bySlot = new Map<number, InstanceSample>()
    for (const sample of member.samples) bySlot.set(slot(sample.time), sample)
    return { member, bySlot, times: member.samples.map((sample) => sample.time).sort((a, b) => a - b) }
  })
  const slots = new Set<number>()
  for (const entry of indexed) for (const key of entry.bySlot.keys()) slots.add(key)
  const near = (times: number[], from: number, to: number) => {
    let low = 0
    let high = times.length
    while (low < high) {
      const mid = (low + high) >> 1
      if (times[mid] < from) low = mid + 1
      else high = mid
    }
    return low < times.length && times[low] <= to
  }
  const points: ServerPoint[] = []
  for (const key of [...slots].sort((a, b) => a - b)) {
    const time = key * intervalMs
    let sum = 0
    let members = 0
    let missing = false
    let maintenance = false
    for (const { member, bySlot, times } of indexed) {
      const sample = bySlot.get(key)
      if (sample) {
        if (sample.backend == null || sample.postgres == null) missing = true
        else sum += sample.backend + sample.postgres
        members++
        if (member.inMaintenance?.(sample.time)) maintenance = true
        continue
      }
      if (member.running && time >= expectFrom) {
        missing = true
        continue
      }
      if (near(times, time - gap, time - 1) && near(times, time + 1, time + gap)) missing = true
    }
    points.push({ time, value: missing ? null : sum, maintenance, members })
  }
  return points
}

export function rollupServer(points: ServerPoint[], from = 0): Record<string, ServerDay> {
  const days: Record<string, ServerDay> = {}
  for (const point of points) {
    if (point.time < from) continue
    const entry = (days[dayKey(point.time)] ??= { samples: 0, maintenance: 0, peak: null })
    if (point.value == null) continue
    entry.samples++
    if (point.maintenance) entry.maintenance++
    else entry.peak = max(entry.peak, point.value)
  }
  return days
}
