import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryWatch, type MemoryInstance, type MemoryServer } from '../server/memory'
import type { InstanceSample } from '../server/memory/history'
import { buildMemoryHistory } from '../server/memory/series'
import { bucketPeaks, fleetSeries, isMemoryRange, type MemoryHistory, summarize, withLive } from '../shared/memory-history'
import { attentionItems, capacityHeadline, isBackupStale, sharesOf } from '../web/src/fleetModel'
import { forecastText } from '../web/src/ServerMemory'

const GiB = 1024 ** 3
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const INTERVAL = 5 * MINUTE
const NOW = Date.parse('2026-12-19T12:02:00Z')

const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const readings = (count: number, every: number, backend: (index: number) => number | null, postgres: (index: number) => number | null = () => 0.5 * GiB): InstanceSample[] =>
  Array.from({ length: count }, (_, index) => ({ time: NOW - (count - 1 - index) * every, backend: backend(index), postgres: postgres(index) }))

describe('memory history folding', () => {
  test('peaks per bucket keep the highest reading of each container', () => {
    const points = bucketPeaks(
      [
        { time: 0, backend: 1, postgres: 5 },
        { time: 10, backend: 3, postgres: null },
        { time: 20, backend: null, postgres: null },
        { time: 100, backend: 2, postgres: 1 },
      ],
      0,
      200,
      100,
    )
    expect(points).toEqual([
      [0, 3, 5],
      [100, 2, 1],
    ])
  })

  test('readings outside the range are left out', () => {
    expect(bucketPeaks([{ time: 50, backend: 1, postgres: 1 }, { time: 500, backend: 9, postgres: 9 }], 100, 400, 100)).toEqual([])
  })

  test('the fleet line adds every instance, Convex and Postgres apart', () => {
    const fleet = fleetSeries([{ points: [[0, 1, 2], [1, 1, null]] }, { points: [[0, 3, 4], [2, null, 1]] }])
    expect(fleet).toEqual([
      [0, 4, 6],
      [1, 1, null],
      [2, null, 1],
    ])
  })

  test('summary finds the newest and highest totals', () => {
    const { latest, peak } = summarize([[0, 1, 1], [1, 5, 0], [2, null, null]])
    expect(latest).toEqual([1, 5, 0])
    expect(peak).toEqual([1, 5, 0])
  })

  test('live readings only extend past the last stored point', () => {
    expect(withLive([[10, 1, 1]], [[5, 9, 9], [15, 2, 2]], 0)).toEqual([[10, 1, 1], [15, 2, 2]])
  })

  test('ranges are checked', () => {
    expect(['1h', '24h', '7d', '30d'].every(isMemoryRange)).toBe(true)
    expect(isMemoryRange('90d')).toBe(false)
  })
})

describe('memory history view', () => {
  const instance = { uuid: 'a', name: 'alpha', server: 'main', stopped: false, measured: true, limits: { backend: 4 * GiB, postgres: 2 * GiB } }

  test('1 hour keeps every reading', () => {
    const samples = readings(30, INTERVAL, (index) => index * 0.1 * GiB)
    const view = buildMemoryHistory({ range: '1h', now: NOW, intervalMs: INTERVAL, instances: [instance], readings: () => samples, days: () => undefined })
    expect(view.bucketMs).toBe(INTERVAL)
    expect(view.instances[0].points).toHaveLength(13)
    expect(view.instances[0].points.at(-1)![1]).toBeCloseTo(2.9 * GiB)
  })

  test('7 days folds readings into hourly peaks', () => {
    const samples = readings(7 * 288, INTERVAL, (index) => (index % 12 === 0 ? 2 * GiB : 1 * GiB))
    const view = buildMemoryHistory({ range: '7d', now: NOW, intervalMs: INTERVAL, instances: [instance], readings: () => samples, days: () => undefined })
    expect(view.instances[0].points.length).toBeGreaterThanOrEqual(168)
    expect(view.instances[0].points.length).toBeLessThanOrEqual(169)
    expect(view.instances[0].points.slice(1, -1).every((point) => point[1] === 2 * GiB)).toBe(true)
  })

  test('30 days reads the stored daily peaks, whole days only', () => {
    const days = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [new Date(NOW - index * DAY).toISOString().slice(0, 10), { backend: index * GiB, postgres: 0.25 * GiB }]))
    const view = buildMemoryHistory({ range: '30d', now: NOW, intervalMs: INTERVAL, instances: [instance], readings: () => [], days: () => days })
    expect(view.instances[0].points).toHaveLength(30)
    expect(view.instances[0].points[0][0]).toBe(Date.parse('2026-11-20T00:00:00Z'))
    expect(view.instances[0].points.at(-1)).toEqual([Date.parse('2026-12-19T00:00:00Z'), 0, 0.25 * GiB])
  })

  test('the route answers for the fleet and one instance', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-history-'))
    dirs.push(dir)
    const servers: MemoryServer[] = [
      { uuid: 'main', name: 'main', local: true, capacity: { cpus: 8, memory: 16 * GiB, reserved: 1.5 * GiB, source: 'declared' } },
      { uuid: 'edge', name: 'edge', local: false, capacity: { cpus: 8, memory: 16 * GiB, reserved: 1.5 * GiB, source: 'declared' } },
    ]
    const instances: MemoryInstance[] = [
      { uuid: 'a', name: 'alpha', server: 'main', stopped: false, limits: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' } },
      { uuid: 'b', name: 'beta', server: 'edge', stopped: false, limits: { backendCpus: '1', backendMemory: '2G', postgresCpus: '0.5', postgresMemory: '1G' } },
    ]
    const samples = readings(20, INTERVAL, () => 1 * GiB)
    const watch = createMemoryWatch({ dataDir: dir, intervalMs: INTERVAL, now: () => NOW, instances: () => instances, servers: () => servers, placement: () => [], samples: () => samples, windows: () => [] })
    await watch.load()
    const fleet: MemoryHistory = await (await watch.handle('GET', ['history', '24h'], {})).json()
    expect(fleet.instances.map((inst) => [inst.name, inst.measured, inst.points.length > 0])).toEqual([
      ['alpha', true, true],
      ['beta', false, false],
    ])
    expect(fleet.instances[0].limits).toEqual({ backend: 4 * GiB, postgres: 2 * GiB })
    const one: MemoryHistory = await (await watch.handle('GET', ['history', '1h', 'a'], {})).json()
    expect(one.instances.map((inst) => inst.uuid)).toEqual(['a'])
    await expect(watch.handle('GET', ['history', '90d'], {})).rejects.toThrow('1h, 24h, 7d or 30d')
    await expect(watch.handle('GET', ['history', '1h', 'nope'], {})).rejects.toThrow('No such instance')
  })
})

describe('dashboard model', () => {
  test('shares rank instances by memory and split Convex from Postgres', () => {
    const shares = sharesOf([
      { uuid: 'a', name: 'alpha', server: null, stopped: false, measured: true, limits: { backend: 4 * GiB, postgres: 2 * GiB }, points: [[0, 1 * GiB, 1 * GiB]] },
      { uuid: 'b', name: 'beta', server: null, stopped: false, measured: true, limits: { backend: null, postgres: null }, points: [[0, 3 * GiB, 1 * GiB]] },
      { uuid: 'c', name: 'gamma', server: null, stopped: true, measured: true, limits: { backend: null, postgres: null }, points: [] },
    ])
    expect(shares.map((share) => share.uuid)).toEqual(['b', 'a', 'c'])
    expect(shares[0]).toMatchObject({ backend: 3 * GiB, postgres: 1 * GiB, total: 4 * GiB, share: 4 / 6 })
    expect(shares[1].pctOfLimit).toBeCloseTo(2 / 6)
    expect(shares[2].total).toBeNull()
  })

  test('the capacity headline sums servers and names what fits', () => {
    const headline = capacityHeadline(
      [
        { uuid: 'main', name: 'main', available: 16 * GiB, committed: 10 * GiB, fitsDev: 2, fitsProd: 1, placedDev: 0, placedProd: 0, reasons: [], warnings: [] },
        { uuid: 'edge', name: 'edge', available: null, committed: 0, fitsDev: 0, fitsProd: 0, placedDev: 0, placedProd: 0, reasons: [], warnings: [] },
      ],
      [{ uuid: 'main', usage: 7 * GiB, available: 16 * GiB }],
    )
    expect(headline).toMatchObject({ available: 16 * GiB, committed: 10 * GiB, uncommitted: 6 * GiB, used: 7 * GiB, fitsProd: 1, fitsDev: 2, unknown: ['edge'] })
  })

  test('needs attention puts what is down first and offers the fix', () => {
    const base = {
      uuid: 'x',
      name: 'x',
      stopped: false,
      health: { ok: true },
      issues: [],
      rebuild: null,
      backup: null,
    }
    const items = attentionItems({
      now: NOW,
      instances: [
        { ...base, uuid: 'ok', name: 'fine' },
        { ...base, uuid: 'down', name: 'down', health: { ok: false }, issues: [{ level: 'error', text: 'Not answering for 3 checks.' }] },
        { ...base, uuid: 'stale', name: 'stale', backup: { lastAt: NOW - 3 * 3_600_000, limitHours: 2, running: false } },
        { ...base, uuid: 'dns', name: 'dns', issues: [{ level: 'error', text: 'DNS is wrong', fix: 'Point it here', action: 'dns' }] },
        { ...base, uuid: 'size', name: 'size', issues: [{ level: 'warn', text: 'Needs more room: backend memory 1 GB to 2 GB.', action: 'resize' }] },
        { ...base, uuid: 'idle', name: 'idle', stopped: true, health: { ok: false } },
      ],
      alerts: [{ key: 'instance:ok:backend', scope: 'instance', uuid: 'ok', part: 'backend', label: 'fine backend', level: 95, since: NOW, told: null, held: null, pct: 96, delivery: null }],
      forecasts: [{ uuid: 'stale', name: 'stale', part: 'postgres', daysToFull: 4 }],
      overcommit: 2 * GiB,
    })
    expect(items[0]).toMatchObject({ uuid: 'down', tone: 'error', action: { kind: 'restart' } })
    expect(items.map((item) => item.id)).toEqual(['down:down', 'issue:dns:DNS is wrong', 'alert:instance:ok:backend', 'issue:size:Needs more room: backend memory 1 GB to 2 GB.', 'overcommit', 'forecast:stale:postgres', 'backup:stale'])
    expect(items.find((item) => item.id === 'issue:dns:DNS is wrong')!.action).toEqual({ kind: 'dns', label: 'Fix DNS' })
    expect(items.some((item) => item.uuid === 'idle')).toBe(false)
  })
})

test('a backup is stale by its own limit, and 26 hours where none is sent', () => {
  const stale = (hours: number, limitHours?: number) => isBackupStale({ lastAt: NOW - hours * HOUR, limitHours, running: false }, NOW)
  expect([stale(5, 2), stale(30, 72), stale(25), stale(27)]).toEqual([true, false, false, true])
  expect(isBackupStale({ lastAt: null, running: false }, NOW)).toBe(true)
})

test('a forecast never gives a range from one day to one day', () => {
  const text = (earliest: number, latest: number) => forecastText({ daysToFull: 0.6, earliest, latest, at: null, perDay: GiB, confidence: 'low' } as Parameters<typeof forecastText>[0])
  expect(text(0.4, 1.2)).toBe('Full within a day. Grows 1 GB a day, low confidence.')
  expect(text(0.4, 3)).toContain('(1 to 3 days)')
})
