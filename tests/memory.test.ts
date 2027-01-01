import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PlacementServer } from '../server/fleet/capacity'
import { createMemoryWatch, type MemoryInstance, type MemoryServer, parseCapacityRequest, parseMemorySettings } from '../server/memory'
import { finished, type MemoryAlert, markFailed, markSent, migrateAlert, observeAlert, owedNotice, pruneChannels, STALE_MS } from '../server/memory/alerts'
import { type DayPeak, detectGrowth, forecastExhaustion, type Point, recentWindow, rightSizePart, sustainedLevel } from '../server/memory/analysis'
import { calculate, fitCount } from '../server/memory/calculator'
import { type InstanceDay, type InstanceSample, mergeDays, partComplete, rollupInstance, rollupServer, serverSeries } from '../server/memory/history'
import type { Message } from '../server/monitoring/notify'
import { DEFAULT_MEMORY_SETTINGS, DEFAULT_PROFILES } from '../shared/memory'

const MiB = 1024 ** 2
const GiB = 1024 ** 3
const MINUTE = 60_000
const INTERVAL = 5 * MINUTE
const DAY = 86_400_000
const NOW = Date.parse('2026-12-19T12:00:00Z')

const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const points = (values: (number | null)[], end = NOW, every = INTERVAL): Point[] => values.map((value, index) => ({ time: end - (values.length - 1 - index) * every, value }))
const days = (peaks: number[], end = '2026-12-18', complete = true): DayPeak[] =>
  peaks.map((peak, index) => ({ day: new Date(Date.parse(`${end}T00:00:00Z`) - (peaks.length - 1 - index) * DAY).toISOString().slice(0, 10), peak, complete }))

describe('sustained windows', () => {
  test('three readings in a row cover 15 minutes', () => {
    expect(recentWindow(points([85, 91, 92]), NOW, INTERVAL, 15 * MINUTE)).toEqual({ status: 'ok', values: [85, 91, 92] })
  })
  test('a missing reading, a stale last reading or a null value is a gap', () => {
    const holed = points([85, 91, 92]).filter((_, index) => index !== 1)
    expect(recentWindow(holed, NOW, INTERVAL, 15 * MINUTE).status).toBe('gap')
    expect(recentWindow(points([85, 91, 92], NOW - 20 * MINUTE), NOW, INTERVAL, 15 * MINUTE).status).toBe('gap')
    expect(recentWindow(points([85, null, 92]), NOW, INTERVAL, 15 * MINUTE).status).toBe('gap')
    expect(recentWindow(points([92]), NOW, INTERVAL, 15 * MINUTE).status).toBe('gap')
  })
  test('a reading inside maintenance makes the window maintenance', () => {
    const list = points([91, 92, 93])
    list[0].maintenance = true
    expect(recentWindow(list, NOW, INTERVAL, 15 * MINUTE).status).toBe('maintenance')
  })
  test('the level is the highest every reading reached', () => {
    expect(sustainedLevel([96, 97, 95])).toBe(95)
    expect(sustainedLevel([96, 89, 97])).toBe(80)
    expect(sustainedLevel([79.9, 99, 99])).toBeNull()
  })
})

describe('sustained alerts with recovery', () => {
  const ok = (values: number[]) => ({ status: 'ok' as const, values })
  function run(steps: { values: number[] | 'gap' | 'maintenance'; at: number }[], hysteresis = 5) {
    let alert: MemoryAlert | undefined
    const log: string[] = []
    for (const step of steps) {
      const observation = step.values === 'gap' || step.values === 'maintenance' ? { status: step.values } : ok(step.values)
      const result = observeAlert(alert, observation, step.at, hysteresis)
      alert = result.alert
      const due = owedNotice(alert, 'chat', step.at)
      if (due && alert.held !== 'maintenance') {
        log.push(`${due.notice}:${alert.level ?? alert.from}`)
        alert = markSent(alert, 'chat', due, step.at)
      }
    }
    return { alert: alert!, log }
  }

  test('raises at 80, escalates to 95, eases quietly, re-escalates and recovers', () => {
    const { log } = run([
      { values: [70, 75, 79], at: NOW },
      { values: [81, 82, 84], at: NOW + 5 * MINUTE },
      { values: [96, 97, 98], at: NOW + 10 * MINUTE },
      { values: [86, 85, 84], at: NOW + 15 * MINUTE },
      { values: [91, 92, 93], at: NOW + 20 * MINUTE },
      { values: [60, 61, 62], at: NOW + 25 * MINUTE },
    ])
    expect(log).toEqual(['problem:80', 'problem:95', 'problem:90', 'recovered:90'])
  })

  test('usage hovering at the threshold does not flap', () => {
    const { log, alert } = run([
      { values: [81, 82, 81], at: NOW },
      { values: [79, 81, 78], at: NOW + 5 * MINUTE },
      { values: [77, 80, 79], at: NOW + 10 * MINUTE },
    ])
    expect(log).toEqual(['problem:80'])
    expect(alert.level).toBe(80)
  })

  test('gaps and maintenance hold an alert; six hours of silence close it', () => {
    const held = run([
      { values: [91, 92, 93], at: NOW },
      { values: 'gap', at: NOW + 5 * MINUTE },
      { values: 'maintenance', at: NOW + 10 * MINUTE },
    ])
    expect(held.alert.level).toBe(90)
    expect(held.alert.held).toBe('maintenance')
    const stale = run([
      { values: [91, 92, 93], at: NOW },
      { values: 'gap', at: NOW + STALE_MS + MINUTE },
    ])
    expect(stale.log).toEqual(['problem:90', 'recovered:90'])
    expect(stale.alert.closed).toContain('No readings')
  })

  test('no notice goes out while the alert is held for maintenance', () => {
    const { log } = run([
      { values: [91, 92, 93], at: NOW },
      { values: 'maintenance', at: NOW + 5 * MINUTE },
    ])
    expect(log).toEqual(['problem:90'])
  })

  test('a failed send retries with backoff, then gives up until the alert changes', () => {
    let alert = observeAlert(undefined, ok([91, 92, 93]), NOW, 5).alert
    const due = owedNotice(alert, 'chat', NOW)!
    alert = markFailed(alert, 'chat', due, NOW, 'down')
    expect(owedNotice(alert, 'chat', NOW + MINUTE / 2)).toBeNull()
    expect(owedNotice(alert, 'chat', NOW + 2 * MINUTE)).toEqual(due)
    for (let attempt = 0; attempt < 6; attempt++) alert = markFailed(alert, 'chat', due, NOW, 'down')
    expect(alert.channels.chat.parked).toBe(true)
    expect(owedNotice(alert, 'chat', NOW + DAY)).toBeNull()
    alert = observeAlert(alert, ok([96, 96, 97]), NOW + DAY, 5).alert
    expect(owedNotice(alert, 'chat', NOW + DAY)?.notice).toBe('problem')
  })

  test('each channel is owed only what it has not heard', () => {
    let alert = observeAlert(undefined, ok([91, 92, 93]), NOW, 5).alert
    const due = owedNotice(alert, 'chat', NOW)!
    alert = markSent(alert, 'chat', due, NOW)
    alert = markFailed(alert, 'mail', owedNotice(alert, 'mail', NOW)!, NOW, 'down')
    expect(owedNotice(alert, 'chat', NOW + DAY)).toBeNull()
    expect(owedNotice(alert, 'mail', NOW + DAY)?.notice).toBe('problem')
    // Recovered before mail heard: chat gets the recovery, mail gets nothing.
    alert = observeAlert(alert, ok([10, 10, 10]), NOW + DAY, 5).alert
    alert = pruneChannels(alert, new Set(['chat', 'mail']))
    expect(owedNotice(alert, 'chat', NOW + DAY)?.notice).toBe('recovered')
    expect(owedNotice(alert, 'mail', NOW + DAY)).toBeNull()
    expect(Object.keys(alert.channels)).toEqual(['chat'])
    alert = markSent(alert, 'chat', owedNotice(alert, 'chat', NOW + DAY)!, NOW + DAY)
    expect(finished(alert)).toBe(true)
  })

  test('a recovery nobody could be told is dropped after every retry', () => {
    let alert = observeAlert(undefined, ok([91, 92, 93]), NOW, 5).alert
    alert = markSent(alert, 'chat', owedNotice(alert, 'chat', NOW)!, NOW)
    alert = observeAlert(alert, ok([10, 10, 10]), NOW, 5).alert
    const due = owedNotice(alert, 'chat', NOW)!
    for (let attempt = 0; attempt < 6; attempt++) alert = markFailed(alert, 'chat', due, NOW, 'down')
    expect(finished(alert)).toBe(true)
  })

  test('a problem that lands after the alert eased counts as the lower level', () => {
    let alert = observeAlert(undefined, ok([91, 92, 93]), NOW, 5).alert
    const due = owedNotice(alert, 'chat', NOW)!
    alert = observeAlert(alert, ok([81, 82, 83]), NOW + 5 * MINUTE, 5).alert
    alert = markSent(alert, 'chat', due, NOW + 5 * MINUTE)
    expect(alert.channels.chat.told).toBe(80)
    alert = observeAlert(alert, ok([91, 92, 93]), NOW + 10 * MINUTE, 5).alert
    expect(owedNotice(alert, 'chat', NOW + 10 * MINUTE)?.notice).toBe('problem')
  })

  test('state saved before per-channel delivery carries over', () => {
    const legacy = { level: null, since: NOW, told: 90, toldAt: NOW, held: null, pct: 40, seenAt: NOW, attempts: 2, retryAt: NOW + MINUTE, want: 'recovered:0' } as any
    const alert = migrateAlert(legacy, ['chat', 'mail'], NOW)
    expect(alert.from).toBe(90)
    expect(Object.keys(alert.channels)).toEqual(['chat', 'mail'])
    expect(owedNotice(alert, 'mail', NOW)?.notice).toBe('recovered')
    const unheard = migrateAlert({ level: 90, since: NOW, told: null, toldAt: 0, held: null, pct: 95, seenAt: NOW, attempts: 6, parked: true, want: 'problem:90' } as any, ['chat'], NOW)
    expect(owedNotice(unheard, 'chat', NOW)?.notice).toBe('problem')
  })
})

describe('growth and forecasts', () => {
  test('steady daily growth is sustained and forecast with a range', () => {
    const peaks = days([1.0, 1.1, 1.2, 1.28, 1.4, 1.5, 1.62, 1.7].map((gb) => gb * GiB))
    const growth = detectGrowth(peaks)
    expect(growth.growing).toBe(true)
    expect(growth.perDay! / MiB).toBeGreaterThan(95)
    expect(growth.perDay! / MiB).toBeLessThan(110)
    const forecast = forecastExhaustion(peaks, growth, 2 * GiB, NOW)!
    expect(forecast.daysToFull).toBeGreaterThan(2.5)
    expect(forecast.daysToFull).toBeLessThan(3.5)
    expect(forecast.daysTo90).toBeLessThan(forecast.daysToFull!)
    expect(forecast.earliest).toBeLessThanOrEqual(forecast.daysToFull!)
    expect(forecast.latest).toBeGreaterThanOrEqual(forecast.daysToFull!)
    expect(forecast.confidence).toBe('medium')
  })
  test('noise, a single busy day and too few days are not growth', () => {
    expect(detectGrowth(days([1.0, 1.6, 0.9, 1.5, 1.0, 1.4, 1.1].map((gb) => gb * GiB))).growing).toBe(false)
    expect(detectGrowth(days([1, 1, 1, 1, 1, 1, 3].map((gb) => gb * GiB))).growing).toBe(false)
    const short = detectGrowth(days([1, 1.2, 1.4].map((gb) => gb * GiB)))
    expect(short.growing).toBe(false)
    expect(short.detail).toContain('2 more complete days')
  })
  test('incomplete days do not count towards growth', () => {
    const peaks = days([1.0, 1.1, 1.2, 1.3, 1.4, 1.5].map((gb) => gb * GiB), '2026-12-18', false)
    expect(detectGrowth(peaks).growing).toBe(false)
    expect(forecastExhaustion(peaks, detectGrowth(peaks), 2 * GiB, NOW)).toBeNull()
  })
  test('nothing is forecast without sustained growth', () => {
    const flat = days([1, 1, 1, 1, 1, 1, 1].map((gb) => gb * GiB))
    expect(forecastExhaustion(flat, detectGrowth(flat), 2 * GiB, NOW)).toBeNull()
  })
})

describe('right-sizing', () => {
  const flat = (gb: number, count = 10) => days(Array.from({ length: count }, () => gb * GiB))
  const none = detectGrowth([])
  test('a limit far above the peak shrinks to peak × 1.5, rounded', () => {
    const result = rightSizePart('backend', 8 * GiB, flat(1.2), detectGrowth(flat(1.2)), 32 * GiB)
    expect(result.verdict).toBe('shrink')
    expect(result.recommended).toBe(2 * GiB)
    expect(result.change).toBe(-6 * GiB)
  })
  test('a peak near the limit asks for more, even with little history', () => {
    const result = rightSizePart('backend', 2 * GiB, flat(1.9, 2), none, 32 * GiB)
    expect(result.verdict).toBe('grow')
    expect(result.recommended).toBeGreaterThan(2 * GiB)
  })
  test('a limit above the ceiling is never advised down below the peak with headroom', () => {
    const flat = days(Array(8).fill(5 * GiB))
    expect(rightSizePart('postgres', 8 * GiB, flat, detectGrowth(flat), 16 * GiB)).toMatchObject({ recommended: 7.5 * GiB })
    expect(rightSizePart('postgres', 16 * GiB, flat, detectGrowth(flat), 16 * GiB)).toMatchObject({ verdict: 'shrink', recommended: 7.5 * GiB })
  })

  test('under a week of complete days is not enough to shrink', () => {
    const result = rightSizePart('backend', 8 * GiB, flat(1, 5), none, 32 * GiB)
    expect(result.verdict).toBe('insufficient')
    expect(result.detail).toContain('2 more complete days')
  })
  test('a limit that fits is left alone, and floors apply', () => {
    expect(rightSizePart('backend', 2 * GiB, flat(1.2), none, 32 * GiB).verdict).toBe('ok')
    expect(rightSizePart('postgres', 1 * GiB, flat(0.05), none, 32 * GiB).recommended).toBe(512 * MiB)
  })
  test('growth adds a month before sizing', () => {
    const growing = days([1.0, 1.02, 1.04, 1.06, 1.08, 1.1, 1.12, 1.14].map((gb) => gb * GiB))
    const growth = detectGrowth(growing)
    expect(growth.growing).toBe(true)
    const result = rightSizePart('backend', 8 * GiB, growing, growth, 32 * GiB)
    expect(result.recommended).toBeGreaterThan(rightSizePart('backend', 8 * GiB, growing, none, 32 * GiB).recommended!)
  })
})

describe('daily history', () => {
  const series = (count: number, start: number, value: (index: number) => number): InstanceSample[] =>
    Array.from({ length: count }, (_, index) => ({ time: start + index * INTERVAL, backend: value(index), postgres: 100 * MiB }))
  test('maintenance readings are counted but kept out of the peak', () => {
    const start = Date.parse('2026-12-18T00:00:00Z')
    const samples = series(288, start, (index) => (index === 100 ? 9 * GiB : GiB))
    const window = (time: number) => time === start + 100 * INTERVAL
    const day = rollupInstance(samples, 'main', window)['2026-12-18']
    expect(day.samples).toBe(288)
    expect(day.maintenance).toBe(1)
    expect(day.backend).toBe(GiB)
  })
  test('each container must be read on its own for its day to count as complete', () => {
    const start = Date.parse('2026-12-18T00:00:00Z')
    // Postgres read every interval, the backend only one in ten.
    const samples = series(288, start, () => GiB).map((sample, index) => ({ ...sample, backend: index % 10 ? null : sample.backend }))
    const day = rollupInstance(samples, 'main', null)['2026-12-18']
    expect(day.samples).toBe(288)
    expect(day.parts).toEqual({ backend: { samples: 29, maintenance: 0 }, postgres: { samples: 288, maintenance: 0 } })
    expect(partComplete(day, 'postgres', INTERVAL)).toBe(true)
    expect(partComplete(day, 'backend', INTERVAL)).toBe(false)
    // Days stored before parts were counted cannot say which container was read.
    const { parts: _parts, ...legacy } = day
    expect(partComplete(legacy, 'postgres', INTERVAL)).toBe(false)
    expect(mergeDays<InstanceDay>({ '2026-12-18': legacy }, { '2026-12-18': day })['2026-12-18'].parts).toBeDefined()
  })
  test('a recomputed day replaces the stored one only with more readings', () => {
    const stored = { '2026-12-11': { samples: 288, peak: 5 }, '2026-12-18': { samples: 100, peak: 3 } }
    const merged = mergeDays(stored, { '2026-12-11': { samples: 40, peak: 1 }, '2026-12-18': { samples: 120, peak: 4 } })
    expect(merged['2026-12-11'].peak).toBe(5)
    expect(merged['2026-12-18'].peak).toBe(4)
  })
  test('a server interval with an expected instance missing is a gap; a stopped one counts as zero', () => {
    const start = NOW - 12 * INTERVAL
    const a = series(13, start, () => GiB)
    const b = series(13, start, () => GiB).filter((_, index) => index !== 6)
    const c = series(3, start, () => GiB)
    const points = serverSeries(
      [
        { uuid: 'a', samples: a, inMaintenance: null, running: true },
        { uuid: 'b', samples: b, inMaintenance: null, running: true },
        { uuid: 'c', samples: c, inMaintenance: null, running: false },
      ],
      INTERVAL,
      NOW,
    )
    const at = (index: number) => points.find((point) => point.time === start + index * INTERVAL)!
    expect(at(6).value).toBeNull()
    expect(at(1).value).toBe(3 * (GiB + 100 * MiB))
    expect(at(10).value).toBe(2 * (GiB + 100 * MiB))
    const day = rollupServer(points)[new Date(start).toISOString().slice(0, 10)]
    expect(day.samples).toBe(12)
  })
  test('a running instance with no readings, or none lately, leaves the recent total unknown', () => {
    const start = NOW - 12 * INTERVAL
    const a = series(13, start, () => GiB)
    const unread = serverSeries(
      [
        { uuid: 'a', samples: a, inMaintenance: null, running: true },
        { uuid: 'b', samples: [], inMaintenance: null, running: true },
      ],
      INTERVAL,
      NOW,
    )
    expect(unread.at(-1)!.value).toBeNull()
    // b went quiet 40 minutes ago but still runs: the whole sustained window is unknown, not low.
    const quiet = series(13, start, () => GiB).slice(0, 5)
    const members = [
      { uuid: 'a', samples: a, inMaintenance: null, running: true },
      { uuid: 'b', samples: quiet, inMaintenance: null, running: true },
    ]
    const windowed = serverSeries(members, INTERVAL, NOW, NOW - 30 * MINUTE).filter((point) => point.time >= NOW - 30 * MINUTE)
    expect(windowed.every((point) => point.value == null)).toBe(true)
    expect(recentWindow(windowed, NOW, INTERVAL, 15 * MINUTE).status).toBe('gap')
    // Stopped now, the same silence means it used nothing.
    const stopped = serverSeries(members.map((member) => ({ ...member, running: member.uuid === 'a' })), INTERVAL, NOW, NOW - 30 * MINUTE)
    expect(stopped.at(-1)!.value).toBe(GiB + 100 * MiB)
  })
})

describe('capacity calculator', () => {
  const server = (uuid: string, memory: number | null, used: number, extra: Partial<PlacementServer> = {}): PlacementServer => ({
    uuid,
    name: uuid,
    reachable: true,
    usable: true,
    cordoned: false,
    destination: `dest-${uuid}`,
    capacity: { cpus: 16, memory, reserved: 1.5 * GiB, source: 'declared' },
    load: { memory: used, cpus: 0, instances: 0, unlimited: [] },
    ...extra,
  })
  test('counts how many of each profile fit on each server', () => {
    // 32 GB less 1.5 GB kept free, 12 GB promised: 18.5 GB left. Prod is 6 GB, dev 3 GB.
    expect(fitCount(server('a', 32 * GiB, 12 * GiB), DEFAULT_PROFILES.prod)).toBe(3)
    expect(fitCount(server('a', 32 * GiB, 12 * GiB), DEFAULT_PROFILES.dev)).toBe(6)
    expect(fitCount(server('b', null, 0), DEFAULT_PROFILES.dev)).toBe(0)
    expect(fitCount(server('c', 32 * GiB, 0, { cordoned: true }), DEFAULT_PROFILES.dev)).toBe(0)
  })
  test('places production first, spreads, and says what did not fit', () => {
    const result = calculate([server('a', 32 * GiB, 12 * GiB), server('b', 16 * GiB, 0)], { dev: DEFAULT_PROFILES.dev, prod: DEFAULT_PROFILES.prod, devCount: 4, prodCount: 4, rightSized: false })
    expect(result.placed.prod).toBe(4)
    expect(result.servers.find((row) => row.uuid === 'a')!.placedProd + result.servers.find((row) => row.uuid === 'b')!.placedProd).toBe(4)
    expect(result.placed.dev + result.unplaced.dev).toBe(4)
    expect(result.unplaced.dev).toBe(2)
    expect(result.unplaced.why).toContain('Memory limits would total')
  })
  test('right-sized counts use the memory recommendations give back', () => {
    const servers = [server('a', 32 * GiB, 24 * GiB)]
    const request = { dev: DEFAULT_PROFILES.dev, prod: DEFAULT_PROFILES.prod, devCount: 0, prodCount: 0, rightSized: true }
    expect(calculate(servers, { ...request, rightSized: false }, { a: -6 * GiB }).totals.prod).toBe(1)
    const sized = calculate(servers, request, { a: -6 * GiB }, { a: { daysToFull: 20 } })
    expect(sized.totals.prod).toBe(2)
    expect(sized.notes[0]).toContain('6 GB')
    const mixed = calculate([...servers, server('b', 16 * GiB, 0)], request, { a: -6 * GiB, b: 4 * GiB })
    expect(mixed.notes[0]).toContain('2 GB')
    expect(sized.servers[0].warnings.join(' ')).toContain('about 20 days')
  })
  test('request parsing defaults to the Standard template sizes and checks counts', () => {
    expect(parseCapacityRequest({ devCount: 2 })).toMatchObject({ dev: DEFAULT_PROFILES.dev, prod: DEFAULT_PROFILES.prod, devCount: 2, prodCount: 0, rightSized: false })
    expect(() => parseCapacityRequest({ devCount: -1 })).toThrow('whole number')
    expect(() => parseCapacityRequest({ dev: { backendCpus: '1', backendMemory: 'lots', postgresCpus: '1', postgresMemory: '1G' } })).toThrow('Memory looks like')
  })
  test('settings are validated', () => {
    expect(parseMemorySettings({ sustainMinutes: 30, notify: false }, DEFAULT_MEMORY_SETTINGS)).toMatchObject({ sustainMinutes: 30, notify: false, alerts: true })
    expect(() => parseMemorySettings({ sustainMinutes: 2 }, DEFAULT_MEMORY_SETTINGS)).toThrow('5 to 240')
    expect(() => parseMemorySettings({ lookbackDays: 365 }, DEFAULT_MEMORY_SETTINGS)).toThrow('7 to 90')
  })
})

describe('memory watch', () => {
  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'memory-test-'))
    dirs.push(dir)
    let now = NOW
    const samples = new Map<string, InstanceSample[]>()
    const sent: Message[] = []
    const log: string[] = []
    const recorded: string[] = []
    const failing = new Set<string>()
    const channels = [{ id: 'chat', name: 'Chat' }]
    let gate: Promise<void> | null = null
    const servers: MemoryServer[] = [
      { uuid: 'main', name: 'main', local: true, capacity: { cpus: 8, memory: 8 * GiB + 1.5 * GiB, reserved: 1.5 * GiB, source: 'declared' } },
      { uuid: 'edge', name: 'edge', local: false, capacity: { cpus: 8, memory: 32 * GiB, reserved: 1.5 * GiB, source: 'declared' } },
    ]
    const instances: MemoryInstance[] = [
      { uuid: 'a', name: 'alpha', server: 'main', stopped: false, limits: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' } },
      { uuid: 'b', name: 'beta', server: 'edge', stopped: false, limits: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' } },
    ]
    const windows: any[] = []
    const deps = {
      dataDir: dir,
      intervalMs: INTERVAL,
      now: () => now,
      instances: () => instances,
      servers: () => servers,
      placement: (): PlacementServer[] => servers.map((server) => ({ uuid: server.uuid, name: server.name, reachable: true, usable: true, cordoned: false, destination: 'd', capacity: server.capacity, load: { memory: 6 * GiB, cpus: 3, instances: 1, unlimited: [] } })),
      samples: (uuid: string) => samples.get(uuid) ?? [],
      windows: () => windows,
      channels: () => channels,
      send: async (channel: string, message: Message) => {
        if (gate) await gate
        if (failing.has(channel)) return { ok: false, error: 'webhook down' }
        if (channel === 'chat') sent.push(message)
        log.push(`${channel}: ${message.title}`)
        return { ok: true }
      },
      record: async (_level: string, instance: string, text: string) => void recorded.push(`${instance}: ${text}`),
    }
    const watch = createMemoryWatch(deps)
    await watch.load()
    // Advances the clock one interval, adds alpha's reading and runs a pass.
    const step = async (backendGb: number, postgresGb = 0.5, settle = true) => {
      now += INTERVAL
      samples.set('a', [...(samples.get('a') ?? []), { time: now, backend: backendGb * GiB, postgres: postgresGb * GiB }])
      await watch.tick()
      if (settle) await watch.idle()
    }
    const setFailing = (value: boolean, channel = 'chat') => void (value ? failing.add(channel) : failing.delete(channel))
    const hold = () => {
      let release!: () => void
      gate = new Promise((resolve) => (release = resolve))
      return () => {
        gate = null
        release()
      }
    }
    return { watch, deps, step, sent, log, recorded, samples, windows, instances, servers, channels, setFailing, hold, at: () => now, dir }
  }

  test('a sustained 90% opens one alert, recovers once, and the remote server stays unmeasured', async () => {
    const { watch, step, sent, recorded } = await setup()
    for (const gb of [2, 2, 3.7, 3.7]) await step(gb)
    expect(sent).toEqual([])
    await step(3.75)
    expect(sent.map((message) => message.title)).toEqual(['Memory: alpha backend at 90%'])
    expect(sent[0].lines[0]).toContain('4 GB limit for 15 minutes')
    await step(3.8)
    expect(sent).toHaveLength(1)
    for (const gb of [2, 2, 2]) await step(gb)
    expect(sent.map((message) => message.title)).toEqual(['Memory: alpha backend at 90%', 'Recovered: alpha backend memory'])
    expect(recorded.some((line) => line.includes('stayed above 90%'))).toBe(true)

    const view = watch.view()
    const beta = view.instances.find((inst) => inst.uuid === 'b')!
    expect(beta.measured).toBe(false)
    expect(beta.rightSize.every((entry) => entry.verdict === 'unmeasured')).toBe(true)
    expect(view.servers.find((server) => server.uuid === 'edge')!.measured).toBe(false)
    const main = view.servers.find((server) => server.uuid === 'main')!
    expect(main.usage).toBe(2.5 * GiB)
    expect(Math.round(main.pct!)).toBe(31)
    expect(view.alerts).toEqual([])
  })

  test('the server as a whole alerts on its instances’ combined use', async () => {
    const { step, sent, servers } = await setup()
    // 5 GB for instances: 4.1 GB is 82%, while each container stays under 80% of its own limit.
    servers[0].capacity = { ...servers[0].capacity, memory: 6.5 * GiB }
    for (let index = 0; index < 3; index++) await step(3.1, 1)
    expect(sent.map((message) => message.title)).toEqual(['Memory: main at 80%'])
    expect(sent[0].lines[0]).toContain('of the 5 GB it can give them')
  })

  test('no alert opens or notifies during a maintenance window', async () => {
    const { step, sent, windows, at } = await setup()
    windows.push({ id: 'w', uuid: 'a', label: 'Upgrade', kind: 'once', start: at(), end: at() + 3 * 3_600_000 })
    for (const gb of [3.9, 3.9, 3.9, 3.9]) await step(gb)
    expect(sent).toEqual([])
  })

  test('a failed notice is retried on a later pass', async () => {
    const { watch, step, sent, setFailing } = await setup()
    setFailing(true)
    for (const gb of [3.9, 3.9, 3.9]) await step(gb)
    expect(sent).toEqual([])
    expect(watch.view().alerts[0].delivery).toMatchObject({ attempts: 1, error: 'webhook down', gaveUp: false })
    setFailing(false)
    await step(3.9)
    expect(sent.map((message) => message.title)).toEqual(['Memory: alpha backend at 95%'])
  })

  test('stopping an instance closes its alert with a recovery', async () => {
    const { step, sent, instances, watch } = await setup()
    for (const gb of [3.9, 3.9, 3.9]) await step(gb)
    instances[0].stopped = true
    await watch.tick()
    await watch.idle()
    expect(sent.at(-1)?.title).toBe('Recovered: alpha backend memory')
    expect(sent.at(-1)?.lines[0]).toContain('was stopped')
  })

  test('a deleted instance keeps its name in the notice that closes its alert', async () => {
    const { step, sent, recorded, instances, watch } = await setup()
    for (const gb of [3.9, 3.9, 3.9]) await step(gb)
    instances.splice(0, 1)
    await watch.tick()
    await watch.idle()
    expect(sent.at(-1)?.title).toBe('Recovered: alpha backend memory')
    expect(recorded.at(-1)).toStartWith('alpha: Memory alert for alpha backend closed')
  })

  test('channels are told and retried independently, also across a restart', async () => {
    const { watch, deps, step, log, channels, setFailing } = await setup()
    channels.push({ id: 'mail', name: 'Mail' })
    setFailing(true, 'mail')
    for (const gb of [3.9, 3.9, 3.9]) await step(gb)
    expect(log).toEqual(['chat: Memory: alpha backend at 95%'])
    expect(watch.view().alerts[0].delivery).toMatchObject({ attempts: 1, error: 'webhook down', gaveUp: false })
    expect(watch.view().alerts[0].told).toBe(95)

    // A restart keeps who heard what: only mail is retried once its backoff is over.
    const again = createMemoryWatch({ ...deps, now: () => NOW + 30 * MINUTE })
    await again.load()
    setFailing(false, 'mail')
    await again.tick()
    await again.idle()
    expect(log).toEqual(['chat: Memory: alpha backend at 95%', 'mail: Memory: alpha backend at 95%'])
    expect(again.view().alerts[0].delivery).toBeNull()
  })

  test('with no channel nothing counts as told, and a channel added later hears the open problem', async () => {
    const { step, log, channels } = await setup()
    channels.length = 0
    for (const gb of [3.9, 3.9, 3.9]) await step(gb)
    expect(log).toEqual([])
    channels.push({ id: 'chat', name: 'Chat' })
    await step(3.9)
    expect(log).toEqual(['chat: Memory: alpha backend at 95%'])
  })

  test('a recovery goes only to channels that heard the problem', async () => {
    const { step, log, channels, setFailing } = await setup()
    channels.push({ id: 'mail', name: 'Mail' })
    setFailing(true, 'mail')
    for (const gb of [3.9, 3.9, 3.9, 1, 1, 1]) await step(gb)
    setFailing(false, 'mail')
    await step(1)
    expect(log).toEqual(['chat: Memory: alpha backend at 95%', 'chat: Recovered: alpha backend memory'])
  })

  test('a slow channel does not hold up the pass, and nothing is sent twice meanwhile', async () => {
    const { watch, step, log, hold } = await setup()
    for (const gb of [3.9, 3.9]) await step(gb)
    const release = hold()
    // The pass that opens the alert returns with its notice still in flight, and later passes do too.
    for (const gb of [3.9, 3.9, 3.9]) await step(gb, 0.5, false)
    expect(log).toEqual([])
    expect(watch.view().alerts[0].level).toBe(95)
    release()
    await watch.idle()
    await step(3.9)
    expect(log).toEqual(['chat: Memory: alpha backend at 95%'])
  })

  test('right-sizing never counts a day one container was barely read, nor an old day that cannot tell', async () => {
    const { deps, dir } = await setup()
    const full = { samples: 288, maintenance: 0 }
    const day = (offset: number, parts?: object) => [
      new Date(NOW - offset * DAY).toISOString().slice(0, 10),
      { server: 'main', samples: 288, maintenance: 0, backend: 0.5 * GiB, postgres: 0.2 * GiB, total: 0.7 * GiB, ...(parts ? { parts } : {}) },
    ]
    const sparse = Object.fromEntries(Array.from({ length: 10 }, (_, index) => day(index + 1, { backend: { samples: 20, maintenance: 0 }, postgres: full })))
    const legacy = Object.fromEntries(Array.from({ length: 10 }, (_, index) => day(index + 11)))
    await Bun.write(join(dir, 'memory-history.json'), JSON.stringify({ version: 1, instances: { a: { ...sparse, ...legacy } }, servers: {} }))
    const watch = createMemoryWatch(deps)
    await watch.load()
    const alpha = watch.view().instances.find((inst) => inst.uuid === 'a')!
    expect(alpha.rightSize.find((entry) => entry.part === 'backend')!.verdict).toBe('insufficient')
    expect(alpha.rightSize.find((entry) => entry.part === 'postgres')!.verdict).toBe('shrink')
    expect(alpha.coverage.complete).toBe(0)
  })

  test('history and settings survive a restart, and the routes answer', async () => {
    const { watch, deps, step, dir } = await setup()
    for (let index = 0; index < 4; index++) await step(1)
    const saved = JSON.parse(await readFile(join(dir, 'memory-history.json'), 'utf8'))
    expect(saved.instances.a['2026-12-19'].samples).toBe(4)
    expect(saved.instances.b).toBeUndefined()
    const updated = await (await watch.handle('POST', ['settings'], { sustainMinutes: 30, notify: false })).json()
    expect(updated.settings.sustainMinutes).toBe(30)
    await expect(watch.handle('POST', ['settings'], { hysteresis: 50 })).rejects.toThrow('0 to 20')
    const again = createMemoryWatch(deps)
    await again.load()
    expect(again.settings().sustainMinutes).toBe(30)
    const capacity = await (await again.handle('POST', ['capacity'], { devCount: 1, prodCount: 1 })).json()
    expect(capacity.servers).toHaveLength(2)
    expect(capacity.placed).toEqual({ dev: 1, prod: 1 })
    await expect(again.handle('GET', ['nope'], {})).rejects.toThrow('Not found')
  })
})
