import type { CheckResult, CheckStatus } from '../../shared/monitoring'

export type Level = 'warn' | 'fail'
export type Notice = 'problem' | 'reminder' | 'recovered'

// What one channel has been told about one alert, and the retry state of what it is still owed.
export type ChannelAlert = {
  told: Level | null
  at: number
  want?: string
  attempts: number
  retryAt: number
  error?: string
  parked?: boolean
}

export type AlertState = {
  status: CheckStatus
  since: number
  streak: number
  // The confirmed problem level every channel should know about, or null when there is none.
  level: Level | null
  channels: Record<string, ChannelAlert>
}

export const freshState = (now: number): AlertState => ({ status: 'unknown', since: now, streak: 0, level: null, channels: {} })

// Network checks wait for a second failing result so one dropped packet does not page anyone.
export const CONFIRMATIONS: Record<CheckResult['kind'], number> = { tls: 1, http: 2, websocket: 2, database: 1, storage: 2, restarts: 1, disk: 1 }

export const MAX_ATTEMPTS = 6
export const backoff = (attempts: number) => Math.min(2 ** Math.max(0, attempts - 1), 30) * 60_000

/** Folds a result into the alert. Unknown readings change nothing; muting is applied at delivery time. */
export function observe(previous: AlertState | undefined, result: CheckResult, now: number): AlertState {
  const state: AlertState = { ...(previous ?? freshState(now)), channels: { ...previous?.channels } }
  if (result.status === 'unknown') return state
  if (result.status !== state.status) state.since = now
  state.streak = result.status === 'ok' ? 0 : state.streak + 1
  state.status = result.status
  state.level = result.status === 'ok' ? null : state.streak >= CONFIRMATIONS[result.kind] ? result.status : state.level
  return state
}

/**
 * The notice one channel is owed right now, derived from what it was told rather than queued, so a
 * problem that recovers before it got through is simply no longer owed, and a channel that never
 * heard of a problem never gets its recovery. A failed notice waits out its backoff; one given up
 * on stays given up until the alert moves to a different notice.
 */
export function owed(state: AlertState, channel: string, now: number, repeatHours: number): { notice: Notice; want: string } | null {
  const entry = state.channels[channel]
  const told = entry?.told ?? null
  let notice: Notice | null = null
  if (state.level && told !== state.level) notice = 'problem'
  else if (!state.level && told) notice = 'recovered'
  else if (state.level && entry && repeatHours > 0 && now - entry.at >= repeatHours * 3_600_000) notice = 'reminder'
  if (!notice) return null
  const want = `${notice}:${state.level ?? 'ok'}`
  if (entry?.want === want && (entry.parked || entry.retryAt > now)) return null
  return { notice, want }
}

export function delivered(state: AlertState, channel: string, notice: Notice, now: number) {
  if (notice === 'recovered') delete state.channels[channel]
  else state.channels[channel] = { told: state.level, at: now, attempts: 0, retryAt: 0 }
}

export function failed(state: AlertState, channel: string, due: { notice: Notice; want: string }, now: number, error: string): 'retry' | 'gave-up' {
  const entry = state.channels[channel] ?? { told: null, at: 0, attempts: 0, retryAt: 0 }
  const attempts = entry.want === due.want ? entry.attempts + 1 : 1
  if (attempts < MAX_ATTEMPTS) {
    state.channels[channel] = { ...entry, want: due.want, attempts, retryAt: now + backoff(attempts), error, parked: false }
    return 'retry'
  }
  // A missed reminder is skipped and the next one comes a period later; a problem or recovery waits for the alert to change.
  state.channels[channel] = due.notice === 'reminder' ? { told: entry.told, at: now, attempts: 0, retryAt: 0, error } : { ...entry, want: due.want, attempts, retryAt: 0, error, parked: true }
  return 'gave-up'
}

// Events the panel already records (down, restarted, recovered) are forwarded once per text and instance per window.
export function eventGate(windowMs: number) {
  const seen = new Map<string, number>()
  return (instance: string, text: string, now: number) => {
    for (const [key, at] of seen) if (now - at > windowMs) seen.delete(key)
    const key = `${instance}\n${text.replace(/\d+/g, '#')}`
    if (seen.has(key)) return false
    seen.set(key, now)
    return true
  }
}
