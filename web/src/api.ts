import type { PanelUpdate } from '../../shared/panel-update'
import type { SetupStep } from '../../shared/setup'
import type { Domain } from '../../shared/domains'
import type { WorkJob } from '../../shared/work'
import type { Power } from '../../shared/power'
import type { SizingMode, BackupEntry } from '../../shared/contracts'
export type { SizingMode, Policy, Limits, BackupEntry } from '../../shared/contracts'
export type Issue = { level: 'error' | 'warn'; text: string; fix?: string; action?: 'dns' | 'r2fix' | 'resize' }
export type Instance = {
  uuid: string
  name: string
  url: string | null
  siteUrl: string | null
  domains: Domain[]
  tag: string
  status: string | null
  health: { ok: boolean; version: string | null; latencyMs: number | null; checkedAt: number; fails: number }
  history: number[]
  issues: Issue[]
  rebuild: { prefix: string; startedAt: number; bytes: number; objects: number } | null
  onDisk?: boolean
  image: { commit: string; built: string } | null
  updateAvailable: boolean
  updateProblem?: string | null
  stopped: boolean
  power?: Power | null
  held: boolean
  code: Code | null
  usage: { cpu: number | null; memory: number; memoryLimit: number } | null
  parts: Record<Part, PartUse | null>
  limits: { backendCpus: string; backendMemory: string; postgresCpus: string; postgresMemory: string }
  sizing: Sizing | null
  rollbacks: number
  backup: { limitHours?: number; lastAt: number | null; every: number | null; nightlyHour: number | null; nextAt: number | null; running: boolean } | null
}
export type Part = 'backend' | 'postgres'
export type PartUse = { memory: number; working: number; limit: number; cpu: number | null; throttled: number | null }
export type SizingChange = { part: Part; resource: 'memory' | 'cpus'; from: number; to: number; why: string }
export type Sizing = { mode: SizingMode; override: SizingMode | null; plan: { changes: SizingChange[]; urgent: boolean; grow: boolean } | null; blocked: string | null; lastChange: number; note: string | null }
export type Deploy = { imageId: string; commit: string; built: string; since: number; hasBackup: boolean; current: boolean }
export type Job = WorkJob & { status: 'running' | 'done' | 'failed'; log: string[] }
export type FleetEvent = { t: number; level: 'info' | 'warn' | 'error'; instance: string; text: string }
export type State = {
  setup?: SetupStep[]
  update?: PanelUpdate
  role?: 'owner' | 'operator' | 'viewer'
  instances: Instance[]
  jobs: Job[]
  events: FleetEvent[]
  error: string | null
  user: string | null
  latest: { commit: string; built: string; checkedAt: number } | null
  updateError: string | null
  host: { cpus: number | null; memory: number | null; memoryUsed: number; memoryLimits: number; diskFree: number; diskTotal: number } | null
  settings: { oidc: boolean; storage: 'local' | 's3' | 'r2'; autoPin: boolean; dashboardUpdates: boolean; autofix: boolean; dns: boolean; checkSeconds: number; prepull: boolean; dashboard: boolean; offsite: boolean; git: boolean; quietHour: number; sizing: SizingMode; fixes: boolean }
}

const KEY = 'camberdock-password'
export const password = {
  get: () => {
    try {
      return sessionStorage.getItem(KEY) ?? ''
    } catch {
      return ''
    }
  },
  set: (value: string) => {
    try {
      sessionStorage.setItem(KEY, value)
    } catch {}
  },
}

export class Unauthorised extends Error {}

export async function call<T = any>(method: string, path: string, body?: unknown, pass = password.get(), signal?: AbortSignal): Promise<T> {
  const res = await fetch('/api' + path, {
    signal,
    method,
    headers: { authorization: 'Bearer ' + pass, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (res.status === 401) throw new Unauthorised('Wrong password')
  if (!res.ok) throw new Error(data.error || 'Request failed')
  if (method === 'GET' && KEPT.test(path)) kept.set(path, data)
  return data
}

// The last answer of each page's own request, so going back to a page shows it at once and in full while it
// refreshes. Only in memory, and never keys, variables or logs.
const KEPT = /^\/(memory|schedule|servers|protection|applications|monitoring|functions|costs|provisioning|doctor|storage|upkeep)\b|^\/instances\/[\w-]+\/(metrics|functions|settings|source|code|backups|rehearsals)\b/
const kept = new Map<string, unknown>()
export const recall = <T,>(path: string): T | null => (kept.get(path) as T | undefined) ?? null
export const keep = (path: string, data: unknown) => void kept.set(path, data)

export const ago = (t: number) => {
  if (!t) return 'never'
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 10 ? 'just now' : s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`
}
// Memory is shown the way limits are set: 4G means 4 GiB, written "4 GB". Disk and bucket sizes use size().
export const mem = (bytes: number) => {
  const gb = bytes / 2 ** 30
  return gb >= 1 ? `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2).replace(/\.?0+$/, '')} GB` : `${Math.round(bytes / 2 ** 20)} MB`
}
export const clock = (t: number, now = Date.now()) => {
  const time = new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const days = Math.round((new Date(t).setHours(0, 0, 0, 0) - new Date(now).setHours(0, 0, 0, 0)) / 86_400_000)
  return days === 0 ? time : days === 1 ? `tomorrow ${time}` : `${new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} ${time}`
}
export const cadence = (every: number | null, nightlyHour: number | null) => (every === 1 ? 'Hourly' : every ? `Every ${every}h` : nightlyHour == null ? 'By hand only' : 'Nightly')
export const size = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`)

export const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })
export type Changelog = { from: string; to: string; built: string; total: number; url: string; commits: { sha: string; date: string; title: string; notable: boolean }[] }
export type Check = { name: string; state: 'ok' | 'warn' | 'fail'; detail: string; fix?: string; action?: { label: string; path: string } }

export async function downloadBackup(uuid: string, entry: BackupEntry) {
  const res = await fetch(`/api/instances/${uuid}/backups/${entry.name}/download`, { headers: { authorization: 'Bearer ' + password.get() } })
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || 'Download failed')
  const link = document.createElement('a')
  if (res.headers.get('content-type')?.includes('json')) link.href = ((await res.json()) as { url: string }).url
  else {
    link.href = URL.createObjectURL(await res.blob())
    link.download = entry.name
  }
  link.click()
  if (link.href.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(link.href), 30_000)
}
export type Rollout = { commit: string; state: 'soaking' | 'rolling' | 'done' | 'failed' | 'halted'; canaryAt: number; note: string }
export type StorageView = { scannedAt: number | null; unidentified: string[]; folders: { prefix: string; bytes: number; objects: number; newest: number; owner: string | null; state: 'live' | 'rebuild' | 'leftover' | 'trash' }[] }
export type CodeDeploy = { commit: string; message: string; at: number; by: string | null; ok: boolean; note?: string }
export type Code = { repo: string; branch: string; path: string; autoDeploy: boolean; live: CodeDeploy | null; head: { sha: string; message: string; at: number } | null; behind: boolean }
export type Sample = [time: number, latency: number | null, memory: number | null, cpu: number | null, database: number | null]

// Server-sent events over fetch, so the password header can be sent. Resolves when the stream ends.
// The panel sends something at least every 20 seconds. A line that is quiet for longer is dead, as after a laptop slept.
const QUIET_MS = 45_000
const heard = <T>(read: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([read, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('No live updates')), QUIET_MS)))]).finally(() => clearTimeout(timer))
}

export async function stream(onState: (state: State) => void, signal: AbortSignal) {
  const res = await fetch('/api/stream', { headers: { authorization: 'Bearer ' + password.get() }, signal })
  if (res.status === 401) throw new Unauthorised('Wrong password')
  if (!res.ok || !res.body) throw new Error('No live updates')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await heard(reader.read()).catch((error) => {
      void reader.cancel().catch(() => {})
      throw error
    })
    if (done) return
    buffer += value
    for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
      const data = buffer
        .slice(0, end)
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n')
      buffer = buffer.slice(end + 2)
      if (data) onState(JSON.parse(data))
    }
  }
}
