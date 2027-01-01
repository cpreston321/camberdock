// Finds the code of an app's components. A backend only hands out the app's own, but every push stores each
// component's whole code as one zip in the modules bucket. Which zip is whose is read from its source maps.
import { createHash } from 'node:crypto'
import { isBuiltin } from 'node:module'
import { posix } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import type { CodeComponent, CodeModule } from '../../shared/code'

export type ModuleStore = { list: () => AsyncIterable<{ key: string; size: number; modified: number }>; read: (key: string) => Promise<Uint8Array> }
type Package = { key: string; at: number; modules: CodeModule[]; packagesKey: string | null }

const MAX_FILE = 60 * 1024 * 1024
const MAX_OPEN = 200 * 1024 * 1024
const LOOK_BACK = 2 * 3_600_000
const TOGETHER = 60_000
const MOST = 120

export function unzip(bytes: Uint8Array, wanted: (name: string) => boolean = () => true): Map<string, string> {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]))
  if (end < 0) throw new Error('not a zip file')
  const files = new Map<string, string>()
  let left = MAX_OPEN
  let at = buffer.readUInt32LE(end + 16)
  for (let count = buffer.readUInt16LE(end + 10); count > 0; count--) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('broken zip directory')
    const [method, packed, size] = [buffer.readUInt16LE(at + 10), buffer.readUInt32LE(at + 20), buffer.readUInt32LE(at + 24)]
    const [nameLength, extra, comment, local] = [buffer.readUInt16LE(at + 28), buffer.readUInt16LE(at + 30), buffer.readUInt16LE(at + 32), buffer.readUInt32LE(at + 42)]
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength)
    at += 46 + nameLength + extra + comment
    if (name.endsWith('/') || !wanted(name)) continue
    if ((left -= size) < 0) throw new Error('zip file too large')
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    const data = buffer.subarray(start, start + packed)
    files.set(name, (method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, size) })).toString('utf8'))
  }
  return files
}

export const hashOf = (module: Pick<CodeModule, 'source' | 'sourceMap'>) => createHash('sha256').update(module.source).update(module.sourceMap ?? '').digest('hex')

function openPackage(key: string, at: number, bytes: Uint8Array): Package | null {
  const files = unzip(bytes, (name) => name === 'metadata.json' || name.startsWith('modules/'))
  const metadata = files.get('metadata.json')
  if (!metadata) return null
  const { moduleEnvironments, externalDepsStorageKey } = JSON.parse(metadata) as { moduleEnvironments?: [string, string][]; externalDepsStorageKey?: string | null }
  const environments = new Map(moduleEnvironments ?? [])
  const modules = [...files].filter(([name]) => name.endsWith('.js')).map(([name, source]) => {
    const path = name.slice('modules/'.length)
    return { path, source, sourceMap: files.get(`${name}.map`) ?? null, environment: environments.get(path) ?? 'isolate' }
  })
  return { key, at, modules, packagesKey: externalDepsStorageKey ?? null }
}

/** Whether the Node code imports something that has to be installed for it. Bun calls ws and undici built in; Node does not. */
export function needsPackages(modules: CodeModule[]): boolean {
  const transpiler = new Bun.Transpiler({ loader: 'js' })
  const installed = (path: string) => !/^[./]/.test(path) && (path === 'ws' || path === 'undici' || !isBuiltin(path))
  return modules.some((module) => module.environment === 'node' && [...transpiler.scanImports(module.source).map((found) => found.path), ...[...module.source.matchAll(/\b__require\(["']([^"']+)["']\)/g)].map(([, path]) => path)].some(installed))
}

/** The components a `convex.config` uses, as paths from the app's functions folder. */
export function dependenciesOf(modules: CodeModule[]): string[] {
  const config = modules.find((module) => module.path === 'convex.config.js')
  return [...new Set([...(config?.source ?? '').matchAll(/_componentDeps\/([\w-]+)/g)].map(([, name]) => Buffer.from(name, 'base64url').toString()))]
}

const packageOf = (path: string) => path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+(?!.*node_modules)/)?.[0] ?? null
// The file each module was written in. The last source of a bundle is its entry, and chunks have none of their own.
const writtenIn = (pack: Package) =>
  pack.modules.filter((module) => module.sourceMap && !module.path.startsWith('_deps/') && module.path !== 'convex.config.js').flatMap((module) => {
    const last = (JSON.parse(module.sourceMap!) as { sources?: string[] }).sources?.at(-1)
    return last ? [posix.join('out', last)] : []
  })

/** Gives each component path its package, following components inside components. `packages` has the likeliest first. */
export function matchComponents(app: CodeModule[], functionsDir: string, packages: Package[]): { components: CodeComponent[]; missing: string[] } {
  const files = packages.map((pack) => ({ pack, files: writtenIn(pack) }))
  const placeOf = (path: string) => posix.join(functionsDir, path)
  let paths = dependenciesOf(app)
  for (;;) {
    const owned = new Map<string, Package[]>()
    for (const { pack, files: written } of files) {
      const votes = (test: (path: string, file: string) => boolean) => paths.filter((path) => written.some((file) => test(path, file))).sort((a, b) => placeOf(b).length - placeOf(a).length)[0]
      // Packages are published built, in dist, with maps that name what they were built from, in src.
      const owner = votes((path, file) => [placeOf(path), placeOf(path).replace('/dist/', '/src/')].some((folder) => file.startsWith(`${folder}/`)))
        ?? votes((path, file) => packageOf(placeOf(path)) !== null && packageOf(placeOf(path)) === packageOf(file) && paths.filter((other) => packageOf(placeOf(other)) === packageOf(file)).length === 1)
      if (owner !== undefined) owned.set(owner, [...(owned.get(owner) ?? []), pack])
    }
    const components = paths.flatMap((path) => (owned.has(path) ? [{ path, modules: owned.get(path)![0].modules }] : []))
    const next = [...new Set([...paths, ...components.flatMap((component) => dependenciesOf(component.modules))])]
    if (next.length === paths.length) return { components, missing: paths.filter((path) => !components.some((component) => component.path === path)) }
    paths = next
  }
}

/** The packages of the push that finished at `pushedAt`: those stored when the app's own was, nearest first, as a push just before it may have left others. */
export async function packagesOfPush(app: CodeModule[], pushedAt: number, store: ModuleStore): Promise<Package[]> {
  const known = new Set(app.map((module) => `${module.path}|${hashOf(module)}`))
  const objects = []
  for await (const object of store.list()) if (object.size <= MAX_FILE && object.modified <= pushedAt + TOGETHER && object.modified >= pushedAt - LOOK_BACK) objects.push(object)
  objects.sort((a, b) => b.modified - a.modified)
  const opened: Package[] = []
  let anchor: number | null = null
  for (const object of objects.slice(0, MOST)) {
    if (anchor !== null && object.modified < anchor - TOGETHER) break
    const bytes = await store.read(object.key)
    let pack: Package | null = null
    try {
      pack = openPackage(object.key, object.modified, bytes)
    } catch {}
    if (!pack) continue
    opened.push(pack)
    if (anchor === null && pack.modules.some((module) => module.path === 'convex.config.js' || module.environment === 'node') && pack.modules.every((module) => known.has(`${module.path}|${hashOf(module)}`))) anchor = pack.at
  }
  return anchor === null ? [] : opened.filter((pack) => Math.abs(pack.at - anchor!) <= TOGETHER).sort((a, b) => Math.abs(a.at - anchor!) - Math.abs(b.at - anchor!))
}

/** The Node packages the backend installed for the app, with the exact versions, from the copy it stored. */
export async function installedPackages(app: CodeModule[], packages: Package[], store: ModuleStore): Promise<{ name: string; version: string }[]> {
  const known = new Set(app.map((module) => `${module.path}|${hashOf(module)}`))
  const pack = packages.find((entry) => entry.packagesKey && entry.modules.every((module) => known.has(`${module.path}|${hashOf(module)}`)))
  if (!pack) return []
  const lock = unzip(await store.read(`${pack.key.slice(0, pack.key.lastIndexOf('/') + 1)}${pack.packagesKey}`), (name) => name === 'node_modules/.package-lock.json').get('node_modules/.package-lock.json')
  if (!lock) throw new Error('its installed Node packages could not be read')
  return Object.entries((JSON.parse(lock) as { packages?: Record<string, { version?: string }> }).packages ?? {}).flatMap(([path, { version }]) => {
    const name = path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/)?.[1]
    return name && version ? [{ name, version }] : []
  })
}
