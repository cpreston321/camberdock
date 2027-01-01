import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type AlertState, backoff, delivered, eventGate, failed, MAX_ATTEMPTS, observe, owed } from '../server/monitoring/alerts'
import { loadConfig, parseConfig, viewConfig } from '../server/monitoring/config'
import { digestMessage } from '../server/monitoring/digest'
import { diskForecast, slopePerDay, type StartLog, trackStarts } from '../server/monitoring/forecast'
import { createMonitoring, type Target } from '../server/monitoring'
import { payload } from '../server/monitoring/notify'
import { httpAction, socketUrl, tlsExpiry, websocketOpens } from '../server/monitoring/probes'
import { type CheckResult, defaultConfig } from '../shared/monitoring'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const dirs: string[] = []
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitoring-test-'))
  dirs.push(dir)
  return dir
}
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const check = (status: CheckResult['status'], extra: Partial<CheckResult> = {}): CheckResult => ({ key: 'a:http:1', uuid: 'a', kind: 'http', label: 'A HTTP action /x', status, detail: status, at: 0, ...extra })

describe('alert deduplication and recovery', () => {
  // One channel's view of an alert: what it is owed at each step, assuming every send succeeds.
  function channelSteps(repeatHours: number) {
    let state: AlertState | undefined
    return (status: CheckResult['status'], at: number, extra?: Partial<CheckResult>) => {
      state = observe(state, check(status, extra), at)
      if (extra?.muted) return null
      const due = owed(state, 'c', at, repeatHours)
      if (due) delivered(state, 'c', due.notice, at)
      return due?.notice ?? null
    }
  }

  test('waits for a confirming failure, alerts once, reminds, and announces the recovery', () => {
    const step = channelSteps(6)
    expect(step('ok', 0)).toBeNull()
    expect(step('fail', 1)).toBeNull()
    expect(step('fail', 2)).toBe('problem')
    expect(step('fail', 3)).toBeNull()
    expect(step('fail', 2 + 6 * HOUR)).toBe('reminder')
    expect(step('unknown', 2 + 7 * HOUR)).toBeNull()
    expect(step('ok', 2 + 8 * HOUR)).toBe('recovered')
    expect(step('ok', 2 + 9 * HOUR)).toBeNull()
  })

  test('a recovery is not sent for a problem nobody heard about', () => {
    const state = observe(observe(undefined, check('fail', { kind: 'tls' }), 0), check('ok', { kind: 'tls' }), 1)
    expect(owed(state, 'c', 1, 6)).toBeNull()
  })

  test('maintenance holds messages and settles them afterwards', () => {
    const step = channelSteps(6)
    expect(step('fail', 0, { kind: 'tls', muted: true })).toBeNull()
    expect(step('fail', 1, { kind: 'tls' })).toBe('problem')
    expect(step('ok', 2, { kind: 'tls', muted: true })).toBeNull()
    expect(step('ok', 3, { kind: 'tls' })).toBe('recovered')
  })

  test('an escalation from warning to failure is announced', () => {
    const step = channelSteps(0)
    expect(step('warn', 0, { kind: 'disk' })).toBe('problem')
    expect(step('fail', 1, { kind: 'disk' })).toBe('problem')
  })

  test('each channel is tracked on its own and a failed one is retried with backoff, then given up', () => {
    let state = observe(undefined, check('fail', { kind: 'tls' }), 0)
    for (const id of ['good', 'bad']) expect(owed(state, id, 0, 6)?.notice).toBe('problem')
    delivered(state, 'good', 'problem', 0)
    const due = owed(state, 'bad', 0, 6)!
    expect(failed(state, 'bad', due, 0, 'answered 500')).toBe('retry')
    expect(owed(state, 'good', 1000, 6)).toBeNull()
    expect(owed(state, 'bad', 1000, 6)).toBeNull()
    let at = 0
    for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt++) {
      at += backoff(attempt - 1)
      expect(owed(state, 'bad', at, 6)?.notice).toBe('problem')
      expect(failed(state, 'bad', due, at, 'answered 500')).toBe(attempt === MAX_ATTEMPTS ? 'gave-up' : 'retry')
    }
    expect(owed(state, 'bad', at + DAY, 6)).toBeNull()
    // Recovery goes only to the channel that heard the problem.
    state = observe(state, check('ok', { kind: 'tls' }), at + DAY)
    expect(owed(state, 'good', at + DAY, 6)?.notice).toBe('recovered')
    expect(owed(state, 'bad', at + DAY, 6)).toBeNull()
  })

  test('a problem that recovers before it got through is dropped, not followed by a recovery', () => {
    let state = observe(undefined, check('fail', { kind: 'tls' }), 0)
    failed(state, 'c', owed(state, 'c', 0, 6)!, 0, 'timeout')
    state = observe(state, check('ok', { kind: 'tls' }), 10 * HOUR)
    expect(owed(state, 'c', 10 * HOUR, 6)).toBeNull()
  })

  test('forwarded panel events are deduplicated per instance and text, ignoring counters', () => {
    const gate = eventGate(1000)
    expect(gate('A', 'Not answering for 3 checks.', 0)).toBe(true)
    expect(gate('A', 'Not answering for 13 checks.', 10)).toBe(false)
    expect(gate('B', 'Not answering for 3 checks.', 10)).toBe(true)
    expect(gate('A', 'Not answering for 3 checks.', 2000)).toBe(true)
  })
})

describe('configuration', () => {
  test('is opt-in, validates input and never returns webhook addresses', () => {
    const base = defaultConfig()
    expect(base.disk || base.digest.enabled || base.forwardEvents).toBe(false)
    expect(() => parseConfig({ channels: [{ kind: 'slack', url: 'http://hooks.example.com/x' }] }, base, () => true)).toThrow('https')
    expect(() => parseConfig({ channels: [{ kind: 'email', url: 'https://relay.example.com/send', to: 'nobody' }] }, base, () => true)).toThrow('email')
    expect(() => parseConfig({ instances: { a: { http: [{ path: 'no-slash' }] } } }, base, () => true)).toThrow('starts with /')
    const saved = parseConfig({ channels: [{ kind: 'slack', name: 'Ops', url: 'https://hooks.slack.com/services/T/B/secretsecret' }], instances: { a: { tls: true, http: [{ path: '/health' }] }, gone: { tls: true } } }, base, (uuid) => uuid === 'a')
    expect(Object.keys(saved.instances)).toEqual(['a'])
    expect(saved.instances.a.http[0]).toMatchObject({ method: 'GET', expectStatus: 200 })
    const view = viewConfig(saved)
    expect(JSON.stringify(view)).not.toContain('secretsecret')
    expect(view.channels[0].urlHint).toBe('hooks.slack.com/…cret')
    const kept = parseConfig({ channels: [{ id: saved.channels[0].id, kind: 'slack', name: 'Ops' }] }, saved, () => true)
    expect(kept.channels[0].url).toBe(saved.channels[0].url)
    expect(loadConfig(JSON.parse(JSON.stringify(saved))).channels[0].id).toBe(saved.channels[0].id)
  })
})

describe('forecasts', () => {
  test('database growth and disk exhaustion follow the trend', () => {
    expect(slopePerDay([[0, 0], [HOUR, 10]])).toBeNull()
    expect(slopePerDay([[0, 0], [DAY, 100], [2 * DAY, 200]])).toBeCloseTo(100)
    const samples: [number, number, number][] = [0, 1, 2, 3].map((day) => [day * DAY, 50e9 + day * 10e9, 100e9])
    const forecast = diskForecast(samples, 3 * DAY)!
    expect(forecast.usedPct).toBeCloseTo(80)
    expect(forecast.daysLeft).toBeCloseTo(2)
    expect(diskForecast([[0, 10, 100], [DAY, 10, 100]], DAY)!.daysLeft).toBeNull()
  })

  test('restart loops count Coolify starts and Docker policy restarts', () => {
    const log: StartLog = {}
    const seen = (startedAt: string, restartCount: number) => [{ part: 'backend', startedAt, restartCount, restarting: false, oomKilled: false }]
    expect(trackStarts(log, 'a', seen('t0', 0), 0, 30 * 60_000).counts[0].starts).toBe(0)
    expect(trackStarts(log, 'a', seen('t1', 0), 60_000, 30 * 60_000).counts[0].starts).toBe(1)
    expect(trackStarts(log, 'a', seen('t2', 2), 120_000, 30 * 60_000).counts[0].starts).toBe(3)
    expect(trackStarts(log, 'a', seen('t2', 2), 40 * 60_000, 30 * 60_000).counts[0].starts).toBe(0)
  })
})

describe('messages', () => {
  const message = { title: 'Problem: A certificate', lines: ['Expires soon.'], level: 'problem' as const }
  test('each channel gets the shape it renders', () => {
    expect(payload({ id: '1', kind: 'slack', name: 'S', url: 'u', enabled: true }, message)).toEqual({ text: '🔴 *Problem: A certificate*\nExpires soon.' })
    const discord = payload({ id: '1', kind: 'discord', name: 'D', url: 'u', enabled: true }, { ...message, lines: ['x'.repeat(3000)] }) as { content: string; allowed_mentions: unknown }
    expect(discord.content.length).toBe(2000)
    expect(discord.allowed_mentions).toEqual({ parse: [] })
    expect(payload({ id: '1', kind: 'email', name: 'E', url: 'u', to: 'a@example.com, b@example.com', enabled: true }, message)).toMatchObject({ to: ['a@example.com', 'b@example.com'], subject: '[Camberdock] Problem: A certificate' })
  })

  test('the digest summarises uptime, problems, disk and storage', () => {
    const digest = digestMessage({
      date: '2026-12-19',
      instances: [{ uuid: 'a', name: 'Alpha', stopped: false, maintenance: true }, { uuid: 'b', name: 'Beta', stopped: true, maintenance: false }],
      uptime: { a: { day: 99.5, week: 99.9 } },
      results: [{ ...check('fail'), uuid: 'a', label: 'Alpha HTTP action /x', detail: 'answered 500' }],
      database: { a: { bytes: 2e9, perDay: 5e7, connections: 3, maxConnections: 100 } },
      disk: { usedPct: 81, free: 19e9, total: 100e9, perDay: 1e9, daysLeft: 19 },
      events: { warn: 2, error: 1 },
      storage: { latest: { at: 7, total: 3e9, owners: {} }, weekAgo: { at: 0, total: 2e9, owners: {} } },
    })
    const text = digest.lines.join('\n')
    expect(digest.level).toBe('problem')
    expect(text).toContain('1 instance running, 1 stopped')
    expect(text).toContain('Alpha: in maintenance, up 99.50% today, 99.90% this week, database 2.00 GB (+50.0 MB/day)')
    expect(text).toContain('Alpha HTTP action /x: answered 500')
    expect(text).toContain('full in about 19 days')
    expect(text).toContain('+1.00 GB in 7 days')
    expect(text).not.toContain('—')
  })
})

describe('probes', () => {
  test('HTTP actions check status, body and timeouts', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (new URL(req.url).pathname === '/ok' ? new Response('all good') : new Response('nope', { status: 503 })) })
    try {
      const base = `http://127.0.0.1:${server.port}`
      expect((await httpAction(base, { id: '1', path: '/ok', method: 'GET', expectStatus: 200, contains: 'good' })).ok).toBe(true)
      expect((await httpAction(base, { id: '1', path: '/ok', method: 'GET', expectStatus: 200, contains: 'missing' })).detail).toContain('without the expected text')
      expect((await httpAction(base, { id: '1', path: '/ok', method: 'HEAD', expectStatus: 200, contains: 'good' })).ok).toBe(true)
      expect((await httpAction(base, { id: '1', path: '/down', method: 'GET', expectStatus: 200 })).detail).toContain('answered 503, expected 200')
    } finally {
      server.stop(true)
    }
  })

  test('the sync socket must upgrade', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, srv) => (new URL(req.url).pathname === '/api/1.31.0/sync' && srv.upgrade(req) ? undefined : new Response('no', { status: 404 })),
      websocket: { message() {} },
    })
    try {
      expect(socketUrl(`http://127.0.0.1:${server.port}`, '/api/1.31.0/sync')).toStartWith('ws://')
      expect(await websocketOpens(socketUrl(`http://127.0.0.1:${server.port}`, '/api/1.31.0/sync'))).toBeGreaterThanOrEqual(0)
      await expect(websocketOpens(socketUrl(`http://127.0.0.1:${server.port}`, '/elsewhere'))).rejects.toThrow()
    } finally {
      server.stop(true)
    }
  })

  test('a host without TLS is reported, not hung on', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('plain') })
    try {
      await expect(tlsExpiry('127.0.0.1', server.port, 2000)).rejects.toThrow()
    } finally {
      server.stop(true)
    }
  })
})

describe('monitoring service', () => {
  async function setup() {
    const dataDir = await tempDir()
    const posts: any[] = []
    const failures: string[] = []
    const hook = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (req) => {
        const path = new URL(req.url).pathname
        const body = await req.json()
        if (world.hookDelay) await Bun.sleep(world.hookDelay)
        if (world.down.has(path)) return failures.push(path), new Response('down', { status: 500 })
        return posts.push({ path, body }), new Response('ok')
      },
    })
    const site = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(world.siteUp ? 'pong' : 'down', { status: world.siteUp ? 200 : 500 }) })
    const world = { clock: Date.UTC(2026, 11, 19, 6, 0, 0), siteUp: true, maintenance: new Set<string>(), disk: { free: 60e9, total: 100e9 }, scan: null as null | { at: number; folders: { bytes: number; owner: string | null }[] }, scans: 0, down: new Set<string>(), hookDelay: 0 }
    const targets: Target[] = [{ uuid: 'a', name: 'Alpha', url: `http://127.0.0.1:${site.port}`, siteUrl: `http://127.0.0.1:${site.port}`, stopped: false, healthy: true }]
    const deps = {
      dataDir,
      now: () => world.clock,
      instances: () => targets,
      inMaintenance: (uuid: string) => world.maintenance.has(uuid),
      redact: (text: string) => text.replaceAll('topsecret', '[redacted]'),
      database: async () => ({ bytes: 1e9, connections: 90, maxConnections: 100 }),
      storageProbe: async () => ({ label: 'R2', buckets: 5, latencyMs: 12 }),
      containers: async () => [{ part: 'backend', startedAt: 's', restartCount: 0, restarting: false, oomKilled: false }],
      disk: async () => world.disk,
      storageScan: () => world.scan,
      startStorageScan: () => (world.scans++, true),
    }
    const monitoring = createMonitoring(deps)
    await monitoring.load()
    const call = async (method: string, path: string, body: unknown = {}) => {
      const url = new URL(`http://panel/${path}`)
      // Thrown errors carry the status the panel's request handler answers with.
      try {
        const res = await monitoring.handle(method, url.pathname.split('/').slice(1).filter(Boolean), url.searchParams, body)
        return { status: res.status, data: (await res.json()) as any }
      } catch (error) {
        return { status: (error as { status?: number }).status ?? 500, data: { error: (error as Error).message } as any }
      }
    }
    const advance = async (ms: number) => {
      world.clock += ms
      await monitoring.round()
      await Bun.sleep(20)
    }
    const stop = () => (hook.stop(true), site.stop(true))
    return { monitoring, deps, world, posts, failures, call, advance, stop, hookUrl: `http://127.0.0.1:${hook.port}`, dataDir }
  }

  test('monitoring settings follow a moved instance across restart', async () => {
    const t = await setup()
    try {
      expect((await t.call('POST', 'config', { instances: { a: { database: true } } })).status).toBe(200)
      await t.monitoring.transferInstance('a', 'moved')
      const again = createMonitoring(t.deps)
      await again.load()
      expect(again.config().instances.a).toBeUndefined()
      expect(again.config().instances.moved.database).toBe(true)
    } finally { t.stop() }
  })

  test('a stopped instance sends no reminders until it runs again', async () => {
    const t = await setup()
    try {
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }], instances: { a: { http: [{ path: '/ping' }] } }, repeatHours: 1 })
      t.world.siteUp = false
      await t.advance(0)
      await t.advance(5 * 60_000)
      expect(t.posts).toHaveLength(1)
      t.deps.instances()[0].stopped = true
      await t.advance(7 * 3_600_000)
      expect(t.posts).toHaveLength(1)
      t.deps.instances()[0].stopped = false
      await t.advance(5 * 60_000)
      expect(t.posts).toHaveLength(2)
    } finally { t.stop() }
  })

  test('alerts once through every channel, respects maintenance and recovers', async () => {
    const t = await setup()
    try {
      const saved = await t.call('POST', 'config', {
        channels: [
          { kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack?token=topsecret` },
          { kind: 'discord', name: 'Discord', url: `${t.hookUrl}/discord` },
          { kind: 'email', name: 'Email', url: `${t.hookUrl}/email`, to: 'ops@example.com' },
        ],
        instances: { a: { http: [{ path: '/ping', contains: 'pong' }], database: true, storage: true, restarts: true } },
        repeatHours: 0,
      })
      expect(saved.status).toBe(200)
      expect(JSON.stringify(saved.data)).not.toContain('topsecret')

      await t.advance(0)
      // 90 of 100 connections is over the 80% default.
      expect(t.posts.map((post) => post.path)).toEqual(expect.arrayContaining(['/slack', '/discord', '/email']))
      expect(t.posts.find((post) => post.path === '/slack').body.text).toContain('Warning: Alpha database')
      t.posts.length = 0

      t.world.siteUp = false
      await t.advance(61_000)
      expect(t.posts).toHaveLength(0)
      t.world.maintenance.add('a')
      await t.advance(61_000)
      expect(t.posts).toHaveLength(0)
      const muted = (await t.call('GET', '')).data
      expect(muted.maintenance).toEqual(['a'])
      expect(muted.results.find((result: CheckResult) => result.kind === 'http')).toMatchObject({ status: 'fail', muted: true })

      t.world.maintenance.clear()
      await t.advance(61_000)
      expect(t.posts.filter((post) => post.path === '/email').map((post) => post.body.subject)).toEqual(['[Camberdock] Problem: Alpha HTTP action /ping'])
      t.posts.length = 0
      await t.advance(61_000)
      expect(t.posts).toHaveLength(0)

      t.world.siteUp = true
      await t.advance(61_000)
      expect(t.posts.find((post) => post.path === '/discord').body.content).toContain('Recovered: Alpha HTTP action /ping')
    } finally {
      t.stop()
    }
  })

  test('test notifications, digest, event forwarding, disk forecast and storage history', async () => {
    const t = await setup()
    try {
      expect((await t.call('POST', 'test')).status).toBe(400)
      await t.call('POST', 'config', { channels: [{ kind: 'slack', url: `${t.hookUrl}/slack` }], digest: { enabled: true, hour: 7 }, storageScanDaily: true, forwardEvents: true, disk: true })
      const tested = await t.call('POST', 'test')
      expect(tested.data.results).toEqual([expect.objectContaining({ ok: true })])
      expect(t.posts.at(-1).body.text).toContain('Test notification')

      t.monitoring.event({ t: t.world.clock, level: 'error', instance: 'Alpha', text: 'Not answering for 3 checks.' })
      t.monitoring.event({ t: t.world.clock, level: 'error', instance: 'Alpha', text: 'Not answering for 13 checks.' })
      t.monitoring.event({ t: t.world.clock, level: 'info', instance: 'Alpha', text: 'Backup finished.' })
      t.world.maintenance.add('a')
      t.monitoring.event({ t: t.world.clock, level: 'warn', instance: 'Alpha', text: 'Restarted it automatically.' })
      t.world.maintenance.clear()
      await Bun.sleep(30)
      t.monitoring.event({ t: t.world.clock, level: 'info', instance: 'Alpha', text: 'Answering again.' })
      await Bun.sleep(50)
      expect(t.posts.slice(1).map((post) => post.body.text.split('\n')[0])).toEqual(['🔴 *Problem: Alpha*', '🟢 *Recovered: Alpha*'])

      // Disk fills by 5 GB a day, leaving 35 GB: about a week.
      for (let hour = 0; hour < 24; hour++) {
        t.world.disk = { free: 40e9 - hour * (5e9 / 24), total: 100e9 }
        t.world.clock += HOUR
        await t.monitoring.round()
      }
      const view = (await t.call('GET', '')).data
      expect(view.disk.forecast.daysLeft).toBeCloseTo(7, 0)
      expect(view.results.find((result: CheckResult) => result.kind === 'disk').status).toBe('warn')
      expect(t.world.scans).toBe(1)
      await Bun.sleep(30)
      const digests = t.posts.filter((post) => post.body.text.includes('Daily health digest'))
      expect(digests).toHaveLength(1)
      expect(digests[0].body.text).toContain('Disk 60% used, 40.00 GB free.')
      expect(digests[0].body.text).toContain('2 problems and 1 warning in Activity')

      t.world.scan = { at: t.world.clock, folders: [{ bytes: 5e9, owner: 'Alpha' }, { bytes: 1e9, owner: null }] }
      await t.advance(1000)
      await t.advance(1000)
      const history = (await t.call('GET', 'storage/history')).data.points
      expect(history).toEqual([{ at: t.world.scan.at, total: 6e9, owners: { Alpha: 5e9, 'No instance': 1e9 } }])
      expect((await readFile(join(t.dataDir, 'storage-history.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(1)
      expect((await t.call('GET', 'storage/browse')).status).toBe(400)

      const preview = (await t.call('GET', 'digest')).data.message
      expect(preview.title).toStartWith('Daily health digest')

      const again = createMonitoring(t.deps)
      await again.load()
      expect((await again.view()).config.channels).toHaveLength(1)
      expect((await again.view()).results.length).toBeGreaterThan(0)
    } finally {
      t.stop()
    }
  })

  const titles = (posts: { path: string; body: any }[], path: string) => posts.filter((post) => post.path === path).map((post) => (post.body.text ?? post.body.content).split('\n')[0])

  test('a partial failure retries only the failed channel, survives a restart and recovers each channel once', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      t.world.down.add('/discord')
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }, { kind: 'discord', name: 'Discord', url: `${t.hookUrl}/discord` }], instances: { a: { http: [{ path: '/ping' }] } } })
      await t.advance(0)
      await t.advance(61_000)
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha HTTP action /ping*'])
      expect(t.failures).toEqual(['/discord'])
      const pending = (await t.call('GET', '')).data
      expect(pending.deliveries).toEqual([expect.objectContaining({ channel: 'Discord', attempts: 1, gaveUp: false, error: expect.stringContaining('500') })])
      expect(pending.results[0].notified).toBe(true)

      // Inside the backoff nothing is retried.
      await t.advance(10_000)
      expect(t.failures).toHaveLength(1)

      // The panel restarts; the owed notice comes back from disk.
      t.world.down.clear()
      const again = createMonitoring(t.deps)
      await again.load()
      t.world.clock += 2 * 60_000
      await again.round()
      expect(titles(t.posts, '/discord')).toEqual(['🔴 **Problem: Alpha HTTP action /ping**'])
      expect(titles(t.posts, '/slack')).toHaveLength(1)
      expect((await again.view()).deliveries).toEqual([])

      t.world.siteUp = true
      t.world.clock += 61_000
      await again.round()
      t.world.clock += 61_000
      await again.round()
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha HTTP action /ping*', '🟢 *Recovered: Alpha HTTP action /ping*'])
      expect(titles(t.posts, '/discord')).toEqual(['🔴 **Problem: Alpha HTTP action /ping**', '🟢 **Recovered: Alpha HTTP action /ping**'])
    } finally {
      t.stop()
    }
  })

  test('a channel that never gets through is given up on and never sent a recovery', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      t.world.down.add('/slack')
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }], instances: { a: { http: [{ path: '/ping' }] } }, repeatHours: 0 })
      await t.advance(0)
      for (let i = 0; i < 12; i++) await t.advance(31 * 60_000)
      expect(t.failures).toHaveLength(6)
      expect((await t.call('GET', '')).data.deliveries).toEqual([expect.objectContaining({ attempts: 6, gaveUp: true, retryAt: null })])
      t.world.down.clear()
      t.world.siteUp = true
      await t.advance(61_000)
      expect(t.posts).toEqual([])
      expect((await t.call('GET', '')).data.deliveries).toEqual([])
    } finally {
      t.stop()
    }
  })

  test('with no channels nothing is used up: a channel added later hears the open problem, not a stray recovery', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      await t.call('POST', 'config', { instances: { a: { http: [{ path: '/ping' }] } }, digest: { enabled: true, hour: 6 } })
      await t.advance(0)
      await t.advance(61_000)
      const view = (await t.call('GET', '')).data
      expect(view.results[0]).toMatchObject({ status: 'fail', notified: false })
      expect(view.lastDigest).toBeNull()

      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }] })
      await Bun.sleep(50)
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha HTTP action /ping*'])
      // The digest hour is still running, so today's digest goes out on the next round.
      await t.advance(1000)
      expect(t.posts.filter((post) => post.body.text.includes('Daily health digest'))).toHaveLength(1)
      t.posts.length = 0

      // A problem that came and went while no channel was saved leaves nothing behind.
      await t.call('POST', 'config', { channels: [] })
      t.world.siteUp = true
      await t.advance(61_000)
      t.world.siteUp = false
      await t.advance(61_000)
      await t.advance(61_000)
      t.world.siteUp = true
      await t.advance(61_000)
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }] })
      await t.advance(61_000)
      expect(t.posts).toEqual([])
    } finally {
      t.stop()
    }
  })

  test('maintenance holds retries, and a problem that recovered meanwhile is never sent', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      t.world.down.add('/slack')
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }], instances: { a: { http: [{ path: '/ping' }] } } })
      await t.advance(0)
      await t.advance(61_000)
      expect(t.failures).toHaveLength(1)
      t.world.maintenance.add('a')
      t.world.down.clear()
      await t.advance(5 * 60_000)
      expect(t.posts).toEqual([])
      t.world.siteUp = true
      await t.advance(61_000)
      t.world.maintenance.clear()
      await t.advance(61_000)
      await t.advance(61_000)
      expect(t.posts).toEqual([])
      expect(t.failures).toHaveLength(1)
    } finally {
      t.stop()
    }
  })

  test('overlapping scheduled and forced runs deliver each notice once', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      t.world.hookDelay = 100
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }], instances: { a: { http: [{ path: '/ping' }] } }, repeatHours: 0 })
      await t.advance(0)
      t.world.clock += 61_000
      await Promise.all([t.monitoring.round(), t.monitoring.forceRound(), t.call('POST', 'run'), t.monitoring.round(), t.monitoring.forceRound()])
      t.world.siteUp = true
      t.world.clock += 61_000
      await Promise.all([t.monitoring.forceRound(), t.monitoring.round(), t.monitoring.forceRound()])
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha HTTP action /ping*', '🟢 *Recovered: Alpha HTTP action /ping*'])
    } finally {
      t.stop()
    }
  })

  test('forwarded events retry failed channels, and a recovery cancels a problem that has not gone out', async () => {
    const t = await setup()
    try {
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }, { kind: 'discord', name: 'Discord', url: `${t.hookUrl}/discord` }], forwardEvents: true })
      t.world.down.add('/discord')
      t.monitoring.event({ t: t.world.clock, level: 'error', instance: 'Alpha', text: 'Not answering for 3 checks.' })
      await Bun.sleep(50)
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha*'])
      expect(t.failures).toEqual(['/discord'])
      t.world.down.clear()
      await t.advance(61_000)
      expect(titles(t.posts, '/discord')).toEqual(['🔴 **Problem: Alpha**'])
      t.monitoring.event({ t: t.world.clock, level: 'info', instance: 'Alpha', text: 'Answering again.' })
      await Bun.sleep(50)
      expect(titles(t.posts, '/slack')).toEqual(['🔴 *Problem: Alpha*', '🟢 *Recovered: Alpha*'])
      expect(titles(t.posts, '/discord')).toEqual(['🔴 **Problem: Alpha**', '🟢 **Recovered: Alpha**'])
      t.posts.length = 0

      // Down while both channels fail, back before either got through: nothing is owed.
      t.world.down.add('/slack').add('/discord')
      t.world.clock += HOUR
      t.monitoring.event({ t: t.world.clock, level: 'error', instance: 'Alpha', text: 'Not answering for 3 checks.' })
      await Bun.sleep(50)
      t.world.down.clear()
      t.monitoring.event({ t: t.world.clock, level: 'info', instance: 'Alpha', text: 'Answering again.' })
      await t.advance(5 * 60_000)
      expect(t.posts).toEqual([])
    } finally {
      t.stop()
    }
  })

  test('a failed digest is retried that day, then dropped, and the day is only marked once it is sent', async () => {
    const t = await setup()
    try {
      t.world.down.add('/slack')
      await t.call('POST', 'config', { channels: [{ kind: 'slack', name: 'Slack', url: `${t.hookUrl}/slack` }], digest: { enabled: true, hour: 6 } })
      await t.advance(0)
      expect(t.failures).toEqual(['/slack'])
      expect((await t.call('GET', '')).data.lastDigest).toBeNull()
      t.world.down.clear()
      await t.advance(61_000)
      expect(t.posts.filter((post) => post.body.text.includes('Daily health digest'))).toHaveLength(1)
      expect((await t.call('GET', '')).data.lastDigest).toBe('2026-12-19')
      await t.advance(61_000)
      expect(t.posts).toHaveLength(1)

      // Next day the channel is down all day: the digest is not carried into the day after.
      t.world.down.add('/slack')
      t.world.clock = Date.UTC(2026, 11, 20, 6, 30)
      await t.monitoring.round()
      t.world.clock = Date.UTC(2026, 11, 21, 5, 0)
      t.world.down.clear()
      await t.monitoring.round()
      expect(t.posts).toHaveLength(1)
      expect((await t.call('GET', '')).data.deliveries).toEqual([])
    } finally {
      t.stop()
    }
  })

  test('turning a check off drops it without a recovery message', async () => {
    const t = await setup()
    try {
      t.world.siteUp = false
      await t.call('POST', 'config', { channels: [{ kind: 'slack', url: `${t.hookUrl}/slack` }], instances: { a: { http: [{ path: '/ping' }] } } })
      await t.advance(0)
      await t.advance(61_000)
      expect(t.posts).toHaveLength(1)
      await t.call('POST', 'config', { instances: { a: { http: [] } } })
      await t.advance(61_000)
      expect((await t.call('GET', '')).data.results).toEqual([])
      expect(t.posts).toHaveLength(1)
    } finally {
      t.stop()
    }
  })
})

test('HTTP probe cancels oversized streams and keeps query strings and expected content private', async () => {
  let cancelled = false
  let reads = 0
  const response = new Response(new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(32768))
      if (++reads > 5) controller.close()
    },
    cancel() { cancelled = true },
  }))
  const result = await httpAction('https://example.com', {id:'bounded',path:'/ping?key=private',method:'GET',expectStatus:200,contains:'sensitive'}, (async () => response) as typeof fetch)
  expect(result.ok).toBe(false)
  expect(result.detail).not.toContain('private')
  expect(result.detail).not.toContain('sensitive')
  expect(cancelled).toBe(true)
  expect(reads).toBeLessThan(6)
})
