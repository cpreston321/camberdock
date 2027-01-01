import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ChannelTest,
  type CheckKind,
  type CheckResult,
  type CheckStatus,
  type Channel,
  type DatabaseTrend,
  defaultConfig,
  type DeliveryView,
  type HttpCheck,
  type MonitoringConfig,
  type MonitoringView,
  type StorageListing,
  type StoragePoint,
  type UptimeView,
} from '../../shared/monitoring'
import { eachLimit, singleFlight } from '../services/concurrency'
import { type AlertState, backoff, delivered, eventGate, failed, MAX_ATTEMPTS, type Notice, observe, owed } from './alerts'
import { loadConfig, parseConfig, viewConfig } from './config'
import { bytes, digestMessage } from './digest'
import { type ContainerStart, diskForecast, slopePerDay, type StartLog, trackStarts } from './forecast'
import { attempt, broadcast, type Message } from './notify'
import { httpAction, socketUrl, type TlsInfo, tlsExpiry, websocketOpens } from './probes'

export type Target = { uuid: string; name: string; url: string | null; siteUrl: string | null; stopped: boolean; healthy: boolean }
export type DatabaseReading = { bytes: number; connections: number; maxConnections: number }
export type ScanSummary = { at: number; folders: { bytes: number; owner: string | null }[] }

export type MonitoringDeps = {
  dataDir: string
  instances: () => Target[]
  inMaintenance: (uuid: string) => boolean
  redact?: (text: string) => string
  now?: () => number
  fetch?: typeof fetch
  tls?: (host: string) => Promise<TlsInfo>
  websocket?: (url: string) => Promise<number>
  // Each of these is absent when the panel lacks the access it needs; the check then reports why.
  database?: ((uuid: string) => Promise<DatabaseReading>) | null
  storageProbe?: ((uuid: string) => Promise<{ label: string; buckets: number; latencyMs: number } | null>) | null
  containers?: ((uuid: string) => Promise<ContainerStart[] | null>) | null
  disk?: () => Promise<{ free: number; total: number } | null>
  storageScan?: () => ScanSummary | null
  startStorageScan?: () => boolean
  browse?: (bucket: string | null, prefix: string, cursor: string | null) => Promise<StorageListing>
  link?: (bucket: string, key: string) => Promise<string>
  capabilities?: () => Promise<MonitoringView['capabilities']>
}

type Persisted = {
  alerts: Record<string, AlertState>
  results: Record<string, CheckResult>
  uptime: Record<string, [hour: number, ok: number, total: number][]>
  database: Record<string, [time: number, bytes: number][]>
  connections: Record<string, [connections: number, max: number]>
  disk: [time: number, used: number, total: number][]
  starts: StartLog
  events: [time: number, level: 'warn' | 'error'][]
  // The last day a digest reached at least one channel, and the day one was last queued.
  lastDigest: string | null
  digestDay: string | null
  lastScanDay: string | null
  outbox: Outgoing[]
  // Channels that heard a forwarded problem for an instance and are owed its "Answering again".
  eventTold: Record<string, string[]>
}

// Forwarded events and digests are one-off messages, so each channel's copy is queued until it is sent or given up.
type Outgoing = {
  id: string
  channel: string
  kind: 'event' | 'digest'
  message: Message
  instance?: string
  recovery?: boolean
  day?: string
  created: number
  attempts: number
  retryAt: number
  error?: string
}
type Arrival = { instance: string; recovery: boolean; message: Message }

const OUTBOX_LIMIT = 200

const HOUR = 3_600_000
const DAY = 24 * HOUR
const EVERY: Record<CheckKind, number> = { tls: 6 * HOUR, http: 60_000, websocket: 5 * 60_000, database: 15 * 60_000, storage: 10 * 60_000, restarts: 60_000, disk: HOUR }
const KIND_LABEL: Record<CheckKind, string> = { tls: 'certificate', http: 'HTTP action', websocket: 'WebSocket', database: 'database', storage: 'storage', restarts: 'restarts', disk: 'disk' }

const blank = (): Persisted => ({ alerts: {}, results: {}, uptime: {}, database: {}, connections: {}, disk: [], starts: {}, events: [], lastDigest: null, digestDay: null, lastScanDay: null, outbox: [], eventTold: {} })
const statusOf = (worst: CheckStatus[]): CheckStatus => (worst.includes('fail') ? 'fail' : worst.includes('warn') ? 'warn' : 'ok')
const failure = (error: unknown) => {
  const message = (error as Error)?.message ?? String(error)
  return (error as Error)?.name === 'TimeoutError' ? 'no answer in time' : message
}

export function createMonitoring(deps: MonitoringDeps) {
  const now = deps.now ?? Date.now
  const send = deps.fetch ?? fetch
  const redact = deps.redact ?? ((text: string) => text)
  const configFile = join(deps.dataDir, 'monitoring.json')
  const stateFile = join(deps.dataDir, 'monitoring-state.json')
  const historyFile = join(deps.dataDir, 'storage-history.jsonl')

  let config: MonitoringConfig = defaultConfig()
  let state: Persisted = blank()
  let history: StoragePoint[] = []
  const due = new Map<string, number>()
  let gate = eventGate(30 * 60_000)
  const arrivals: Arrival[] = []

  // Rounds, forced runs and deliveries run one at a time, so no notice is decided or sent twice.
  let tail: Promise<unknown> = Promise.resolve()
  function exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task, task)
    tail = run.catch(() => {})
    return run
  }

  async function atomicWrite(file: string, data: string) {
    await mkdir(deps.dataDir, { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, data, { mode: 0o600 })
    await rename(temp, file)
  }
  const saveState = () => atomicWrite(stateFile, JSON.stringify(state)).catch(() => console.error('Could not save monitoring state'))

  async function load() {
    config = loadConfig(JSON.parse(await readFile(configFile, 'utf8').catch(() => 'null')))
    const saved = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}'))
    state = { ...blank(), ...saved }
    if (saved.digestDay === undefined) state.digestDay = state.lastDigest
    for (const [key, alert] of Object.entries(state.alerts)) state.alerts[key] = migrateAlert(alert)
    history = (await readFile(historyFile, 'utf8').catch(() => ''))
      .split('\n')
      .flatMap((line) => {
        try {
          return line ? [JSON.parse(line) as StoragePoint] : []
        } catch {
          return []
        }
      })
      .filter((point) => point.at > now() - 400 * DAY)
    gate = eventGate(Math.max(30 * 60_000, config.repeatHours * HOUR))
  }

  const labelFor = (target: Target | undefined, kind: CheckKind, extra?: string) => `${target?.name ?? 'Server'} ${KIND_LABEL[kind]}${extra ? ` ${extra}` : ''}`

  // State written before per-channel tracking said "notified" once for every channel.
  function migrateAlert(alert: AlertState & { notified?: 'warn' | 'fail' | null; notifiedAt?: number }): AlertState {
    if (alert.channels) return alert
    const { notified = null, notifiedAt = 0, ...rest } = alert
    const channels = notified ? Object.fromEntries(enabledChannels().map((channel) => [channel.id, { told: notified, at: notifiedAt, attempts: 0, retryAt: 0 }])) : {}
    return { ...rest, level: rest.status === 'ok' ? null : notified, channels }
  }

  const enabledChannels = () => config.channels.filter((channel) => channel.enabled)
  const quietInstance = (name: string | undefined) => {
    const target = name ? deps.instances().find((candidate) => candidate.name === name) : undefined
    return Boolean(target && deps.inMaintenance(target.uuid))
  }

  function alertMessage(shown: CheckResult, alert: AlertState, notice: Notice): Message {
    if (notice === 'recovered') return { title: `Recovered: ${shown.label}`, lines: [shown.detail], level: 'recovered' }
    const since = notice === 'reminder' ? [`First seen ${new Date(alert.since).toISOString().slice(0, 16).replace('T', ' ')} UTC.`] : []
    return {
      title: `${notice === 'reminder' ? 'Still failing' : alert.level === 'fail' ? 'Problem' : 'Warning'}: ${shown.label}`,
      lines: [shown.detail, ...since],
      level: alert.level === 'fail' ? 'problem' : 'warning',
    }
  }

  function settle(result: CheckResult) {
    state.alerts[result.key] = observe(state.alerts[result.key], result, now())
    const before = state.results[result.key]
    // An unknown reading keeps the last real one on screen, with the reason this one could not run.
    if (result.status === 'unknown' && before && before.status !== 'unknown') state.results[result.key] = { ...before, muted: result.muted, skipped: result.detail }
    else state.results[result.key] = result
  }

  function intake() {
    const channels = enabledChannels()
    for (const arrival of arrivals.splice(0)) {
      const queue = (channel: Channel) =>
        state.outbox.push({ id: randomUUID(), channel: channel.id, kind: 'event', message: arrival.message, instance: arrival.instance, recovery: arrival.recovery, created: now(), attempts: 0, retryAt: 0 })
      if (!arrival.recovery) {
        channels.forEach(queue)
        continue
      }
      // Problems still waiting to go out are stale once the instance answers, and only channels that heard one get the recovery.
      state.outbox = state.outbox.filter((entry) => !(entry.kind === 'event' && entry.instance === arrival.instance))
      const told = new Set(state.eventTold[arrival.instance] ?? [])
      channels.filter((channel) => told.has(channel.id)).forEach(queue)
    }
    if (state.outbox.length > OUTBOX_LIMIT) state.outbox = state.outbox.slice(-OUTBOX_LIMIT)
  }

  // Sends what each channel is owed. Only failed channels are retried, with backoff, up to MAX_ATTEMPTS.
  async function deliverAll() {
    intake()
    const channels = enabledChannels()
    const enabled = new Set(channels.map((channel) => channel.id))
    const at = now()
    const jobs: (() => Promise<void>)[] = []
    const stopped = new Set(deps.instances().filter((target) => target.stopped).map((target) => target.uuid))
    const note = (what: string, channel: Channel, attempts: number, error: string | undefined, gaveUp: boolean) =>
      console.error(`Monitoring ${what} to ${channel.name} failed (attempt ${attempts} of ${MAX_ATTEMPTS}): ${error}.${gaveUp ? ' Giving up.' : ` Retrying in ${backoff(attempts) / 60_000} min.`}`)

    for (const [key, alert] of Object.entries(state.alerts)) {
      for (const id of Object.keys(alert.channels)) if (!enabled.has(id)) delete alert.channels[id]
      const shown = state.results[key]
      // Muted alerts keep their state; what is owed is decided again when maintenance ends.
      if (!shown || (shown.uuid && deps.inMaintenance(shown.uuid))) continue
      for (const channel of channels) {
        const due = owed(alert, channel.id, at, config.repeatHours)
        if (!due) {
          const entry = alert.channels[channel.id]
          // A given-up problem stays parked while it lasts, so it is not retried every round.
          if (entry && !entry.told && (!entry.parked || !alert.level)) delete alert.channels[channel.id]
          continue
        }
        // Nothing probes a stopped instance, so there is nothing new to remind anyone of.
        if (due.notice === 'reminder' && shown.uuid && stopped.has(shown.uuid)) continue
        const message = alertMessage(shown, alert, due.notice)
        jobs.push(async () => {
          const outcome = await attempt(channel, message, send, redact)
          if (outcome.ok) return delivered(alert, channel.id, due.notice, now())
          const verdict = failed(alert, channel.id, due, now(), outcome.error ?? 'failed')
          note(`alert "${message.title}"`, channel, alert.channels[channel.id]?.attempts || MAX_ATTEMPTS, outcome.error, verdict === 'gave-up')
        })
      }
    }

    for (const [instance, told] of Object.entries(state.eventTold)) {
      const kept = told.filter((id) => enabled.has(id))
      if (kept.length) state.eventTold[instance] = kept
      else delete state.eventTold[instance]
    }
    const finished = new Set<string>()
    state.outbox = state.outbox.filter((entry) => {
      if (!enabled.has(entry.channel)) return false
      if (entry.kind === 'digest') return config.digest.enabled && entry.day === today()
      return config.forwardEvents && !quietInstance(entry.instance)
    })
    for (const entry of state.outbox) {
      const channel = channels.find((candidate) => candidate.id === entry.channel)!
      if (entry.retryAt > at) continue
      jobs.push(async () => {
        const outcome = await attempt(channel, entry.message, send, redact)
        if (outcome.ok) {
          finished.add(entry.id)
          if (entry.kind === 'digest') state.lastDigest = entry.day!
          else if (entry.recovery) state.eventTold[entry.instance!] = (state.eventTold[entry.instance!] ?? []).filter((id) => id !== channel.id)
          else state.eventTold[entry.instance!] = [...new Set([...(state.eventTold[entry.instance!] ?? []), channel.id])]
          return
        }
        entry.attempts += 1
        entry.error = outcome.error
        entry.retryAt = now() + backoff(entry.attempts)
        const gaveUp = entry.attempts >= MAX_ATTEMPTS
        if (gaveUp) finished.add(entry.id)
        note(entry.kind === 'digest' ? 'daily digest' : `event "${entry.message.title}"`, channel, entry.attempts, outcome.error, gaveUp)
      })
    }

    await eachLimit(jobs, 4, (job) => job())
    state.outbox = state.outbox.filter((entry) => !finished.has(entry.id))
    for (const [instance, told] of Object.entries(state.eventTold)) if (!told.length) delete state.eventTold[instance]
  }

  function kick() {
    void exclusive(async () => {
      await deliverAll()
      await saveState()
    }).catch((error: Error) => console.error('Monitoring delivery failed:', error.message))
  }

  const result = (target: Target | undefined, key: string, kind: CheckKind, status: CheckStatus, detail: string, extra: { label?: string; value?: number } = {}): CheckResult => ({
    key,
    uuid: target?.uuid ?? null,
    kind,
    label: extra.label ?? labelFor(target, kind),
    status,
    detail: redact(detail),
    at: now(),
    ...(extra.value != null ? { value: extra.value } : {}),
    ...(target && deps.inMaintenance(target.uuid) ? { muted: true } : {}),
  })

  // ---- Checks
  async function checkTls(target: Target, host: string): Promise<CheckResult> {
    const key = `${target.uuid}:tls:${host}`
    const label = labelFor(target, 'tls', `for ${host}`)
    try {
      const info = await (deps.tls ?? tlsExpiry)(host)
      const days = (info.validTo - now()) / DAY
      const when = new Date(info.validTo).toISOString().slice(0, 10)
      if (days <= 0) return result(target, key, 'tls', 'fail', `The certificate expired on ${when}.`, { label, value: days })
      if (!info.authorized) return result(target, key, 'tls', 'fail', `Browsers will refuse the certificate: ${info.error ?? 'not trusted'}.`, { label, value: days })
      const detail = `Valid until ${when}, ${Math.floor(days)} day${Math.floor(days) === 1 ? '' : 's'} left${info.issuer ? `, issued by ${info.issuer}` : ''}.`
      return result(target, key, 'tls', days < 3 ? 'fail' : days < config.thresholds.tlsDays ? 'warn' : 'ok', detail, { label, value: days })
    } catch (error) {
      return result(target, key, 'tls', 'fail', `Could not read the certificate: ${failure(error)}.`, { label })
    }
  }

  async function checkHttp(target: Target, check: HttpCheck): Promise<CheckResult> {
    const key = `${target.uuid}:http:${check.id}`
    const label = labelFor(target, 'http', check.path.split(/[?#]/, 1)[0])
    if (!target.siteUrl) return result(target, key, 'http', 'unknown', 'CONVEX_SITE_ORIGIN is not set, so HTTP actions have no address.', { label })
    const outcome = await httpAction(target.siteUrl, check, send)
    return result(target, key, 'http', outcome.ok ? 'ok' : 'fail', outcome.detail, { label, ...(outcome.latencyMs != null ? { value: outcome.latencyMs } : {}) })
  }

  async function checkWebsocket(target: Target, path: string): Promise<CheckResult> {
    const key = `${target.uuid}:websocket`
    if (!target.url) return result(target, key, 'websocket', 'unknown', 'CONVEX_CLOUD_ORIGIN is not set.')
    try {
      const latency = await (deps.websocket ?? websocketOpens)(socketUrl(target.url, path))
      return result(target, key, 'websocket', 'ok', `The sync socket opened in ${latency} ms.`, { value: latency })
    } catch (error) {
      return result(target, key, 'websocket', 'fail', `Clients cannot open the sync socket: ${failure(error)}. Queries and subscriptions stop working while HTTP may still answer.`)
    }
  }

  function databaseTrend(uuid: string): DatabaseTrend {
    const samples = state.database[uuid] ?? []
    const [connections, maxConnections] = state.connections[uuid] ?? [null, null]
    return { bytes: samples.at(-1)?.[1] ?? null, perDay: slopePerDay(samples.filter(([time]) => time > now() - 7 * DAY)), connections, maxConnections }
  }

  async function checkDatabase(target: Target): Promise<CheckResult> {
    const key = `${target.uuid}:database`
    if (!deps.database) return result(target, key, 'database', 'unknown', 'Needs DATABASE_QUERIES=true and the database proxy rules.')
    if (!target.healthy) return result(target, key, 'database', 'unknown', 'The instance is not answering.')
    try {
      const reading = await deps.database(target.uuid)
      const samples = (state.database[target.uuid] ??= [])
      if (!samples.length || now() - samples.at(-1)![0] >= 50 * 60_000) samples.push([now(), reading.bytes])
      state.database[target.uuid] = samples.filter(([time]) => time > now() - 30 * DAY)
      state.connections[target.uuid] = [reading.connections, reading.maxConnections]
      const trend = databaseTrend(target.uuid)
      const share = reading.maxConnections ? (reading.connections / reading.maxConnections) * 100 : 0
      const growth = trend.perDay
      const detail = `${bytes(reading.bytes)}${growth != null ? `, ${growth >= 0 ? '+' : ''}${bytes(growth)} a day over the last week` : ''}. ${reading.connections} of ${reading.maxConnections} connections in use.`
      const statuses: CheckStatus[] = [share >= 95 ? 'fail' : share >= config.thresholds.connectionsPct ? 'warn' : 'ok', growth != null && growth > config.thresholds.growthMbPerDay * 1e6 ? 'warn' : 'ok']
      return result(target, key, 'database', statusOf(statuses), detail, { value: reading.bytes })
    } catch (error) {
      return result(target, key, 'database', 'fail', `Could not read Postgres: ${failure(error)}.`)
    }
  }

  async function checkStorage(target: Target): Promise<CheckResult> {
    const key = `${target.uuid}:storage`
    if (!deps.storageProbe) return result(target, key, 'storage', 'unknown', 'The panel cannot read instance storage settings.')
    try {
      const probe = await deps.storageProbe(target.uuid)
      if (!probe) return result(target, key, 'storage', 'unknown', 'This instance keeps its files on local disk.')
      return result(target, key, 'storage', 'ok', `All ${probe.buckets} ${probe.label} buckets answered in ${probe.latencyMs} ms.`, { label: labelFor(target, 'storage', `(${probe.label})`), value: probe.latencyMs })
    } catch (error) {
      return result(target, key, 'storage', 'fail', `Object storage is unreachable: ${failure(error)}. Uploads, file reads, backups and search index saves fail until it answers.`)
    }
  }

  async function checkRestarts(target: Target): Promise<CheckResult> {
    const key = `${target.uuid}:restarts`
    if (!deps.containers) return result(target, key, 'restarts', 'unknown', 'Needs Docker access.')
    try {
      const seen = await deps.containers(target.uuid)
      if (!seen?.length) return result(target, key, 'restarts', 'unknown', 'Its containers were not found.')
      const { counts, restarting, oom } = trackStarts(state.starts, target.uuid, seen, now(), config.thresholds.restartMinutes * 60_000)
      const looping = counts.filter((count) => count.starts >= config.thresholds.restartCount)
      if (looping.length || restarting) {
        const parts = looping.map((count) => `${count.part} started ${count.starts} times in ${config.thresholds.restartMinutes} minutes`)
        return result(target, key, 'restarts', 'fail', `${[...parts, ...(restarting && !parts.length ? ['Docker is restarting it in a loop'] : [])].join('; ')}. Check its logs for the crash.`, { value: Math.max(0, ...counts.map((count) => count.starts)) })
      }
      if (oom) return result(target, key, 'restarts', 'warn', 'A container was last stopped for running out of memory. Give it more room in Settings.')
      const total = counts.reduce((sum, count) => sum + count.starts, 0)
      return result(target, key, 'restarts', 'ok', total ? `${total} start${total === 1 ? '' : 's'} in the last ${config.thresholds.restartMinutes} minutes.` : 'Running steadily.', { value: total })
    } catch (error) {
      return result(target, key, 'restarts', 'unknown', `Could not inspect its containers: ${failure(error)}.`)
    }
  }

  async function sampleDisk() {
    const last = state.disk.at(-1)
    if (last && now() - last[0] < EVERY.disk) return false
    const disk = await deps.disk?.().catch(() => null)
    if (!disk || !disk.total) return false
    state.disk.push([now(), disk.total - disk.free, disk.total])
    state.disk = state.disk.filter(([time]) => time > now() - 30 * DAY)
    return true
  }

  function checkDisk(): CheckResult {
    const forecast = diskForecast(state.disk, now())
    if (!forecast) return result(undefined, 'server:disk', 'disk', 'unknown', 'No disk reading yet.', { label: 'Server disk' })
    const left = forecast.daysLeft
    const detail = `${forecast.usedPct.toFixed(0)}% used, ${bytes(forecast.free)} free.${left != null ? ` Full in about ${left < 1 ? 'less than a day' : `${Math.round(left)} days`} at the last week's rate of ${bytes(forecast.perDay!)} a day.` : forecast.perDay != null ? ' Not growing.' : ' The forecast needs a few hours of readings.'}`
    const status: CheckStatus = forecast.usedPct >= 95 || (left != null && left < 3) ? 'fail' : forecast.usedPct >= 90 || (left != null && left < config.thresholds.diskDays) ? 'warn' : 'ok'
    return result(undefined, 'server:disk', 'disk', status, detail, { label: 'Server disk', value: left ?? undefined })
  }

  // ---- Uptime, counted per hour from the panel's own health checks; maintenance time is left out.
  function countUptime(targets: Target[]) {
    const hour = Math.floor(now() / HOUR)
    for (const target of targets) {
      if (target.stopped || !target.url || deps.inMaintenance(target.uuid)) continue
      const hours = (state.uptime[target.uuid] ??= [])
      let current = hours.at(-1)
      if (!current || current[0] !== hour) hours.push((current = [hour, 0, 0]))
      current[1] += target.healthy ? 1 : 0
      current[2] += 1
      state.uptime[target.uuid] = hours.filter(([start]) => start > hour - 24 * 8)
    }
  }
  function uptimeOf(uuid: string): UptimeView {
    const hour = Math.floor(now() / HOUR)
    const share = (span: number) => {
      const hours = (state.uptime[uuid] ?? []).filter(([start]) => start > hour - span)
      const total = hours.reduce((sum, entry) => sum + entry[2], 0)
      return total ? (hours.reduce((sum, entry) => sum + entry[1], 0) / total) * 100 : null
    }
    return { day: share(24), week: share(24 * 7) }
  }

  // ---- Storage history: one point per completed bucket scan.
  async function recordScan() {
    const scan = deps.storageScan?.()
    if (!scan || history.some((point) => point.at === scan.at)) return
    const owners: Record<string, number> = {}
    for (const folder of scan.folders) owners[folder.owner ?? 'No instance'] = (owners[folder.owner ?? 'No instance'] ?? 0) + folder.bytes
    const point: StoragePoint = { at: scan.at, total: scan.folders.reduce((sum, folder) => sum + folder.bytes, 0), owners }
    history.push(point)
    history.sort((a, b) => a.at - b.at)
    await appendFile(historyFile, JSON.stringify(point) + '\n', { mode: 0o600 }).catch(() => console.error('Could not save storage history'))
  }

  const isDue = (key: string, kind: CheckKind, force: boolean) => {
    if (!force && (due.get(key) ?? 0) > now()) return false
    due.set(key, now() + EVERY[kind])
    return true
  }

  async function checks(force: boolean) {
    const targets = deps.instances()
    const work: (() => Promise<CheckResult>)[] = []
    const wanted = new Set<string>()
    const plan = (key: string, kind: CheckKind, run: () => Promise<CheckResult>) => {
      wanted.add(key)
      if (isDue(key, kind, force)) work.push(run)
    }
    for (const target of targets) {
      const chosen = config.instances[target.uuid]
      if (!chosen) continue
      if (target.stopped) {
        // Stopped on purpose: nothing is probed, and the last readings wait for it to start again.
        for (const key of Object.keys(state.results)) if (key.startsWith(`${target.uuid}:`)) wanted.add(key)
        continue
      }
      const hosts = [...new Set([target.url, target.siteUrl].flatMap((url) => (url?.startsWith('https://') ? [new URL(url).hostname] : [])))]
      if (chosen.tls) for (const host of hosts) plan(`${target.uuid}:tls:${host}`, 'tls', () => checkTls(target, host))
      for (const check of chosen.http) plan(`${target.uuid}:http:${check.id}`, 'http', () => checkHttp(target, check))
      if (chosen.websocket) plan(`${target.uuid}:websocket`, 'websocket', () => checkWebsocket(target, chosen.websocketPath))
      if (chosen.database) plan(`${target.uuid}:database`, 'database', () => checkDatabase(target))
      if (chosen.storage) plan(`${target.uuid}:storage`, 'storage', () => checkStorage(target))
      if (chosen.restarts) plan(`${target.uuid}:restarts`, 'restarts', () => checkRestarts(target))
    }
    const sampled = await sampleDisk()
    if (config.disk) {
      wanted.add('server:disk')
      if (sampled || force || !state.results['server:disk']) settle(checkDisk())
    }
    await eachLimit(work, 4, async (run) => settle(await run()))
    // A check that was turned off, or whose instance is gone, is dropped without a recovery message.
    for (const key of Object.keys(state.results)) if (!wanted.has(key)) delete state.results[key], delete state.alerts[key], due.delete(key)
    countUptime(targets)
  }

  const today = () => new Date(now()).toISOString().slice(0, 10)

  function digestInput() {
    const targets = deps.instances()
    const cutoff = now() - DAY
    const recent = state.events.filter(([time]) => time > cutoff)
    const latest = history.at(-1) ?? null
    const weekAgo = latest ? ([...history].reverse().find((point) => point.at <= latest.at - 6 * DAY) ?? null) : null
    return {
      date: today(),
      instances: targets.map((target) => ({ uuid: target.uuid, name: target.name, stopped: target.stopped, maintenance: deps.inMaintenance(target.uuid) })),
      uptime: Object.fromEntries(targets.map((target) => [target.uuid, uptimeOf(target.uuid)])),
      results: Object.values(state.results),
      database: Object.fromEntries(targets.map((target) => [target.uuid, databaseTrend(target.uuid)])),
      disk: diskForecast(state.disk, now()),
      events: { warn: recent.filter(([, level]) => level === 'warn').length, error: recent.filter(([, level]) => level === 'error').length },
      storage: { latest, weekAgo },
    }
  }

  async function sendDigest(): Promise<ChannelTest[]> {
    return broadcast(config.channels, digestMessage(digestInput()), send, redact)
  }

  function daily() {
    const hour = new Date(now()).getUTCHours()
    // The scan starts an hour early so the digest can report fresh bucket totals.
    if (config.storageScanDaily && state.lastScanDay !== today() && hour === (config.digest.hour + 23) % 24 && deps.startStorageScan?.()) state.lastScanDay = today()
    const channels = enabledChannels()
    // The day is only used up once the digest is queued for a channel; the queue is saved with it.
    if (config.digest.enabled && channels.length && state.digestDay !== today() && hour === config.digest.hour) {
      state.digestDay = today()
      const message = digestMessage(digestInput())
      for (const channel of channels) state.outbox.push({ id: randomUUID(), channel: channel.id, kind: 'digest', message, day: today(), created: now(), attempts: 0, retryAt: 0 })
    }
  }

  async function pass(force: boolean) {
    await checks(force)
    await recordScan()
    if (!force) daily()
    await deliverAll()
    await saveState()
  }

  // Scheduled rounds coalesce, as do forced runs; the two never overlap each other.
  const round = singleFlight(() => exclusive(() => pass(false)))
  const forceRound = singleFlight(() => exclusive(() => pass(true)))

  // ---- Panel events: problems, automatic restarts and recoveries the panel already records.
  function event(entry: { t: number; level: 'info' | 'warn' | 'error'; instance: string; text: string }) {
    if (entry.level !== 'info') state.events = [...state.events.filter(([time]) => time > now() - DAY), [entry.t, entry.level]]
    if (!config.forwardEvents || !enabledChannels().length) return
    const recovery = entry.level === 'info' && entry.text === 'Answering again.'
    if (entry.level === 'info' && !recovery) return
    if (quietInstance(entry.instance)) return
    if (!recovery && !gate(entry.instance, entry.text, entry.t)) return
    const message: Message = { title: `${recovery ? 'Recovered' : entry.level === 'error' ? 'Problem' : 'Warning'}: ${entry.instance}`, lines: [redact(entry.text)], level: recovery ? 'recovered' : entry.level === 'error' ? 'problem' : 'warning' }
    arrivals.push({ instance: entry.instance, recovery, message })
    kick()
  }

  function deliveries(): DeliveryView[] {
    const name = (id: string) => config.channels.find((channel) => channel.id === id)?.name ?? id
    const alerts = Object.entries(state.alerts).flatMap(([key, alert]) =>
      Object.entries(alert.channels)
        .filter(([, entry]) => entry.attempts > 0)
        .map(([id, entry]): DeliveryView => ({ channel: name(id), about: state.results[key]?.label ?? key, attempts: entry.attempts, retryAt: entry.parked ? null : entry.retryAt, error: entry.error ?? null, gaveUp: Boolean(entry.parked) })),
    )
    const queued = state.outbox
      .filter((entry) => entry.attempts > 0)
      .map((entry): DeliveryView => ({ channel: name(entry.channel), about: entry.message.title, attempts: entry.attempts, retryAt: entry.retryAt, error: entry.error ?? null, gaveUp: false }))
    return [...alerts, ...queued]
  }

  async function view(): Promise<MonitoringView> {
    const targets = deps.instances()
    return {
      config: viewConfig(config),
      results: Object.values(state.results)
        .map((shown) => ({ ...shown, notified: Object.values(state.alerts[shown.key]?.channels ?? {}).some((channel) => channel.told) }))
        .sort((a, b) => a.label.localeCompare(b.label)),
      uptime: Object.fromEntries(targets.map((target) => [target.uuid, uptimeOf(target.uuid)])),
      database: Object.fromEntries(targets.map((target) => [target.uuid, databaseTrend(target.uuid)])),
      disk: { samples: state.disk.filter(([time]) => time > now() - 30 * DAY), forecast: diskForecast(state.disk, now()) },
      maintenance: targets.filter((target) => deps.inMaintenance(target.uuid)).map((target) => target.uuid),
      lastDigest: state.lastDigest,
      deliveries: deliveries(),
      capabilities: (await deps.capabilities?.()) ?? { database: Boolean(deps.database), docker: Boolean(deps.containers), buckets: Boolean(deps.browse) },
    }
  }

  const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
  const refuse = (message: string, status = 400) => Object.assign(new Error(message), { status })

  async function handle(method: string, segments: string[], params: URLSearchParams, body: any): Promise<Response> {
    const [first, second] = segments
    if (!first && method === 'GET') return json(await view())
    if (first === 'config' && method === 'POST') {
      const known = new Set(deps.instances().map((target) => target.uuid))
      config = parseConfig(body, config, (uuid) => known.has(uuid))
      gate = eventGate(Math.max(30 * 60_000, config.repeatHours * HOUR))
      await atomicWrite(configFile, JSON.stringify(config, null, 2))
      // New or changed checks run on the next round instead of waiting out their interval.
      due.clear()
      // A channel added while a problem is open hears about it now.
      kick()
      return json(await view())
    }
    if (first === 'test' && method === 'POST') {
      const chosen = typeof body?.channel === 'string' ? config.channels.filter((channel) => channel.id === body.channel) : config.channels.filter((channel) => channel.enabled)
      if (!chosen.length) throw refuse('Add and save a channel first')
      const message: Message = { title: 'Test notification', lines: ['Camberdock can reach this channel. Problems, recoveries and the daily digest will arrive here.'], level: 'info' }
      return json({ results: await broadcast(chosen.map((channel) => ({ ...channel, enabled: true })), message, send, redact) })
    }
    if (first === 'digest' && method === 'GET') return json({ message: digestMessage(digestInput()) })
    if (first === 'digest' && method === 'POST') {
      if (!config.channels.some((channel) => channel.enabled)) throw refuse('Add and save a channel first')
      return json({ results: await sendDigest() })
    }
    if (first === 'run' && method === 'POST') {
      await forceRound()
      return json(await view())
    }
    if (first === 'storage' && second === 'history' && method === 'GET') return json({ points: history })
    if (first === 'storage' && second === 'browse' && method === 'GET') {
      if (!deps.browse) throw refuse('No instance keeps its files in buckets')
      const prefix = params.get('prefix') ?? ''
      if (prefix.length > 1024) throw refuse('That folder path is too long')
      return json(await deps.browse(params.get('bucket'), prefix, params.get('cursor')))
    }
    if (first === 'storage' && second === 'link' && method === 'GET') {
      if (!deps.link) throw refuse('No instance keeps its files in buckets')
      const bucket = params.get('bucket') ?? ''
      const key = params.get('key') ?? ''
      if (!bucket || !key || key.length > 1024) throw refuse('Choose a file')
      return json({ url: await deps.link(bucket, key) })
    }
    throw refuse('Not found', 404)
  }

  function transferInstance(from: string, to: string) {
    return exclusive(async () => {
      if (!config.instances[from]) return
      const instances = { ...config.instances, [to]: config.instances[from] }
      delete instances[from]
      const next = { ...config, instances }
      await atomicWrite(configFile, JSON.stringify(next, null, 2))
      config = next
      due.clear()
    })
  }

  return { load, round, forceRound, event, view, handle, transferInstance, config: () => config }
}

export type Monitoring = ReturnType<typeof createMonitoring>
