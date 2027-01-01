import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { IMAGES, NEW, NEWER, OLD, cliTools, removeTempDirs, rolloutWorld, sleep, startPanel, startRollout } from './automation-harness'

afterAll(removeTempDirs)

describe('a rollout that stays healthy', () => {
  let setup: Awaited<ReturnType<typeof startRollout>>
  beforeAll(async () => {
    setup = await startRollout({}, {})
  }, 60_000)
  afterAll(async () => void (await setup.panel.stop(), setup.world.server.stop(true)))

  test('goes canary first, then batch by batch, all on the exact image the canary ran', async () => {
    const { panel, running, registry } = setup
    await panel.until(async () => running, (now) => now.svc1 === NEW, 60)
    // `latest` moves on while the canary soaks. The rest must still get what was tested.
    registry.latest = NEWER
    expect([running.svc2, running.svc3].every((image) => image !== NEW)).toBe(true)
    const done = await panel.until(() => panel.api('GET', '/automation'), ({ body }) => body.rollout?.state === 'done', 90)
    expect(done.body.rollout).toMatchObject({ commit: IMAGES[NEW].commit, tested: { imageId: NEW, ref: `fleet-${'b'.repeat(12)}` }, upgraded: ['svc1', 'svc2', 'svc3'] })
    expect(running).toEqual({ svc1: NEW, svc2: NEW, svc3: NEW })
    const logs = (await panel.api('GET', '/state')).body.jobs.flatMap((job: any) => job.log).join('\n')
    expect(logs).toMatch(/Exact image: commit \w+ \(built \d{4}-\d\d-\d\d\)/)
  }, 120_000)

  test('rolling back a finished rollout reports progress honestly and leaves alone what moved on or is down', async () => {
    const { panel, running, world } = setup
    // Upgraded by hand after the rollout: the rollback must not undo it.
    running.svc3 = NEWER
    // Not answering: no safety backup can be taken, so it is not rolled back blind.
    world.down.add('svc2')
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => !body.instances.find((inst: any) => inst.uuid === 'svc2').health.ok, 30)
    const queued = await panel.api('POST', '/rollout/rollback')
    expect(queued.status).toBe(202)
    const started = (await panel.api('GET', '/automation')).body.rollout
    expect(started.note).toStartWith('Rolling back')
    expect(started.rollback).toMatchObject({ whole: true })
    expect((await panel.api('POST', '/rollout/resume')).status).toBe(409)
    expect((await panel.api('POST', '/rollout/rollback')).status).toBe(409)

    await panel.until(async () => running.svc1, (image) => image === OLD, 60)
    const queue = await panel.until(() => panel.api('GET', '/queue'), ({ body }) => {
      const beta = body.find((item: any) => item.action === 'rollback' && item.target === 'beta')
      return Boolean(beta?.note) && body.find((item: any) => item.action === 'rollback' && item.target === 'gamma')?.status === 'skipped'
    }, 30)
    const byTarget = Object.fromEntries(queue.body.filter((item: any) => item.action === 'rollback').map((item: any) => [item.target, item]))
    expect(byTarget.alpha).toMatchObject({ status: 'done', params: { expect: NEW, imageId: OLD } })
    expect(byTarget.gamma.note).toContain('not the image the rollout tested, so it was left alone')
    expect(byTarget.beta).toMatchObject({ status: 'queued' })
    expect(byTarget.beta.note).toContain('no safety backup')
    expect(running).toEqual({ svc1: OLD, svc2: NEW, svc3: NEWER })
    const after = (await panel.api('GET', '/automation')).body.rollout
    expect(after.note).toStartWith('Rolling back')
    expect(after.rollback).toMatchObject({ pending: 1, done: 1, failed: 1 })
  }, 120_000)
})

describe('a newer image during a rollout', () => {
  let setup: Awaited<ReturnType<typeof startRollout>>
  beforeAll(async () => {
    setup = await startRollout({}, {}, { soakHours: 1 })
  }, 60_000)
  afterAll(async () => void (await setup.panel.stop(), setup.world.server.stop(true)))

  test('waits for the soak instead of replacing it', async () => {
    const { panel, running, registry } = setup
    await panel.until(() => panel.api('GET', '/automation'), ({ body }) => body.rollout?.state === 'soaking' && body.rollout.upgraded?.length === 1, 60)
    registry.latest = NEWER
    expect((await panel.api('POST', '/updates')).body.latest.commit).toBe(IMAGES[NEWER].commit)
    await sleep(5000)
    expect((await panel.api('GET', '/automation')).body.rollout).toMatchObject({ state: 'soaking', commit: IMAGES[NEW].commit, tested: { imageId: NEW } })
    expect(running).toEqual({ svc1: NEW })
  }, 120_000)
})

describe('a configured canary that is gone', () => {
  const setup = rolloutWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    setup.registry.latest = OLD
    panel = await startPanel(setup.world, { ...(await cliTools()), AUTOFIX: 'false', BACKUP_HOUR: 'off', UPGRADE_WAIT_SECONDS: '6', DOCKER_HOST: `${setup.world.base}/docker` })
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances?.length === 3 && body.instances.every((inst: any) => inst.health.ok), 30)
  }, 60_000)
  afterAll(async () => void (await panel.stop(), setup.world.server.stop(true)))

  test('stops automatic upgrades instead of testing on another instance', async () => {
    expect((await panel.api('POST', '/automation/settings', { pacing: { batchSize: 1, batchPauseMinutes: 0, quietOnly: false }, guard: { minSamples: 3, watchMinutes: 5 } })).status).toBe(200)
    const policy = (await panel.api('GET', '/policy')).body.policy
    expect((await panel.api('POST', '/policy', { ...policy, autoUpgrade: true, canary: 'svc1', soakHours: 0, quietHour: new Date().getUTCHours(), sizing: 'off', fixes: false })).status).toBe(200)
    setup.world.remove('svc1')
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances.length === 2, 30)
    setup.registry.latest = NEW
    await panel.api('POST', '/updates')
    await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances.every((inst: any) => inst.updateAvailable), 30)
    await sleep(5000)
    expect((await panel.api('GET', '/automation')).body.rollout).toBeNull()
    expect(setup.running.svc2 ?? OLD).toBe(OLD)
    expect(setup.running.svc3 ?? OLD).toBe(OLD)
    const upgrade = (await panel.api('GET', '/schedule')).body.occurrences.find((entry: any) => entry.task === 'upgrade')
    expect(upgrade.note).toContain('canary svc1 is not in the fleet')
  }, 120_000)
})

describe('a rollout that slows an instance down', () => {
  let setup: Awaited<ReturnType<typeof startRollout>>
  beforeAll(async () => {
    setup = await startRollout({ svc2: NEW }, {})
  }, 60_000)
  afterAll(async () => void (await setup.panel.stop(), setup.world.server.stop(true)))

  test('stops at the slow instance, rolls it back and leaves the rest alone', async () => {
    const { panel, running } = setup
    const halted = await panel.until(() => panel.api('GET', '/automation'), ({ body }) => body.rollout?.state === 'halted', 90)
    expect(halted.body.rollout.note).toContain('beta: p95 latency')
    await panel.until(async () => running.svc2, (image) => image === OLD, 60)
    expect(running.svc1).toBe(NEW)
    expect(running.svc3 ?? OLD).toBe(OLD)
    const queue = (await panel.api('GET', '/queue')).body
    expect(queue.find((item: any) => item.action === 'rollback')).toMatchObject({ target: 'beta', status: 'done', params: { uuid: 'svc2', imageId: OLD } })
    const state = (await panel.api('GET', '/state')).body
    expect(state.instances.find((inst: any) => inst.uuid === 'svc2').held).toBe(true)
  }, 120_000)
})
