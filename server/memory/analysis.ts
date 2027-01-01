// Memory trends, forecasts and right-sizing from readings. Pure functions, so the rules are tested
// without Docker or Coolify. Bytes throughout; times in milliseconds.
import { ceilingFor, describeMemory, FLOOR, HEADROOM, roundMemory } from '../../sizing'
import { type Confidence, type Coverage, type Forecast, type Growth, MEMORY_LEVELS, type MemoryLevel, type MemoryPart, type PartRightSize } from '../../shared/memory'

export const MINUTE = 60_000
export const DAY = 86_400_000

export type Point = { time: number; value: number | null; maintenance?: boolean }
export type DayPeak = { day: string; peak: number; complete: boolean }

// Two readings further apart than this have a hole between them, not a quiet stretch.
export const gapMs = (intervalMs: number) => Math.max(3 * intervalMs, 15 * MINUTE)
export const dayKey = (time: number) => new Date(time).toISOString().slice(0, 10)
export const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`)
// A day counts as complete with at least half the readings it would have with none missed.
export const readingsPerDay = (intervalMs: number) => Math.max(1, Math.floor(DAY / intervalMs))
export const isComplete = (samples: number, intervalMs: number) => samples >= readingsPerDay(intervalMs) / 2

export type Window = { status: 'ok'; values: number[] } | { status: 'gap' } | { status: 'maintenance' }

/**
 * The readings that cover the last `sustainMs`, one per interval with no reading missed. Each reading is
 * the highest of its interval, so `need` of them in a row cover the whole span. Anything short of that
 * (a stopped panel, a missing Docker read, a restart) is a gap, and a gap never opens or closes an alert.
 */
export function recentWindow(points: Point[], now: number, intervalMs: number, sustainMs: number): Window {
  const need = Math.max(1, Math.ceil(sustainMs / intervalMs))
  const slack = intervalMs * 1.5
  const tail = points.filter((point) => point.time <= now).slice(-need)
  if (tail.length < need || now - tail.at(-1)!.time > slack) return { status: 'gap' }
  for (let index = 1; index < tail.length; index++) if (tail[index].time - tail[index - 1].time > slack) return { status: 'gap' }
  if (tail.some((point) => point.maintenance)) return { status: 'maintenance' }
  if (tail.some((point) => point.value == null || !Number.isFinite(point.value))) return { status: 'gap' }
  return { status: 'ok', values: tail.map((point) => point.value!) }
}

// The highest level every reading in the window reached, or null when none held throughout.
export function sustainedLevel(values: number[]): MemoryLevel | null {
  if (!values.length) return null
  const low = Math.min(...values)
  let level: MemoryLevel | null = null
  for (const threshold of MEMORY_LEVELS) if (low >= threshold) level = threshold
  return level
}

type Fit = { slope: number; intercept: number; r2: number; stderr: number; n: number }

// Least squares of y on x. stderr is the slope's standard error, used to give forecasts a range.
export function fitLine(points: { x: number; y: number }[]): Fit | null {
  const n = points.length
  if (n < 2) return null
  const mx = points.reduce((sum, point) => sum + point.x, 0) / n
  const my = points.reduce((sum, point) => sum + point.y, 0) / n
  let sxx = 0
  let sxy = 0
  let syy = 0
  for (const point of points) {
    sxx += (point.x - mx) ** 2
    sxy += (point.x - mx) * (point.y - my)
    syy += (point.y - my) ** 2
  }
  if (!sxx) return null
  const slope = sxy / sxx
  const intercept = my - slope * mx
  const residual = points.reduce((sum, point) => sum + (point.y - (intercept + slope * point.x)) ** 2, 0)
  const r2 = syy ? 1 - residual / syy : 0
  const stderr = n > 2 ? Math.sqrt(residual / (n - 2) / sxx) : Infinity
  return { slope, intercept, r2, stderr, n }
}

export const GROWTH_RULES = { minDays: 5, minR2: 0.5, risingShare: 0.6, minRise: 64 * 1024 ** 2, minRiseShare: 0.05, windowDays: 14 }

/**
 * Sustained growth: complete days only (today is never complete), at least five of them, a positive
 * slope that explains at least half the variation, most days no lower than the day before, and a total
 * rise worth noticing. One busy day, a restart that resets memory, or a weekly pattern does not qualify.
 */
export function detectGrowth(days: DayPeak[], rules = GROWTH_RULES): Growth {
  const usable = days.filter((entry) => entry.complete).sort((a, b) => a.day.localeCompare(b.day)).slice(-rules.windowDays)
  const none = (detail: string, fit: Fit | null = null): Growth => ({ growing: false, perDay: fit ? fit.slope : null, r2: fit ? fit.r2 : null, days: usable.length, detail })
  if (usable.length < rules.minDays) return none(`Needs ${rules.minDays - usable.length} more complete day${rules.minDays - usable.length === 1 ? '' : 's'} of readings.`)
  const origin = dayStart(usable[0].day)
  const fit = fitLine(usable.map((entry) => ({ x: (dayStart(entry.day) - origin) / DAY, y: entry.peak })))
  if (!fit || fit.slope <= 0) return none('Daily peaks are flat or falling.', fit)
  let rising = 0
  for (let index = 1; index < usable.length; index++) if (usable[index].peak >= usable[index - 1].peak * 0.99) rising++
  const span = (dayStart(usable.at(-1)!.day) - origin) / DAY
  const rise = fit.slope * span
  const head = usable.slice(0, 3).reduce((sum, entry) => sum + entry.peak, 0) / Math.min(3, usable.length)
  const tail = usable.slice(-3).reduce((sum, entry) => sum + entry.peak, 0) / Math.min(3, usable.length)
  if (fit.r2 < rules.minR2) return none('Daily peaks move up and down without a steady trend.', fit)
  if (rising / (usable.length - 1) < rules.risingShare) return none('Daily peaks rise on fewer than 6 days in 10.', fit)
  if (rise < Math.max(rules.minRise, usable[0].peak * rules.minRiseShare) || tail <= head) return none('Daily peaks rise too little to matter.', fit)
  return { growing: true, perDay: fit.slope, r2: fit.r2, days: usable.length, detail: `Daily peak grows about ${describeMemory(fit.slope)} a day over ${usable.length} days.` }
}

const confidenceOf = (growth: Growth): Confidence => (growth.days >= 14 && (growth.r2 ?? 0) >= 0.8 ? 'high' : growth.days >= 7 && (growth.r2 ?? 0) >= 0.65 ? 'medium' : 'low')

/**
 * When a growing series reaches 90% and 100% of `limit`, from its latest peak. Only sustained growth is
 * forecast: projecting noise gives dates nobody should plan around. The range uses the slope's standard
 * error; a slow end that never reaches the limit leaves `latest` null.
 */
export function forecastExhaustion(days: DayPeak[], growth: Growth, limit: number | null, now: number): Forecast | null {
  if (!limit || !growth.growing || !growth.perDay || growth.perDay <= 0) return null
  const recent = [...days].sort((a, b) => a.day.localeCompare(b.day)).slice(-2)
  if (!recent.length) return null
  const current = Math.max(...recent.map((entry) => entry.peak))
  const usable = days.filter((entry) => entry.complete).sort((a, b) => a.day.localeCompare(b.day)).slice(-GROWTH_RULES.windowDays)
  const origin = usable.length ? dayStart(usable[0].day) : 0
  const fit = fitLine(usable.map((entry) => ({ x: (dayStart(entry.day) - origin) / DAY, y: entry.peak })))
  const stderr = fit && Number.isFinite(fit.stderr) ? fit.stderr : 0
  const until = (target: number, rate: number) => (current >= target ? 0 : rate > 0 ? (target - current) / rate : null)
  const daysToFull = until(limit, growth.perDay)
  return {
    limit,
    current,
    perDay: growth.perDay,
    daysTo90: until(limit * 0.9, growth.perDay),
    daysToFull,
    earliest: until(limit, growth.perDay + stderr),
    latest: until(limit, growth.perDay - stderr),
    at: daysToFull == null ? null : now + daysToFull * DAY,
    confidence: confidenceOf(growth),
  }
}

export const MIN_RIGHT_SIZE_DAYS = 7
// Projected growth added before sizing, so a recommendation does not have to be undone within a month.
export const GROWTH_ALLOWANCE_DAYS = 30
const STEP = 256 * 1024 ** 2

/**
 * A memory limit for one container from its history: the highest daily peak seen (readings during
 * maintenance were already left out), plus a month of growth when growth is sustained, with the same
 * 1.5 × headroom, floor, ceiling and rounding automatic sizing uses. Advice only: nothing is changed here.
 */
export function rightSizePart(part: MemoryPart, limit: number | null, days: DayPeak[], growth: Growth, hostMemory: number | null): PartRightSize {
  const complete = days.filter((entry) => entry.complete).length
  const peak = days.length ? Math.max(...days.map((entry) => entry.peak)) : null
  if (!limit) return { part, limit, peak, recommended: null, change: 0, verdict: 'insufficient', detail: 'It has no memory limit to compare with.' }
  if (peak != null && peak >= limit * 0.9)
    return grow(part, limit, peak, growth, hostMemory, `Its peak reached ${Math.round((peak / limit) * 100)}% of the limit.`)
  if (complete < MIN_RIGHT_SIZE_DAYS || peak == null)
    return { part, limit, peak, recommended: null, change: 0, verdict: 'insufficient', detail: `Needs ${MIN_RIGHT_SIZE_DAYS - complete} more complete day${MIN_RIGHT_SIZE_DAYS - complete === 1 ? '' : 's'} of readings.` }
  const base = peak + (growth.growing && growth.perDay ? growth.perDay * GROWTH_ALLOWANCE_DAYS : 0)
  const recommended = Math.min(Math.max(ceilingFor(part, hostMemory), limit), Math.max(FLOOR[part].memory, roundMemory(base * HEADROOM)))
  const change = recommended - limit
  const seen = `Peak ${describeMemory(peak)} over ${complete} complete days${growth.growing ? ', growing' : ''}.`
  if (change <= -STEP) return { part, limit, peak, recommended, change, verdict: 'shrink', detail: `${seen} ${describeMemory(recommended)} still leaves half as much again.` }
  if (change > 0) return { part, limit, peak, recommended, change, verdict: 'grow', detail: `${seen} ${describeMemory(recommended)} leaves room for it.` }
  return { part, limit, peak, recommended: limit, change: 0, verdict: 'ok', detail: `${seen} The limit fits.` }
}

function grow(part: MemoryPart, limit: number, peak: number, growth: Growth, hostMemory: number | null, why: string): PartRightSize {
  const base = peak + (growth.growing && growth.perDay ? growth.perDay * GROWTH_ALLOWANCE_DAYS : 0)
  // A container held at its limit may have wanted more, so it gets at least a step up.
  const recommended = Math.min(ceilingFor(part, hostMemory), Math.max(FLOOR[part].memory, roundMemory(base * HEADROOM), roundMemory(limit + STEP)))
  const change = Math.max(0, recommended - limit)
  return { part, limit, peak, recommended: change ? recommended : limit, change, verdict: change ? 'grow' : 'ok', detail: change ? `${why} ${describeMemory(recommended)} leaves room for it.` : `${why} It is already at the largest limit this server allows.` }
}

export function coverageOf(entries: { day: string; samples: number; maintenance: number; complete?: boolean }[], intervalMs: number): Coverage {
  const sorted = [...entries].sort((a, b) => a.day.localeCompare(b.day))
  return {
    days: sorted.filter((entry) => entry.samples > 0).length,
    complete: sorted.filter((entry) => entry.complete ?? isComplete(entry.samples, intervalMs)).length,
    maintenance: sorted.reduce((sum, entry) => sum + entry.maintenance, 0),
    firstDay: sorted.find((entry) => entry.samples > 0)?.day ?? null,
  }
}
