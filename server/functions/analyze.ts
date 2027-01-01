// Finds why a Convex function reads so much, from the code the backend runs. Pure: source in, facts out.
// It names tables, indexes, fields and line numbers, and never returns the source itself.
import { type AnyNode, parse } from 'acorn'
import type { Cause } from '../../shared/functions'

export type Module = { path: string; source: string; sourceMap?: string | null }
export type Index = { table: string; name: string; fields: string[] }
type Unit = { path: string; source: string; map: string | null; ast: any; imports: Map<string, { from: string; name: string }>; exports: Map<string, string>; locals: Map<string, any> }
type Read = {
  table: string
  index: string | null
  // Fields fixed by the index range with .eq(), and the one it cuts with .gt() and the like.
  bound: string[]
  ranged: string[]
  search: boolean
  filtered: boolean
  end: 'collect' | 'take' | 'first' | 'unique' | 'paginate' | 'loop' | 'other'
  use: 'count' | 'narrow' | 'all'
  // Fields compared directly, which an index can do, and those passed to a function, which it cannot.
  fields: string[]
  computed: string[]
  limit: number | null
  repeated: boolean
  file: string | null
  line: number | null
}

const DEPTH = 4
const isNode = (value: any): value is any => Boolean(value) && typeof value === 'object' && typeof value.type === 'string'
const childrenOf = (node: any) =>
  Object.entries(node).flatMap(([key, value]) => (key === 'parent' ? [] : Array.isArray(value) ? value.filter(isNode) : isNode(value) ? [value] : [])) as any[]
function visit(node: any, see: (node: any) => void | false) {
  if (see(node) === false) return
  for (const child of childrenOf(node)) visit(child, see)
}
const isFunction = (node: any) => ['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration'].includes(node?.type)
const methodOf = (node: any): string | null => (node?.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed ? node.callee.property.name : null)
const text = (node: any): string | null => (node?.type === 'Literal' && typeof node.value === 'string' ? node.value : node?.type === 'TemplateLiteral' && node.quasis.length === 1 ? node.quasis[0].value.cooked : null)

const resolvePath = (from: string, to: string) => new URL(to, `file:///${from}`).pathname.slice(1)

function readUnit(module: Module): Unit {
  const ast: any = parse(module.source, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true }) as AnyNode
  const unit: Unit = { path: module.path, source: module.source, map: module.sourceMap ?? null, ast, imports: new Map(), exports: new Map(), locals: new Map() }
  const declare = (statement: any) => {
    if (statement?.type === 'FunctionDeclaration' && statement.id) unit.locals.set(statement.id.name, statement)
    if (statement?.type === 'VariableDeclaration') for (const entry of statement.declarations) if (entry.id.type === 'Identifier' && entry.init) unit.locals.set(entry.id.name, entry.init)
  }
  const nameOf = (node: any) => node.name ?? node.value
  for (const statement of ast.body) {
    declare(statement)
    if (statement.type === 'ImportDeclaration' && String(statement.source.value).startsWith('.'))
      for (const spec of statement.specifiers) if (spec.type === 'ImportSpecifier') unit.imports.set(spec.local.name, { from: resolvePath(module.path, statement.source.value), name: nameOf(spec.imported) })
    if (statement.type === 'ExportNamedDeclaration') {
      declare(statement.declaration)
      if (statement.declaration?.type === 'VariableDeclaration') for (const entry of statement.declaration.declarations) if (entry.id.type === 'Identifier') unit.exports.set(entry.id.name, entry.id.name)
      if (statement.declaration?.type === 'FunctionDeclaration') unit.exports.set(statement.declaration.id.name, statement.declaration.id.name)
      for (const spec of statement.specifiers) {
        const exported = nameOf(spec.exported)
        if (statement.source) unit.imports.set(`export ${exported}`, { from: resolvePath(module.path, statement.source.value), name: nameOf(spec.local) })
        unit.exports.set(exported, statement.source ? `export ${exported}` : nameOf(spec.local))
      }
    }
    if (statement.type === 'ExportDefaultDeclaration') {
      const target = statement.declaration
      unit.exports.set('default', target.type === 'Identifier' ? target.name : 'default')
      if (target.type !== 'Identifier') unit.locals.set('default', target)
    }
  }
  visit(ast, (node) => {
    for (const child of childrenOf(node)) child.parent = node
  })
  return unit
}

const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
// Where a position in the bundled code came from, read from its source map.
export function originalPosition(map: string | null, line: number, column: number): { file: string; line: number } | null {
  if (!map) return null
  let parsed: { sources?: string[]; mappings?: string }
  try {
    parsed = JSON.parse(map)
  } catch {
    return null
  }
  let source = 0
  let original = 0
  let best: { file: string; line: number } | null = null
  for (const [index, row] of (parsed.mappings ?? '').split(';').entries()) {
    if (index >= line) break
    let generated = 0
    for (const segment of row ? row.split(',') : []) {
      const values: number[] = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = DIGITS.indexOf(char)
        value += (digit & 31) << shift
        if (digit & 32) shift += 5
        else {
          values.push(value & 1 ? -(value >> 1) : value >> 1)
          value = shift = 0
        }
      }
      generated += values[0]
      if (values.length < 4) continue
      source += values[1]
      original += values[2]
      if (index === line - 1 && generated <= column && parsed.sources?.[source] !== undefined) best = { file: parsed.sources[source].replace(/^(\.\.\/)+/, ''), line: original + 1 }
    }
  }
  return best
}

function place(unit: Unit, offset: number) {
  const before = unit.source.slice(0, offset)
  return originalPosition(unit.map, before.split('\n').length, offset - before.lastIndexOf('\n') - 1)
}

const BOUNDS = new Set(['eq', 'gt', 'gte', 'lt', 'lte'])
const LOOPS = new Set(['ForStatement', 'ForOfStatement', 'ForInStatement', 'WhileStatement', 'DoWhileStatement'])
const ITERATORS = new Set(['map', 'forEach', 'flatMap', 'filter', 'reduce'])

type Tested = Pick<Read, 'fields' | 'computed'>
const KEEPS = ['push', 'set', 'add', 'unshift']

function fieldsIn(tests: any[], row: string): Tested {
  const fields = new Set<string>()
  const computed = new Set<string>()
  const walk = (node: any, called: boolean) => {
    // Bundling folds `if (test) list.push(row)` into one expression; what is kept says nothing about the test.
    if (KEEPS.includes(methodOf(node) ?? '')) return
    if (node.type === 'MemberExpression' && !node.computed && node.object.type === 'Identifier' && node.object.name === row) return void (called ? computed : fields).add(node.property.name)
    for (const child of childrenOf(node)) walk(child, called || node.type === 'CallExpression')
  }
  for (const test of tests) walk(test, false)
  return { fields: [...fields], computed: [...computed].filter((field) => !fields.has(field)) }
}

// The fields of a row that decide whether a loop keeps it.
function testedIn(scope: any, row: string): Tested {
  const tests: any[] = []
  visit(scope, (node) => {
    if (node.type === 'IfStatement' || node.type === 'ConditionalExpression') tests.push(node.test)
    if (node.type === 'LogicalExpression') tests.push(node.left)
  })
  return fieldsIn(tests, row)
}

function useOfLoop(loop: any): Pick<Read, 'use'> & Tested {
  const row = loop.left.type === 'VariableDeclaration' ? loop.left.declarations[0].id : loop.left
  let tallies = false
  let keeps = false
  visit(loop.body, (node) => {
    if (node.type === 'UpdateExpression' || (node.type === 'AssignmentExpression' && node.operator !== '=')) tallies = true
    if (node.type === 'AwaitExpression' || node.type === 'YieldExpression' || (node.type === 'ReturnStatement' && node.argument) || KEEPS.includes(methodOf(node) ?? '')) keeps = true
  })
  const tested = row.type === 'Identifier' ? testedIn(loop.body, row.name) : { fields: [], computed: [] }
  return { use: tallies && !keeps ? 'count' : tested.fields.length || tested.computed.length ? 'narrow' : 'all', ...tested }
}

function useOfRows(end: any): Pick<Read, 'use'> & Tested {
  let node = end.parent
  while (node && ['AwaitExpression', 'ParenthesizedExpression', 'ChainExpression'].includes(node.type)) node = node.parent
  if (node?.type === 'MemberExpression' && !node.computed) {
    if (node.property.name === 'length') return { use: 'count', fields: [], computed: [] }
    const call = node.parent
    if (['filter', 'find', 'some', 'every'].includes(node.property.name) && call?.type === 'CallExpression') {
      const test = call.arguments[0]
      const row = isFunction(test) && test.params[0]?.type === 'Identifier' ? test.params[0].name : null
      return { use: 'narrow', ...(row ? fieldsIn([test.body], row) : { fields: [], computed: [] }) }
    }
  }
  return { use: 'all', fields: [], computed: [] }
}

function numberOf(unit: Unit, node: any, hops = 0): number | null {
  if (!node || hops > 6) return null
  if (node.type === 'Literal') return typeof node.value === 'number' ? node.value : null
  if (node.type === 'Identifier') return numberOf(unit, unit.locals.get(node.name), hops + 1)
  if (node.type !== 'BinaryExpression') return null
  const left = numberOf(unit, node.left, hops + 1)
  const right = numberOf(unit, node.right, hops + 1)
  if (left === null || right === null) return null
  return node.operator === '+' ? left + right : node.operator === '-' ? left - right : node.operator === '*' ? left * right : null
}

function isRepeated(node: any, top: any): boolean {
  for (let at = node, up = node.parent; at !== top && up; at = up, up = up.parent) {
    // The list a loop walks is read once; only its body repeats.
    if (LOOPS.has(up.type) && at === up.body) return true
    if (isFunction(at) && up.type === 'CallExpression' && ITERATORS.has(methodOf(up) ?? '') && up.arguments[0] === at) return true
  }
  return false
}

function readOf(unit: Unit, query: any, top: any): Read {
  const read: Read = { table: text(query.arguments[0])!, index: null, bound: [], ranged: [], search: false, filtered: false, end: 'other', use: 'all', fields: [], computed: [], limit: null, repeated: isRepeated(query, top), file: null, line: null }
  let node = query
  while (node.parent?.type === 'MemberExpression' && node.parent.object === node && node.parent.parent?.type === 'CallExpression' && node.parent.parent.callee === node.parent) {
    node = node.parent.parent
    const method = methodOf(node)
    if (method === 'withIndex') {
      read.index = text(node.arguments[0])
      // A chain nests from the outside in, so the last call is met first.
      if (node.arguments[1])
        visit(node.arguments[1], (inner) => {
          const field = BOUNDS.has(methodOf(inner) ?? '') ? text(inner.arguments[0]) : null
          if (field) (methodOf(inner) === 'eq' ? read.bound : read.ranged).unshift(field)
        })
    } else if (method === 'withSearchIndex') read.search = true
    else if (method === 'filter') {
      read.filtered = true
      visit(node.arguments[0], (inner) => void (methodOf(inner) === 'field' && text(inner.arguments[0]) && read.fields.push(text(inner.arguments[0])!)))
    } else if (method === 'collect' || method === 'take' || method === 'first' || method === 'unique' || method === 'paginate') {
      read.end = method
      if (method === 'take') read.limit = numberOf(unit, node.arguments[0])
      break
    }
  }
  if (read.end === 'collect') {
    const { use, fields, computed } = useOfRows(node)
    read.use = use
    read.fields.push(...fields)
    read.computed = computed
  } else if (node.parent?.type === 'ForOfStatement' && node.parent.right === node) {
    read.end = 'loop'
    const { use, fields, computed } = useOfLoop(node.parent)
    read.use = use
    read.fields.push(...fields)
    read.computed = computed
  }
  read.fields = [...new Set(read.fields)]
  const at = place(unit, query.callee.property.start)
  if (at) (read.file = at.file), (read.line = at.line)
  return read
}

export function createAnalyzer(modules: Module[]) {
  const byPath = new Map(modules.map((module) => [module.path, module]))
  const units = new Map<string, Unit | null>()
  const unitOf = (path: string): Unit | null => {
    if (!units.has(path)) {
      const module = byPath.get(path)
      let unit: Unit | null = null
      try {
        unit = module ? readUnit(module) : null
      } catch {}
      units.set(path, unit)
    }
    return units.get(path)!
  }
  function follow(unit: Unit | null, name: string, hops = 0): { unit: Unit; node: any } | null {
    if (!unit || hops > 8) return null
    const imported = unit.imports.get(name)
    if (imported) {
      const target = unitOf(imported.from)
      const local = target?.exports.get(imported.name)
      return target && local ? follow(target, local, hops + 1) : null
    }
    const node = unit.locals.get(name)
    return node?.type === 'Identifier' ? follow(unit, node.name, hops + 1) : node ? { unit, node } : null
  }

  /** Every table read `path:name` can make, with those of the helpers it calls. Null when its code is not here. */
  function reads(name: string): { file: string | null; line: number | null; reads: Read[] } | null {
    const split = name.lastIndexOf(':')
    const entry = unitOf(`${split < 0 ? name : name.slice(0, split)}.js`)
    const local = entry?.exports.get(split < 0 ? 'default' : name.slice(split + 1))
    const found = local ? follow(entry, local) : null
    if (!found) return null
    let top = found.node
    if (top.type === 'CallExpression') {
      const options = top.arguments.find((arg: any) => arg.type === 'ObjectExpression')
      top = options?.properties.find((prop: any) => (prop.key?.name ?? prop.key?.value) === 'handler') ?? top.arguments.find(isFunction) ?? top
      if (top.type === 'Property') top = top.value
      if (top.type === 'Identifier') top = follow(found.unit, top.name)?.node ?? top
    }
    const list = new Map<any, Read>()
    // A helper first met outside a loop is walked once more when a loop calls it.
    const seen = new Map<any, boolean>()
    const walk = (unit: Unit, node: any, depth: number, repeated: boolean) => {
      if (seen.get(node) === true || seen.get(node) === repeated) return
      seen.set(node, repeated)
      visit(node, (inner) => {
        if (inner.type !== 'CallExpression') return
        if (methodOf(inner) === 'query' && text(inner.arguments[0])) {
          const read = readOf(unit, inner, node)
          list.set(inner, { ...read, repeated: read.repeated || repeated || Boolean(list.get(inner)?.repeated) })
        } else if (inner.callee.type === 'Identifier' && depth < DEPTH) {
          const helper = follow(unit, inner.callee.name)
          if (helper && isFunction(helper.node)) walk(helper.unit, helper.node, depth + 1, repeated || isRepeated(inner, node))
        }
      })
    }
    walk(found.unit, top, 0, false)
    const at = place(found.unit, top.start)
    return { file: at?.file ?? null, line: at?.line ?? null, reads: [...list.values()] }
  }
  return { reads }
}

const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)
const code = (name: string) => `\`${name}\``
const whole = (value: number) => value.toLocaleString('en-US')

const BIG = 500

// The index there is that narrows by the most of what the code checks. Fields can only be matched from the first on.
function fitting(indexes: Index[], bound: string[], missing: string[]) {
  const wanted = new Set([...bound, ...missing])
  const fits = indexes.flatMap((index) => {
    const end = index.fields.findIndex((field) => !wanted.has(field))
    const fields = end < 0 ? index.fields : index.fields.slice(0, end)
    const gained = fields.filter((field) => missing.includes(field)).length
    // It has to start where the present one does, or it reads other people's rows.
    return gained && (!bound.length || fields[0] === bound[0]) ? [{ name: index.name, fields, gained, rest: [...wanted].filter((field) => !fields.includes(field)) }] : []
  })
  return fits.sort((a, b) => b.gained - a.gained || b.fields.length - a.fields.length)[0] ?? null
}

/**
 * What to change, the most expensive read first, for a function measured at `docsPerRun`. Confirmed means the rows
 * these reads can return add up to what was measured, so nothing else of size is going on.
 */
export function causesOf(reads: Read[], indexes: Index[], rows: Record<string, number>, docsPerRun: number): { causes: Cause[]; confirmed: boolean } {
  let explained = 0
  const causes = reads.flatMap((read): (Cause & { cost: number })[] => {
    const size = rows[read.table] ?? null
    const unbounded = read.end === 'collect' || read.end === 'loop'
    const scans = read.filtered && !read.bound.length && !read.search
    const most = read.end === 'take' && read.limit !== null ? Math.min(size ?? read.limit, read.limit) : size
    const large = (read.end === 'take' || read.end === 'paginate') && !read.repeated && (most === null || most >= BIG) && docsPerRun >= BIG
    // A page's size is only known when nothing else is read: then all that was measured is the page.
    if (unbounded || large) explained += read.end !== 'paginate' ? (most ?? 0) : reads.length === 1 ? docsPerRun : 0
    if (!unbounded && !scans && !read.repeated && !large) return []
    if (size !== null && size < (read.repeated ? 20 : 100)) return []
    const table = `${code(read.table)}${size === null ? '' : ` (${whole(size)} rows)`}`
    const through = read.index ? ` through ${code(read.index)}` : ''
    const missing = read.fields.filter((field) => !read.bound.includes(field) && !read.ranged.includes(field) && !field.startsWith('_'))
    const ready = missing.length ? fitting(indexes.filter((index) => index.table === read.table && index.name !== read.index), read.bound, missing) : null
    // Fields matched exactly come first in an index, and the one cut by a range last.
    const suggested = [...read.bound, ...missing.slice(0, 2), ...read.ranged]
    const byIndex = ready
      ? `The index ${code(ready.name)} already covers ${list(ready.fields.map(code))}: read through it instead${ready.rest.length ? `, and check ${list(ready.rest.map(code))} on what is left` : ''}.`
      : missing.length
        ? `Add an index on ${list(suggested.map(code))}, in that order, and ask for exactly the rows you keep.`
        : read.computed.length
          ? `A function decides on ${list(read.computed.map(code))}, which no index can do. Store its answer as a field when the row is written, and index that.`
          : ''
    const at = { table: read.table, rows: size, file: read.file, line: read.line }
    const cost = (most ?? BIG) * (read.repeated ? 3 : 1) * (read.bound.length ? 0.8 : 1)
    if (large && read.end === 'paginate')
      return [{ ...at, cost, kind: 'page', what: `Loads ${table} in pages of thousands of rows${read.index || read.search ? '' : ', without an index'}. The caller sets the page size.`, fix: 'Ask for fewer rows per page. If the app loads every page to search or filter, do that in the query with a search index or .withIndex().' }]
    if (large) return [{ ...at, cost: cost * 0.8, kind: 'large-take', what: `Takes ${read.limit === null ? 'many' : `up to ${whole(read.limit)}`} rows of ${table} at a time${through}.`, fix: 'If it only shows totals, store them already added up (per day instead of per hour, for example).' }]
    if (read.use === 'count' && unbounded)
      return [{ ...at, cost, kind: 'count', what: `Counts rows by reading every one of them from ${table}${through}.`, fix: `Keep the totals in a small document and change them in the mutations that write ${code(read.table)}, or use the @convex-dev/aggregate component. Convex has no cheap count.` }]
    if (!read.index && !read.search && (unbounded || scans))
      return [{ ...at, cost: cost * 1.2, kind: 'table-scan', what: `Reads the whole ${table} table${read.filtered ? ', then filters it' : ''}.`, fix: byIndex || 'Use .withIndex() to read only the rows it needs, or .take() a fixed number.' }]
    if (read.filtered || (read.use === 'narrow' && unbounded))
      return [{ ...at, cost, kind: 'filter', what: `Reads ${table}${through}, then drops rows${missing.length ? ` by ${list(missing.map(code))}` : ''}. Dropped rows still count as read.`, fix: byIndex || 'Move the condition into the index range.' }]
    if (read.repeated)
      return [{ ...at, cost: cost * 0.5, kind: 'per-row', what: `Runs a query on ${table} once for each row of another list.`, fix: 'Read the related rows once and group them, or copy the few fields it needs onto the first table.' }]
    return [{ ...at, cost: cost * 0.7, kind: 'unbounded', what: `Reads every matching row of ${table}${through}, with no limit.`, fix: 'Paginate, or .take() what the screen shows.' }]
  })
  const seen = new Set<string>()
  const top = causes
    .sort((a, b) => b.cost - a.cost)
    .filter((cause) => {
      const key = `${cause.kind}|${cause.table}|${cause.file}|${cause.line}`
      return seen.has(key) ? false : (seen.add(key), true)
    })
    .slice(0, 4)
    .map(({ cost: _cost, ...cause }) => cause)
  return { causes: top, confirmed: top.length > 0 && docsPerRun >= BIG && explained >= docsPerRun * 0.85 && explained <= docsPerRun * 1.2 }
}
