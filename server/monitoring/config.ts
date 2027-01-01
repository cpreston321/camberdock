import { randomBytes } from 'node:crypto'
import {
  type Channel,
  type ChannelKind,
  type ChannelView,
  DEFAULT_THRESHOLDS,
  DEFAULT_WEBSOCKET_PATH,
  defaultConfig,
  type HttpCheck,
  type HttpMethod,
  type InstanceChecks,
  type MonitoringConfig,
  type MonitoringConfigView,
  type Thresholds,
} from '../../shared/monitoring'

const KINDS: ChannelKind[] = ['slack', 'discord', 'email']
const METHODS: HttpMethod[] = ['GET', 'HEAD', 'POST']
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PATH = /^\/[\x21-\x7e]{0,500}$/

const invalid = (message: string) => Object.assign(new Error(message), { status: 400 })
const id = () => randomBytes(6).toString('hex')

export function urlHint(url: string) {
  try {
    const parsed = new URL(url)
    return `${parsed.host}/…${url.slice(-4)}`
  } catch {
    return '…'
  }
}

export function viewConfig(config: MonitoringConfig): MonitoringConfigView {
  return { ...config, channels: config.channels.map(({ url, ...rest }): ChannelView => ({ ...rest, urlHint: urlHint(url) })) }
}

function webhookUrl(value: unknown): string {
  const text = String(value ?? '').trim()
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    throw invalid('Give the full webhook address, starting with https://')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(parsed.hostname))) throw invalid('Webhook addresses must use https://')
  return text
}

function channels(input: unknown, previous: Channel[]): Channel[] {
  if (!Array.isArray(input)) return previous
  if (input.length > 10) throw invalid('At most 10 channels')
  return input.map((raw: any): Channel => {
    const kind = KINDS.includes(raw?.kind) ? (raw.kind as ChannelKind) : null
    if (!kind) throw invalid('A channel is Slack, Discord or email')
    const before = previous.find((channel) => channel.id === raw.id)
    // The page never sees the saved address, so an empty one keeps it.
    const url = raw.url ? webhookUrl(raw.url) : before?.url
    if (!url) throw invalid(`Give the ${kind === 'email' ? 'email relay' : kind} webhook address`)
    const to = kind === 'email' ? String(raw.to ?? '').trim() : undefined
    if (kind === 'email' && !to?.split(',').every((address) => EMAIL.test(address.trim()))) throw invalid('Give the email addresses to send to, separated by commas')
    const name = String(raw.name ?? '').trim().slice(0, 60) || kind[0].toUpperCase() + kind.slice(1)
    const keptId = before?.id ?? (typeof raw.id === 'string' && /^[a-f0-9]{12}$/.test(raw.id) ? raw.id : id())
    return { id: keptId, kind, name, url, ...(to ? { to } : {}), enabled: raw.enabled !== false }
  })
}

function httpChecks(input: unknown): HttpCheck[] {
  if (!Array.isArray(input)) return []
  if (input.length > 10) throw invalid('At most 10 HTTP action checks per instance')
  return input.map((raw: any): HttpCheck => {
    const path = String(raw?.path ?? '').trim()
    if (!PATH.test(path)) throw invalid('An HTTP action path starts with / and has no spaces, like /health')
    const method = METHODS.includes(raw.method) ? (raw.method as HttpMethod) : 'GET'
    const expectStatus = Number(raw.expectStatus ?? 200)
    if (!Number.isInteger(expectStatus) || expectStatus < 100 || expectStatus > 599) throw invalid('The expected status is a number from 100 to 599')
    const contains = method === 'HEAD' ? '' : String(raw.contains ?? '').slice(0, 200)
    const body = method === 'POST' ? String(raw.body ?? '').slice(0, 4000) : ''
    return { id: typeof raw.id === 'string' && /^[a-f0-9]{12}$/.test(raw.id) ? raw.id : id(), path, method, expectStatus, ...(contains ? { contains } : {}), ...(body ? { body } : {}) }
  })
}

function instanceChecks(input: unknown, known: (uuid: string) => boolean, previous: Record<string, InstanceChecks>): Record<string, InstanceChecks> {
  if (!input || typeof input !== 'object') return previous
  const result: Record<string, InstanceChecks> = {}
  for (const [uuid, raw] of Object.entries(input as Record<string, any>)) {
    // Settings of an instance the panel cannot see right now are kept rather than dropped.
    if (!known(uuid) && !previous[uuid]) continue
    const websocketPath = String(raw?.websocketPath ?? DEFAULT_WEBSOCKET_PATH).trim() || DEFAULT_WEBSOCKET_PATH
    if (!PATH.test(websocketPath)) throw invalid('The WebSocket path starts with /, like /api/1.31.0/sync')
    result[uuid] = {
      tls: raw?.tls === true,
      http: httpChecks(raw?.http),
      websocket: raw?.websocket === true,
      websocketPath,
      database: raw?.database === true,
      storage: raw?.storage === true,
      restarts: raw?.restarts === true,
    }
  }
  return result
}

function bounded(value: unknown, fallback: number, min: number, max: number, label: string) {
  if (value === undefined) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) throw invalid(`${label} is between ${min} and ${max}`)
  return number
}

function thresholds(input: any, previous: Thresholds): Thresholds {
  const raw = input ?? {}
  return {
    tlsDays: bounded(raw.tlsDays, previous.tlsDays, 1, 90, 'Certificate warning days'),
    connectionsPct: bounded(raw.connectionsPct, previous.connectionsPct, 10, 100, 'The connection limit share'),
    growthMbPerDay: bounded(raw.growthMbPerDay, previous.growthMbPerDay, 1, 1_000_000, 'Daily database growth'),
    restartCount: Math.round(bounded(raw.restartCount, previous.restartCount, 2, 50, 'Restarts before an alert')),
    restartMinutes: Math.round(bounded(raw.restartMinutes, previous.restartMinutes, 5, 1440, 'The restart window')),
    diskDays: bounded(raw.diskDays, previous.diskDays, 1, 365, 'Disk forecast days'),
  }
}

export function parseConfig(body: any, previous: MonitoringConfig, known: (uuid: string) => boolean): MonitoringConfig {
  const hour = bounded(body?.digest?.hour, previous.digest.hour, 0, 23, 'The digest hour')
  if (!Number.isInteger(hour)) throw invalid('The digest hour is a whole number from 0 to 23')
  return {
    channels: channels(body?.channels, previous.channels),
    instances: instanceChecks(body?.instances, known, previous.instances),
    thresholds: thresholds(body?.thresholds, previous.thresholds),
    disk: typeof body?.disk === 'boolean' ? body.disk : previous.disk,
    digest: { enabled: typeof body?.digest?.enabled === 'boolean' ? body.digest.enabled : previous.digest.enabled, hour },
    storageScanDaily: typeof body?.storageScanDaily === 'boolean' ? body.storageScanDaily : previous.storageScanDaily,
    forwardEvents: typeof body?.forwardEvents === 'boolean' ? body.forwardEvents : previous.forwardEvents,
    repeatHours: bounded(body?.repeatHours, previous.repeatHours, 0, 168, 'Reminder hours'),
  }
}

// A file written by an older panel, or edited by hand, is read field by field so a gap cannot break checks.
export function loadConfig(raw: unknown): MonitoringConfig {
  const base = defaultConfig()
  if (!raw || typeof raw !== 'object') return base
  try {
    return parseConfig(raw, { ...base, channels: [] }, () => true)
  } catch {
    return { ...base, ...(raw as Partial<MonitoringConfig>), thresholds: { ...DEFAULT_THRESHOLDS, ...(raw as any).thresholds } }
  }
}
