// Reads each backend's own record of finished function runs and keeps totals per function and hour. For functions
// that stand out it reads the deployed code to find out why, and it compares every function across a deploy.
// The record also carries the app's log lines and its users' request ids. Neither is kept, nor is any source code.
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { changeOf, count, type Diagnosis, emptyTally, findingsOf, type FunctionKind, type FunctionRange, type FunctionSource, type FunctionsView, type FunctionView, isFunctionRange, limitForecast, merge, oftenOf, percentile, type TableIndex, type Tally } from '../../shared/functions'
import { saveFile } from '../services/save'
import { causesOf, createAnalyzer, type Module } from './analyze'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const SPAN: Record<FunctionRange, number> = { '24h': DAY, '7d': 7 * DAY }
const KEEP_HOURS = 48
const KEEP_DAYS = 30
const SAVE_EVERY = 5 * 60_000
const CODE_EVERY = 5 * 60_000
const DIAGNOSE_RETRY = HOUR
const COMPARE_FOR = 7 * DAY
const MAX_CODE_BYTES = 100 * 1024 * 1024
// A backend keeps its last 1,000 runs in memory. A full answer after an earlier read means some were missed.
const BUFFER = 1000
const KINDS: FunctionKind[] = ['Query', 'Mutation', 'Action', 'HttpAction']
// What the dashboard's own query runner calls itself. It is a person trying something, not the app.
const AD_HOC = 'testQuery'
const SELF_STARTED = ['Cron', 'Scheduler']
// Reading a row of settings or a flag is still nothing to do.
const FEW_DOCS = 2

type Tallies = Record<string, Tally>
type Deploy = { at: number; before: Tallies; since: Tallies }
type Stored = { version: 1; cursor: number; missedAt: number | null; hours: Record<string, Tallies>; days: Record<string, Tallies>; errors: Record<string, { at: number; text: string }>; build: string | null; deploy: Deploy | null; told: Record<string, number>; autoSince?: number }
type Book = Stored & { readAt: number | null; problem: string | null; dirty: boolean; savedAt: number; codeAt: number; busy: Map<string, boolean>; diagnoses: Map<string, Diagnosis | null>; diagnoseAfter: number }
export type FunctionInstance = { uuid: string; name: string; url: string | null; stopped: boolean; healthy: boolean }
export type FunctionDeps = {
  dataDir: string
  enabled: boolean
  fleet: () => FunctionInstance[]
  adminKey: (uuid: string) => Promise<string>
  // Rows per table, from the newest backup.
  rows: (uuid: string) => Promise<Record<string, number>>
  record: (level: 'info' | 'warn', instance: string, text: string) => unknown
  redact: (text: string) => string
  waitMs?: number
  codeEveryMs?: number
  now?: () => number
}

const fresh = (): Book => ({ version: 1, cursor: 0, missedAt: null, hours: {}, days: {}, errors: {}, build: null, deploy: null, told: {}, readAt: null, problem: null, dirty: false, savedAt: 0, codeAt: 0, busy: new Map(), diagnoses: new Map(), diagnoseAfter: 0 })
const keyOf = (kind: string, component: string | null, name: string) => `${kind}|${component ?? ''}|${name}`
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const addAll = (into: Tallies, from: Tallies) => {
  for (const [key, tally] of Object.entries(from)) into[key] = merge(into[key] ?? emptyTally(), tally)
  return into
}

export function createFunctions(deps: FunctionDeps) {
  const now = deps.now ?? Date.now
  const dir = join(deps.dataDir, 'functions')
  const books = new Map<string, Book>()
  const fileOf = (uuid: string) => join(dir, `${uuid}.json`)
  let reading: Promise<void> | null = null
  // One app's code can take 100 MB to hold and parse, so they are read one after another.
  let diagnosing: Promise<unknown> = Promise.resolve()

  async function load() {
    if (!deps.enabled) return
    await mkdir(dir, { recursive: true })
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.json')) continue
      const path = join(dir, name)
      // An instance that is gone is no longer read, so its file stops changing.
      if (now() - (await stat(path)).mtimeMs > KEEP_DAYS * DAY) {
        await rm(path, { force: true })
        continue
      }
      const saved = JSON.parse(await readFile(path, 'utf8').catch(() => 'null')) as Stored | null
      if (saved?.version === 1) books.set(name.slice(0, -5), { ...fresh(), ...saved })
    }
  }

  async function save(uuid: string, book: Book) {
    const { version, cursor, missedAt, hours, days, errors, build, deploy, told, autoSince } = book
    book.dirty = false
    book.savedAt = now()
    // The cursor is saved with the totals it covers, so a restart neither counts a run twice nor skips one.
    await saveFile(fileOf(uuid), JSON.stringify({ version, cursor, missedAt, hours, days, errors, build, deploy, told, autoSince } satisfies Stored))
  }

  function prune(book: Book) {
    const at = now()
    for (const [start, tallies] of Object.entries(book.hours)) {
      if (at - Number(start) < KEEP_HOURS * HOUR) continue
      addAll((book.days[Math.floor(Number(start) / DAY) * DAY] ??= {}), tallies)
      delete book.hours[start]
    }
    for (const start of Object.keys(book.days)) if (at - Number(start) >= KEEP_DAYS * DAY) delete book.days[start]
    for (const [key, error] of Object.entries(book.errors)) if (at - error.at >= 8 * DAY) delete book.errors[key]
  }

  function totals(book: Book, from: number): Tallies {
    const all: Tallies = {}
    for (const [buckets, span] of [[book.hours, HOUR], [book.days, DAY]] as const)
      for (const [start, tallies] of Object.entries(buckets)) if (Number(start) + span > from) addAll(all, tallies)
    return all
  }

  // Whether a run did anything, counting what it called: those finish first and name it as their parent. Null when that
  // cannot be told, as for an action that called no function: what it asked of other services is not on record.
  function noteWork(book: Book, entry: any): boolean | null {
    if (entry?.kind !== 'Completion' || !entry.executionId) return null
    const usage = entry.usageStats ?? {}
    const called = book.busy.get(entry.executionId)
    book.busy.delete(entry.executionId)
    const wrote = Number(usage.databaseWriteDocuments) > 0 || Number(usage.storageWriteBytes) > 0 || Number(usage.storageReadBytes) > 0
    const own = Boolean(entry.error) || wrote || Number(usage.databaseReadDocuments) > FEW_DOCS
    const worked = own || called === true
    if (entry.parentExecutionId) {
      book.busy.set(entry.parentExecutionId, worked || book.busy.get(entry.parentExecutionId) === true)
      // A parent that never finished stays here, so the oldest go.
      if (book.busy.size > 5000) book.busy.delete(book.busy.keys().next().value!)
    }
    return !worked && entry.udfType === 'Action' && called === undefined ? null : worked
  }

  function take(book: Book, entries: any[]) {
    // Totals from before runs were told apart by who started them would make the pace look slower.
    book.autoSince ??= Math.min(now(), ...entries.map((entry) => Number(entry?.timestamp) * 1000).filter((at) => at > now() - DAY))
    for (const entry of entries) {
      const worked = noteWork(book, entry)
      if (entry?.kind !== 'Completion' || !KINDS.includes(entry.udfType) || !entry.identifier || entry.identifier === AD_HOC) continue
      const at = Number(entry.timestamp) * 1000
      if (!Number.isFinite(at) || now() - at >= 7 * DAY) continue
      const key = keyOf(entry.udfType, entry.componentPath || null, String(entry.identifier).slice(0, 200))
      const conflict = Boolean(entry.occInfo)
      const error = Boolean(entry.error) && !conflict
      const run = { cached: entry.cachedResult === true, error, conflict, ms: Number(entry.executionTime) * 1000 || 0, docs: Number(entry.usageStats?.databaseReadDocuments) || 0, bytes: Number(entry.usageStats?.databaseReadBytes) || 0, auto: SELF_STARTED.includes(entry.caller), idle: worked === false }
      const hour = (book.hours[Math.floor(at / HOUR) * HOUR] ??= {})
      count((hour[key] ??= emptyTally()), run)
      if (book.deploy && at >= book.deploy.at) count((book.deploy.since[key] ??= emptyTally()), run)
      if (error) book.errors[key] = { at, text: deps.redact(String(entry.error).split('\n')[0]).slice(0, 240) }
    }
  }

  const post = async (inst: FunctionInstance, path: string) =>
    fetch(`${inst.url}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adminKey: await deps.adminKey(inst.uuid), version: '1.52.0' }), signal: AbortSignal.timeout(30_000) })

  // The code can change from the panel, the CLI or CI, so the backend itself is asked what it runs.
  async function noteCode(inst: FunctionInstance, book: Book) {
    if (now() - book.codeAt < (deps.codeEveryMs ?? CODE_EVERY)) return
    book.codeAt = now()
    const res = await post(inst, 'get_config_hashes')
    if (!res.ok) return
    const { moduleHashes } = (await res.json()) as { moduleHashes?: { path: string; hash: string }[] }
    if (!Array.isArray(moduleHashes) || !moduleHashes.length) return
    const build = createHash('sha256').update(moduleHashes.map((entry) => `${entry.path}:${entry.hash}`).sort().join('\n')).digest('hex').slice(0, 16)
    if (build === book.build) return
    if (book.build) book.deploy = { at: now(), before: totals(book, now() - DAY), since: {} }
    book.build = build
    book.dirty = true
    book.diagnoses.clear()
    book.diagnoseAfter = 0
  }

  async function read(inst: FunctionInstance) {
    const book = books.get(inst.uuid) ?? books.set(inst.uuid, fresh()).get(inst.uuid)!
    try {
      const res = await fetch(`${inst.url}/api/app_metrics/stream_udf_execution?cursor=${book.cursor}`, { headers: { authorization: `Convex ${await deps.adminKey(inst.uuid)}` }, signal: AbortSignal.timeout(deps.waitMs ?? 8000) })
      if (!res.ok) throw new Error(res.status === 404 ? 'This Convex version does not report its function runs' : `The backend answered ${res.status}`)
      const { entries, newCursor } = (await res.json()) as { entries?: unknown; newCursor?: unknown }
      if (!Array.isArray(entries) || typeof newCursor !== 'number') throw new Error('The backend answered in a form this panel does not know')
      if (book.cursor && entries.length >= BUFFER) book.missedAt = now()
      take(book, entries)
      book.cursor = newCursor
      book.dirty ||= entries.length > 0
      book.problem = null
      book.readAt = now()
    } catch (error) {
      // With nothing new to report the backend holds the request open, so running out of time means "quiet".
      if ((error as Error).name === 'TimeoutError') {
        book.problem = null
        book.readAt = now()
      } else book.problem = deps.redact((error as Error).message).slice(0, 200)
    }
    prune(book)
    if (!book.problem) {
      // After the runs, so those that finished under the old code are counted as the old code's.
      await noteCode(inst, book).catch(() => {})
      diagnosing = diagnosing.then(() => diagnose(inst, book)).catch(() => (book.diagnoseAfter = now() + DIAGNOSE_RETRY))
      await diagnosing
      tell(inst, book)
    }
    if (book.dirty && now() - book.savedAt >= SAVE_EVERY) await save(inst.uuid, book)
  }

  // Fetches the deployed code only when a function stands out that this build has no answer for yet.
  async function diagnose(inst: FunctionInstance, book: Book) {
    if (now() < book.diagnoseAfter) return
    const wanted = functionsOf(inst, book, now() - DAY).filter((fn) => !fn.component && (fn.kind === 'Query' || fn.kind === 'Mutation') && fn.findings.some((finding) => ['worse', 'limit', 'reads', 'slow'].includes(finding.kind)) && !book.diagnoses.has(fn.name))
    if (!wanted.length) return
    const config = await post(inst, 'get_config')
    if (!config.ok || Number(config.headers.get('content-length')) > MAX_CODE_BYTES) throw new Error('The deployed code could not be read')
    const { modules } = (await config.json()) as { modules: Module[] }
    const indexed = await fetch(`${inst.url}/api/get_indexes`, { headers: { authorization: `Convex ${await deps.adminKey(inst.uuid)}` }, signal: AbortSignal.timeout(15_000) })
    const indexes: TableIndex[] = indexed.ok ? ((await indexed.json()) as { indexes: any[] }).indexes.filter((index) => Array.isArray(index.fields)).map(({ table, name, fields }) => ({ table, name, fields: fields.filter((field: string) => field !== '_creationTime') })) : []
    const rows = await deps.rows(inst.uuid).catch(() => ({}))
    const analyzer = createAnalyzer(modules)
    for (const fn of wanted) {
      const found = analyzer.reads(fn.name)
      const since = book.deploy?.since[keyOf(fn.kind, null, fn.name)]
      const docs = since && since.runs > since.cached ? since.docs / (since.runs - since.cached) : fn.docsPerRun
      const judged = found && causesOf(found.reads, indexes, rows, docs)
      const tables = new Set(judged?.causes.map((cause) => cause.table))
      book.diagnoses.set(fn.name, found && judged ? { file: found.file, line: found.line, ...judged, indexes: indexes.filter((index) => tables.has(index.table)) } : null)
    }
  }

  // One message per function and problem. It may be sent again only after the problem has gone away.
  function tell(inst: FunctionInstance, book: Book) {
    const current = new Set<string>()
    const say = (key: string, level: 'info' | 'warn', text: string) => {
      current.add(key)
      if (book.told[key]) return
      book.told[key] = now()
      book.dirty = true
      void deps.record(level, inst.name, text)
    }
    for (const fn of functionsOf(inst, book, now() - DAY)) {
      const id = keyOf(fn.kind, fn.component, fn.name)
      if (fn.change) say(`${fn.change.level}|${id}|${fn.change.at}`, fn.change.level === 'worse' ? 'warn' : 'info', `${fn.name} got ${fn.change.level} with the last deploy. ${fn.change.text}`)
      for (const finding of fn.findings) if (finding.level === 'error' && finding.kind !== 'worse') say(`${finding.kind}|${id}`, 'warn', `${fn.name}: ${finding.text}`)
    }
    for (const key of Object.keys(book.told)) if (!current.has(key)) delete book.told[key]
  }

  /** Reads every running instance once, three at a time. A call during a read waits for that one. */
  function collect(): Promise<void> {
    if (!deps.enabled) return Promise.resolve()
    return (reading ??= (async () => {
      const waiting = deps.fleet().filter((inst) => inst.url && !inst.stopped && inst.healthy)
      await Promise.all(
        [0, 1, 2].map(async () => {
          for (let inst = waiting.shift(); inst; inst = waiting.shift()) await read(inst).catch((error) => console.error(`Function insights for ${inst!.name}: ${(error as Error).message}`))
        }),
      )
    })().finally(() => (reading = null)))
  }

  function functionsOf(inst: FunctionInstance, book: Book, from: number): FunctionView[] {
    const daily = new Map<number, Tallies>()
    for (const [start, tallies] of [...Object.entries(book.days), ...Object.entries(book.hours)]) {
      const day = Math.floor(Number(start) / DAY) * DAY
      daily.set(day, addAll(daily.get(day) ?? {}, tallies))
    }
    const { deploy } = book
    const starts = [...Object.keys(book.hours), ...Object.keys(book.days)].map(Number)
    const seen = (now() - Math.max(from, book.autoSince ?? now(), Math.min(...starts, now()))) / HOUR
    return Object.entries(totals(book, from)).map(([key, tally]) => {
      const [kind, component, ...rest] = key.split('|')
      const name = rest.join('|')
      const worked = Math.max(1, tally.runs - tally.cached)
      const error = book.errors[key]
      const before = deploy?.before[key]
      const since = deploy?.since[key]
      // Once the new code has run enough it is judged alone, or a fixed function would look broken for a day.
      const findings = findingsOf(kind as FunctionKind, component || null, since && since.runs - since.cached >= 5 ? since : tally)
      // The hours the panel has seen, so a new panel or a new deploy is not judged by a day it did not watch.
      const often = since && now() - deploy!.at >= HOUR ? oftenOf(kind as FunctionKind, component || null, since, (now() - deploy!.at) / HOUR) : oftenOf(kind as FunctionKind, component || null, tally, seen)
      if (often) findings.push(often)
      const change = deploy && before && since && !component && now() - deploy.at < COMPARE_FOR ? changeOf(before, since, deploy.at) : null
      if (change?.level === 'worse') findings.unshift({ kind: 'worse', level: 'error', text: `Worse since the last deploy. ${change.text}`, fix: 'Compare what that deploy changed in this function.' })
      if (!component && (kind === 'Query' || kind === 'Mutation') && !findings.some((finding) => finding.kind === 'limit')) {
        const heading = limitForecast([...daily].flatMap(([day, tallies]) => (tallies[key] ? [{ day, tally: tallies[key] }] : [])))
        if (heading) findings.unshift(heading)
      }
      return {
        uuid: inst.uuid,
        instance: inst.name,
        kind: kind as FunctionKind,
        name,
        component: component || null,
        runs: tally.runs,
        cached: tally.cached,
        errors: tally.errors,
        conflicts: tally.conflicts,
        avgMs: tally.ms / worked,
        p95Ms: percentile(tally.times, 0.95),
        totalMs: tally.ms,
        docsPerRun: tally.docs / worked,
        maxDocs: tally.maxDocs,
        totalDocs: tally.docs,
        bytesPerRun: tally.bytes / worked,
        maxBytes: tally.maxBytes,
        lastError: tally.errors && error && error.at >= from ? error : null,
        findings,
        change,
        diagnosis: component ? null : (book.diagnoses.get(name) ?? null),
      }
    })
  }

  function view(range: FunctionRange, uuid?: string): FunctionsView {
    const from = now() - SPAN[range]
    const fleet = deps.fleet().filter((inst) => !uuid || inst.uuid === uuid)
    const sources = fleet.map((inst): FunctionSource => {
      const book = books.get(inst.uuid)
      const starts = book ? [...Object.keys(book.hours), ...Object.keys(book.days)].map(Number) : []
      const state = inst.stopped ? 'stopped' : book?.problem ? 'error' : book?.readAt ? 'ok' : 'waiting'
      return { uuid: inst.uuid, name: inst.name, state, detail: book?.problem ?? null, readAt: book?.readAt ?? null, since: starts.length ? Math.max(from, Math.min(...starts)) : null, partial: Boolean(book?.missedAt && book.missedAt >= from), deployedAt: book?.deploy?.at ?? null }
    })
    const functions = fleet.flatMap((inst) => (books.has(inst.uuid) ? functionsOf(inst, books.get(inst.uuid)!, from) : []))
    return { enabled: deps.enabled, range, generatedAt: now(), sources, functions }
  }

  function handle(method: string, params: URLSearchParams, uuid?: string): Response | null {
    if (method !== 'GET') return null
    const range = params.get('range') ?? '24h'
    return isFunctionRange(range) ? json(view(range, uuid)) : json({ error: 'The range is 24h or 7d' }, 400)
  }

  const flush = () => Promise.all([...books].filter(([, book]) => book.dirty).map(([uuid, book]) => save(uuid, book)))
  return { load, collect, view, handle, flush }
}
