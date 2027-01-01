import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createPower } from '../server/services/power'
import { GOING_MS, isDown, isGoing, type Power, powerText } from '../shared/power'
import { attentionItems } from '../web/src/fleetModel'
import { fakeWorld, removeTempDirs, sleep, startPanel } from './panel-harness'

const at = Date.now()
const power = (over: Partial<Power> = {}): Power => ({ verb: 'restart', going: true, at, by: 'ana@x.org', via: 'panel', ...over })

test('says what, who and how', () => {
  expect(powerText(power())).toBe('Asked by ana@x.org')
  expect(powerText(power({ by: null, via: 'auto' }))).toBe('The panel does this on its own')
  expect(powerText(power({ going: false, verb: 'stop' }))).toBe('Stopped by ana@x.org')
  expect(powerText(power({ going: false, by: null, via: 'auto' }))).toBe('Restarted automatically')
  expect(powerText(power({ going: false, by: null, via: 'outside', verb: 'start' }))).toBe('Started outside the panel')
  expect(powerText(power({ going: false, by: null }))).toBe('Restarted')
})
test('one on its way back is not down, unless it takes too long', () => {
  const inst = { stopped: false, health: { ok: false } }
  expect(isDown(inst)).toBe(true)
  expect(isDown({ ...inst, power: power() })).toBe(false)
  expect(isDown({ ...inst, power: power({ at: Date.now() - GOING_MS - 1 }) })).toBe(true)
  expect(isDown({ ...inst, power: power({ going: false }) })).toBe(true)
  const one = { uuid: 'a', name: 'A', issues: [], rebuild: null, backup: null, ...inst }
  expect(attentionItems({ now: at, instances: [{ ...one, power: power() }] })).toEqual([])
  expect(attentionItems({ now: at, instances: [one] })[0].title).toBe('A is not answering')
})

describe('following a request', () => {
  const make = (over = {}, saved = {}) => {
    const state = { ok: true, stopped: false, by: 'ana@x.org' as string | null, said: [] as string[] }
    const it = createPower({ known: (uuid) => uuid === 'a', actor: () => state.by, answers: async () => state.ok, stopped: async () => state.stopped, record: (_, text) => void state.said.push(text), save() {}, changed() {}, settleMs: 60, pollMs: 5, ...over }, saved)
    return { it, state }
  }
  test('a restart is over once it answers after being away', async () => {
    const { it, state } = make({ settleMs: 60_000 })
    it.asked('a', 'restart')
    expect(it.of('a')).toMatchObject({ verb: 'restart', going: true, by: 'ana@x.org', via: 'panel' })
    await sleep(20)
    expect(it.going('a')).toBe(true)
    state.ok = false
    await sleep(20)
    expect(it.going('a')).toBe(true)
    state.ok = true
    await sleep(30)
    expect(it.of('a')).toMatchObject({ going: false, by: 'ana@x.org' })
    expect(state.said.join()).toContain('s after the restart.')
  })
  test('one too quick to be seen away is over after a moment', async () => {
    const { it, state } = make()
    it.asked('a', 'restart')
    await sleep(120)
    expect(it.going('a')).toBe(false)
    expect(state.said).toEqual([])
  })
  test('a stop is over when Coolify says so, not when it goes quiet', async () => {
    const { it, state } = make()
    it.asked('a', 'stop')
    state.ok = false
    await sleep(100)
    expect(it.going('a')).toBe(true)
    state.stopped = true
    await sleep(30)
    expect(it.going('a')).toBe(false)
  })
  test('a newer request takes over, and the panel says when it was its own idea', async () => {
    const { it } = make({ settleMs: 60_000 })
    it.asked('a', 'restart')
    await it.onItsOwn(async () => it.asked('a', 'restart'))
    expect(it.of('a')).toMatchObject({ by: null, via: 'auto' })
    it.asked('unknown', 'restart')
    expect(it.of('unknown')).toBeNull()
  })
  test('what Coolify did is told once, and a status that runs behind is not believed', () => {
    const { it, state } = make({}, { a: power({ going: true, at: Date.now() - GOING_MS * 2, verb: 'start' }) })
    expect(it.going('a')).toBe(false)
    it.seen('a', 'stop')
    it.seen('a', 'stop')
    expect(state.said).toEqual(['Stopped outside the panel, in Coolify or on the server.'])
    expect(it.of('a')).toMatchObject({ verb: 'stop', via: 'outside', by: null })
    it.asked('a', 'start')
    it.seen('a', 'stop')
    expect(state.said.length).toBe(1)
    expect(it.of('a')!.verb).toBe('start')
  })
})

describe('on the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const powerOf = (state: any, name: string) => state.instances.find((inst: any) => inst.name === name).power
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    for (const service of world.services as any[]) service.status = 'running:healthy'
    panel = await startPanel(world, { AUTOFIX: 'true', FAILS_BEFORE_RESTART: '1', RESTART_SETTLE_SECONDS: '4' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), await removeTempDirs()))

  test('a restart shows until it answers, and is not taken for an outage', async () => {
    world.slowRestart = 4000
    expect((await panel.api('POST', '/instances/svc1/restart')).status).toBe(200)
    const away = await panel.until((state) => !state.instances[0].health.ok)
    expect(powerOf(away, 'alpha')).toMatchObject({ verb: 'restart', going: true })
    expect(away.instances[0].issues.some((issue: any) => issue.text.startsWith('Not answering'))).toBe(false)
    const back = await panel.until((state) => powerOf(state, 'alpha').going === false)
    expect(back.instances[0].health.ok).toBe(true)
    // Automatic repair is on and set to act at once, and still left the restart alone.
    expect(world.calls.filter((call) => call.includes('svc1/restart')).length).toBe(1)
    expect(back.events.some((event: any) => /Answering again, \d+ s after the restart/.test(event.text))).toBe(true)
  }, 30_000)
  test('a stop shows until Coolify has stopped it', async () => {
    await panel.api('POST', '/instances/svc2/stop')
    const state = await panel.until((current) => current.instances[1].stopped && powerOf(current, 'beta').going === false)
    expect(powerOf(state, 'beta')).toMatchObject({ verb: 'stop', via: 'panel' })
  }, 20_000)
  test('repair asks Coolify twice, so a late report does not undo a stop', async () => {
    const restarts = () => world.calls.filter((call) => call.includes('svc3/restart')).length
    world.addService('svc3', 'gamma')
    ;(world.services[2] as any).status = 'running:healthy'
    await panel.until((state) => state.instances.find((inst: any) => inst.name === 'gamma')?.health.ok)
    world.statusReads.push('running:healthy', 'exited')
    world.down.add('svc3')
    await panel.until((state) => state.instances.find((inst: any) => inst.name === 'gamma').health.fails > 2)
    expect(world.statusReads).toEqual([])
    expect(restarts()).toBe(0)
  }, 20_000)
  test('starting it again says so, also through Restart', async () => {
    world.slowRestart = 0
    ;(world.services[1] as any).status = 'exited'
    await panel.api('POST', '/instances/svc2/restart')
    expect(powerOf((await panel.api('GET', '/state')).body, 'beta')).toMatchObject({ verb: 'start' })
  })
})
