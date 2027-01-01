import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib'
import { parseScopes, ROLE_SCOPES } from '../server/access/scopes'
import { TokenStore } from '../server/access/tokens'
import { createCodeHistory } from '../server/code'
import { createPushes, UNDO_PATH } from '../server/code/push'
import type { CodeModule } from '../shared/code'
import { fakeBackend, module } from './code-backend'
import { fakeTools, fakeWorld, removeTempDirs, startPanel, tempDir } from './panel-harness'

const SCHEMA = JSON.stringify({ tables: [], schemaValidation: true })
const appOf = (source: string) => [module('notes.js', source), module('schema.js', SCHEMA)]
type Reply = { status: number; body: any; text: string }

/** What `npx convex deploy` sends, in its order and packed the same way. */
async function deploy(send: (path: string, body: object, packed?: boolean) => Promise<Reply>, modules: CodeModule[], more: { stopAfter?: string; message?: string; dryRun?: boolean } = {}) {
  const schema = modules.find((entry) => entry.path === 'schema.js')
  const code = { dryRun: more.dryRun ?? false, functions: 'convex/', appDefinition: { definition: null, dependencies: [], schema, changedModules: modules.filter((entry) => entry !== schema), unchangedModuleHashes: [] }, componentDefinitions: [], nodeDependencies: [] }
  const started = await send('/api/deploy2/start_push', code, true)
  if (started.status !== 200 || more.stopAfter === 'start') return started
  const waited = await send('/api/deploy2/wait_for_schema', { schemaChange: started.body.schemaChange, timeoutMs: 10, dryRun: false })
  if (waited.body.type !== 'complete' || more.stopAfter === 'wait') return waited
  return send('/api/deploy2/finish_push', { startPush: started.body, dryRun: more.dryRun ?? false, message: more.message ?? null }, true)
}

const servers: { stop(force?: boolean): unknown }[] = []
afterAll(async () => void (servers.forEach((server) => server.stop(true)), await removeTempDirs()))

describe('deploys from CI', () => {
  async function start(options: { idleMs?: number; enabled?: boolean } = {}) {
    const backend = fakeBackend()
    servers.push(backend.server)
    backend.state.live = { modules: appOf('one'), components: [], at: Date.now() - 3_600_000 }
    const inst = { uuid: 'svc1', name: 'Alpha', url: backend.url, ready: true }
    const code = createCodeHistory({ dataDir: await tempDir(), enabled: options.enabled ?? true, fleet: () => [inst], adminKey: async () => 'key', redact: (value) => value, store: () => { throw new Error('no storage') } })
    const jobs: { kind: string; lines: string[]; done: Promise<string> }[] = []
    const pushes = createPushes({
      find: (uuid) => (uuid === 'svc1' ? inst : undefined), adminKey: async () => 'key', code, redact: (value) => value, idleMs: options.idleMs,
      startJob: (kind, _, work) => {
        const lines: string[] = []
        jobs.push({ kind, lines, done: work((line) => lines.push(line)).then(() => 'done', (error: Error) => error.message) })
      },
    })
    const as = (id: string, instance = 'svc1') => async (path: string, body: object, packed = false): Promise<Reply> => {
      const text = JSON.stringify({ adminKey: 'sbk_x', ...body })
      const req = new Request(`http://panel${path}`, { method: 'POST', headers: packed ? { 'content-encoding': 'br' } : {}, body: packed ? brotliCompressSync(text) : text })
      const res = await pushes.handle(req, new URL(req.url), { id, name: `${id} deploy`, scopes: ['code:deploy'], instance }, () => {})
      const reply = await res.text()
      return { status: res.status, text: reply, body: JSON.parse(reply) }
    }
    const raw = async (body: string) => {
      const req = new Request('http://panel/api/deploy2/start_push', { method: 'POST', body })
      return (await pushes.handle(req, new URL(req.url), { id: 'ci', name: 'ci', scopes: ['code:deploy'], instance: 'svc1' }, () => {})).status
    }
    const running = () => backend.state.live.modules.find((entry) => entry.path === 'notes.js')!.source
    return { ...backend, code, jobs, as, send: as('ci'), raw, running, undo: () => as('ci')(UNDO_PATH, {}) }
  }

  test('a deploy goes through, is kept with who made it, and is one job', async () => {
    const { send, running, jobs, code, state } = await start()
    expect((await deploy(send, appOf('two'), { message: 'Deployed from GitHub Actions • abc1234' })).status).toBe(200)
    expect(running()).toBe('two')
    expect(state.pushes[0].adminKey).toBe('key')
    expect(jobs.map((job) => job.kind)).toEqual(['Deploy from CI'])
    expect(await jobs[0].done).toBe('done')
    const { versions } = await code.view('svc1')
    expect(versions).toHaveLength(2)
    expect(versions[0]).toMatchObject({ by: 'ci deploy', message: 'Deployed from GitHub Actions • abc1234' })
  })

  test('the token that deployed can take it back, once', async () => {
    const { send, undo, running, jobs } = await start()
    await deploy(send, appOf('two'))
    expect((await undo()).body.state).toBe('undone')
    expect(running()).toBe('one')
    expect(jobs.at(-1)!.kind).toBe('Undo deploy')
    expect((await undo()).body.state).toBe('unchanged')
    expect(running()).toBe('one')
  })

  test('a second undo is no error when the newer schema stayed', async () => {
    const { send, undo, running } = await start()
    const wider = JSON.stringify({ tables: [{ tableName: 'notes', indexes: [], documentType: { type: 'any' } }], schemaValidation: true })
    await deploy(send, [module('notes.js', 'two'), module('schema.js', wider)])
    expect((await undo()).body.state).toBe('undone')
    expect((await undo()).body.state).toBe('unchanged')
    expect(running()).toBe('one')
  })

  test('undo leaves the good deploy before a failed one, and one that changed nothing, alone', async () => {
    const { send, undo, running, state, jobs } = await start()
    await deploy(send, appOf('two'))
    state.schemaStatus = { type: 'failed', tableName: 'notes', error: 'no' }
    await deploy(send, appOf('three'))
    expect(await jobs.at(-1)!.done).toContain('The data does not fit the new schema (table notes). Nothing was changed.')
    expect((await undo()).body.state).toBe('unchanged')
    expect(running()).toBe('two')
    state.schemaStatus = { type: 'complete' }
    await deploy(send, appOf('two'))
    expect((await undo()).body.state).toBe('unchanged')
    expect(running()).toBe('two')
  })

  test('undo refuses when other code came in since, or another token deployed', async () => {
    const { send, as, undo, running, state } = await start()
    await deploy(send, appOf('two'))
    expect((await as('other')(UNDO_PATH, {})).status).toBe(409)
    state.live = { modules: appOf('by hand'), components: [], at: Date.now() }
    const refused = await undo()
    expect(refused.status).toBe(409)
    expect(refused.body.message).toContain('got other code since')
    expect(running()).toBe('by hand')
  })

  test('only one deploy at a time, and one that stops halfway lets go', async () => {
    const { send, as, jobs, running } = await start({ idleMs: 60 })
    await deploy(send, appOf('two'), { stopAfter: 'start' })
    expect((await deploy(as('other'), appOf('three'))).status).toBe(409)
    expect((await as('ci')(UNDO_PATH, {})).status).toBe(409)
    expect(await jobs[0].done).toContain('stopped halfway')
    expect(running()).toBe('one')
    expect((await deploy(as('other'), appOf('three'))).status).toBe(200)
  })

  test('a deploy the panel restarted under still finishes and can be undone', async () => {
    const { send, url, running, undo } = await start()
    // start_push went to the panel before the restart, so this one only sees the end.
    const direct = async (path: string, body: object) => fetch(`${url}${path}`, { method: 'POST', headers: { authorization: 'Convex key' }, body: JSON.stringify({ adminKey: 'key', ...body }) }).then((res) => res.json())
    const started = await direct('/api/deploy2/start_push', { appDefinition: { definition: null, schema: null, changedModules: appOf('two') }, componentDefinitions: [] })
    expect((await send('/api/deploy2/finish_push', { startPush: started, dryRun: false }, true)).status).toBe(200)
    expect(running()).toBe('two')
    expect((await undo()).body.state).toBe('undone')
  })

  test('a dry run changes nothing and makes no job', async () => {
    const { send, jobs } = await start()
    await send('/api/deploy2/start_push', { dryRun: true, appDefinition: { definition: null, schema: null, changedModules: [] }, componentDefinitions: [] }, true)
    expect(jobs).toHaveLength(0)
  })

  test('nothing but a deploy gets through, and only to its own instance', async () => {
    const { send, as, jobs, raw } = await start()
    for (const path of ['query', 'mutation', 'action', 'get_config', 'export/request/zip', 'update_environment_variables', 'deploy2/../query', 'perform_import'])
      expect((await send(`/api/${path}`, {})).status).toBe(403)
    expect((await as('ci', 'svc2')('/api/get_config_hashes', {})).status).toBe(404)
    for (const text of ['[]', 'null', '{']) expect(await raw(text)).toBe(400)
    expect(jobs).toHaveLength(0)
  })

  test('the real key never comes back in an error', async () => {
    const echo = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => {
      const raw = new Uint8Array(await req.arrayBuffer())
      return new Response(req.headers.get('content-encoding') === 'br' ? brotliDecompressSync(raw).toString() : Buffer.from(raw).toString(), { status: 400 })
    } })
    servers.push(echo)
    const inst = { uuid: 'svc1', name: 'Alpha', url: `http://127.0.0.1:${echo.port}`, ready: true }
    const code = createCodeHistory({ dataDir: await tempDir(), enabled: false, fleet: () => [inst], adminKey: async () => 'real-key', redact: (value) => value, store: () => { throw new Error('none') } })
    const pushes = createPushes({ find: () => inst, adminKey: async () => 'real-key', code, redact: (value) => value, startJob: (_, __, work) => void work(() => {}).catch(() => {}) })
    const req = new Request('http://panel/api/deploy2/start_push', { method: 'POST', body: '{"adminKey":"sbk_x"}' })
    const res = await pushes.handle(req, new URL(req.url), { id: 'ci', name: 'ci', scopes: ['code:deploy'], instance: 'svc1' }, () => {})
    expect(res.status).toBe(400)
    expect(await res.text()).not.toContain('real-key')
  })
})

test('a deploy token stands alone, names one instance, and follows it when it moves', async () => {
  expect(() => parseScopes('code:deploy,fleet:read')).toThrow('stands alone')
  expect(ROLE_SCOPES.operator).not.toContain('code:deploy')
  const store = new TokenStore(await tempDir())
  const make = (scopes: string, instance?: string) => store.create({ name: `${scopes} ${instance}`.replace(/[^\w ]/g, ' '), scopes, instance, createdBy: 't', ceiling: 'owner' })
  await expect(make('code:deploy')).rejects.toThrow('needs the instance')
  await expect(make('fleet:read', 'svc1')).rejects.toThrow('Only a deploy token')
  const { token } = await make('code:deploy', 'svc1')
  await store.rebind('svc1', 'svc2')
  expect(await store.verify(token)).toMatchObject({ instance: 'svc2' })
  await store.flushUsage()
})

describe('in the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    panel = await startPanel(world, { ...(await fakeTools()).env, API_TOKENS: 'true' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))
  const mint = async (name: string, more: object) => (await panel.api('POST', '/tokens', { name, ...more })).body.token as string
  const asCli = (token: string) => ({ authorization: `Convex ${token}` })

  test('a deploy token reaches the deploy calls and nothing else', async () => {
    const token = await mint('ci', { scopes: ['code:deploy'], instance: 'svc1' })
    world.calls.length = 0
    expect((await panel.api('POST', '/get_config_hashes', {}, asCli(token))).status).toBe(200)
    expect(world.calls).toContain('POST /inst/svc1/api/get_config_hashes')
    expect((await panel.api('POST', '/query', { path: 'notes:list' }, asCli(token))).status).toBe(403)
    for (const path of ['/state', '/instances/svc1/admin-key', '/v1/instances', '/v1/jobs']) expect((await panel.api('GET', path, undefined, { authorization: `Bearer ${token}` })).status).toBe(403)
    for (const path of ['/state', '/instances/svc1/admin-key']) expect((await panel.api('GET', path, undefined, asCli(token))).status).toBe(403)
    expect((await panel.api('POST', '/v1/undo-deploy', {}, { authorization: `Bearer ${token}` })).status).toBe(409)
  })

  test('other tokens cannot deploy, and a wrong one is told so', async () => {
    const reader = await mint('reader', { scopes: ['fleet:read'] })
    expect((await panel.api('POST', '/deploy2/start_push', {}, asCli(reader))).status).toBe(403)
    expect((await panel.api('POST', '/v1/undo-deploy', {}, { authorization: `Bearer ${reader}` })).status).toBe(403)
    const wrong = await panel.api('POST', '/get_config_hashes', {}, asCli(`sbk_000000000000_${'A'.repeat(43)}`))
    expect(wrong).toMatchObject({ status: 401, body: { code: 'BadAdminKey', message: 'A valid deploy token is required' } })
    expect((await panel.api('POST', '/tokens', { name: 'loose', scopes: ['code:deploy'] })).status).toBe(400)
  })
}, 30_000)
