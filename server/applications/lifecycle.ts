// Pure rules for sleeping idle development environments, resource presets and sanitized data refreshes.
// No config, network or disk here, so every rule is unit tested.
import type { Limits } from '../../shared/contracts'
import { bad, looksSecret, type Stage, TABLE_NAME } from './model'

// ---- Sleep: an idle development environment is stopped and started again on request.
export type SleepSettings = {
  enabled: boolean
  idleHours: number
  // Backend CPU, in percent of one core, at or below which a metric sample counts as idle.
  cpuPercent: number
  // Optional prices used only for the savings estimate. Null leaves the estimate in CPU and GB hours.
  pricePerCpuHour: number | null
  pricePerGbHour: number | null
}
export type Power = { state: 'asleep' | 'waking'; since: number; by: string | null; reason: string }
export type SleepSpan = { from: number; to: number | null; limits: Limits }

export const DEFAULT_SLEEP: SleepSettings = { enabled: false, idleHours: 4, cpuPercent: 5, pricePerCpuHour: null, pricePerGbHour: null }

export function parseSleep(input: any, current: SleepSettings = DEFAULT_SLEEP): SleepSettings {
  const pick = <K extends keyof SleepSettings>(key: K) => (input?.[key] === undefined ? current[key] : input[key])
  const price = (value: unknown) => (value === null || value === '' ? null : Number(value))
  const out: SleepSettings = {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : current.enabled,
    idleHours: Number(pick('idleHours')),
    cpuPercent: Number(pick('cpuPercent')),
    pricePerCpuHour: price(pick('pricePerCpuHour')),
    pricePerGbHour: price(pick('pricePerGbHour')),
  }
  if (!Number.isInteger(out.idleHours) || out.idleHours < 1 || out.idleHours > 168) throw bad('Sleep after 1 to 168 idle hours')
  if (!Number.isFinite(out.cpuPercent) || out.cpuPercent <= 0 || out.cpuPercent > 50) throw bad('The idle CPU threshold is above 0 and at most 50 percent of a core')
  for (const value of [out.pricePerCpuHour, out.pricePerGbHour]) if (value !== null && (!Number.isFinite(value) || value < 0 || value > 100)) throw bad('Prices are per hour, from 0 to 100')
  return out
}

// What the panel measured. A sample's cpu is null when it could not be read.
export type ActivityEvidence = { samples: { at: number; cpu: number | null }[]; everySeconds: number; lastDeployAt: number | null }
export type SleepCandidate = { stage: Stage; starting?: boolean; lastWakeAt?: number; power?: Power }
export type InstanceState = { exists: boolean; stopped: boolean | null; healthy: boolean }
export type Verdict = { sleep: true; detail: string } | { sleep: false; reason: string }

// Fails closed: anything missing, unreadable or ambiguous keeps the environment awake.
export function idleVerdict(env: SleepCandidate, instance: InstanceState, evidence: ActivityEvidence | null, settings: SleepSettings, now: number): Verdict {
  const no = (reason: string): Verdict => ({ sleep: false, reason })
  if (env.stage !== 'development') return no(`it is ${env.stage === 'production' ? 'production, which never sleeps' : 'a preview, which expires instead'}`)
  if (env.power) return no(`it is already ${env.power.state}`)
  if (env.starting) return no('provisioning has not finished')
  if (!instance.exists) return no('the instance is not in the fleet')
  if (instance.stopped !== false) return no(instance.stopped ? 'it is already stopped in Coolify' : 'Coolify does not say whether it runs')
  if (!instance.healthy) return no('it is not answering, so automatic restarts own it')
  if (!evidence) return no('no activity was measured')
  const windowMs = settings.idleHours * 3_600_000
  const start = now - windowMs
  if (env.lastWakeAt && env.lastWakeAt > start) return no(`it was woken ${hoursAgo(env.lastWakeAt, now)}`)
  if (evidence.lastDeployAt && evidence.lastDeployAt > start) return no(`code was deployed ${hoursAgo(evidence.lastDeployAt, now)}`)
  const step = Math.max(1, evidence.everySeconds) * 1000
  const samples = evidence.samples.filter((sample) => sample.at > start - step && sample.at <= now).sort((a, b) => a.at - b.at)
  if (!samples.length) return no('no activity was measured in the idle window')
  // Samples must cover the whole window without holes: a gap is time nobody measured.
  if (samples[0].at > start + step * 1.5) return no(`activity was measured only for the last ${hoursAgo(samples[0].at, now).replace(' ago', '')}`)
  if (now - samples[samples.length - 1].at > step * 2.5) return no('the latest activity sample is too old')
  for (let i = 1; i < samples.length; i++) if (samples[i].at - samples[i - 1].at > step * 2.5) return no('activity samples have a gap in the idle window')
  const unknown = samples.filter((sample) => typeof sample.cpu !== 'number' || !Number.isFinite(sample.cpu)).length
  if (unknown) return no(`${unknown} activity sample${unknown === 1 ? ' has' : 's have'} no CPU reading`)
  const busiest = Math.max(...samples.map((sample) => sample.cpu as number))
  if (busiest > settings.cpuPercent) return no(`backend CPU reached ${round(busiest)}% of a core in the last ${settings.idleHours} hours`)
  return { sleep: true, detail: `backend CPU stayed at or below ${round(busiest)}% of a core for ${settings.idleHours} hours across ${samples.length} samples` }
}

const round = (value: number) => Math.round(value * 10) / 10
const hoursAgo = (at: number, now: number) => {
  const minutes = Math.max(0, Math.round((now - at) / 60_000))
  return minutes < 90 ? `${minutes} minutes ago` : `${round(minutes / 60)} hours ago`
}

export const cpusOf = (limits: Limits) => Number(limits.backendCpus) + Number(limits.postgresCpus)
export const gbOf = (limits: Limits) => [limits.backendMemory, limits.postgresMemory].reduce((sum, value) => {
  const match = String(value).trim().toUpperCase().match(/^(\d+(?:\.\d+)?)([MG])$/)
  return sum + (match ? Number(match[1]) / (match[2] === 'G' ? 1 : 1024) : 0)
}, 0)

export type Savings = { days: number; hoursAsleep: number; cpuHours: number; gbHours: number; cost: number | null }
// An estimate: the reserved limits are what a sleeping environment no longer holds, not what it would have used.
export function savingsOf(spans: SleepSpan[], settings: Pick<SleepSettings, 'pricePerCpuHour' | 'pricePerGbHour'>, now: number, days = 30): Savings {
  const start = now - days * 86_400_000
  let hours = 0
  let cpuHours = 0
  let gbHours = 0
  for (const span of spans) {
    const length = Math.max(0, Math.min(span.to ?? now, now) - Math.max(span.from, start)) / 3_600_000
    hours += length
    cpuHours += length * (cpusOf(span.limits) || 0)
    gbHours += length * gbOf(span.limits)
  }
  const priced = settings.pricePerCpuHour !== null || settings.pricePerGbHour !== null
  const cost = priced ? cpuHours * (settings.pricePerCpuHour ?? 0) + gbHours * (settings.pricePerGbHour ?? 0) : null
  const two = (value: number) => Math.round(value * 100) / 100
  return { days, hoursAsleep: two(hours), cpuHours: two(cpuHours), gbHours: two(gbHours), cost: cost === null ? null : two(cost) }
}

// ---- Resource presets: named limits for production or for development and previews.
export type PresetStage = 'production' | 'development'
export type Preset = { id: string; name: string; stage: PresetStage; limits: Limits; builtIn: boolean; updatedAt: number }
const lim = (backendCpus: string, backendMemory: string, postgresCpus: string, postgresMemory: string): Limits => ({ backendCpus, backendMemory, postgresCpus, postgresMemory })
export function builtInPresets(now = 0): Preset[] {
  return [
    { id: 'dev-tiny', name: 'Dev tiny', stage: 'development', limits: lim('0.25', '512M', '0.25', '256M'), builtIn: true, updatedAt: now },
    { id: 'dev-small', name: 'Dev small', stage: 'development', limits: lim('0.5', '1G', '0.5', '512M'), builtIn: true, updatedAt: now },
    { id: 'dev-standard', name: 'Dev standard', stage: 'development', limits: lim('1', '2G', '0.5', '1G'), builtIn: true, updatedAt: now },
    { id: 'prod-small', name: 'Production small', stage: 'production', limits: lim('1', '2G', '0.5', '1G'), builtIn: true, updatedAt: now },
    { id: 'prod-standard', name: 'Production standard', stage: 'production', limits: lim('2', '4G', '1', '2G'), builtIn: true, updatedAt: now },
    { id: 'prod-large', name: 'Production large', stage: 'production', limits: lim('4', '8G', '2', '4G'), builtIn: true, updatedAt: now },
  ]
}

const CPUS = /^\d+(\.\d+)?$/
const MEMORY = /^(\d+)([MG])$/
export function parsePreset(input: any, id: string, now: number): Preset {
  const name = String(input?.name ?? '').trim()
  if (!/^[\w .-]{2,40}$/.test(name)) throw bad('Preset name: 2 to 40 letters, digits, spaces, dots or dashes')
  const stage = input?.stage
  if (stage !== 'production' && stage !== 'development') throw bad('A preset is for production, or for development and previews')
  const raw = input?.limits ?? {}
  const limits = lim(String(raw.backendCpus ?? '').trim(), String(raw.backendMemory ?? '').trim().toUpperCase(), String(raw.postgresCpus ?? '').trim(), String(raw.postgresMemory ?? '').trim().toUpperCase())
  for (const cpus of [limits.backendCpus, limits.postgresCpus]) if (!CPUS.test(cpus) || Number(cpus) <= 0 || Number(cpus) > 64) throw bad('CPUs must be a number above zero and at most 64')
  for (const memory of [limits.backendMemory, limits.postgresMemory]) {
    const match = memory.match(MEMORY)
    if (!match) throw bad('Memory looks like 2G or 512M')
    const mb = Number(match[1]) * (match[2] === 'G' ? 1024 : 1)
    if (mb < 128 || mb > 256 * 1024) throw bad('Memory is between 128M and 256G')
  }
  return { id, name, stage, limits, builtIn: false, updatedAt: now }
}

export function presetFits(preset: Preset, stage: Stage): string | null {
  if (preset.stage === 'production' && stage !== 'production') return `${preset.name} is a production preset`
  if (preset.stage === 'development' && stage === 'production') return `${preset.name} is a development preset. Production uses production presets only.`
  return null
}

// ---- Scheduled refresh of development from production, through an explicit field allowlist.
export type RefreshSettings = {
  enabled: boolean
  everyHours: number
  // Table name to the top-level fields kept. Everything else in a document is dropped before it leaves production's export.
  tables: Record<string, string[]>
  allowPersonal: boolean
  nextAt: number | null
  last: { at: number; ok: boolean; note: string; safety: string | null } | null
  // The production and development records the settings were saved for. Consent covers that pair only:
  // a detach, a relink or a replacement instance clears it, so a schedule never follows a new target silently.
  bound?: RefreshPair | null
}
export type RefreshTarget = { uuid: string; createdAt: number }
export type RefreshPair = { production: RefreshTarget; development: RefreshTarget }
export const DEFAULT_REFRESH: RefreshSettings = { enabled: false, everyHours: 24, tables: {}, allowPersonal: false, nextAt: null, last: null, bound: null }
// System fields every document keeps, so ids and references stay valid.
export const SYSTEM_FIELDS = ['_id', '_creationTime'] as const
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const PERSONAL = /(E_?MAIL|PHONE|MOBILE|ADDRESS|STREET|POST_?CODE|ZIP|BIRTH|DOB|SSN|SOCIAL|PASSPORT|LICEN[CS]E|IBAN|ACCOUNT_?NUMBER|CARD|CVV|IP_?ADDR|^IP$|LATITUDE|LONGITUDE|^LAT$|^LNG$|^LON$|LOCATION|GEO|FIRST_?NAME|LAST_?NAME|FULL_?NAME|SURNAME|GIVEN_?NAME|DISPLAY_?NAME|USERNAME|AVATAR|PHOTO|NATIONAL|TAX_?ID|MEDICAL|HEALTH|DIAGNOS)/i
export const looksPersonal = (field: string) => PERSONAL.test(field.replace(/([a-z])([A-Z])/g, '$1_$2'))

export function parseRefresh(input: any, current: RefreshSettings = DEFAULT_REFRESH, now = 0): RefreshSettings {
  const enabled = typeof input?.enabled === 'boolean' ? input.enabled : current.enabled
  const everyHours = input?.everyHours === undefined ? current.everyHours : Number(input.everyHours)
  if (!Number.isInteger(everyHours) || everyHours < 6 || everyHours > 720) throw bad('Refresh every 6 to 720 hours')
  const allowPersonal = typeof input?.allowPersonal === 'boolean' ? input.allowPersonal : current.allowPersonal
  let tables = current.tables
  if (input?.tables !== undefined) {
    if (!input.tables || typeof input.tables !== 'object' || Array.isArray(input.tables)) throw bad('tables maps each table to the fields kept')
    tables = {}
    for (const [table, fields] of Object.entries(input.tables)) {
      if (!TABLE_NAME.test(table)) throw bad(`${table} is not a table name. System tables (starting with _) are never refreshed.`)
      if (!Array.isArray(fields)) throw bad(`${table}: list the fields to keep`)
      const list = [...new Set(fields.map((field) => String(field).trim()).filter(Boolean))]
      if (!list.length) throw bad(`${table}: name at least one field. Nothing is kept by default.`)
      if (list.length > 100) throw bad(`${table}: keep at most 100 fields`)
      for (const field of list) {
        if (!FIELD.test(field)) throw bad(`${table}.${field} is not a top-level field name. _id and _creationTime are always kept.`)
        if (looksSecret(field)) throw bad(`${table}.${field} looks like a credential. Credentials are never refreshed into development.`)
      }
      tables[table] = list.sort()
    }
    if (Object.keys(tables).length > 50) throw bad('Refresh at most 50 tables')
  }
  if (!allowPersonal) {
    const personal = Object.entries(tables).flatMap(([table, fields]) => fields.filter(looksPersonal).map((field) => `${table}.${field}`))
    if (personal.length) throw bad(`${personal.join(', ')} look${personal.length === 1 ? 's' : ''} like personal data. Leave ${personal.length === 1 ? 'it' : 'them'} out, or confirm that development may hold personal data.`)
  }
  if (enabled && !Object.keys(tables).length) throw bad('Name at least one table and its fields before turning refreshes on')
  const nextAt = !enabled ? null : !current.enabled || everyHours !== current.everyHours || current.nextAt === null ? now + everyHours * 3_600_000 : current.nextAt
  return { enabled, everyHours, tables, allowPersonal, nextAt, last: current.last, bound: current.bound ?? null }
}

// Settings read back from disk pass the same checks as when they were saved, or nothing runs.
export function refreshSettingsProblem(settings: RefreshSettings): string | null {
  try {
    const again = parseRefresh({ enabled: false, tables: settings.tables }, { ...DEFAULT_REFRESH, everyHours: settings.everyHours, allowPersonal: settings.allowPersonal === true })
    if (JSON.stringify(again.tables) !== JSON.stringify(settings.tables)) return 'the saved field lists are not in the form the panel writes'
    return null
  } catch (error) {
    return (error as Error).message
  }
}

export const isScalar = (value: unknown) => value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
const kindOf = (value: unknown) => (Array.isArray(value) ? 'a list' : value && typeof value === 'object' ? 'an object' : typeof value)
const DOCUMENT_ID = /^[A-Za-z0-9_-]{1,128}$/

export type Sanitized = { ok: true; line: string } | { ok: false; problem: string }
// Keeps the system fields and the allowlisted top-level fields. Fails closed on anything it cannot vouch for:
// a line that is not a document, a bad system field, or a kept field holding an object or list, whose nested
// keys could carry credentials or personal data the allowlist never named.
export function sanitizeDocument(line: string, fields: readonly string[]): Sanitized {
  const no = (problem: string): Sanitized => ({ ok: false, problem })
  let doc: unknown
  try {
    doc = JSON.parse(line)
  } catch {
    return no('a line is not JSON')
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return no('a line is not a document')
  const source = doc as Record<string, unknown>
  if (typeof source._id !== 'string' || !DOCUMENT_ID.test(source._id)) return no('a document has no valid _id')
  const id = source._id
  if (typeof source._creationTime !== 'number' || !Number.isFinite(source._creationTime) || source._creationTime <= 0) return no(`document ${id} has no valid _creationTime`)
  const out: Record<string, unknown> = { _id: id, _creationTime: source._creationTime }
  for (const field of fields) {
    if (!Object.hasOwn(source, field)) continue
    const value = source[field]
    if (!isScalar(value))
      return no(`${field} in document ${id} holds ${kindOf(value)}. Only text, numbers, true/false and null are refreshed, because nested values can hide credentials or personal data. Remove ${field} from the list, or keep its parts as top-level fields`)
    out[field] = value
  }
  return { ok: true, line: JSON.stringify(out) }
}

// Every field of a document on development after the import must be one that was allowed.
export function strayFields(line: string, fields: readonly string[]): string[] | null {
  let doc: unknown
  try {
    doc = JSON.parse(line)
  } catch {
    return null
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
  const allowed = new Set<string>([...SYSTEM_FIELDS, ...fields])
  return Object.keys(doc).filter((key) => !allowed.has(key))
}

export function refreshDue(refresh: RefreshSettings | undefined, now: number) {
  return Boolean(refresh?.enabled && refresh.nextAt !== null && refresh.nextAt <= now)
}
