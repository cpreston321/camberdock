// Opt-in automatic wake of sleeping development environments, triggered by traffic that reaches an ingress
// (the Cloudflare Worker in integrations/cloudflare-auto-wake). The ingress never sees panel credentials: it signs
// a request naming one hostname, and the panel decides everything else.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Application, Environment } from './model'

export const WAKE_PATH = '/api/wake/v1'
export const SIGNATURE_HEADER = 'x-camberdock-wake'
// Workers deployed before the rename still send this one.
const OLD_SIGNATURE_HEADER = 'x-stackberth-wake'
export const MAX_SKEW_MS = 60_000
const MAX_BODY = 1024
const NONCE = /^[A-Za-z0-9_-]{16,64}$/
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

// Request budgets. A wake start is the expensive, audited event; polls are cheap but still bounded.
export const LIMITS = {
  requestsPerMinute: 240,
  perHostPerMinute: 60,
  badSignaturesPerMinute: 30,
  startGapMs: 120_000,
  startsPerHour: 6,
  queuedForMs: 10 * 60_000,
}

export type AutoWakeConfig = { enabled: boolean; secret: string }
export function autoWakeConfig(env: Record<string, string | undefined>): AutoWakeConfig {
  const enabled = env.AUTO_WAKE === 'true'
  const secret = env.AUTO_WAKE_SECRET ?? ''
  if (enabled && secret.length < 32) throw new Error('AUTO_WAKE=true needs AUTO_WAKE_SECRET with at least 32 characters')
  return { enabled, secret: enabled ? secret : '' }
}

// ---- Signatures: HMAC-SHA256 over "<unix seconds>.<nonce>.<body>", sent as "t=<s>,n=<nonce>,s=<hex>".
export function signWake(secret: string, seconds: number, nonce: string, body: string) {
  return createHmac('sha256', secret).update(`${seconds}.${nonce}.${body}`).digest('hex')
}

export class NonceCache {
  private seen = new Map<string, number>()
  constructor(private readonly max = 20_000) {}
  // False when the nonce was used inside the window, or when the cache is full (fails closed).
  claim(nonce: string, now: number) {
    for (const [key, expires] of this.seen) {
      if (expires > now) break
      this.seen.delete(key)
    }
    if (this.seen.has(nonce) || this.seen.size >= this.max) return false
    this.seen.set(nonce, now + 2 * MAX_SKEW_MS)
    return true
  }
}

export type SignatureVerdict = 'ok' | 'missing' | 'malformed' | 'stale' | 'bad' | 'replayed'
export function verifyWake(secret: string, header: string | null, body: string, now: number, nonces: NonceCache): SignatureVerdict {
  if (!header) return 'missing'
  const parts = Object.fromEntries(header.split(',').map((part) => part.trim().split('=', 2) as [string, string]))
  const seconds = Number(parts.t)
  const nonce = parts.n ?? ''
  const signature = parts.s ?? ''
  if (!/^\d{9,11}$/.test(parts.t ?? '') || !NONCE.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) return 'malformed'
  if (Math.abs(now - seconds * 1000) > MAX_SKEW_MS) return 'stale'
  const expected = Buffer.from(signWake(secret, seconds, nonce, body), 'hex')
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return 'bad'
  // Claimed only after the signature holds, so forged requests cannot fill the cache.
  return nonces.claim(nonce, now) ? 'ok' : 'replayed'
}

// ---- Sliding-window counters, bounded in keys so a flood of hostnames cannot grow memory.
// Reads never prune: one key can be read with a short window and a long one.
export class Windows {
  private hits = new Map<string, number[]>()
  constructor(private readonly maxKeys = 5_000) {}
  private within(key: string, windowMs: number, now: number) {
    return (this.hits.get(key) ?? []).filter((at) => at > now - windowMs)
  }
  count(key: string, windowMs: number, now: number) {
    return this.within(key, windowMs, now).length
  }
  last(key: string, windowMs: number, now: number) {
    const list = this.within(key, windowMs, now)
    return list.length ? list[list.length - 1] : null
  }
  // Records the hit only when it fits under the limit.
  take(key: string, limit: number, windowMs: number, now: number) {
    const list = this.within(key, windowMs, now)
    if (list.length >= limit) return false
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) this.sweep(windowMs, now)
    if (!this.hits.has(key) && this.hits.size >= this.maxKeys) return false
    this.hits.set(key, [...list, now])
    return true
  }
  // Records a hit unconditionally, keeping keepMs of history.
  note(key: string, now: number, keepMs = 3_600_000) {
    this.hits.set(key, [...this.within(key, keepMs, now), now])
  }
  private sweep(windowMs: number, now: number) {
    for (const [key, list] of this.hits) if (!list.some((at) => at > now - Math.max(windowMs, 3_600_000))) this.hits.delete(key)
  }
}

export const hostOf = (address: string | null | undefined) => {
  if (!address) return null
  try {
    return new URL(address.includes('://') ? address : `https://${address}`).hostname.toLowerCase()
  } catch {
    return null
  }
}
export const validHost = (value: unknown): string | null => {
  const host = typeof value === 'string' ? value.trim().toLowerCase().replace(/\.$/, '') : ''
  return HOSTNAME.test(host) ? host : null
}

// ---- Per-application opt-in, bound to the exact development record it was given for.
export type AutoWakeSettings = {
  enabled: boolean
  hosts: string[]
  bound: { uuid: string; createdAt: number } | null
  updatedAt: number
  updatedBy: string | null
}
export const DEFAULT_AUTO_WAKE: AutoWakeSettings = { enabled: false, hosts: [], bound: null, updatedAt: 0, updatedBy: null }

const bad = (message: string) => Object.assign(new Error(message), { status: 400 })

export function parseAutoWake(input: any, current: AutoWakeSettings, development: { uuid: string; createdAt: number; hosts: string[] } | null, now: number, by: string | null): AutoWakeSettings {
  if (typeof input?.enabled !== 'boolean') throw bad('Say whether auto-wake is on: enabled is true or false')
  if (!input.enabled) return { ...current, enabled: false, bound: null, updatedAt: now, updatedBy: by }
  if (!development) throw bad('Auto-wake needs a development environment')
  if (!development.hosts.length) throw bad('The development environment has no address the panel can see')
  const raw = input.hosts === undefined ? development.hosts : input.hosts
  if (!Array.isArray(raw) || !raw.length) throw bad('List at least one development address')
  const hosts = [...new Set(raw.map((value: unknown) => validHost(value) ?? (() => { throw bad(`${String(value).slice(0, 80)} is not a hostname`) })()))].sort()
  for (const host of hosts) if (!development.hosts.includes(host)) throw bad(`${host} is not an address of this development environment (${development.hosts.join(', ')})`)
  return { enabled: true, hosts, bound: { uuid: development.uuid, createdAt: development.createdAt }, updatedAt: now, updatedBy: by }
}

export type Refusal = { code: RefuseCode; detail: string }
export type RefuseCode = 'unknown-host' | 'ambiguous-host' | 'not-development' | 'provisioning' | 'not-enabled' | 'host-not-allowed' | 'consent-stale' | 'blocked' | 'failed'
export type Located = { app: Application; env: Environment; host: string }

// Fails closed: a host must map to exactly one recorded environment, which must be development, opted in for
// that very host and still the record the opt-in was given for. A move or a replaced instance breaks the binding.
export function locate(host: string, applications: Application[], settingsOf: (appId: string) => AutoWakeSettings | undefined, hostsOf: (uuid: string) => string[]): Located | Refusal {
  const matches: { app: Application; env: Environment }[] = []
  for (const app of applications) for (const env of app.environments) if (hostsOf(env.uuid).includes(host)) matches.push({ app, env })
  if (!matches.length) return { code: 'unknown-host', detail: `no environment answers at ${host}` }
  if (matches.length > 1) return { code: 'ambiguous-host', detail: `${host} belongs to ${matches.length} environments` }
  const { app, env } = matches[0]
  if (env.stage !== 'development') return { code: 'not-development', detail: `${host} is ${env.name}, which is ${env.stage}. Only development is woken by requests` }
  if (env.starting) return { code: 'provisioning', detail: `${env.name} has not finished provisioning` }
  const settings = settingsOf(app.id)
  if (!settings?.enabled) return { code: 'not-enabled', detail: `auto-wake is off for ${app.name}` }
  if (!settings.hosts.includes(host)) return { code: 'host-not-allowed', detail: `${host} is not on ${app.name}'s auto-wake list` }
  if (settings.bound?.uuid !== env.uuid || settings.bound.createdAt !== env.createdAt)
    return { code: 'consent-stale', detail: `${env.name} changed (a move or a new instance) after auto-wake was turned on. Turn it on again` }
  return { app, env, host }
}

export type WakeAnswer =
  | { state: 'awake' }
  | { state: 'waking' | 'starting' | 'queued'; retryAfter: number }
  | { state: 'limited'; retryAfter: number }
  | { state: 'refused'; code: RefuseCode }

export type AutoWakeDeps = {
  dataDir: string
  clock: () => number
  config: AutoWakeConfig
  applications: () => Application[]
  hostsOf: (uuid: string) => string[]
  // The same checks the Wake button runs: ownership in Coolify, moves, rebuilds, maintenance windows.
  wakeProblem: (app: Application, env: Environment) => Promise<string | null>
  // Starts the wake job. Throws with status 409 when another job is running.
  startWake: (app: Application, env: Environment) => void
  busy: () => boolean
  record: (level: 'info' | 'warn' | 'error', instance: string, text: string) => void
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(data, { status, headers: { 'cache-control': 'no-store', ...headers } })

export async function createAutoWake(deps: AutoWakeDeps) {
  const { clock, config } = deps
  const file = join(deps.dataDir, 'auto-wake.json')
  const saved = JSON.parse(await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return 'null'; throw error })) as { apps?: Record<string, AutoWakeSettings> } | null
  const apps: Record<string, AutoWakeSettings> = saved?.apps && typeof saved.apps === 'object' ? saved.apps : {}
  let saving = Promise.resolve()
  const save = (id: string, next: AutoWakeSettings) =>
    (saving = saving.catch(() => {}).then(async () => {
      const temp = `${file}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify({ apps: { ...apps, [id]: next } }, null, 2), { mode: 0o600 })
      await rename(temp, file)
      apps[id] = next
    }))

  const nonces = new NonceCache()
  const windows = new Windows()
  const pending = new Map<string, { at: number; host: string }>()
  const deciding = new Set<string>()
  const recent = new Map<string, { at: number; host: string; answer: string }[]>()
  const noted = new Windows()

  // One event per host and outcome every 10 minutes, so a busy client cannot flood Activity.
  function noteOnce(level: 'info' | 'warn', key: string, instance: string, text: string) {
    const now = clock()
    if (noted.take(key, 1, 10 * 60_000, now)) deps.record(level, instance, text)
  }
  function remember(appId: string, host: string, answer: string) {
    recent.set(appId, [{ at: clock(), host, answer }, ...(recent.get(appId) ?? [])].slice(0, 10))
  }

  const developmentOf = (app: Application) => {
    const env = app.environments.find((candidate) => candidate.stage === 'development')
    return env ? { uuid: env.uuid, createdAt: env.createdAt, hosts: deps.hostsOf(env.uuid) } : null
  }
  const find = (host: string) => locate(host, deps.applications(), (id) => apps[id], deps.hostsOf)

  async function act(found: Located, fromQueue: boolean): Promise<WakeAnswer> {
    const { app, env, host } = found
    const now = clock()
    if (!env.power) return { state: 'awake' }
    if (env.power.state === 'waking' || deciding.has(env.uuid)) return { state: 'waking', retryAfter: 10 }
    const last = windows.last(`start:${env.uuid}`, LIMITS.startGapMs, now)
    // Asleep again shortly after a start means that wake failed or was refused inside the job: wait before another.
    if (last !== null) return { state: 'limited', retryAfter: Math.max(5, Math.ceil((last + LIMITS.startGapMs - now) / 1000)) }
    if (windows.count(`start:${env.uuid}`, 3_600_000, now) >= LIMITS.startsPerHour) {
      noteOnce('warn', `limit:${env.uuid}`, env.name, `Auto-wake held back: ${LIMITS.startsPerHour} wakes in the last hour. It stays asleep; press Wake to start it.`)
      return { state: 'limited', retryAfter: 300 }
    }
    if (deps.busy()) {
      if (!fromQueue) pending.set(env.uuid, { at: now, host })
      return { state: 'queued', retryAfter: 15 }
    }
    deciding.add(env.uuid)
    try {
      const problem = await deps.wakeProblem(app, env)
      if (problem) {
        pending.delete(env.uuid)
        noteOnce('warn', `blocked:${env.uuid}:${problem}`, env.name, `Auto-wake refused a request to ${host}: ${problem}. It stays asleep.`)
        return { state: 'refused', code: 'blocked' }
      }
      if (!env.power || env.power.state !== 'asleep') return env.power ? { state: 'waking', retryAfter: 10 } : { state: 'awake' }
      try {
        const confirmed = find(host)
        if ('code' in confirmed || confirmed.env !== env || confirmed.app !== app) return { state: 'refused', code: 'consent-stale' }
        deps.startWake(app, env)
      } catch (error) {
        if ((error as { status?: number }).status === 409) {
          if (!fromQueue) pending.set(env.uuid, { at: now, host })
          return { state: 'queued', retryAfter: 15 }
        }
        noteOnce('warn', `failed:${env.uuid}`, env.name, `Auto-wake could not start a wake: ${(error as Error).message.slice(0, 200)}`)
        return { state: 'refused', code: 'failed' }
      }
      pending.delete(env.uuid)
      windows.note(`start:${env.uuid}`, now)
      deps.record('info', env.name, `Auto-wake: a request to ${host} started a wake.`)
      return { state: 'starting', retryAfter: 15 }
    } finally {
      deciding.delete(env.uuid)
    }
  }

  async function decide(host: string): Promise<WakeAnswer> {
    const found = find(host)
    if ('code' in found) {
      if (found.code !== 'unknown-host') noteOnce('warn', `refuse:${host}:${found.code}`, host, `Auto-wake refused a request: ${found.detail}.`)
      return { state: 'refused', code: found.code }
    }
    const answer = await act(found, false)
    remember(found.app.id, host, answer.state === 'refused' ? `refused (${answer.code})` : answer.state)
    return answer
  }

  // Called by the automation round: starts at most one wake that waited for another job to finish.
  async function drain() {
    const now = clock()
    for (const [uuid, entry] of pending) {
      if (now - entry.at > LIMITS.queuedForMs) {
        pending.delete(uuid)
        continue
      }
      const found = find(entry.host)
      if ('code' in found || found.env.uuid !== uuid || !found.env.power) {
        pending.delete(uuid)
        continue
      }
      if (deps.busy()) return false
      const answer = await act(found, true)
      if (answer.state === 'starting') return true
      if (answer.state !== 'queued') pending.delete(uuid)
    }
    return false
  }

  async function ingress(req: Request): Promise<Response> {
    if (!config.enabled) return json({ error: 'Not found' }, 404)
    if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
    const now = clock()
    if (!windows.take('requests', LIMITS.requestsPerMinute, 60_000, now)) return json({ error: 'Too many wake requests' }, 429, { 'retry-after': '30' })
    if (Number(req.headers.get('content-length') ?? 0) > MAX_BODY) return json({ error: 'Body too large' }, 413)
    const body = await req.text()
    if (body.length > MAX_BODY) return json({ error: 'Body too large' }, 413)
    const verdict = verifyWake(config.secret, req.headers.get(SIGNATURE_HEADER) ?? req.headers.get(OLD_SIGNATURE_HEADER), body, now, nonces)
    if (verdict !== 'ok') {
      if (!windows.take('bad', LIMITS.badSignaturesPerMinute, 60_000, now)) return json({ error: 'Too many refused signatures' }, 429, { 'retry-after': '60' })
      noteOnce('warn', `signature:${verdict}`, 'Auto-wake', `A wake request was refused: signature ${verdict}. Check AUTO_WAKE_SECRET on the panel and WAKE_SECRET on the Worker, and both clocks.`)
      return json({ error: `Signature ${verdict}` }, 401)
    }
    let host: string | null = null
    try {
      host = validHost(JSON.parse(body)?.host)
    } catch {}
    if (!host) return json({ error: 'Name the requested host' }, 400)
    if (!windows.take(`host:${host}`, LIMITS.perHostPerMinute, 60_000, now)) return json({ state: 'limited', retryAfter: 30 }, 429, { 'retry-after': '30' })
    try {
      return json(await decide(host))
    } catch (error) {
      console.error('auto-wake', (error as Error).message)
      return json({ state: 'refused', code: 'failed' }, 500)
    }
  }

  function view(app: Application) {
    const settings = apps[app.id] ?? DEFAULT_AUTO_WAKE
    const development = developmentOf(app)
    const stale = settings.enabled && (!development || settings.bound?.uuid !== development.uuid || settings.bound?.createdAt !== development.createdAt)
    return {
      available: config.enabled,
      path: WAKE_PATH,
      settings,
      candidates: development?.hosts ?? [],
      problem: !config.enabled ? 'AUTO_WAKE is off on the panel, so no request wakes anything' : stale ? 'Development changed after auto-wake was turned on. Turn it on again' : null,
      recent: recent.get(app.id) ?? [],
    }
  }

  async function handle(app: Application, method: string, body: any, actor: string | null) {
    if (method === 'GET') return { data: view(app) }
    if (method !== 'PUT' && method !== 'PATCH') throw Object.assign(new Error('No such route'), { status: 404 })
    const current = apps[app.id] ?? DEFAULT_AUTO_WAKE
    const next = parseAutoWake(body, current, developmentOf(app), clock(), actor)
    await save(app.id, next)
    if (next.enabled !== current.enabled || next.hosts.join() !== current.hosts.join())
      deps.record(next.enabled ? 'warn' : 'info', app.name, next.enabled ? `Auto-wake turned on for ${next.hosts.join(', ')}${actor ? ` by ${actor}` : ''}. Requests to these addresses wake development.` : `Auto-wake turned off${actor ? ` by ${actor}` : ''}.`)
    return { data: view(app) }
  }

  return { ingress, handle, drain, decide, settings: (appId: string) => apps[appId] }
}
