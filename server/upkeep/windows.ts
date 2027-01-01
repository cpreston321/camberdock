import type { Confidence, InstanceWindow, Signal, SignalId, WindowPick, WindowsView } from '../../shared/upkeep'

// Convex does not report request counts to the panel. These readings rise and fall with traffic, so they
// stand in for it. Latency comes from the panel's own health probe and also moves with the network, so it counts least.
export const SIGNALS: Omit<Signal, 'samples'>[] = [
  { id: 'backendCpu', label: 'Backend CPU', weight: 0.5 },
  { id: 'postgresCpu', label: 'Postgres CPU', weight: 0.3 },
  { id: 'latency', label: 'Health probe latency', weight: 0.2 },
]
export const PROXY_NOTE =
  'Estimated from proxy signals, not request counts: backend CPU, Postgres CPU and the health probe latency the panel already records. Busy background jobs look like traffic, and quiet traffic with heavy crons looks busy.'

export type Reading = { time: number; backendCpu: number | null; postgresCpu: number | null; latency: number | null }
export type Series = { uuid: string; name: string; readings: Reading[] }

const HOURS_IN_WEEK = 168
const DAY_MS = 86_400_000

const percentile = (values: number[], share: number) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]
}
export const hourOfWeek = (time: number) => {
  const date = new Date(time)
  return date.getUTCDay() * 24 + date.getUTCHours()
}
const usable = (value: number | null): value is number => value != null && Number.isFinite(value) && value >= 0

// Each reading scored 0 (quiet) to 1 (as busy as the instance's 95th percentile or more), per instance,
// so a large instance does not drown out a small one.
export function loadOf(readings: Reading[]): { time: number; load: number }[] {
  const scale = new Map<SignalId, number>()
  for (const signal of SIGNALS) {
    const values = readings.map((reading) => reading[signal.id]).filter(usable)
    const top = percentile(values, 0.95)
    // A signal that never moves says nothing about when traffic comes.
    if (top && top > Math.min(...values)) scale.set(signal.id, top)
  }
  return readings.flatMap((reading) => {
    let sum = 0
    let weight = 0
    for (const signal of SIGNALS) {
      const value = reading[signal.id]
      const top = scale.get(signal.id)
      if (!top || !usable(value)) continue
      sum += Math.min(1, value / top) * signal.weight
      weight += signal.weight
    }
    return weight ? [{ time: reading.time, load: sum / weight }] : []
  })
}

function buckets(points: { time: number; load: number }[]) {
  const sums = new Array<number>(HOURS_IN_WEEK).fill(0)
  const counts = new Array<number>(HOURS_IN_WEEK).fill(0)
  for (const point of points) {
    const hour = hourOfWeek(point.time)
    sums[hour] += point.load
    counts[hour]++
  }
  return sums.map((sum, hour) => (counts[hour] ? sum / counts[hour] : null))
}

function confidenceOf(days: number, coverage: number): Confidence {
  if (days >= 6 && coverage >= 0.8) return 'high'
  if (days >= 3 && coverage >= 0.5) return 'medium'
  if (days >= 1 && coverage > 0) return 'low'
  return 'none'
}

const overlaps = (a: WindowPick, b: WindowPick) => {
  const distance = (((a.startHour - b.startHour) % HOURS_IN_WEEK) + HOURS_IN_WEEK) % HOURS_IN_WEEK
  return distance < b.hours || HOURS_IN_WEEK - distance < a.hours
}

// The quietest stretches of the week. A stretch needs readings for at least half its hours to count.
export function pickWindows(byHour: (number | null)[], hours: number, count: number): WindowPick[] {
  const candidates: WindowPick[] = []
  for (let start = 0; start < HOURS_IN_WEEK; start++) {
    const values: number[] = []
    for (let step = 0; step < hours; step++) {
      const value = byHour[(start + step) % HOURS_IN_WEEK]
      if (value != null) values.push(value)
    }
    const coverage = values.length / hours
    if (coverage < 0.5) continue
    candidates.push({ startHour: start, hours, load: Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 1000) / 1000, coverage: Math.round(coverage * 100) / 100 })
  }
  candidates.sort((a, b) => a.load - b.load || b.coverage - a.coverage || a.startHour - b.startHour)
  const picked: WindowPick[] = []
  for (const candidate of candidates) {
    if (picked.length >= count) break
    if (!picked.some((pick) => overlaps(pick, candidate))) picked.push(candidate)
  }
  return picked
}

const distinctDays = (times: number[]) => new Set(times.map((time) => Math.floor(time / DAY_MS))).size

export function recommendWindows(series: Series[], options: { hours?: number; count?: number; quietHour: number }): WindowsView {
  const hours = Math.min(12, Math.max(1, Math.round(options.hours ?? 2)))
  const perInstance = series.map((entry) => ({ entry, points: loadOf(entry.readings) }))
  const instanceHours = perInstance.map(({ points }) => buckets(points))
  const fleetHours = Array.from({ length: HOURS_IN_WEEK }, (_, hour) => {
    const values = instanceHours.map((byHour) => byHour[hour]).filter((value): value is number => value != null)
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null
  })
  const days = distinctDays(perInstance.flatMap(({ points }) => points.map((point) => point.time)))
  const coverage = fleetHours.filter((value) => value != null).length / HOURS_IN_WEEK
  const hourOfDay = Array.from({ length: 24 }, (_, hour) => {
    const values = Array.from({ length: 7 }, (_, day) => fleetHours[day * 24 + hour]).filter((value): value is number => value != null)
    return values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 1000) / 1000 : null
  })
  const ranked = hourOfDay.map((load, hour) => ({ load, hour })).filter((entry): entry is { load: number; hour: number } => entry.load != null).sort((a, b) => a.load - b.load || a.hour - b.hour)
  const quietIndex = ranked.findIndex((entry) => entry.hour === options.quietHour)
  const signals: Signal[] = SIGNALS.map((signal) => ({ ...signal, samples: series.reduce((sum, entry) => sum + entry.readings.filter((reading) => usable(reading[signal.id])).length, 0) }))
  const instances: InstanceWindow[] = perInstance.map(({ entry, points }, index) => {
    const instanceDays = distinctDays(points.map((point) => point.time))
    const instanceCoverage = instanceHours[index].filter((value) => value != null).length / HOURS_IN_WEEK
    return { uuid: entry.uuid, name: entry.name, pick: pickWindows(instanceHours[index], hours, 1)[0] ?? null, confidence: confidenceOf(instanceDays, instanceCoverage), days: instanceDays }
  })
  return {
    basis: 'proxy',
    proxyNote: PROXY_NOTE,
    signals,
    hours,
    days,
    confidence: confidenceOf(days, coverage),
    picks: pickWindows(fleetHours, hours, Math.min(5, Math.max(1, options.count ?? 3))),
    hourOfDay,
    quietHour: { hour: options.quietHour, load: hourOfDay[options.quietHour] ?? null, rank: quietIndex >= 0 ? quietIndex + 1 : null },
    instances,
  }
}
