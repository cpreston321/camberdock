import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { type SetupFacts, setupSteps } from '../server/setup/steps'
import { fakeTools, fakeWorld, removeTempDirs, startPanel } from './panel-harness'

const complete: SetupFacts = { coolifyError: null, instances: 3, running: 3, unprotected: [], checkSeconds: 30, signIn: true, offsite: true, alerts: true, watched: true, restoreTests: true }
const todo = (facts: Partial<SetupFacts>, skipped: string[] = []) => setupSteps({ ...complete, ...facts }, new Set(skipped)).filter((step) => step.state === 'todo').map((step) => step.id)

describe('setup steps', () => {
  test('a finished panel has nothing left', () => expect(todo({})).toEqual([]))
  test('each gap is its own step, and says what is true here', () => {
    expect(todo({ alerts: false, watched: false, restoreTests: false })).toEqual(['alerts', 'watch', 'restore'])
    expect(setupSteps({ ...complete, alerts: false, running: 5 }, new Set()).find((step) => step.id === 'alerts')!.why).toStartWith('5 instances are checked every 30 seconds')
    expect(setupSteps({ ...complete, unprotected: ['a', 'b', 'c', 'd'] }, new Set()).find((step) => step.id === 'backups')!.why).toBe('No good backup yet: a, b, c and 1 more.')
    expect(todo({ instances: 0 })).toEqual(['fleet'])
    expect(todo({ coolifyError: 'timeout' })).toEqual(['fleet'])
  })
  test('a skipped step stays skipped until done', () => {
    expect(todo({ watched: false }, ['watch'])).toEqual([])
    expect(setupSteps(complete, new Set(['watch'])).find((step) => step.id === 'watch')!.state).toBe('done')
  })
})

describe('in the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let env: Record<string, string>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    env = (await fakeTools()).env
    panel = await startPanel(world, env)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), await removeTempDirs()))
  const step = async (id: string) => (await panel.api('GET', '/state')).body.setup.find((entry: any) => entry.id === id).state

  test('a skip is kept on the server, so it holds in every browser and after a restart', async () => {
    expect(await step('watch')).toBe('todo')
    expect((await panel.api('POST', '/setup-steps/watch', { skip: true })).status).toBe(200)
    expect(await step('watch')).toBe('skipped')
    const { data } = panel
    await panel.stop()
    panel = await startPanel(world, env, data)
    expect(await step('watch')).toBe('skipped')
    await panel.api('POST', '/setup-steps/watch', { skip: false })
    expect(await step('watch')).toBe('todo')
    expect((await panel.api('POST', '/setup-steps/nonsense', { skip: true })).status).toBe(404)
  })
}, 30_000)
