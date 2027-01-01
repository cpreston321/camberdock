import type { RolloutGuard } from '../../shared/automation'

export const DEFAULT_GUARD: RolloutGuard = { maxLatencyFactor: 2, maxLatencyMs: null, maxErrorRate: 0.05, minSamples: 10, watchMinutes: 60, autoRollback: true }

// Fast instances jitter by a few milliseconds; without slack a 3 ms baseline would trip at 7 ms.
const SLACK_MS = 25

export function p95(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
}

export type Verdict = { verdict: 'ok' | 'breach' | 'wait'; reason: string; p95: number | null; baselineP95: number | null; errorRate: number }

// Samples are latencies in ms, or -1 for a failed check.
export function assess(baseline: number[], samples: number[], guard: RolloutGuard): Verdict {
  const good = samples.filter((value) => value >= 0)
  const fails = samples.length - good.length
  const errorRate = samples.length ? fails / samples.length : 0
  const baselineP95 = p95(baseline.filter((value) => value >= 0))
  const now = p95(good)
  const result = (verdict: Verdict['verdict'], reason: string): Verdict => ({ verdict, reason, p95: now, baselineP95, errorRate })

  if (samples.length >= 3 && samples.slice(-3).every((value) => value < 0)) return result('breach', 'stopped answering (3 failed checks in a row)')
  // Enough failures to break the limit even if every later check passes.
  if (fails > guard.maxErrorRate * Math.max(guard.minSamples, samples.length)) return result('breach', `${fails} of ${samples.length} checks failed (limit ${Math.round(guard.maxErrorRate * 100)}%)`)
  if (samples.length < guard.minSamples) return result('wait', `${samples.length} of ${guard.minSamples} checks so far`)
  if (now !== null && guard.maxLatencyMs !== null && now > guard.maxLatencyMs) return result('breach', `p95 latency ${now} ms is over the ${guard.maxLatencyMs} ms limit`)
  if (now !== null && baselineP95 !== null && now > baselineP95 * guard.maxLatencyFactor + SLACK_MS)
    return result('breach', `p95 latency rose from ${baselineP95} ms to ${now} ms (limit ${guard.maxLatencyFactor}x)`)
  return result('ok', `p95 ${now ?? '?'} ms, ${Math.round(errorRate * 100)}% failed checks`)
}

export function parseGuard(body: any, current: RolloutGuard): RolloutGuard {
  const next: RolloutGuard = {
    maxLatencyFactor: body?.maxLatencyFactor === undefined ? current.maxLatencyFactor : Number(body.maxLatencyFactor),
    maxLatencyMs: body?.maxLatencyMs === undefined ? current.maxLatencyMs : body.maxLatencyMs === null || body.maxLatencyMs === '' ? null : Number(body.maxLatencyMs),
    maxErrorRate: body?.maxErrorRate === undefined ? current.maxErrorRate : Number(body.maxErrorRate),
    minSamples: body?.minSamples === undefined ? current.minSamples : Number(body.minSamples),
    watchMinutes: body?.watchMinutes === undefined ? current.watchMinutes : Number(body.watchMinutes),
    autoRollback: typeof body?.autoRollback === 'boolean' ? body.autoRollback : current.autoRollback,
  }
  const fail = (message: string) => {
    throw Object.assign(new Error(message), { status: 400 })
  }
  if (!(next.maxLatencyFactor >= 1 && next.maxLatencyFactor <= 20)) fail('The latency factor is between 1 and 20')
  if (next.maxLatencyMs !== null && !(next.maxLatencyMs >= 10 && next.maxLatencyMs <= 60_000)) fail('The latency limit is between 10 and 60000 ms')
  if (!(next.maxErrorRate >= 0 && next.maxErrorRate <= 0.5)) fail('The error rate is between 0 and 0.5')
  if (!Number.isInteger(next.minSamples) || next.minSamples < 3 || next.minSamples > 1000) fail('Checks before judging: 3 to 1000')
  if (!Number.isInteger(next.watchMinutes) || next.watchMinutes < 5 || next.watchMinutes > 1440) fail('Watch each instance for 5 to 1440 minutes')
  return next
}
