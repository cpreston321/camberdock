import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { NEW, OLD, removeTempDirs, sleep, startRollout } from './automation-harness'

afterAll(removeTempDirs)

describe('an automatic rollback that meets a maintenance window', () => {
  let setup: Awaited<ReturnType<typeof startRollout>>
  beforeAll(async () => {
    // Reading beta's image takes 3 s once it runs the new one, so the window lands while the rollback job checks it.
    setup = await startRollout({ svc2: NEW }, {}, { slowRead: (uuid, image) => (uuid === 'svc2' && image === NEW ? 3000 : 0) })
  }, 60_000)
  afterAll(async () => void (await setup.panel.stop(), setup.world.server.stop(true)))

  test('waits for the window to end, then rolls back', async () => {
    const { panel, running } = setup
    await panel.until(() => panel.api('GET', '/automation'), ({ body }) => body.rollout?.state === 'halted', 90)
    const window = await panel.api('POST', '/maintenance', { uuid: 'svc2', kind: 'once', start: 'now', hours: 1 })
    expect(window.status).toBe(201)
    const deferred = await panel.until(() => panel.api('GET', '/queue'), ({ body }) => body.some((item: any) => item.action === 'rollback' && item.status === 'skipped'), 30)
    expect(deferred.body.find((item: any) => item.action === 'rollback').note).toContain('maintenance window')
    await sleep(3000)
    expect(running.svc2).toBe(NEW)
    expect((await panel.api('GET', '/automation')).body.rollout.rollback).toMatchObject({ whole: false, pending: 1 })
    expect((await panel.api('POST', '/rollout/resume')).status).toBe(409)

    expect((await panel.api('DELETE', `/maintenance/${window.body.window.id}`)).status).toBe(200)
    await panel.until(async () => running.svc2, (image) => image === OLD, 60)
    await panel.until(() => panel.api('GET', '/automation'), ({ body }) => body.rollout.rollback?.pending === 0 && body.rollout.rollback.done === 1, 30)
  }, 120_000)
})
