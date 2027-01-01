import type { Limits } from './contracts'

export type MemoryPart = 'backend' | 'postgres'
export const MEMORY_LEVELS = [80, 90, 95] as const
export type MemoryLevel = (typeof MEMORY_LEVELS)[number]
export type Confidence = 'low' | 'medium' | 'high'

export type MemorySettings = {
  // Evaluate sustained 80/90/95% alerts at all.
  alerts: boolean
  // Send raised and recovered alerts to the channels set up under Monitoring.
  notify: boolean
  // How long a level must hold, and how long usage must stay under it, before an alert opens or recovers.
  sustainMinutes: number
  // Percentage points under the alert's level that usage must fall to before it counts as recovered.
  hysteresis: number
  // How many days of daily peaks right-sizing and trends look at.
  lookbackDays: number
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = { alerts: true, notify: true, sustainMinutes: 15, hysteresis: 5, lookbackDays: 30 }

export type Growth = {
  growing: boolean
  // Least-squares slope of complete days' peaks, bytes per day.
  perDay: number | null
  r2: number | null
  days: number
  detail: string
}

export type Forecast = {
  limit: number
  current: number
  perDay: number
  daysTo90: number | null
  daysToFull: number | null
  // Days to full at the slope plus and minus one standard error. latest is null when the slow end never fills.
  earliest: number | null
  latest: number | null
  at: number | null
  confidence: Confidence
}

export type Coverage = {
  // Days with any reading, days with at least half their readings, and readings left out for maintenance.
  days: number
  complete: number
  maintenance: number
  firstDay: string | null
}

export type RightSizeVerdict = 'shrink' | 'grow' | 'ok' | 'insufficient' | 'unmeasured'
export type PartRightSize = {
  part: MemoryPart
  limit: number | null
  peak: number | null
  recommended: number | null
  // recommended - limit: negative frees memory, positive asks for more.
  change: number
  verdict: RightSizeVerdict
  detail: string
}

export type AlertDelivery = { attempts: number; retryAt: number | null; error: string | null; gaveUp: boolean }
export type MemoryAlertView = {
  key: string
  scope: 'instance' | 'server'
  uuid: string
  part: MemoryPart | null
  label: string
  level: MemoryLevel | null
  since: number
  told: MemoryLevel | null
  held: 'gap' | 'maintenance' | null
  pct: number | null
  delivery: AlertDelivery | null
}

export type InstanceMemoryView = {
  uuid: string
  name: string
  server: string | null
  serverName: string | null
  stopped: boolean
  measured: boolean
  reason: string | null
  at: number | null
  usage: Record<MemoryPart, number | null>
  limits: Record<MemoryPart, number | null>
  growth: Record<MemoryPart, Growth>
  forecast: Record<MemoryPart, Forecast | null>
  rightSize: PartRightSize[]
  savings: number
  needs: number
  coverage: Coverage
}

export type ServerMemoryView = {
  uuid: string
  name: string
  measured: boolean
  reason: string | null
  // Memory the server can give instances: its size less what is kept free.
  available: number | null
  usage: number | null
  at: number | null
  pct: number | null
  growth: Growth | null
  forecast: Forecast | null
  savings: number
  needs: number
  coverage: Coverage
}

export type MemoryView = {
  settings: MemorySettings
  intervalSeconds: number
  generatedAt: number
  servers: ServerMemoryView[]
  instances: InstanceMemoryView[]
  alerts: MemoryAlertView[]
}

export type CapacityRequest = { dev: Limits; prod: Limits; devCount: number; prodCount: number; rightSized: boolean }
export type CapacityServer = {
  uuid: string
  name: string
  available: number | null
  committed: number
  // How many more of each would fit on this server on its own, with nothing else added.
  fitsDev: number
  fitsProd: number
  placedDev: number
  placedProd: number
  reasons: string[]
  warnings: string[]
}
export type CapacityResult = {
  rightSized: boolean
  servers: CapacityServer[]
  totals: { dev: number; prod: number }
  placed: { dev: number; prod: number }
  unplaced: { dev: number; prod: number; why: string | null }
  notes: string[]
}

// The Standard application template's sizes, so the calculator starts from what provisioning creates.
export const DEFAULT_PROFILES: { dev: Limits; prod: Limits } = {
  prod: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' },
  dev: { backendCpus: '1', backendMemory: '2G', postgresCpus: '0.5', postgresMemory: '1G' },
}
