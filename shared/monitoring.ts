export type ChannelKind = 'slack' | 'discord' | 'email'
export type Channel = { id: string; kind: ChannelKind; name: string; url: string; to?: string; enabled: boolean }
// What the API returns: the webhook address is a secret, so only its tail is shown.
export type ChannelView = Omit<Channel, 'url'> & { urlHint: string }

export type HttpMethod = 'GET' | 'HEAD' | 'POST'
export type HttpCheck = { id: string; path: string; method: HttpMethod; expectStatus: number; contains?: string; body?: string }

export type InstanceChecks = {
  tls: boolean
  http: HttpCheck[]
  websocket: boolean
  websocketPath: string
  database: boolean
  storage: boolean
  restarts: boolean
}

export type Thresholds = {
  tlsDays: number
  connectionsPct: number
  growthMbPerDay: number
  restartCount: number
  restartMinutes: number
  diskDays: number
}

export type MonitoringConfig = {
  channels: Channel[]
  instances: Record<string, InstanceChecks>
  thresholds: Thresholds
  disk: boolean
  digest: { enabled: boolean; hour: number }
  storageScanDaily: boolean
  forwardEvents: boolean
  repeatHours: number
}
export type MonitoringConfigView = Omit<MonitoringConfig, 'channels'> & { channels: ChannelView[] }

export type CheckKind = 'tls' | 'http' | 'websocket' | 'database' | 'storage' | 'restarts' | 'disk'
export type CheckStatus = 'ok' | 'warn' | 'fail' | 'unknown'
export type CheckResult = {
  key: string
  uuid: string | null
  kind: CheckKind
  label: string
  status: CheckStatus
  detail: string
  at: number
  value?: number
  muted?: boolean
  notified?: boolean
  // Why the latest attempt could not run, while the reading shown is an earlier one.
  skipped?: string
}

export type DiskForecast = { usedPct: number; free: number; total: number; perDay: number | null; daysLeft: number | null }
export type UptimeView = { day: number | null; week: number | null }
export type DatabaseTrend = { bytes: number | null; perDay: number | null; connections: number | null; maxConnections: number | null }

export type MonitoringView = {
  config: MonitoringConfigView
  results: CheckResult[]
  uptime: Record<string, UptimeView>
  database: Record<string, DatabaseTrend>
  disk: { samples: [time: number, used: number, total: number][]; forecast: DiskForecast | null }
  maintenance: string[]
  lastDigest: string | null
  // Notices still owed to a channel after a failed send, including ones given up on.
  deliveries: DeliveryView[]
  capabilities: { database: boolean; docker: boolean; buckets: boolean }
}

export type StoragePoint = { at: number; total: number; owners: Record<string, number> }
export type StorageListing = {
  buckets: string[]
  bucket: string
  prefix: string
  prefixes: string[]
  objects: { key: string; size: number; modified: number }[]
  next: string | null
}

export type DeliveryView = { channel: string; about: string; attempts: number; retryAt: number | null; error: string | null; gaveUp: boolean }

export type ChannelTest = { id: string; name: string; ok: boolean; error?: string }

export const DEFAULT_WEBSOCKET_PATH = '/api/1.31.0/sync'
export const DEFAULT_THRESHOLDS: Thresholds = { tlsDays: 14, connectionsPct: 80, growthMbPerDay: 500, restartCount: 3, restartMinutes: 30, diskDays: 14 }
export const emptyChecks = (): InstanceChecks => ({ tls: false, http: [], websocket: false, websocketPath: DEFAULT_WEBSOCKET_PATH, database: false, storage: false, restarts: false })
export const defaultConfig = (): MonitoringConfig => ({
  channels: [],
  instances: {},
  thresholds: { ...DEFAULT_THRESHOLDS },
  disk: false,
  digest: { enabled: false, hour: 8 },
  storageScanDaily: false,
  forwardEvents: false,
  repeatHours: 6,
})
