import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { comingUp, JobTimes, lasts, timeText, type WorkJob, workOf } from '../shared/work'
import { titleOf } from '../web/src/title'
import { fakeWorld, jobById, removeTempDirs, startPanel } from './panel-harness'

const job = (over: Partial<WorkJob> = {}): WorkJob => ({ id: 1, kind: 'Upgrade', target: 'shop', status: 'running', startedAt: 0, scope: ['a'], ...over })
const shop = { uuid: 'a', name: 'shop' }

describe('what is being done to an instance', () => {
  const word = (jobs: WorkJob[], inst: Parameters<typeof workOf>[0] = shop) => workOf(inst, jobs)?.word ?? null
  test('in a word, for the instance it is about', () => {
    expect(word([job()])).toBe('Upgrading')
    expect(word([job({ kind: 'Deploy functions' })])).toBe('Deploying')
    expect(word([job()], { uuid: 'b', name: 'blog' })).toBeNull()
    expect(word([job({ status: 'done' })])).toBeNull()
    expect(word([job({ kind: 'Prepare recovery', scope: undefined })])).toBe('Checking a backup')
    expect(word([job({ kind: 'Verify backup', scope: ['a', 'restore-test'] })])).toBe('Checking a backup')
    expect(word([job({ kind: 'Clone', scope: undefined, target: 'shop to shop two', makes: 'shop two' })])).toBe('Being cloned')
    expect(word([job({ kind: 'Something new' })])).toBe('Something new')
  })
  test('one of several is not said to be at work when it may still be waiting', () => expect(word([job({ scope: ['a', 'b'], target: '2 instances' })])).toBe('Upgrade running'))
  test('a backup outside a job still shows', () => expect(word([], { ...shop, backup: { running: true } })).toBe('Backing up'))
  test('one that is being made shows until Coolify lists it', () => {
    const create = job({ kind: 'Create', target: 'new', scope: undefined, makes: 'new' })
    expect(comingUp([create, job()], [shop])).toEqual([create])
    expect(comingUp([create], [shop, { name: 'new' }])).toEqual([])
    expect(comingUp([{ ...create, status: 'failed' }], [shop])).toEqual([])
  })
})

describe('how long it takes', () => {
  test('is said only when enough of them ran', () => {
    const times = new JobTimes()
    const of = { kind: 'Backup', target: 'shop' }
    times.add(of, 10_000)
    expect(times.usual(of)).toBeUndefined()
    times.add(of, 14_000)
    expect(times.usual(of)).toBe(14_000)
    expect(times.usual({ kind: 'Backup', target: 'blog' })).toBeUndefined()
    times.add({ kind: 'Backup', target: 'blog' }, 90_000)
    expect(times.usual({ kind: 'Backup', target: 'other' })).toBe(14_000)
    for (let i = 0; i < 20; i++) times.add(of, 5000)
    expect(times.all['Backup|shop'].length).toBe(7)
  })
  test('in words', () => {
    expect([400, 42_000, 134_000, 900_000, 7_500_000].map(lasts)).toEqual(['1 s', '42 s', '2 min 14 s', '15 min', '2 h 5 min'])
    expect(timeText(job({ usualMs: 118_000 }), 40_000)).toBe('40 s so far, usually about 2 min')
    expect(timeText(job(), 40_000)).toBe('40 s so far')
    expect(timeText(job({ status: 'done', finishedAt: 134_000 }))).toBe('took 2 min 14 s')
  })
})

test('the browser tab says the most urgent thing', () => {
  const up = { name: 'shop', stopped: false, health: { ok: true } }
  const down = { ...up, name: 'blog', health: { ok: false } }
  const going = { ...down, power: { verb: 'restart' as const, going: true, at: Date.now(), by: null, via: 'panel' as const } }
  const running = [{ status: 'running', kind: 'Upgrade', target: 'shop' }]
  expect(titleOf({ instances: [up], jobs: [] }, '')).toBe('Camberdock')
  expect(titleOf({ instances: [up], jobs: [] }, 'Servers')).toBe('Servers | Camberdock')
  expect(titleOf({ instances: [up], jobs: running }, 'Servers')).toBe('Upgrade: shop | Camberdock')
  expect(titleOf({ instances: [up, going], jobs: running }, '')).toBe('Restarting blog | Camberdock')
  expect(titleOf({ instances: [up, down, going], jobs: running }, '')).toBe('blog is down | Camberdock')
  expect(titleOf(null, 'Servers')).toBe('Camberdock')
  const stopping = { ...going, power: { ...going.power, verb: 'stop' as const } }
  expect(titleOf({ instances: [stopping, stopping], jobs: [] }, '')).toBe('Stopping 2 instances | Camberdock')
  expect(titleOf({ instances: [stopping, going], jobs: [] }, '')).toBe('2 instances changing | Camberdock')
})

describe('on the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.team.S3_ENDPOINT_URL = 'x'
    panel = await startPanel(world, { SERVER_IP: '203.0.113.7' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), await removeTempDirs()))

  test('an instance cannot be stopped under a job that needs it', async () => {
    const { body } = await panel.api('POST', '/instances/svc1/domains', { apiHost: 'a.example.com', siteHost: 'b.example.com' })
    const refused = await panel.api('POST', '/instances/svc1/stop')
    expect(refused).toMatchObject({ status: 409, body: { error: 'Wait for Set domains of alpha to finish' } })
    expect(world.calls.some((call) => call.includes('svc1/stop'))).toBe(false)
    const job = await jobById(panel, body.job)
    expect(job.finishedAt).toBeGreaterThan(job.startedAt)
    expect((await panel.api('POST', '/instances/svc1/stop')).status).toBe(200)
  }, 40_000)
})
