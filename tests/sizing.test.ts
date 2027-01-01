import { describe, expect, test } from 'bun:test'
import { applyPlan, ceilingFor, formatMemory, parseMemory, planSizing, type Reading, type SizingInput } from '../sizing'

const GiB = 1024 ** 3
const MiB = 1024 ** 2
const MINUTE = 60_000
const DAY = 86_400_000
const now = Date.UTC(2026, 11, 19, 12)
const limits = { backendCpus: '8', backendMemory: '4G', postgresCpus: '3', postgresMemory: '1G' }

// Five-minute readings over `days`, with memory from `memory(age in ms)`.
function series(days: number, memory: (age: number) => number, extra: Partial<Reading> = {}): Reading[] {
  const out: Reading[] = []
  for (let age = days * DAY; age >= 0; age -= 5 * MINUTE) out.push({ time: now - age, working: memory(age), cpu: 20, throttled: 0, ...extra })
  return out
}

const input = (change: Partial<SizingInput> = {}): SizingInput => ({
  now,
  limits,
  readings: { backend: series(7, () => 1.2 * GiB), postgres: series(7, () => 200 * MiB) },
  oom: {},
  lastChange: 0,
  host: { memory: 31 * GiB, cpus: 16 },
  ...change,
})

describe('automatic sizing', () => {
  test('reads and writes memory the way compose files spell it', () => {
    expect(parseMemory('4G')).toBe(4 * GiB)
    expect(parseMemory('512m')).toBe(512 * MiB)
    expect(parseMemory('1.5GiB')).toBe(1.5 * GiB)
    expect(parseMemory('lots')).toBeNull()
    expect(formatMemory(6 * GiB)).toBe('6G')
    expect(formatMemory(1536 * MiB)).toBe('1536M')
  })

  test('an instance killed for running out of memory gets half as much again, at once', () => {
    const plan = planSizing(input({ oom: { backend: true } }))!
    expect(plan.urgent).toBe(true)
    expect(plan.changes).toEqual([expect.objectContaining({ part: 'backend', resource: 'memory', from: 4 * GiB, to: 6 * GiB })])
    expect(plan.changes[0].why).toContain('running out')
  })

  test('15 minutes above 90% of its limit raises it now', () => {
    const backend = series(7, (age) => (age < 16 * MINUTE ? 3.8 * GiB : 1.5 * GiB))
    const plan = planSizing(input({ readings: { backend, postgres: series(7, () => 200 * MiB) } }))!
    expect(plan.urgent).toBe(true)
    expect(plan.changes[0].to).toBeGreaterThanOrEqual(5 * GiB)
  })

  test('a short spike is not enough', () => {
    const backend = series(7, (age) => (age < 6 * MINUTE ? 3.9 * GiB : 3 * GiB))
    expect(planSizing(input({ readings: { backend, postgres: series(7, () => 200 * MiB) } }))?.urgent ?? false).toBe(false)
  })

  test('steady growth is caught days ahead and waits for the quiet hour', () => {
    const backend = series(7, (age) => 3.6 * GiB - (age / DAY) * 0.15 * GiB)
    const plan = planSizing(input({ readings: { backend, postgres: series(7, () => 200 * MiB) } }))!
    expect(plan.urgent).toBe(false)
    const raise = plan.changes.find((change) => change.part === 'backend')!
    expect(raise.to).toBeGreaterThan(raise.from)
    expect(raise.why).toContain('a day')
  })

  test('a week of light use lowers a large limit, with half as much again as the busiest moment', () => {
    const plan = planSizing(input())!
    expect(plan.urgent).toBe(false)
    expect(plan.grow).toBe(false)
    const backend = plan.changes.find((change) => change.part === 'backend')!
    expect(backend.to).toBe(2 * GiB)
    expect(applyPlan(limits, plan).backendMemory).toBe('2G')
  })

  test('a limit set above the ceiling is never lowered below the use plus headroom', () => {
    const readings = { backend: series(7, () => 3 * GiB), postgres: series(7, () => 5 * GiB) }
    const high = { limits: { ...limits, postgresMemory: '8G' }, readings, host: { memory: 16 * GiB, cpus: 16 } }
    expect(planSizing(input(high))).toBeNull()
    expect(planSizing(input({ ...high, oom: { postgres: true } }))).toBeNull()
    const lower = planSizing(input({ ...high, limits: { ...limits, postgresMemory: '16G' } }))!
    expect(lower.changes.find((change) => change.part === 'postgres')!.to).toBe(7.5 * GiB)
  })

  test('an hour of weekly work counts as the busiest moment', () => {
    const backend = series(7, (age) => (age > 6 * DAY && age <= 6 * DAY + 60 * MINUTE ? 3 * GiB : 600 * MiB))
    expect(planSizing(input({ readings: { backend, postgres: series(7, () => 400 * MiB) } }))).toBeNull()
  })

  test('a week with days missing from it lowers nothing', () => {
    const holed = (memory: number) => series(7, () => memory).filter((reading) => now - reading.time < DAY || now - reading.time > 6.9 * DAY)
    expect(planSizing(input({ readings: { backend: holed(1.2 * GiB), postgres: holed(200 * MiB) } }))).toBeNull()
  })

  test('never lowers without a full week of data, or within a week of the last change', () => {
    expect(planSizing(input({ readings: { backend: series(3, () => 1.2 * GiB), postgres: series(3, () => 200 * MiB) } }))).toBeNull()
    expect(planSizing(input({ lastChange: now - 2 * DAY }))).toBeNull()
  })

  test('never goes below the floor or above its share of the server', () => {
    const tiny = planSizing(input({ limits: { ...limits, postgresMemory: '2G' }, readings: { backend: series(7, () => 3 * GiB), postgres: series(7, () => 20 * MiB) } }))!
    expect(tiny.changes.find((change) => change.part === 'postgres')!.to).toBe(512 * MiB)
    const huge = planSizing(input({ limits: { ...limits, backendMemory: '14G' }, oom: { backend: true } }))!
    expect(huge.changes[0].to).toBe(ceilingFor('backend', 31 * GiB))
    expect(ceilingFor('backend', 31 * GiB)).toBe(15.5 * GiB)
  })

  test('CPU is raised when the limit holds it back, and never lowered', () => {
    const throttled = series(7, () => 1.2 * GiB, { throttled: 0.4 })
    const plan = planSizing(input({ readings: { backend: throttled, postgres: series(7, () => 200 * MiB) } }))!
    expect(plan.changes).toContainEqual(expect.objectContaining({ part: 'backend', resource: 'cpus', from: 8, to: 12 }))
    expect(planSizing(input())!.changes.some((change) => change.resource === 'cpus')).toBe(false)
  })

  test('waits 30 minutes after a change before raising again, unless memory ran out', () => {
    const backend = series(7, (age) => (age < 16 * MINUTE ? 3.8 * GiB : 1.5 * GiB))
    const recent = { readings: { backend, postgres: series(7, () => 200 * MiB) }, lastChange: now - 10 * MINUTE }
    expect(planSizing(input(recent))).toBeNull()
    expect(planSizing(input({ ...recent, oom: { backend: true } }))?.urgent).toBe(true)
  })

  test('leaves an instance without limits alone', () => {
    expect(planSizing(input({ limits: { ...limits, postgresMemory: '' } }))).toBeNull()
  })
})
