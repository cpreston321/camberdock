import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createRehearsals, type RehearsalDeps } from '../server/rehearsal'
import { fakeTools, fakeWorld, jobById, removeTempDirs, startPanel } from './panel-harness'
import { fetchProgram } from '../server/rehearsal/binary'
import { type Code, compareCode, envNames, scrubSchemaError, type Spec, standIn } from '../server/rehearsal/compare'

const root = join(import.meta.dir, '..')
// Socket paths are limited to about 100 characters, which the usual temporary folder uses up on macOS.
const made: string[] = []
const shortDir = async () => made[made.push(await mkdtemp('/tmp/sb-')) - 1]
afterAll(() => Promise.all(made.map((dir) => rm(dir, { recursive: true, force: true }))))
afterAll(removeTempDirs)

const fn = (name: string, args: Record<string, boolean> = {}, kind = 'public'): Spec => ({ identifier: name.replace(':', '.js:'), functionType: 'Query', visibility: { kind }, args: { type: 'object', value: Object.fromEntries(Object.entries(args).map(([arg, optional]) => [arg, { optional }])) } })
const code = (over: Partial<Code> = {}): Code => ({ functions: [], indexes: [], env: [], ...over })
const texts = (live: Code, next: Code, set: string[] = []) => compareCode(live, next, new Set(set)).map((finding) => `${finding.level}: ${finding.text}`)

describe('comparing code', () => {
  test('the same code changes nothing', () => {
    const same = code({ functions: [fn('a:list', { page: false })], indexes: ['posts.by_a'], env: ['KEY'] })
    expect(texts(same, same)).toEqual([])
  })
  test('a public function that goes, or turns internal, breaks apps. An internal one does not', () => {
    const live = code({ functions: [fn('a:gone'), fn('a:hidden'), fn('a:inside', {}, 'internal')] })
    expect(texts(live, code({ functions: [fn('a:hidden', {}, 'internal')] }))).toEqual(['warn: 2 public functions would be gone, and apps that call them would fail: `a:gone`, `a:hidden`.'])
  })
  test('arguments that turn required or are refused', () => {
    const live = code({ functions: [fn('a:save', { title: false, note: true, old: true })] })
    const found = texts(live, code({ functions: [fn('a:save', { title: false, note: false, extra: false, spare: true })] }))
    expect(found[0]).toContain('`a:save (note)`, `a:save (extra)`')
    expect(found[1]).toContain('`a:save (old)`')
    expect(found).toHaveLength(2)
  })
  test('settings, indexes and new things', () => {
    const live = code({ indexes: ['posts.by_a', 'posts.by_b'], env: ['OLD_UNSET'] })
    const next = code({ functions: [fn('b:new')], indexes: ['posts.by_a', 'likes.by_post'], env: ['OLD_UNSET', 'HAVE', 'NEED'] })
    expect(texts(live, next, ['HAVE'])).toEqual([
      'warn: The new code reads settings this instance does not have: `NEED`.',
      'warn: 1 index would be deleted: `posts.by_b`.',
      'info: 1 index would be added, with new tables `likes`.',
      'info: 1 function would be new: `b:new`.',
    ])
  })
  test('finds the settings code reads', () => expect(envNames(['a(process.env.API_KEY, process.env["OTHER"], process.env.CONVEX_SITE_URL)'])).toEqual(['API_KEY', 'OTHER']))
  test('a stand-in keeps the kind of value and nothing of a secret', () => {
    for (const value of ['1', 'true', '3210']) expect(standIn(value)).toBe(value)
    expect(standIn('https://user:pw@api.example.com/x?key=1')).toBe('https://rehearsal.invalid')
    expect(standIn('jane@example.com')).toBe('rehearsal@rehearsal.invalid')
    expect(standIn('sk_live_abc')).toBe('rehearsal')
  })
  test('a schema error names the table and field, never the document', () => {
    const raw = 'Pushing code...\n✖ Schema validation failed.\nDocument with ID "s57a4" in table "families" does not match the schema: Object is missing the required field `mustHave`.\n\nObject: {email: "jane@example.com",\n name: "Jane"}\nValidator: v.object({mustHave: v.string()})\n'
    expect(scrubSchemaError(raw)).toBe('Schema validation failed. Document in table "families" does not match the schema: Object is missing the required field `mustHave`.')
  })
})

describe('taking the program out of an image', () => {
  let layer: Uint8Array
  let digest = ''
  let served: Uint8Array
  const registry = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path === '/token') return Response.json({ token: 't' })
      if (path.endsWith('/manifests/abc')) return Response.json({ manifests: [{ digest: 'sha256:other', platform: { architecture: 's390x' } }, { digest: 'sha256:mine', platform: { architecture: 'amd64' } }] })
      if (path.endsWith('/manifests/sha256:mine')) return Response.json({ config: { digest: 'sha256:config' }, layers: [{ digest: 'sha256:base', size: 999 }, { digest, size: 5 }] })
      if (path.endsWith('/blobs/sha256:config')) return Response.json({ history: [{ created_by: 'FROM' }, { created_by: 'ENV A=1', empty_layer: true }, { created_by: 'COPY /build/convex-local-backend /convex/' }] })
      if (path.endsWith(`/blobs/${digest}`)) return new Response(served)
      return new Response('no', { status: 404 })
    },
  })
  beforeAll(async () => {
    const dir = await shortDir()
    await mkdir(join(dir, 'convex'))
    await writeFile(join(dir, 'convex/convex-local-backend'), 'the program')
    await Bun.spawn(['tar', '-czf', 'layer.tgz', 'convex/convex-local-backend'], { cwd: dir }).exited
    served = layer = await Bun.file(join(dir, 'layer.tgz')).bytes()
    digest = `sha256:${createHash('sha256').update(layer).digest('hex')}`
  })
  afterAll(() => void registry.stop(true))
  const take = async (reference = 'abc', arch = 'amd64') => fetchProgram({ registry: `http://127.0.0.1:${registry.port}`, repo: 'ghcr.io/convex/convex-backend', reference, arch, dir: await shortDir() })

  test('downloads only the layer that holds it', async () => expect(await Bun.file(await take()).text()).toBe('the program'))
  test('refuses one that does not match its digest, is missing or is for another machine', async () => {
    served = new Uint8Array([...layer, 0])
    await expect(take()).rejects.toThrow('does not match its checksum')
    served = layer
    await expect(take('nope')).rejects.toThrow('no Convex image nope')
    await expect(take('abc', 'riscv')).rejects.toThrow('not built for riscv')
  })
})

// Stands in for the Convex backend: answers, and leaves a file so the test can see it is deleted.
const PROGRAM = `#!${process.execPath}
const port = Number(process.argv[process.argv.indexOf('--port') + 1])
await Bun.write('data.txt', JSON.stringify(process.env))
if (process.argv.includes('--instance-name') && process.env.HOME.includes('never')) process.exit(3)
Bun.serve({ port, hostname: '127.0.0.1', fetch: (req) => new URL(req.url).pathname === '/version' ? new Response('v1') : Response.json({ status: 'success', entries: [{ kind: 'Completion', identifier: 'stats:recount', usageStats: { databaseReadDocuments: 7 } }] }) })
`

describe('in the sandbox', () => {
  let sockets: string
  let dir: string
  let proc: Bun.Subprocess
  beforeAll(async () => {
    sockets = await shortDir()
    dir = await shortDir()
    const free = Bun.serve({ port: 0, fetch: () => new Response() })
    const port = free.port!
    await free.stop(true)
    proc = Bun.spawn([process.execPath, 'server/rehearsal/sandbox.ts'], { cwd: root, stdout: 'ignore', stderr: 'inherit', env: { PATH: process.env.PATH!, SANDBOX_DIR: dir, SANDBOX_SOCKETS: sockets, SANDBOX_BACKEND_PORT: String(port) } })
    for (let i = 0; i < 100 && !(await Bun.file(join(sockets, 'backend.sock')).stat().catch(() => null)); i++) await Bun.sleep(50)
    const put = await fetch('http://sandbox/bin/v1', { unix: join(sockets, 'control.sock'), method: 'PUT', body: PROGRAM })
    expect(put.status).toBe(200)
  })
  afterAll(async () => void (proc.kill(), await proc.exited))

  const inst = { uuid: 'svc1', name: 'Alpha', url: 'http://live.invalid', repo: 'ghcr.io/convex/convex-backend', commit: 'v1' }
  const tested: [boolean, string][] = []
  const setup = async (over: Partial<RehearsalDeps> = {}) =>
    createRehearsals({
      dataDir: await shortDir(), sockets, registryUrl: 'http://registry.invalid', convexCli: 'convex',
      run: async () => ({ code: 0, out: '', err: '' }), cliProject: shortDir, deriveKey: async () => 'the-key', liveKey: async () => 'live-key',
      backup: async () => ({ file: '/b.zip', name: 'b.zip', at: 0, tables: { posts: 3 }, tested: async (ok, detail) => tested.push([ok, detail]) }),
      exportTables: async () => ({ posts: 3 }), settings: async () => ({}), redact: (text) => text, ...over,
    })

  test('restores, runs checks, records the restore test and deletes the copy', async () => {
    const commands: string[][] = []
    const rehearsals = await setup({ run: async (cmd, _cwd, env) => (commands.push([...cmd, env?.CONVEX_SELF_HOSTED_URL ?? '']), { code: 0, out: '', err: '' }) })
    expect(rehearsals.available()).toBe(true)
    let during = ''
    const report = await rehearsals.rehearse(inst, { kind: 'restore', checks: [{ name: 'stats:recount', kind: 'mutation' }] }, async (line) => void (/^Restored/.test(line) && (during = await Bun.file(join(dir, 'data/data.txt')).text())))
    expect(report).toMatchObject({ ok: true, kind: 'restore', checks: [{ name: 'stats:recount', ok: true, docs: 7 }] })
    expect(tested.at(-1)).toEqual([true, 'Restored into the sandbox: all 1 tables and 3 documents are there.'])
    // The import goes to an address inside this container, not to the instance.
    expect(commands[0].slice(0, 2)).toEqual(['convex', 'import'])
    expect(commands[0].at(-1)).toStartWith('http://127.0.0.1:')
    expect(Object.keys(JSON.parse(during)).sort()).toEqual(['DISABLE_METRICS_ENDPOINT', 'HOME', 'MALLOC_ARENA_MAX', 'PATH', 'TMPDIR'])
    expect(await readdir(dir)).toEqual(['bin'])
    expect(rehearsals.list('svc1')).toHaveLength(1)
    expect(rehearsals.list('other')).toEqual([])
  })

  test('a check cannot hold the only rehearsal slot for longer than a minute', async () => {
    const real = Bun.sleep
    const waits: number[] = []
    Bun.sleep = ((ms: number) => (ms >= 60_000 ? (waits.push(ms), Promise.resolve()) : real(ms))) as typeof Bun.sleep
    try {
      await (await setup()).rehearse(inst, { kind: 'restore', checks: [{ name: 'stats:recount', waitSeconds: 1e9 }] }, () => {})
    } finally {
      Bun.sleep = real
    }
    expect(waits).toEqual([60_000])
  })

  test('a copy that differs fails, is recorded, and is deleted too', async () => {
    const report = await (await setup({ exportTables: async () => ({ posts: 2 }) })).rehearse(inst, { kind: 'restore' }, () => {})
    expect(report.ok).toBe(false)
    expect(report.steps.at(-1)!.detail).toBe('The restored copy differs: posts: expected 3, found 2')
    expect(tested.at(-1)![0]).toBe(false)
    expect(await readdir(dir)).toEqual(['bin'])
  })

  test('Check on a chosen backup restores that one, not the newest', async () => {
    const commit = 'c'.repeat(40)
    await fetch(`http://sandbox/bin/${commit}`, { unix: join(sockets, 'control.sock'), method: 'PUT', body: PROGRAM })
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    const panel = await startPanel(world, { ...tools.env, SANDBOX_SOCKETS: sockets, DOCKER_HOST: `${world.base}/docker` })
    const run = async (path: string) => jobById(panel, (await panel.api('POST', path)).body.job)
    const backups = async () => (await panel.api('GET', '/instances/svc1/backups')).body as any[]
    try {
      await panel.until((state) => state.instances[0]?.health.ok && state.instances[0].image)
      await run('/instances/svc1/backups')
      await run('/instances/svc1/backups')
      const [newest, older] = await backups()
      expect((await run(`/instances/svc1/backups/${older.name}/verify`)).status).toBe('done')
      expect((await backups()).map((entry) => [entry.name, entry.restoreTest?.ok ?? null])).toEqual([[newest.name, null], [older.name, true]])
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 40_000)

  test('takes turns, and without a sandbox is off', async () => {
    const rehearsals = await setup({ exportTables: async () => (await Bun.sleep(300), { posts: 3 }) })
    const first = rehearsals.rehearse(inst, { kind: 'restore' }, () => {})
    await expect(rehearsals.rehearse(inst, { kind: 'restore' }, () => {})).rejects.toThrow('Another rehearsal is running')
    expect((await first).ok).toBe(true)
    const without = await setup({ sockets: await shortDir() })
    expect(without.available()).toBe(false)
    await expect(without.rehearse(inst, { kind: 'restore' }, () => {})).rejects.toThrow('no sandbox')
  })
}, 30_000)

test('the sandbox has no network and none of the panel settings', async () => {
  for (const file of ['docker-compose.yaml', 'compose.coolify-database.yaml']) {
    const { services } = Bun.YAML.parse(await Bun.file(join(root, file)).text()) as any
    expect(services.sandbox).toMatchObject({ network_mode: 'none', healthcheck: { disable: true }, cap_drop: ['ALL'], volumes: ['sandbox-sockets:/run/sandbox'] })
    expect(services.sandbox.command.slice(0, 2)).toEqual(['env', '-i'])
    for (const key of ['environment', 'env_file', 'networks', 'ports']) expect(services.sandbox[key]).toBeUndefined()
  }
})
