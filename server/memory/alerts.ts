// Sustained 80/90/95% memory alerts with recovery. The state says what is true; what a channel is
// owed is derived from what it was last told, as for the monitoring checks, so a level that rises and
// falls back before a send got through is never announced late.
import { backoff, MAX_ATTEMPTS } from '../monitoring/alerts'
import type { MemoryLevel } from '../../shared/memory'
import { sustainedLevel, type Window } from './analysis'

// What one channel heard about one alert, and the retry state of what it is still owed.
export type ChannelState = {
  // The level this channel last heard about, or null when it heard nothing yet.
  told: MemoryLevel | null
  toldAt: number
  want?: string
  attempts: number
  retryAt: number
  error?: string
  parked?: boolean
}

export type MemoryAlert = {
  level: MemoryLevel | null
  since: number
  // The level the alert last recovered or closed from, for the recovery notice.
  from?: MemoryLevel | null
  held: 'gap' | 'maintenance' | null
  pct: number | null
  // When a complete window was last read. A long silence closes the alert instead of leaving it open.
  seenAt: number
  closed?: string
  // What the instance or server was last called, for notices sent after it is deleted.
  name?: string
  channels: Record<string, ChannelState>
}

export type Change = 'raised' | 'eased' | 'cleared' | null
export type Observation = Window | { status: 'closed'; why: string }

export const STALE_MS = 6 * 3_600_000
export const freshAlert = (now: number): MemoryAlert => ({ level: null, since: now, held: null, pct: null, seenAt: now, channels: {} })

type LegacyAlert = Partial<MemoryAlert> & { told?: MemoryLevel | null; toldAt?: number; want?: string; attempts?: number; retryAt?: number; error?: string; parked?: boolean }

/**
 * State saved before per-channel delivery said "told" once for all channels. Every channel enabled now
 * is taken to have heard it, so a recovery still owed goes out and an announced problem is not repeated.
 * Pending retries are dropped: a problem nobody heard is simply owed again.
 */
export function migrateAlert(saved: LegacyAlert, channels: string[], now: number): MemoryAlert {
  if (saved.channels) return saved as MemoryAlert
  const { told = null, toldAt = 0, want: _want, attempts: _attempts, retryAt: _retryAt, error: _error, parked: _parked, ...rest } = saved
  const base = { ...freshAlert(now), ...rest }
  return { ...base, from: base.from ?? told, channels: told == null ? {} : Object.fromEntries(channels.map((id) => [id, { told, toldAt, attempts: 0, retryAt: 0 }])) }
}

/**
 * Raises as soon as a higher level held for the whole window. Lowers only when every reading in the
 * window was under the current level by `hysteresis` points, so usage hovering at a threshold does
 * not flap. A lower level that is still a problem is recorded without a notice; a rise from there is
 * announced again. Gaps and maintenance hold the alert as it was; six hours with no readings close it.
 */
export function observeAlert(previous: MemoryAlert | undefined, observation: Observation, now: number, hysteresis: number): { alert: MemoryAlert; change: Change } {
  const alert: MemoryAlert = { ...(previous ?? freshAlert(now)) }
  alert.channels = { ...alert.channels }
  if (observation.status === 'closed') {
    if (alert.level == null) return { alert: { ...alert, held: null }, change: null }
    return { alert: { ...alert, level: null, from: alert.level, since: now, held: null, closed: observation.why }, change: 'cleared' }
  }
  if (observation.status !== 'ok') {
    alert.held = observation.status
    if (observation.status === 'gap' && alert.level != null && now - alert.seenAt > STALE_MS)
      return { alert: { ...alert, level: null, from: alert.level, since: now, closed: 'No readings for 6 hours, so the alert was closed.' }, change: 'cleared' }
    if (observation.status === 'maintenance') alert.seenAt = now
    return { alert, change: null }
  }
  const values = observation.values
  alert.held = null
  alert.seenAt = now
  alert.pct = values.at(-1) ?? null
  const reached = sustainedLevel(values)
  if (reached != null && (alert.level == null || reached > alert.level)) {
    delete alert.closed
    return { alert: { ...alert, level: reached, since: now }, change: 'raised' }
  }
  if (alert.level != null && Math.max(...values) < alert.level - hysteresis) {
    const level = reached
    // A channel told a higher level hears of a later rise from here again.
    if (level != null) for (const [id, entry] of Object.entries(alert.channels)) if (entry.told != null && entry.told > level) alert.channels[id] = { ...entry, told: level }
    return { alert: { ...alert, level, from: alert.level, since: now }, change: level == null ? 'cleared' : 'eased' }
  }
  return { alert, change: null }
}

export type Notice = { notice: 'problem' | 'recovered'; want: string; level: MemoryLevel | null }

/**
 * The notice one channel is owed now, derived from what it heard rather than queued: a problem that
 * recovers before it got through is no longer owed, and a channel that never heard of a problem never
 * gets its recovery. A failed notice waits out its backoff; one given up on waits for the alert to change.
 */
export function owedNotice(alert: MemoryAlert, channel: string, now: number): Notice | null {
  const entry = alert.channels[channel]
  const told = entry?.told ?? null
  let notice: Notice['notice'] | null = null
  if (alert.level != null && (told == null || alert.level > told)) notice = 'problem'
  else if (alert.level == null && told != null) notice = 'recovered'
  if (!notice) return null
  const want = `${notice}:${alert.level ?? 0}`
  if (entry?.want === want && (entry.parked || entry.retryAt > now)) return null
  return { notice, want, level: alert.level }
}

/**
 * Records a notice the channel accepted. The alert may have moved while it was in flight: a problem
 * sent at 90 for an alert that eased to 80 counts as 80 heard, so a rise back to 90 is announced. A
 * recovery forgets the channel, so it hears the next problem afresh.
 */
export function markSent(alert: MemoryAlert, channel: string, due: Notice, now: number): MemoryAlert {
  const channels = { ...alert.channels }
  if (due.notice === 'recovered') delete channels[channel]
  else {
    const told = alert.level != null && due.level != null && alert.level < due.level ? alert.level : due.level
    channels[channel] = { told, toldAt: now, attempts: 0, retryAt: 0 }
  }
  return { ...alert, channels }
}

export function markFailed(alert: MemoryAlert, channel: string, due: Notice, now: number, error: string): MemoryAlert {
  const entry = alert.channels[channel] ?? { told: null, toldAt: 0, attempts: 0, retryAt: 0 }
  const attempts = entry.want === due.want ? entry.attempts + 1 : 1
  const channels = { ...alert.channels }
  if (attempts < MAX_ATTEMPTS) channels[channel] = { ...entry, want: due.want, attempts, retryAt: now + backoff(attempts), error, parked: false }
  // A recovery a channel could not be told after every retry is dropped; a problem stays parked while it lasts.
  else if (due.notice === 'recovered') delete channels[channel]
  else channels[channel] = { ...entry, want: due.want, attempts, retryAt: 0, error, parked: true }
  return { ...alert, channels }
}

// Channels no longer enabled are forgotten, and entries that record nothing heard and nothing pending go.
export function pruneChannels(alert: MemoryAlert, enabled: Set<string>): MemoryAlert {
  const channels: Record<string, ChannelState> = {}
  for (const [id, entry] of Object.entries(alert.channels)) {
    if (!enabled.has(id)) continue
    if (entry.told == null && !entry.want) continue
    // A given-up problem is retried once the alert recovers, which makes it a recovery nobody heard of.
    if (entry.told == null && alert.level == null) continue
    channels[id] = entry
  }
  return { ...alert, channels }
}

// Nothing open and no channel left to tell: the alert has run its course.
export const finished = (alert: MemoryAlert) => alert.level == null && !Object.keys(alert.channels).length
