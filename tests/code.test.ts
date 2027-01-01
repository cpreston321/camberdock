import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { requiredRole } from '../server/access/roles'
import { createCodeHistory } from '../server/code'
import { dependenciesOf, hashOf, installedPackages, matchComponents, packagesOfPush, unzip } from '../server/code/packages'
import { accepts, type CodeModule, type CodeVersion, retained, schemaPlan } from '../shared/code'
import { fakeBackend, module } from './code-backend'
import { fakeTools, fakeWorld, removeTempDirs, startPanel, tempDir } from './panel-harness'
import { makeZip } from './zip'

const HOUR = 3_600_000
const text = { type: 'string' }
const field = (fieldType: object, optional = false) => ({ fieldType, optional })
const object = (value: Record<string, object>) => ({ type: 'object', value })
const union = (...value: object[]) => ({ type: 'union', value })
const literal = (value: string) => ({ type: 'literal', value })

describe('whether the present schema fits older code', () => {
  test('more is fine, less is not', () => {
    const base = object({ text: field(text) })
    expect(accepts(object({ text: field(text), tag: field(text, true) }) as any, base as any)).toBe(true)
    expect(accepts(object({ text: field(text), tag: field(text) }) as any, base as any)).toBe(false)
    expect(accepts(base as any, object({ text: field(text), tag: field(text, true) }) as any)).toBe(false)
    expect(accepts(base as any, object({ text: field(text, true) }) as any)).toBe(false)
    expect(accepts(object({ text: field({ type: 'number' }) }) as any, base as any)).toBe(false)
  })
  test('unions, literals and lists', () => {
    expect(accepts(union(literal('a'), literal('b')) as any, literal('a') as any)).toBe(true)
    expect(accepts(literal('a') as any, union(literal('a'), literal('b')) as any)).toBe(false)
    expect(accepts(text as any, literal('a') as any)).toBe(true)
    expect(accepts({ type: 'array', value: text } as any, { type: 'array', value: literal('x') } as any)).toBe(true)
    expect(accepts({ type: 'id', tableName: 'a' }, { type: 'id', tableName: 'b' })).toBe(false)
    expect(accepts({ type: 'any' }, text)).toBe(true)
    expect(accepts(text, { type: 'any' })).toBe(false)
  })
  const schema = (documentType: object, indexes: string[], schemaValidation = true) => JSON.stringify({ tables: [{ tableName: 'notes', indexes: indexes.map((name) => ({ indexDescriptor: name, fields: [name] })), documentType }], schemaValidation })
  test('it stays only when no document and no index would be missed', () => {
    const old = schema(object({ text: field(text) }), ['by_text'])
    const wider = object({ text: field(text), tag: field(text, true) })
    expect(schemaPlan(old, old)).toBe('same')
    expect(schemaPlan(schema(wider, ['by_tag', 'by_text']), old)).toBe('kept')
    expect(schemaPlan(schema(wider, ['by_tag']), old)).toBe('restored')
    expect(schemaPlan(schema(object({ tag: field(text) }), ['by_text']), old)).toBe('restored')
    expect(schemaPlan(schema(object({}), ['by_text'], false), old)).toBe('kept')
    expect(schemaPlan(null, old)).toBe('restored')
  })
})

test('code that ran for minutes is dropped before older code that lasted', () => {
  const version = (id: string, hours: number): CodeVersion => ({ id, at: hours * HOUR, pushedAt: hours * HOUR, functions: 1, problem: null, from: null })
  const quick = Array.from({ length: 12 }, (_, index) => version(`q${index}`, 100 + index / 60))
  const kept = retained([version('week', 1), version('month', 0), ...quick]).map((entry) => entry.id)
  expect(kept).toHaveLength(8)
  expect(kept.slice(0, 2)).toEqual(['q11', 'q10'])
  expect(kept).toContain('week')
  expect(kept).toContain('month')
})

const dep = (path: string) => `import a from"./_componentDeps/${Buffer.from(path).toString('base64url')}";`
const LIMITER = '../node_modules/@convex-dev/rate-limiter/dist/component'
const WORKER = '../node_modules/@convex-dev/rate-limiter/node_modules/@convex-dev/worker/dist/component'
const OUTER = '../node_modules/@convex-dev/worker/dist/component'
const app = (source: string) => [module('convex.config.js', `${dep(LIMITER)}${dep('tally')}${dep(OUTER)}`, 'convex.config.ts'), module('notes.js', source, '../convex/notes.ts'), module('schema.js', 'schema', '../convex/schema.ts')]
const limiter = [module('convex.config.js', dep(WORKER), 'convex.config.ts'), module('lib.js', 'limit', '../node_modules/@convex-dev/rate-limiter/src/component/lib.ts')]
const inner = [module('convex.config.js', 'w', 'convex.config.ts'), module('lib.js', 'inner', '../node_modules/@convex-dev/rate-limiter/node_modules/@convex-dev/worker/src/component/lib.ts')]
const outer = [module('convex.config.js', 'w', 'convex.config.ts'), module('lib.js', 'outer', '../node_modules/@convex-dev/worker/src/component/lib.ts')]
const tally = (source: string) => [module('convex.config.js', 't', 'convex.config.ts'), module('marks.js', source, '../convex/tally/marks.ts'), module('schema.js', 'schema', '../convex/tally/schema.ts')]

const stored = (modules: CodeModule[], packagesKey: string | null = null) =>
  makeZip({ ...Object.fromEntries(modules.flatMap((entry) => [[`modules/${entry.path}`, entry.source], ...(entry.sourceMap ? [[`modules/${entry.path}.map`, entry.sourceMap]] : [])])), 'metadata.json': JSON.stringify({ modulePaths: [], moduleEnvironments: modules.map((entry) => [entry.path, entry.environment]), externalDepsStorageKey: packagesKey }) })
function bucket() {
  const files = new Map<string, { bytes: Uint8Array; modified: number }>()
  return {
    put: (key: string, bytes: Uint8Array, modified: number) => files.set(`one-1/${key}`, { bytes, modified }),
    store: { list: async function* () { for (const [key, { bytes, modified }] of files) yield { key, size: bytes.length, modified } }, read: async (key: string) => files.get(key)!.bytes },
  }
}

describe('finding the code of components', () => {
  test('reads a zip, and refuses what is not one', () => {
    expect([...unzip(makeZip({ 'a.js': 'one', 'b.js': 'two'.repeat(500) }))]).toEqual([['a.js', 'one'], ['b.js', 'two'.repeat(500)]])
    expect(() => unzip(new Uint8Array(40))).toThrow('not a zip')
  })
  test('tells packages of the same name apart, follows nested ones, and takes those of the right push', async () => {
    const { put, store } = bucket()
    const at = 1_000_000_000
    for (const [when, mark] of [[at - 5000, 'v1'], [at, 'v2']] as const)
      [app(mark), limiter, inner, outer, tally(mark)].forEach((modules, index) => put(`${mark}-${index}`, stored(modules), when + index))
    put('junk', new Uint8Array(100), at + 3)
    const packages = await packagesOfPush(app('v2'), at + 9000, store)
    const { components, missing } = matchComponents(app('v2'), 'convex/', packages)
    expect(missing).toEqual([])
    expect(Object.fromEntries(components.map((component) => [component.path, component.modules.at(-1)!.source === 'schema' ? component.modules[1].source : component.modules[1].source]))).toEqual({ [LIMITER]: 'limit', tally: 'v2', [OUTER]: 'outer', [WORKER]: 'inner' })
    expect(await packagesOfPush(app('never pushed'), at + 9000, store)).toEqual([])
  })
  test('says which one is missing', async () => {
    const { put, store } = bucket()
    ;[app('v1'), limiter, outer].forEach((modules, index) => put(`${index}`, stored(modules), 1_000_000 + index))
    expect(matchComponents(app('v1'), 'convex/', await packagesOfPush(app('v1'), 1_000_500, store)).missing.sort()).toEqual([WORKER, 'tally'].sort())
  })
  test('takes the Node packages at the versions that were installed', async () => {
    const { put, store } = bucket()
    const node = [module('send.js', 'node', '../convex/send.ts', 'node')]
    put('app', stored(node, 'deps'), 1_000_000)
    put('deps', makeZip({ 'node_modules/.package-lock.json': JSON.stringify({ packages: { 'node_modules/left-pad': { version: '1.3.0' }, 'node_modules/@a/b': { version: '2.0.0' }, 'node_modules/@a/b/node_modules/c': { version: '1.0.0' } } }) }), 999_000)
    expect(await installedPackages(node, await packagesOfPush(node, 1_000_500, store), store)).toEqual([{ name: 'left-pad', version: '1.3.0' }, { name: '@a/b', version: '2.0.0' }])
  })
})

const notes = (documentType: object, indexes: string[]) => JSON.stringify({ tables: [{ tableName: 'notes', indexes: indexes.map((name) => ({ indexDescriptor: name, fields: [name] })), documentType }], schemaValidation: true })
const NARROW = notes(object({ text: field(text) }), ['by_text'])
const WIDE = notes(object({ text: field(text), tag: field(text, true) }), ['by_text', 'by_tag'])
const OTHER = notes(object({ tag: field(text) }), ['by_tag'])

describe('keeping and putting back', () => {
  const backends: ReturnType<typeof fakeBackend>[] = []
  afterAll(async () => void (backends.forEach(({ server }) => server.stop(true)), await removeTempDirs()))
  async function start(store?: ReturnType<typeof bucket>['store']) {
    const backend = fakeBackend()
    backends.push(backend)
    const dataDir = await tempDir()
    const inst = { uuid: 'svc1', name: 'Alpha', url: backend.url, ready: true }
    const code = createCodeHistory({ dataDir, enabled: true, fleet: () => [inst], adminKey: async () => 'key', redact: (value) => value.replace('hunter2', '[redacted]'), store: () => { if (!store) throw new Error('no storage'); return store } })
    const push = async (modules: CodeModule[], at: number, components: { path: string; modules: CodeModule[] }[] = []) => {
      backend.state.live = { modules, components, at }
      await code.collect()
      return (await code.view('svc1')).versions
    }
    const undo = async (to: number, from = 0) => {
      const { versions } = await code.view('svc1')
      const lines: string[] = []
      await code.restore(inst, versions[to].id, versions[from].id, (line) => lines.push(line))
      return lines
    }
    return { ...backend, code, dataDir, inst, push, undo }
  }
  const plain = (source: string, schema = NARROW, more: CodeModule[] = []) => [module('notes.js', source), module('schema.js', schema), ...more]
  const now = Date.now()

  test('keeps each version once and reads code only when there is a new push', async () => {
    const { push, code, state, dataDir } = await start()
    await push(plain('one'), now - 3 * HOUR)
    await code.collect()
    expect(state.reads).toBe(1)
    await push(plain('two'), now - 2 * HOUR)
    const versions = await push(plain('one'), now - HOUR)
    expect(versions.map(({ pushedAt }) => pushedAt)).toEqual([now - HOUR, now - 2 * HOUR])
    expect(versions[0].at).toBe(now - 3 * HOUR)
    expect(JSON.stringify(versions)).not.toContain('root')
    const folder = join(dataDir, 'code-history', 'svc1')
    expect((await readdir(folder)).filter((name) => name.endsWith('.gz'))).toHaveLength(2)
    expect((await stat(folder)).mode & 0o077).toBe(0)
  })

  test('moving the history twice keeps it', async () => {
    const { push, code, dataDir } = await start()
    await push(plain('one'), now - HOUR)
    await code.adopt('svc1', 'svc2')
    await code.adopt('svc1', 'svc2')
    expect((await readdir(join(dataDir, 'code-history', 'svc2'))).filter((name) => name.endsWith('.gz'))).toHaveLength(1)
  })

  test('says what going back would do, then does exactly that', async () => {
    const { push, code, state, inst, undo } = await start()
    await push(plain('one process.env.OLD_KEY process.env.API_KEY'), now - 2 * HOUR)
    const [current, older] = await push(plain('two', WIDE, [module('extra.js', 'new')]), now - HOUR)
    expect(await code.preview(inst, older.id)).toEqual({ from: current.id, to: older.id, files: ['extra.js', 'notes.js'], shared: false, gone: ['extra:run'], back: [], components: [], schema: 'kept', indexesAdded: [], indexesDeleted: [], settings: ['OLD_KEY'] })
    expect((await undo(1))[0]).toContain('The present schema also fits')
    expect(state.live.modules.map((entry) => entry.source).sort()).toEqual(['one process.env.OLD_KEY process.env.API_KEY', WIDE].sort())
    const { versions } = await code.view('svc1')
    expect(versions).toHaveLength(3)
    expect(versions[0].from).toBe(older.pushedAt)
  })

  test('brings the old schema back when the present one does not fit', async () => {
    const { push, code, state, inst, undo } = await start()
    await push(plain('one'), now - 2 * HOUR)
    const [, older] = await push(plain('two', OTHER), now - HOUR)
    expect(await code.preview(inst, older.id)).toMatchObject({ schema: 'restored', indexesAdded: ['notes.by_text'], indexesDeleted: ['notes.by_tag'] })
    await undo(1)
    expect(state.live.modules.find((entry) => entry.path === 'schema.js')!.source).toBe(NARROW)
  })

  test('changes nothing when the data does not fit, another deploy came in between, or the code reads differently', async () => {
    const { push, code, state, undo } = await start()
    await push(plain('one'), now - 3 * HOUR)
    await push(plain('two', OTHER), now - 2 * HOUR)
    state.schemaStatus = { type: 'failed', tableName: 'notes', error: 'Document with ID "abc" in table "notes" does not match the schema: hunter2 is extra.\nObject: {secret: "jane@example.com"}' }
    const refused = await undo(1).then(() => '', (error: Error) => error.message)
    expect(refused).toContain('The data no longer fits the schema of that version (table notes). Nothing was changed.')
    expect(refused).not.toContain('jane@example.com')
    expect(refused).not.toContain('hunter2')
    state.schemaStatus = { type: 'raceDetected' }
    await expect(undo(1)).rejects.toThrow('Another deploy took over')
    state.schemaStatus = { type: 'complete' }
    state.dropFunction = true
    await expect(undo(1)).rejects.toThrow('Nothing was changed')
    await expect(undo(0)).rejects.toThrow('already runs that code')
    const seen = (await code.view('svc1')).versions
    state.live = { modules: plain('three'), components: [], at: now - HOUR }
    await expect(code.restore({ uuid: 'svc1', name: 'Alpha', url: `http://127.0.0.1:${backends.at(-1)!.server.port}`, ready: true }, seen[1].id, seen[0].id, () => {})).rejects.toThrow('got new code in the meantime')
    await code.collect()
    expect(state.finished).toBe(0)
  })

  test('puts components back too, and leaves out one the app no longer uses', async () => {
    const { put, store } = bucket()
    const whole = (mark: string, at: number) => {
      const modules = app(mark).map((entry) => (entry.path === 'schema.js' ? { ...entry, source: NARROW } : entry))
      const components = [{ path: LIMITER, modules: limiter }, { path: OUTER, modules: outer }, { path: WORKER, modules: inner }, { path: 'tally', modules: tally(mark).map((entry) => (entry.path === 'schema.js' ? { ...entry, source: NARROW } : entry)) }]
      ;[modules, ...components.map((component) => component.modules)].forEach((entry, index) => put(`${mark}-${index}`, stored(entry), at - 1000))
      return [modules, at, components] as const
    }
    const { push, code, state, inst, undo } = await start(store)
    state.unmounted = true
    expect((await push(...whole('one', now - 2 * HOUR)))[0].problem).toBeNull()
    const [, older] = await push(...whole('two', now - HOUR))
    expect((await code.preview(inst, older.id)).components).toEqual(['tally'])
    await undo(1)
    expect(state.pushes[0].componentDefinitions.map((part: any) => [part.definitionPath, part.dependencies])).toEqual([[LIMITER, [WORKER]], ['tally', []], [OUTER, []], [WORKER, []]])
    expect(dependenciesOf(state.live.modules)).toEqual([LIMITER, 'tally', OUTER])
    expect(state.live.components.find((component) => component.path === 'tally')!.modules.map((entry) => entry.source)).toContain('one')
  })

  test('without readable storage an app with components is listed, but not offered', async () => {
    const { push, code, inst } = await start()
    await push(app('one'), now - 2 * HOUR, [{ path: LIMITER, modules: limiter }])
    const [, older] = await push(app('two'), now - HOUR, [{ path: LIMITER, modules: limiter }])
    expect(older.problem).toContain('uses Convex components')
    await expect(code.preview(inst, older.id)).rejects.toThrow('uses Convex components')
  })

  const node = (source: string) => [module('schema.js', NARROW), module('send.js', source, undefined, 'node')]
  const external = (mark: string) => node(`import sharp from "sharp"; export const mark = "${mark}"`)

  test.each([['no storage', undefined], ['nothing for the push in storage', bucket().store]])('with %s a Node action that needs packages is not offered', async (_, store) => {
    const { push, code, inst, state } = await start(store)
    await push(external('one'), now - 2 * HOUR)
    const [current, older] = await push(external('two'), now - HOUR)
    expect(older.problem).toContain('installed Node packages')
    await expect(code.restore(inst, older.id, current.id, () => {})).rejects.toThrow('installed Node packages')
    expect(state.pushes).toHaveLength(0)
  })

  test('a version list that cannot be read is not taken for an empty one', async () => {
    const { push, code, dataDir } = await start()
    await push(app('one'), now - 2 * HOUR)
    const file = join(dataDir, 'code-history', 'svc1', 'versions.json')
    await rm(file)
    await mkdir(file)
    const again = createCodeHistory({ dataDir, enabled: true, fleet: () => [], adminKey: async () => 'key', redact: (value) => value, store: () => { throw new Error('no storage') } })
    await expect(again.view('svc1')).rejects.toThrow('EISDIR')
    expect((await code.view('svc1')).versions).toHaveLength(1)
  })

  test('a Node action with everything bundled is offered without storage', async () => {
    const { push } = await start()
    await push(node('import { join } from "node:path"; import fs from "fs/promises"; export const a = "one"'), now - 2 * HOUR)
    expect((await push(node('import "../_deps/node/chunk.js"; export const a = "two"'), now - HOUR)).map(({ problem }) => problem)).toEqual([null, null])
  })
})

test('operators see the versions, only owners put one back', () => {
  expect(requiredRole('GET', '/api/instances/svc1/code')).toBe('operator')
  expect(requiredRole('GET', '/api/instances/svc1/code/0123456789abcdef')).toBe('owner')
  expect(requiredRole('POST', '/api/instances/svc1/code/0123456789abcdef')).toBe('owner')
})

describe('in the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    panel = await startPanel(world, (await fakeTools()).env)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), await removeTempDirs()))
  test('lists versions, and starts nothing for one it does not have or without a look first', async () => {
    expect((await panel.api('GET', '/instances/svc1/code')).body).toEqual({ enabled: true, versions: [], problem: 'The backend answered in a form this panel does not know', worse: [] })
    expect((await panel.api('POST', '/instances/svc1/code/0123456789abcdef', {})).status).toBe(400)
    expect((await panel.api('POST', '/instances/svc1/code/..%2f..%2fetc', { from: '0123456789abcdef' })).status).toBe(404)
    expect((await panel.api('GET', '/instances/svc1/code', undefined, {})).status).toBe(401)
  })
}, 30_000)
