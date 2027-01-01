import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { covers, inMaintenance, parseWindow, resetMaintenance } from '../server/services/maintenance'
import { assess, DEFAULT_GUARD, p95, parseGuard } from '../server/services/canary'
import { consume, dueMoves, emptyOverrides, firstNightlyDay, keyOf, prune, regularDue, reschedule, skip, unskip, upcoming } from '../server/services/schedule'
import { createQueue, type Handler, type Launch } from '../server/services/queue'
import type { MaintenanceWindow, QueueItem } from '../shared/automation'
import { fakeCoolify, removeTempDirs, sleep, startPanel } from './automation-harness'

afterAll(removeTempDirs)

const at = (iso: string) => Date.parse(iso)

describe('maintenance windows', () => {
  test('a one-off window covers its start and not its end', () => {
    const window: MaintenanceWindow = { id: 'a', uuid: 'svc1', label: 'x', kind: 'once', start: 1000, end: 2000 }
    expect([covers(window, 999), covers(window, 1000), covers(window, 1999), covers(window, 2000)]).toEqual([false, true, true, false])
  })

  test('a weekly window follows its own time zone and runs past midnight', () => {
    // Saturdays 23:00 to 01:00 in Berlin, which is UTC+1 in December.
    const window: MaintenanceWindow = { id: 'w', uuid: 'svc1', label: 'x', kind: 'weekly', days: [6], startMinute: 23 * 60, durationMinutes: 120, timeZone: 'Europe/Berlin' }
    expect(covers(window, at('2026-12-19T21:59:00Z'))).toBe(false)
    expect(covers(window, at('2026-12-19T22:00:00Z'))).toBe(true)
    expect(covers(window, at('2026-12-19T23:30:00Z'))).toBe(true)
    expect(covers(window, at('2026-12-20T00:00:00Z'))).toBe(false)
    expect(covers(window, at('2026-12-26T22:30:00Z'))).toBe(true)
  })

  test('inMaintenance answers per instance', () => {
    resetMaintenance([{ id: 'a', uuid: 'svc1', label: 'x', kind: 'once', start: Date.now() - 1000, end: Date.now() + 60_000 }])
    expect(inMaintenance('svc1')).toBe(true)
    expect(inMaintenance('svc2')).toBe(false)
    expect(inMaintenance('svc1', Date.now() + 120_000)).toBe(false)
    resetMaintenance()
  })

  test('refuses windows that are over, too long, unnamed days or unknown zones', () => {
    const now = at('2026-12-19T12:00:00Z')
    expect(parseWindow({ kind: 'once', start: 'now', hours: 2 }, 'svc1', now)).toMatchObject({ kind: 'once', start: now, end: now + 7_200_000, label: 'Maintenance' })
    expect(() => parseWindow({ kind: 'once', start: now - 10_000, end: now - 5_000 }, 'svc1', now)).toThrow('already over')
    expect(() => parseWindow({ kind: 'once', start: now, hours: 24 * 31 }, 'svc1', now)).toThrow('30 days')
    expect(() => parseWindow({ kind: 'weekly', days: [], startMinute: 0, durationMinutes: 60 }, 'svc1', now)).toThrow('at least one day')
    expect(() => parseWindow({ kind: 'weekly', days: [1], startMinute: 0, durationMinutes: 60, timeZone: 'Mars/Olympus' }, 'svc1', now)).toThrow('time zone')
    expect(() => parseWindow({ kind: 'weekly', days: [1], startMinute: 0, durationMinutes: 2000 }, 'svc1', now)).toThrow('24 hours')
    expect(parseWindow({ kind: 'weekly', days: [3, 1, 1, 9], startMinute: 90, durationMinutes: 30 }, 'svc1', now)).toMatchObject({ days: [1, 3], timeZone: 'UTC' })
  })
})

describe('rollout guard', () => {
  const guard = { ...DEFAULT_GUARD, minSamples: 5 }
  const baseline = [40, 42, 45, 41, 44, 43, 40, 46]

  test('waits for enough checks, then passes a steady instance', () => {
    expect(assess(baseline, [44, 45], guard).verdict).toBe('wait')
    expect(assess(baseline, [44, 45, 43, 47, 46], guard)).toMatchObject({ verdict: 'ok', baselineP95: 46 })
  })

  test('stops on a latency regression, an absolute ceiling and failed checks', () => {
    expect(assess(baseline, [200, 210, 190, 205, 220], guard)).toMatchObject({ verdict: 'breach' })
    expect(assess(baseline, [200, 210, 190, 205, 220], guard).reason).toContain('rose from 46 ms')
    expect(assess(baseline, [90, 90, 90, 90, 90], { ...guard, maxLatencyFactor: 5, maxLatencyMs: 80 }).reason).toContain('80 ms limit')
    expect(assess(baseline, [40, -1, -1, -1], guard).reason).toContain('3 failed checks in a row')
    expect(assess(baseline, [40, -1, 41, -1, 42, 43], guard).verdict).toBe('breach')
  })

  test('small baselines get slack instead of tripping on jitter', () => {
    expect(assess([3, 3, 4], [9, 10, 8, 9, 10], guard).verdict).toBe('ok')
  })

  test('p95 and limits validation', () => {
    expect(p95([])).toBeNull()
    expect(p95(Array.from({ length: 100 }, (_, index) => index + 1))).toBe(95)
    expect(() => parseGuard({ maxErrorRate: 0.9 }, DEFAULT_GUARD)).toThrow()
    expect(() => parseGuard({ minSamples: 1 }, DEFAULT_GUARD)).toThrow()
    expect(parseGuard({ maxLatencyMs: '' }, { ...DEFAULT_GUARD, maxLatencyMs: 500 }).maxLatencyMs).toBeNull()
  })
})

describe('schedule', () => {
  test('a fresh install still runs tonight when the hour is ahead, and waits a day once it has begun', () => {
    expect(firstNightlyDay(3, at('2026-12-20T01:23:00Z'))).toBe('2026-12-19')
    expect(firstNightlyDay(3, at('2026-12-20T03:00:00Z'))).toBe('2026-12-20')
    expect(firstNightlyDay(null, at('2026-12-20T01:23:00Z'))).toBe('2026-12-20')
  })

  const now = at('2026-12-19T02:30:00Z')
  const none = () => [] as string[]

  test('lists upcoming runs at their UTC hour, keeping the current hour', () => {
    const list = upcoming([{ task: 'backup', hour: 2 }, { task: 'restart', hour: 4 }, { task: 'resize', hour: null }], emptyOverrides(), now, none, 2)
    expect(list.slice(0, 3).map((entry) => [entry.task, new Date(entry.at).toISOString()])).toEqual([
      ['backup', '2026-12-19T02:00:00.000Z'],
      ['restart', '2026-12-19T04:00:00.000Z'],
      ['backup', '2026-12-20T02:00:00.000Z'],
    ])
    expect(list.some((entry) => entry.task === 'resize')).toBe(false)
  })

  test('a task that already ran today, or runs every few days, starts later', () => {
    const list = upcoming([{ task: 'storage', hour: 4, earliest: at('2026-12-21T00:00:00Z'), once: true }], emptyOverrides(), now, none)
    expect(list.map((entry) => new Date(entry.at).toISOString())).toEqual(['2026-12-21T04:00:00.000Z'])
  })

  test('skip once, unskip and reschedule', () => {
    const key = keyOf('restart', at('2026-12-19T04:00:00Z'))
    const skipped = skip(emptyOverrides(), key)
    expect(upcoming([{ task: 'restart', hour: 4 }], skipped, now, none, 0)[0]).toMatchObject({ key, skipped: true })
    expect(regularDue('restart', 4, skipped, at('2026-12-19T04:10:00Z'))).toBe(false)
    expect(regularDue('restart', 4, unskip(skipped, key), at('2026-12-19T04:10:00Z'))).toBe(true)

    const moved = reschedule(skipped, 'restart', key, at('2026-12-19T09:00:00Z'), now)
    expect(moved.skips).toEqual([])
    const list = upcoming([{ task: 'restart', hour: 4 }], moved, now, (task, time) => (time === at('2026-12-19T09:00:00Z') ? ['alpha'] : []), 0)
    expect(list).toEqual([{ task: 'restart', key, at: at('2026-12-19T09:00:00Z'), skipped: false, moved: true, paused: ['alpha'], note: null }])
    expect(regularDue('restart', 4, moved, at('2026-12-19T04:10:00Z'))).toBe(false)
    expect(dueMoves(moved, at('2026-12-19T08:59:00Z'))).toEqual([])
    expect(dueMoves(moved, at('2026-12-19T09:00:00Z'))).toHaveLength(1)
    // Once it ran at the new time, the original slot stays quiet.
    expect(regularDue('restart', 4, consume(moved, key), at('2026-12-19T04:10:00Z'))).toBe(false)
    expect(() => reschedule(moved, 'backup', key, now + 1000, now)).toThrow()
    expect(() => reschedule(moved, 'restart', key, now - 3_600_000, now)).toThrow()
  })

  test('backups catch up later the same day', () => {
    expect(regularDue('backup', 1, emptyOverrides(), now)).toBe(false)
    expect(regularDue('backup', 1, emptyOverrides(), now, true)).toBe(true)
    expect(regularDue('backup', null, emptyOverrides(), now, true)).toBe(false)
  })

  test('old overrides are pruned', () => {
    const old = { skips: ['restart@2026-12-01', 'restart@2026-12-19'], moves: [{ task: 'backup' as const, key: 'backup@2026-12-01', at: at('2026-12-01T00:00:00Z') }] }
    expect(prune(old, now)).toEqual({ skips: ['restart@2026-12-19'], moves: [] })
  })
})

describe('job queue', () => {
  function harness(handlers: Record<string, Partial<Handler>>, options: { busy?: () => boolean } = {}) {
    let clock = 1_000_000
    const ran: string[] = []
    const launch: Launch = (kind, target, work) => {
      if (options.busy?.()) return null
      ran.push(`${kind}:${target}`)
      return work(() => {})
    }
    const full = Object.fromEntries(Object.entries(handlers).map(([key, handler]) => [key, { kind: () => key, validate: () => null, run: async () => {}, ...handler } as Handler]))
    const queue = createQueue({ handlers: full, launch, save: () => {}, now: () => clock, backoffMs: 1000 })
    const drain = async () => {
      for (let i = 0; i < 20; i++) {
        await queue.pump()
        await sleep(1)
      }
    }
    return { queue, ran, drain, advance: (ms: number) => (clock += ms) }
  }

  test('a cancellation during validation prevents launch', async () => {
    const { queue, ran } = harness({ restart: { validate: async () => null } })
    const item = queue.enqueue({ action: 'restart', target: 'a' })
    const pending = queue.pump()
    queue.cancel(item.id)
    expect(await pending).toBe(false)
    expect(item.status).toBe('cancelled')
    expect(ran).toEqual([])
  })

  test('a failed running checkpoint prevents launch', async () => {
    let launched = false
    const queue = createQueue({
      handlers: { restart: { kind: () => 'Restart', validate: () => null, run: async () => {} } },
      save: items => { if (items.some(item => item.status === 'running')) throw new Error('Disk full') },
      launch: () => { launched = true; return Promise.resolve() },
    })
    const item = queue.enqueue({ action: 'restart', target: 'a' })
    await expect(queue.pump()).rejects.toThrow('Disk full')
    expect(launched).toBe(false)
    expect(item.status).toBe('queued')
    expect(item.attempts).toBe(0)
  })

  test('runs by priority, skips items that no longer make sense and dedupes', async () => {
    const { queue, ran, drain } = harness({ restart: { validate: (item) => (item.params.uuid === 'gone' ? 'The instance is gone' : null) }, rollback: {} })
    queue.enqueue({ action: 'restart', target: 'a', params: { uuid: 'a' } })
    expect(queue.enqueue({ action: 'restart', target: 'a', params: { uuid: 'a' } }).id).toBe(queue.list()[0].id)
    queue.enqueue({ action: 'restart', target: 'gone', params: { uuid: 'gone' } })
    queue.enqueue({ action: 'rollback', target: 'b', params: { uuid: 'b' }, priority: 10 })
    await drain()
    expect(ran).toEqual(['rollback:b', 'restart:a'])
    expect(queue.list().map((item) => [item.target, item.status, item.note])).toEqual([
      ['a', 'done', null],
      ['gone', 'skipped', 'The instance is gone'],
      ['b', 'done', null],
    ])
  })

  test('retries with backoff and checks again before each attempt', async () => {
    let attempts = 0
    let valid = true
    const { queue, drain, advance } = harness({
      backup: {
        validate: () => (valid ? null : 'It is not answering'),
        run: async () => {
          if (++attempts < 3) throw new Error('timeout')
        },
      },
    })
    const item = queue.enqueue({ action: 'backup', target: 'a', params: { uuid: 'a' }, maxAttempts: 3 })
    await drain()
    expect([attempts, item.status, item.note]).toEqual([1, 'queued', 'timeout. Retrying after checking again.'])
    advance(999)
    await drain()
    expect(attempts).toBe(1)
    advance(1)
    await drain()
    expect(attempts).toBe(2)
    valid = false
    advance(2000)
    await drain()
    expect([attempts, item.status, item.note]).toEqual([2, 'skipped', 'It is not answering'])
  })

  test('stops after the last attempt and does not retry unsafe failures', async () => {
    const { queue, drain, advance } = harness({ upgrade: { run: async () => Promise.reject(new Error('rolled back')), retryable: () => false }, restart: { run: async () => Promise.reject(new Error('down')) } })
    const upgrade = queue.enqueue({ action: 'upgrade', target: 'a', params: { uuid: 'a' }, maxAttempts: 3 })
    const restart = queue.enqueue({ action: 'restart', target: 'b', params: { uuid: 'b' }, maxAttempts: 2 })
    await drain()
    advance(5000)
    await drain()
    expect([upgrade.status, upgrade.attempts, restart.status, restart.attempts]).toEqual(['failed', 1, 'failed', 2])
    expect(queue.retry(restart.id).status).toBe('queued')
  })

  test('waits while another job runs, and cancels a batch', async () => {
    let busy = true
    const { queue, ran, drain } = harness({ restart: {} }, { busy: () => busy })
    queue.enqueue({ action: 'restart', target: 'a', params: { uuid: 'a' }, batch: 'b1' })
    queue.enqueue({ action: 'restart', target: 'b', params: { uuid: 'b' }, batch: 'b1' })
    queue.enqueue({ action: 'restart', target: 'c', params: { uuid: 'c' } })
    await drain()
    expect(ran).toEqual([])
    expect(queue.cancelBatch('b1')).toBe(2)
    busy = false
    await drain()
    expect(ran).toEqual(['restart:c'])
    expect(() => queue.cancel(queue.list()[0].id)).toThrow('not waiting')
  })

  test('a job cut off by a restart is reported, not run again', () => {
    const { queue } = harness({ restart: {} })
    queue.load([{ id: 'x', action: 'restart', target: 'a', params: {}, status: 'running', attempts: 1, maxAttempts: 2, notBefore: 0, enqueuedAt: 0, priority: 0, batch: null, by: null, note: null } as QueueItem])
    expect(queue.list()[0]).toMatchObject({ status: 'failed', note: expect.stringContaining('Interrupted') })
  })
})

describe('automation against a panel', () => {
  const world = fakeCoolify()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const backupHour = (new Date().getUTCHours() + 3) % 24
  beforeAll(async () => {
    world.add('svc1', 'alpha')
    world.add('svc2', 'beta')
    world.add('svc3', 'gamma', { status: 'exited:unhealthy' })
    panel = await startPanel(world, { BACKUP_HOUR: String(backupHour) })
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances?.length === 3 && body.instances.every((inst: any) => inst.health.ok || inst.stopped))
  }, 30_000)
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('a maintenance window holds back automatic restarts and alerts, then lets them through', async () => {
    const { status, body } = await panel.api('POST', '/maintenance', { uuid: 'svc1', kind: 'once', start: 'now', hours: 1, label: 'Postgres upgrade' })
    expect(status).toBe(201)
    world.down.add('svc1')
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances.find((inst: any) => inst.uuid === 'svc1').health.fails >= 4)
    expect(world.restarts).not.toContain('svc1')
    expect(world.alerts.filter((alert) => alert.instance === 'alpha')).toEqual([])
    const schedule = (await panel.api('GET', '/schedule')).body
    expect(schedule.maintenance).toEqual(['svc1'])
    expect(schedule.windows[0]).toMatchObject({ name: 'alpha', active: true, label: 'Postgres upgrade' })

    expect((await panel.api('DELETE', `/maintenance/${body.window.id}`)).status).toBe(200)
    await panel.until(async () => world.restarts, (restarts) => restarts.includes('svc1'), 20)
    world.down.delete('svc1')
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances.find((inst: any) => inst.uuid === 'svc1').health.ok)
  }, 60_000)

  test('refuses malformed windows and unknown instances', async () => {
    expect((await panel.api('POST', '/maintenance', { uuid: 'svc1', kind: 'weekly', days: [], startMinute: 0, durationMinutes: 30 })).status).toBe(400)
    expect((await panel.api('POST', '/maintenance', { uuid: 'nope', kind: 'once', start: 'now', hours: 1 })).status).toBe(404)
  }, 60_000)

  test('lists upcoming runs, skips one and runs one now', async () => {
    const { body } = await panel.api('GET', '/schedule')
    const next = body.occurrences.find((entry: any) => entry.task === 'backup')
    expect(new Date(next.at).getUTCHours()).toBe(backupHour)
    const skipped = (await panel.api('POST', '/schedule/skip', { key: next.key })).body
    expect(skipped.occurrences.find((entry: any) => entry.key === next.key).skipped).toBe(true)
    expect((await panel.api('POST', '/schedule/unskip', { key: next.key })).body.occurrences.find((entry: any) => entry.key === next.key).skipped).toBe(false)

    const moved = (await panel.api('POST', '/schedule/reschedule', { key: next.key, at: Date.now() + 3 * 86_400_000 })).body
    expect(moved.occurrences.find((entry: any) => entry.key === next.key)).toMatchObject({ moved: true })
    expect((await panel.api('POST', '/schedule/reschedule', { key: next.key, at: Date.now() - 86_400_000 })).status).toBe(400)

    expect((await panel.api('POST', '/schedule/run', { task: 'restart' })).body.error).toContain('No instance')
    const run = await panel.api('POST', '/schedule/run', { task: 'backup' })
    expect(run.status).toBe(202)
    const done = await panel.until(() => panel.api('GET', '/queue'), ({ body }) => body.find((item: any) => item.id === run.body.item.id)?.status !== 'queued' && body.find((item: any) => item.id === run.body.item.id)?.status !== 'running', 30)
    expect(done.body.find((item: any) => item.id === run.body.item.id).status).toMatch(/done|failed/)
    const state = (await panel.api('GET', '/state')).body
    expect(state.jobs.some((job: any) => job.kind === 'Nightly backup')).toBe(true)
  }, 60_000)

  test('bulk restarts queue one job per instance and check each again before it starts', async () => {
    expect((await panel.api('POST', '/queue', { action: 'delete', uuids: ['svc1'] })).status).toBe(400)
    const before = world.restarts.length
    const { status, body } = await panel.api('POST', '/queue', { action: 'restart', uuids: ['svc2', 'svc3', 'svc1'] })
    expect(status).toBe(202)
    expect(body.items.map((item: any) => item.target)).toEqual(['alpha', 'beta', 'gamma'])
    const ids = body.items.map((item: any) => item.id)
    const finished = await panel.until(() => panel.api('GET', '/queue'), ({ body }) => ids.every((id: string) => ['done', 'skipped', 'failed'].includes(body.find((item: any) => item.id === id)?.status)), 30)
    const byName = Object.fromEntries(finished.body.filter((item: any) => ids.includes(item.id)).map((item: any) => [item.target, [item.status, item.note]]))
    expect(byName).toEqual({ alpha: ['done', null], beta: ['done', null], gamma: ['skipped', 'It is stopped in Coolify'] })
    expect(world.restarts.slice(before)).toEqual(['svc1', 'svc2'])
  }, 60_000)

  test('rollout pacing and limits are validated and kept', async () => {
    expect((await panel.api('POST', '/automation/settings', { pacing: { batchSize: 0 } })).status).toBe(400)
    expect((await panel.api('POST', '/automation/settings', { guard: { maxErrorRate: 2 } })).status).toBe(400)
    const { body } = await panel.api('POST', '/automation/settings', { pacing: { batchSize: 2, batchPauseMinutes: 30, quietOnly: false }, guard: { maxLatencyFactor: 3, maxLatencyMs: 800 } })
    expect(body.settings).toMatchObject({ pacing: { batchSize: 2, batchPauseMinutes: 30, quietOnly: false }, guard: { maxLatencyFactor: 3, maxLatencyMs: 800, autoRollback: true } })
    expect((await panel.api('GET', '/automation')).body).toMatchObject({ settings: body.settings, rollout: null })
    expect((await panel.api('POST', '/rollout/halt')).status).toBe(400)
  }, 60_000)
})
