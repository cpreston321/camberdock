// Keeps the last versions of each instance's own functions, as the backend runs them, and puts one back when asked.
// However a deploy was made, the backend knows its code, so nothing here needs the app's repository.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { type CodeModule, type CodePreview, type CodeSnapshot, type CodeVersion, componentName, planOf, previewOf, retained } from '../../shared/code'
import { envNames, scrubSchemaError } from '../rehearsal/compare'
import { saveFile } from '../services/save'
import { dependenciesOf, hashOf, installedPackages, matchComponents, needsPackages, type ModuleStore, packagesOfPush } from './packages'

const MAX_CODE_BYTES = 100 * 1024 * 1024
const SCHEMA_WAIT = 30 * 60_000
const RETRY = 30 * 60_000
const LOOK_AGAIN = 10_000
const LOOK_WAIT = 6000
const FORGET = 30 * 86_400_000
const LAST = 'last-deploy.json'
const NO_LIST = 'It uses installed Node packages, and the panel can only read their list from S3 storage.'
type Log = (line: string) => void
// The last deploy that came in through the panel, so the token that made it can take it back.
type LastDeploy = { token: string; before: string | null; after: string | null }
export type CodeInstance = { uuid: string; name: string; url: string | null; ready: boolean }
export type CodeDeps = {
  dataDir: string
  enabled: boolean
  fleet: () => CodeInstance[]
  adminKey: (uuid: string) => Promise<string>
  // The bucket that holds the pushed code, or why the panel cannot read it.
  store: (uuid: string) => ModuleStore
  redact: (text: string) => string
}
type Listed = [string | null, [string, { functions: { name: string; udfType: string; visibility?: { kind: string } | null }[] }][]][]
type Hashes = { moduleHashes: { path: string; hash: string }[]; nodeVersion?: string | null; nodeDefaultMemoryMb?: number | null }
type Analysis = Record<string, { functions: Record<string, { functions?: { name: string }[]; httpRoutes?: { route: { method: string; path: string } }[] | null }> }>

const conflict = (message: string) => Object.assign(new Error(message), { status: 409 })
const rootOf = (hashes: { path: string; hash: string }[]) => hashes.map((entry) => `${entry.path}:${entry.hash}`).sort().join('\n')
const fileName = (path: string) => path.replace(/\.js$/, '')

export function createCodeHistory(deps: CodeDeps) {
  const dir = join(deps.dataDir, 'code-history')
  const known = new Map<string, CodeVersion[]>()
  const problems = new Map<string, string>()
  const retryAt = new Map<string, number>()
  const lookedAt = new Map<string, number>()
  // One app's code can take 100 MB to hold, so instances are read one after another. A job that puts code back also waits here.
  let turn: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const next = turn.then(work, work)
    turn = next.catch(() => {})
    return next
  }

  const folder = (uuid: string) => join(dir, uuid)
  const fileOf = (uuid: string, id: string) => join(folder(uuid), `${id}.json.gz`)
  async function versionsOf(uuid: string): Promise<CodeVersion[]> {
    // Only a missing list is empty: the next save replaces whatever could not be read.
    if (!known.has(uuid)) known.set(uuid, JSON.parse(await readFile(join(folder(uuid), 'versions.json'), 'utf8').catch((error) => { if (error.code === 'ENOENT') return '[]'; throw error })))
    return known.get(uuid)!
  }
  const open = async (uuid: string, id: string): Promise<CodeSnapshot> => JSON.parse(gunzipSync(await readFile(fileOf(uuid, id))).toString())

  async function client(inst: CodeInstance) {
    const key = await deps.adminKey(inst.uuid)
    const post = async (path: string, body: object, ms = 60_000) => {
      const res = await fetch(`${inst.url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Convex ${key}` }, body: JSON.stringify({ adminKey: key, ...body }), signal: AbortSignal.timeout(ms) })
      if (Number(res.headers.get('content-length')) > MAX_CODE_BYTES) throw new Error('The code is too large to keep')
      if (res.ok) return res.json().catch(() => Promise.reject(new Error('The backend answered in a form this panel does not know')))
      const text = await res.text()
      let message = text
      try {
        message = JSON.parse(text).message ?? text
      } catch {}
      throw new Error(deps.redact(scrubSchemaError(message) || `The backend answered ${res.status}`))
    }
    const ask = async <T>(path: string, args: object = {}): Promise<T> => {
      const answer = (await post('query', { path, args, format: 'json' })) as { status: string; value: T }
      if (answer.status !== 'success') throw new Error('The backend did not answer a question about its code')
      return answer.value
    }
    return { post, ask }
  }

  async function read(inst: CodeInstance, hashes: Hashes, pushedAt: number): Promise<{ code: CodeSnapshot; problem: string | null }> {
    const { post, ask } = await client(inst)
    const config = (await post('get_config', {})) as { config: { functions?: string }; modules: CodeModule[]; udfServerVersion?: string | null }
    const modules = config.modules.map(({ path, source, sourceMap, environment }) => ({ path, source, sourceMap: sourceMap ?? null, environment: environment ?? 'isolate' }))
    if (rootOf(modules.map((module) => ({ path: module.path, hash: hashOf(module) }))) !== rootOf(hashes.moduleHashes)) throw new Error('The code changed while it was read')
    const functionsDir = config.config.functions ?? 'convex/'
    // A component the app no longer uses stays listed, with its data, as unmounted.
    const active = new Set((await ask<{ id: string; state: string }[]>('_system/frontend/components:list')).filter((entry) => entry.state === 'active').map((entry) => entry.id))
    const listed = (await ask<Listed>('_system/frontend/modules:listForAllComponents')).filter(([id]) => id === null || active.has(id))
    const describe = (own: Listed[number][1]) => Object.fromEntries(own.flatMap(([path, { functions }]) => functions.map((fn) => [`${fileName(path)}:${fn.name}`, `${fn.udfType} ${fn.visibility?.kind ?? 'public'}`])))
    const files = (paths: string[]) => paths.filter((path) => !path.startsWith('_deps/')).sort().join()
    const code: CodeSnapshot = {
      version: 1, functionsDir, serverVersion: config.udfServerVersion ?? '1.52.0', nodeVersion: hashes.nodeVersion ?? null, nodeMemoryMb: hashes.nodeDefaultMemoryMb ?? null,
      modules, components: [], packages: [], schemas: { '': (await ask<{ active?: string }>('_system/frontend/getSchemas')).active ?? null },
      functions: { '': describe(listed.find(([id]) => id === null)?.[1] ?? []) },
      env: envNames(modules.map((module) => module.source)),
    }
    const parts = dependenciesOf(modules).length > 0
    const node = modules.some((module) => module.environment === 'node')
    if (!parts && !node) return { code, problem: null }
    let store: ModuleStore
    try {
      store = deps.store(inst.uuid)
    } catch {
      return { code, problem: parts ? 'It uses Convex components, and the panel can only read their code from S3 storage.' : needsPackages(modules) ? NO_LIST : null }
    }
    const packages = await packagesOfPush(modules, pushedAt, store)
    code.packages = await installedPackages(modules, packages, store)
    // Nothing found for this push means the list is unknown, not empty.
    if (!packages.length && needsPackages(modules)) return { code, problem: 'It uses installed Node packages, and their list was not found in storage.' }
    if (!parts) return { code, problem: null }
    const { components, missing } = matchComponents(modules, functionsDir, packages)
    if (missing.length) return { code, problem: `The stored code of ${missing.length === 1 ? 'a component' : `${missing.length} components`} was not found: ${missing.slice(0, 4).map(componentName).join(', ')}.` }
    const claimed = new Set<string>()
    for (const component of components) {
      // The backend's own list says which files a component has, so a wrong match cannot be kept.
      const mounted = listed.filter(([id, own]) => id !== null && files(own.map(([path]) => path)) === files(component.modules.map((module) => module.path)))
      if (!mounted.length) return { code, problem: `The stored code of ${componentName(component.path)} does not match what runs.` }
      for (const [id] of mounted) claimed.add(id!)
      code.schemas[component.path] = (await ask<{ active?: string }>('_system/frontend/getSchemas', { componentId: mounted[0][0] })).active ?? null
      code.functions[component.path] = describe(mounted[0][1])
    }
    if (listed.some(([id]) => id !== null && !claimed.has(id))) return { code, problem: 'Not every component that runs was found in storage.' }
    return { code: { ...code, components }, problem: null }
  }

  async function note(inst: CodeInstance, from: number | null = null): Promise<CodeVersion> {
    const { post, ask } = await client(inst)
    const hashes = (await post('get_config_hashes', {})) as Hashes
    if (!hashes.moduleHashes?.length) throw new Error('Nothing is deployed yet')
    const event = await ask<{ _creationTime: number } | null>('_system/frontend/deploymentEvents:lastPushEvent').catch(() => null)
    const versions = await versionsOf(inst.uuid)
    const root = createHash('sha256').update(rootOf(hashes.moduleHashes)).digest('hex')
    const newest = versions[0] as (CodeVersion & { root?: string }) | undefined
    const pushedAt = event ? Math.floor(event._creationTime) : newest?.root === root ? newest.pushedAt : Date.now()
    const settled = !newest?.problem || Date.now() < (retryAt.get(inst.uuid) ?? 0)
    if (newest && newest.root === root && newest.pushedAt === pushedAt && settled) return newest
    retryAt.set(inst.uuid, Date.now() + RETRY)
    const { code, problem } = await read(inst, hashes, pushedAt)
    const id = createHash('sha256').update(JSON.stringify([rootOf(hashes.moduleHashes), code.packages, code.nodeVersion, code.components.map(({ path, modules }) => [path, rootOf(modules.map((module) => ({ path: module.path, hash: hashOf(module) })))]).sort()])).digest('hex').slice(0, 16)
    const before = versions.find((version) => version.id === id)
    const version = { id, root, at: before?.at ?? pushedAt, pushedAt, functions: Object.keys(code.functions['']).length, problem, from: from ?? before?.from ?? null }
    await mkdir(folder(inst.uuid), { recursive: true, mode: 0o700 })
    await Bun.write(fileOf(inst.uuid, id), gzipSync(JSON.stringify(code)))
    const kept = retained([version, ...versions.filter((entry) => entry.id !== id)])
    known.set(inst.uuid, kept)
    await saveFile(join(folder(inst.uuid), 'versions.json'), JSON.stringify(kept))
    const files = new Set(['versions.json', LAST, ...kept.map((entry) => `${entry.id}.json.gz`)])
    for (const name of await readdir(folder(inst.uuid))) if (!files.has(name)) await rm(join(folder(inst.uuid), name), { force: true })
    return version
  }

  async function forget() {
    const names = await readdir(dir).catch(() => [] as string[])
    const here = new Set(deps.fleet().map((inst) => inst.uuid))
    for (const uuid of names) {
      if (here.has(uuid) || Date.now() - (await stat(folder(uuid))).mtimeMs < FORGET) continue
      await rm(folder(uuid), { recursive: true, force: true })
      known.delete(uuid)
    }
  }

  const look = (inst: CodeInstance) => {
    lookedAt.set(inst.uuid, Date.now())
    return inTurn(() => note(inst)).then(() => void problems.delete(inst.uuid), (error: Error) => void problems.set(inst.uuid, deps.redact(error.message).slice(0, 200)))
  }

  /** Keeps the code of every running instance that has new code. */
  async function collect() {
    if (!deps.enabled) return
    for (const inst of deps.fleet()) if (inst.ready && inst.url) await look(inst)
    if (deps.fleet().length) await forget()
  }

  async function settingsOf(inst: CodeInstance) {
    const { ask } = await client(inst)
    const found = await ask<{ name: string }[]>('_system/cli/queryEnvironmentVariables')
    return new Set(found.map((entry) => entry.name))
  }

  async function pair(inst: CodeInstance, id: string, from?: string) {
    const current = await note(inst)
    if (from && current.id !== from) throw conflict(`${inst.name} got new code in the meantime. Look at the versions again.`)
    const target = (await versionsOf(inst.uuid)).find((version) => version.id === id)
    if (!target) throw Object.assign(new Error('That version is no longer kept'), { status: 404 })
    if (target.id === current.id) throw conflict(`${inst.name} already runs that code.`)
    if (target.problem) throw conflict(target.problem)
    return { current, target, now: await open(inst.uuid, current.id), then: await open(inst.uuid, target.id) }
  }

  const preview = (inst: CodeInstance, id: string): Promise<CodePreview> =>
    inTurn(async () => {
      const { current, target, now, then } = await pair(inst, id)
      return previewOf({ id: current.id, code: now }, { id: target.id, code: then }, await settingsOf(inst))
    })

  /** Pushes a kept version the way the Convex CLI would. The backend switches in one step, and only after its own checks pass. */
  const restore = (inst: CodeInstance, id: string, from: string, log: Log): Promise<void> =>
    inTurn(async () => {
      const { target, now, then } = await pair(inst, id, from)
      const { post } = await client(inst)
      const plan = planOf(now, then)
      const schemaIn = (modules: CodeModule[]) => modules.find((module) => module.path === 'schema.js') ?? null
      const presentParts = new Map(now.components.map((component) => [component.path, component.modules]))
      const pushed = (path: string, modules: CodeModule[]) => {
        const schema = plan[path] === 'kept' ? schemaIn(path ? presentParts.get(path)! : now.modules) : schemaIn(modules)
        return { definition: modules.find((module) => module.path === 'convex.config.js') ?? null, dependencies: dependenciesOf(modules), schema, functions: modules.filter((module) => module.path !== 'schema.js' && module.path !== 'convex.config.js'), udfServerVersion: then.serverVersion }
      }
      const app = pushed('', then.modules)
      if (Object.values(plan).includes('kept')) log('The present schema also fits the older code, so it stays. No data has to be checked and no index is lost.')
      log(`Sending the code from ${new Date(target.pushedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC to the backend, which checks it first.`)
      const started = (await post('deploy2/start_push', {
        dryRun: false, functions: then.functionsDir,
        appDefinition: { ...app, functions: undefined, changedModules: app.functions, unchangedModuleHashes: [] },
        componentDefinitions: then.components.map(({ path, modules }) => ({ definitionPath: path, ...pushed(path, modules) })),
        nodeDependencies: then.packages, nodeVersion: then.nodeVersion, nodeDefaultMemoryMb: then.nodeMemoryMb,
      }, 600_000)) as { analysis: Analysis; schemaChange: unknown }
      for (const [path, expected] of Object.entries(then.functions)) {
        const found = Object.entries(started.analysis[path]?.functions ?? {}).flatMap(([file, module]) => [...(module.functions ?? []).map((fn) => `${fileName(file)}:${fn.name}`), ...(module.httpRoutes ?? []).map(({ route }) => `${fileName(file)}:${route.method} ${route.path}`)])
        if (found.sort().join() !== Object.keys(expected).sort().join()) throw new Error('The backend read other functions in that code than it had. Nothing was changed.')
      }
      const until = Date.now() + SCHEMA_WAIT
      for (let told = false; ; told = true) {
        const status = (await post('deploy2/wait_for_schema', { schemaChange: started.schemaChange, timeoutMs: 10_000, dryRun: false })) as { type: string; error?: string; tableName?: string | null }
        if (status.type === 'complete') break
        if (status.type === 'failed') throw new Error(`The data no longer fits the schema of that version${status.tableName ? ` (table ${status.tableName})` : ''}. Nothing was changed. ${deps.redact(scrubSchemaError(status.error ?? ''))}`.trim())
        if (status.type !== 'inProgress') throw new Error('Another deploy took over. Nothing was changed.')
        if (Date.now() > until) throw new Error('The backend did not finish checking the data within 30 minutes. Nothing was changed.')
        if (!told) log('The backend is checking the data against the schema of that version and building its indexes.')
      }
      await post('deploy2/finish_push', { startPush: started, dryRun: false }, 600_000)
      const after = (await post('get_config_hashes', {})) as Hashes
      const wanted = [...app.functions, app.definition, app.schema].flatMap((module) => (module ? [{ path: module.path, hash: hashOf(module) }] : []))
      if (rootOf(after.moduleHashes) !== rootOf(wanted)) throw new Error('The backend took the push but does not run exactly that code. Look at the instance.')
      log(`${inst.name} runs ${target.functions} functions from that version again.`)
      await note(inst, target.pushedAt).catch((error: Error) => log(`The version list could not be brought up to date: ${error.message}`))
    })

  /** The version that runs now, kept first if it was not yet. */
  const current = (inst: CodeInstance): Promise<string | null> => inTurn(async () => (deps.enabled ? (await note(inst)).id : null))

  const remember = (inst: CodeInstance, last: LastDeploy) => saveFile(join(folder(inst.uuid), LAST), JSON.stringify(last))
  /** Putting code back can leave the newer schema in place, which makes it a version of its own. So this is written down, not read from what runs. */
  const undone = (inst: CodeInstance, token: string) => remember(inst, { token, before: null, after: null })

  /** Keeps what runs before a deploy through the panel. Until that deploy is in, there is nothing of it to undo. */
  async function starting(inst: CodeInstance, token: string): Promise<string | null> {
    if (!deps.enabled) return null
    await mkdir(folder(inst.uuid), { recursive: true, mode: 0o700 })
    await remember(inst, { token, before: null, after: null })
    return current(inst)
  }

  /** Keeps what a deploy through the panel just brought, with who sent it. */
  const deployed = (inst: CodeInstance, { token, by, message, before }: { token: string; by: string; message: string | null; before: string | null }): Promise<void> =>
    inTurn(async () => {
      if (!deps.enabled) return
      const { id } = await note(inst)
      const versions = (await versionsOf(inst.uuid)).map((version) => (version.id === id ? { ...version, by, message, from: null } : version))
      known.set(inst.uuid, versions)
      await saveFile(join(folder(inst.uuid), 'versions.json'), JSON.stringify(versions))
      await remember(inst, { token, before, after: id })
    })

  /** What to put back to undo the last deploy of this token, or null when there is nothing to undo. */
  async function lastDeploy(inst: CodeInstance, token: string): Promise<{ before: string; after: string } | null> {
    if (!deps.enabled) throw conflict('Keeping deployed code is off on the panel, so a deploy cannot be undone.')
    const last = JSON.parse(await readFile(join(folder(inst.uuid), LAST), 'utf8').catch((error) => { if (error.code === 'ENOENT') return 'null'; throw error })) as LastDeploy | null
    if (!last || last.token !== token) throw conflict('The last deploy was not made with this token, so it is not undone.')
    if (last.after === null || last.before === last.after) return null
    const running = await current(inst)
    if (running === last.before) return null
    if (running !== last.after) throw conflict(`${inst.name} got other code since that deploy, so it is not undone.`)
    if (!last.before) throw conflict('The code from before that deploy was not kept, so it cannot be undone.')
    return { before: last.before, after: last.after }
  }

  /** An instance that moved keeps its versions under its new id. */
  async function adopt(from: string, to: string) {
    await inTurn(async () => {
      // Safe to repeat: with nothing left to move, what already moved must not be removed.
      await stat(folder(from))
      await rm(folder(to), { recursive: true, force: true })
      await rename(folder(from), folder(to))
    }).catch(() => {})
    known.delete(from)
    known.delete(to)
  }

  /** What is kept. Someone who opens this has often just deployed, so it looks first, but does not keep them waiting for long. */
  async function view(uuid: string) {
    const inst = deps.fleet().find((entry) => entry.uuid === uuid)
    if (deps.enabled && inst?.ready && inst.url && Date.now() - (lookedAt.get(uuid) ?? 0) > LOOK_AGAIN) await Promise.race([look(inst), Bun.sleep(LOOK_WAIT)])
    return { enabled: deps.enabled, versions: (await versionsOf(uuid)).map(({ id, at, pushedAt, functions, problem, from, by, message }) => ({ id, at, pushedAt, functions, problem, from, ...(by ? { by, message } : {}) })), problem: problems.get(uuid) ?? null }
  }
  return { collect, view, preview, restore, adopt, starting, deployed, lastDeploy, undone }
}
