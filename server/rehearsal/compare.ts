// What deploying new code would change for the apps and the data that are there. Pure.
import type { RehearsalFinding } from '../../shared/rehearsal'

type Validator = { type: string; value?: Record<string, { optional?: boolean }> }
export type Spec = { identifier?: string; functionType: string; visibility?: { kind: string }; args?: Validator | null; method?: string; path?: string }
export type Code = { functions: Spec[]; indexes: string[]; env: string[] }

const nameOf = (spec: Spec) => (spec.functionType === 'HttpAction' ? `${spec.method} ${spec.path}` : (spec.identifier ?? '').replace(/\.js:/, ':'))
const isPublic = (spec: Spec) => spec.functionType === 'HttpAction' || spec.visibility?.kind === 'public'
const fields = (spec: Spec) => (spec.args?.type === 'object' && spec.args.value ? spec.args.value : null)
const list = (names: string[], most = 8) => `${names.slice(0, most).map((name) => `\`${name}\``).join(', ')}${names.length > most ? ` and ${names.length - most} more` : ''}`
const plural = (count: number, word: string) => `${count} ${count === 1 ? word : word === 'index' ? 'indexes' : `${word}s`}`
const tableOf = (index: string) => index.split('.')[0]

/** `set` holds the names of the environment variables the instance has. */
export function compareCode(live: Code, next: Code, set: ReadonlySet<string>): RehearsalFinding[] {
  const found: RehearsalFinding[] = []
  const before = new Map(live.functions.map((spec) => [nameOf(spec), spec]))
  const after = new Map(next.functions.map((spec) => [nameOf(spec), spec]))
  const gone = [...before].filter(([name, spec]) => isPublic(spec) && !(after.get(name) && isPublic(after.get(name)!))).map(([name]) => name)
  if (gone.length) found.push({ level: 'warn', text: `${plural(gone.length, 'public function')} would be gone, and apps that call ${gone.length === 1 ? 'it' : 'them'} would fail: ${list(gone)}.` })
  const stricter: string[] = []
  const narrower: string[] = []
  for (const [name, spec] of after) {
    const old = before.get(name)
    if (!old || !isPublic(spec) || !isPublic(old)) continue
    const [was, is] = [fields(old), fields(spec)]
    if (!was || !is) continue
    for (const [arg, { optional }] of Object.entries(is)) if (!optional && (!was[arg] || was[arg].optional)) stricter.push(`${name} (${arg})`)
    for (const arg of Object.keys(was)) if (!is[arg]) narrower.push(`${name} (${arg})`)
  }
  if (stricter.length) found.push({ level: 'warn', text: `Arguments that would become required, so installed apps that leave them out would fail: ${list(stricter)}.` })
  if (narrower.length) found.push({ level: 'warn', text: `Arguments that would no longer be accepted, so installed apps that send them would fail: ${list(narrower)}.` })
  const missing = next.env.filter((name) => !live.env.includes(name) && !set.has(name))
  if (missing.length) found.push({ level: 'warn', text: `The new code reads settings this instance does not have: ${list(missing, 12)}.` })
  const dropped = live.indexes.filter((index) => !next.indexes.includes(index))
  if (dropped.length) found.push({ level: 'warn', text: `${plural(dropped.length, 'index')} would be deleted: ${list(dropped)}.` })
  const added = next.indexes.filter((index) => !live.indexes.includes(index))
  const tables = [...new Set(added.map(tableOf))].filter((table) => !live.indexes.some((index) => tableOf(index) === table))
  if (added.length) found.push({ level: 'info', text: `${plural(added.length, 'index')} would be added${tables.length ? `, with new tables ${list(tables, 20)}` : ''}.` })
  const fresh = [...after.keys()].filter((name) => !before.has(name))
  if (fresh.length) found.push({ level: 'info', text: `${plural(fresh.length, 'function')} would be new: ${list(fresh)}.` })
  return found
}

const PROVIDED = new Set(['CONVEX_CLOUD_URL', 'CONVEX_SITE_URL', 'NODE_ENV'])
/** The names of the settings some code reads. */
export function envNames(sources: string[]): string[] {
  const names = new Set<string>()
  for (const source of sources) for (const [, dotted, quoted] of source.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]*)|\[["']([A-Z][A-Z0-9_]*)["']\])/g)) names.add(dotted ?? quoted)
  return [...names].filter((name) => !PROVIDED.has(name)).sort()
}

/** Something of the same kind as a real setting, so code that reads it starts, without the setting itself. */
export function standIn(value: string): string {
  if (/^(true|false|on|off|yes|no|\d{1,4})$/i.test(value)) return value
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return `${value.split('://')[0]}://rehearsal.invalid`
  if (/^\S+@\S+\.\S+$/.test(value)) return 'rehearsal@rehearsal.invalid'
  return 'rehearsal'
}

/** Why a push failed. A schema error quotes the document that does not fit, which is someone's data: only the table, the
 *  field and the rule are kept. */
export function scrubSchemaError(text: string): string {
  const plain = text.replace(/\x1b\[[0-9;]*m/g, '')
  const from = plain.lastIndexOf('✖')
  const lines = (from >= 0 ? plain.slice(from + 1) : plain).split('\n').map((line) => line.trim())
  const kept: string[] = []
  for (const line of lines) {
    if (/^(Object|Value|Validator):/.test(line)) break
    if (line && !/^(at |node:|[-▌✔{}[\]])/.test(line)) kept.push(line.replace(/ with ID "[^"]*"/, ''))
  }
  return kept.join(' ').replace(/\{[^{}]*\}/g, '{…}').replace(/"[^"]{40,}"/g, '"…"').slice(0, 500)
}
