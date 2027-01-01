// Versions of an instance's own functions, and what going back to one would do. Pure, so the server and tests share it.
export type CodeVersion = {
  id: string
  // When the backend took this code, and again when the same code was pushed once more.
  at: number
  pushedAt: number
  functions: number
  // Why it cannot be put back, or null when all of it is kept.
  problem: string | null
  // Set when the panel put it back: the time of the version it came from.
  from: number | null
  // Who deployed it and what they called it, when it came in through the panel's own deploy address.
  by?: string | null
  message?: string | null
}
export type CodeModule = { path: string; source: string; sourceMap: string | null; environment: string }
export type CodeComponent = { path: string; modules: CodeModule[] }
export type CodeSnapshot = {
  version: 1
  functionsDir: string
  serverVersion: string
  nodeVersion: string | null
  nodeMemoryMb: number | null
  modules: CodeModule[]
  components: CodeComponent[]
  // Node packages the backend installs itself, at the versions it runs.
  packages: { name: string; version: string }[]
  // By component path, with '' for the app: the schema as Convex exports it, and `file:function` with what it is.
  schemas: Record<string, string | null>
  functions: Record<string, Record<string, string>>
  env: string[]
}
// kept: the present schema also fits the older code, so it stays and no data has to be checked.
export type SchemaPlan = 'same' | 'kept' | 'restored'
export type CodePreview = {
  from: string
  to: string
  files: string[]
  shared: boolean
  // Public functions that callers would lose, and any that come back.
  gone: string[]
  back: string[]
  components: string[]
  schema: SchemaPlan
  indexesAdded: string[]
  indexesDeleted: string[]
  settings: string[]
}
export type CodeView = { enabled: boolean; versions: CodeVersion[]; problem: string | null; worse: string[] }

type Validator = { type: string; value?: any; keys?: any; values?: any; tableName?: string }
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b)
const canonical = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(canonical).join()}]` : value && typeof value === 'object' ? `{${Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => `${key}:${canonical(entry)}`).join()}}` : JSON.stringify(value) ?? 'null'

/** Whether everything `narrow` allows is also allowed by `wide`. Says no when unsure. */
export function accepts(wide: Validator | null | undefined, narrow: Validator | null | undefined): boolean {
  if (!wide || wide.type === 'any') return true
  if (!narrow || narrow.type === 'any') return false
  if (narrow.type === 'union') return (narrow.value as Validator[]).every((member) => accepts(wide, member))
  if (wide.type === 'union') return (wide.value as Validator[]).some((member) => accepts(member, narrow))
  if (narrow.type === 'literal' && wide.type !== 'literal') return wide.type === (typeof narrow.value === 'bigint' ? 'bigint' : typeof narrow.value)
  if (wide.type !== narrow.type) return false
  if (wide.type === 'array') return accepts(wide.value, narrow.value)
  if (wide.type === 'object') {
    const [to, from] = [wide.value, narrow.value] as Record<string, { fieldType: Validator; optional: boolean }>[]
    return Object.entries(from).every(([name, field]) => to[name] && (to[name].optional || !field.optional) && accepts(to[name].fieldType, field.fieldType)) && Object.entries(to).every(([name, field]) => from[name] || field.optional)
  }
  return same(wide, narrow)
}

type Table = { tableName: string; documentType: Validator | null } & Record<string, unknown>
const INDEXES = ['indexes', 'searchIndexes', 'vectorIndexes']
const tablesOf = (schema: string | null) => (schema ? ((JSON.parse(schema) as { tables: Table[] }).tables ?? []) : [])
const indexesOf = (schema: string | null) =>
  new Map(tablesOf(schema).flatMap((table) => INDEXES.flatMap((kind) => ((table[kind] as { indexDescriptor: string }[] | undefined) ?? []).map((index) => [`${table.tableName}.${index.indexDescriptor}`, canonical(index)] as const))))

/** Keeps the present schema when the older code can work on it as it is: that needs no check of the data and drops no index. */
export function schemaPlan(now: string | null, then: string | null): SchemaPlan {
  if (now === then || (now && then && same(JSON.parse(now), JSON.parse(then)))) return 'same'
  if (!now || !then) return 'restored'
  const checked = JSON.parse(now).schemaValidation !== false
  const tables = new Map(tablesOf(now).map((table) => [table.tableName, table]))
  const indexes = indexesOf(now)
  const fits = tablesOf(then).every((table) => tables.has(table.tableName) && (!checked || (JSON.parse(then).schemaValidation !== false && accepts(tables.get(table.tableName)!.documentType, table.documentType))))
  return fits && [...indexesOf(then)].every(([name, index]) => indexes.get(name) === index) ? 'kept' : 'restored'
}

export const planOf = (now: CodeSnapshot, then: CodeSnapshot): Record<string, SchemaPlan> =>
  Object.fromEntries(['', ...then.components.map((component) => component.path)].map((path) => [path, !path || now.components.some((component) => component.path === path) ? schemaPlan(now.schemas[path] ?? null, then.schemas[path] ?? null) : 'restored']))

const chunk = (path: string) => path.startsWith('_deps/')
// Names of shared chunks and maps change with their content, which says nothing about the file that uses them.
const plain = (source: string) => source.replace(/_deps\/\w+\.js/g, '_deps').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '')
const textOf = (modules: CodeModule[]) => new Map(modules.filter((module) => !chunk(module.path)).map((module) => [module.path, plain(module.source)]))
const chunksOf = (modules: CodeModule[]) => modules.filter((module) => chunk(module.path)).map((module) => plain(module.source)).sort().join('\n')
const sameCode = (a: CodeModule[], b: CodeModule[]) => chunksOf(a) === chunksOf(b) && canonical([...textOf(a)].sort()) === canonical([...textOf(b)].sort())

export const componentName = (path: string) => path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)(?!.*node_modules)/)?.[1] ?? path

/** `settings` holds the names of the environment variables the instance has now. */
export function previewOf(from: { id: string; code: CodeSnapshot }, to: { id: string; code: CodeSnapshot }, settings: ReadonlySet<string>): CodePreview {
  const [now, then] = [textOf(from.code.modules), textOf(to.code.modules)]
  const files = [...new Set([...now.keys(), ...then.keys()])].filter((path) => path !== 'convex.config.js' && path !== 'schema.js' && now.get(path) !== then.get(path)).sort()
  const open = (code: CodeSnapshot) => new Set(Object.entries(code.functions[''] ?? {}).filter(([, what]) => what.endsWith(' public')).map(([name]) => name))
  const [had, has] = [open(from.code), open(to.code)]
  const parts = new Map(from.code.components.map((component) => [component.path, component.modules]))
  const kept = new Set(to.code.components.map((component) => component.path))
  const plan = planOf(from.code, to.code)
  const restored = plan[''] === 'restored'
  const [indexes, wanted] = [indexesOf(from.code.schemas['']), indexesOf(to.code.schemas[''])]
  const differs = (a: Map<string, string>, b: Map<string, string>) => (restored ? [...a].filter(([name, index]) => b.get(name) !== index).map(([name]) => name).sort() : [])
  return {
    from: from.id,
    to: to.id,
    files,
    shared: chunksOf(from.code.modules) !== chunksOf(to.code.modules),
    gone: [...had].filter((name) => !has.has(name)).sort(),
    back: [...has].filter((name) => !had.has(name)).sort(),
    components: [...new Set([...to.code.components.filter((component) => !parts.has(component.path) || !sameCode(parts.get(component.path)!, component.modules)), ...from.code.components.filter((component) => !kept.has(component.path))].map((component) => componentName(component.path)))].sort(),
    schema: Object.values(plan).includes('restored') ? 'restored' : Object.values(plan).includes('kept') ? 'kept' : 'same',
    indexesAdded: differs(wanted, indexes),
    indexesDeleted: differs(indexes, wanted),
    settings: to.code.env.filter((name) => !settings.has(name) && !from.code.env.includes(name)),
  }
}

const KEEP = 8
const HOUR = 3_600_000
/** What to keep, newest first. Code that ran for less than an hour goes before older code that lasted, so a day of quick pushes does not push out the last good one. */
export function retained(versions: CodeVersion[]): CodeVersion[] {
  const kept = [...versions].sort((a, b) => b.pushedAt - a.pushedAt)
  while (kept.length > KEEP) {
    const brief = kept.flatMap((version, index) => (index > 1 && kept[index - 1].pushedAt - version.pushedAt < HOUR ? [index] : [])).pop()
    kept.splice(brief ?? kept.length - 1, 1)
  }
  return kept
}
