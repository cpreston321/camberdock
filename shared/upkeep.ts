// ---- Convex releases
const CONVEX_REPO = 'https://github.com/convex/convex-backend'
export const CONVEX_CHANGELOG = `${CONVEX_REPO}/blob/main/self-hosted/CHANGELOG.md`
export const convexChanges = (from: string, to: string) => (from === to ? `${CONVEX_REPO}/commits/${to}` : `${CONVEX_REPO}/compare/${from}...${to}`)

export type ReleaseCategory = 'breaking' | 'migration' | 'security' | 'storage' | 'reliability' | 'performance' | 'feature' | 'dashboard' | 'other'
export type ReleaseRisk = 'high' | 'medium' | 'low'
export type ReleaseSummary = {
  from: string
  to: string
  total: number
  // How many of the commits were read: GitHub's compare lists at most 250.
  read: number
  counts: Partial<Record<ReleaseCategory, number>>
  risk: ReleaseRisk
  headline: string
  highlights: { sha: string; title: string; category: ReleaseCategory }[]
  url: string | null
}
export type Release = {
  commit: string
  built: string
  detectedAt: number
  summary: ReleaseSummary | null
  summaryError: string | null
}
export type ReleasesView = {
  latest: { commit: string; built: string; checkedAt: number } | null
  checkError: string | null
  releases: Release[]
  // Instances whose running commit differs from the latest release.
  behind: { uuid: string; name: string; commit: string | null }[]
  // Instances whose running commit the panel does not know.
  unknown: string[]
}

// ---- Upgrade windows
export type SignalId = 'backendCpu' | 'postgresCpu' | 'latency'
export type Signal = { id: SignalId; label: string; weight: number; samples: number }
export type Confidence = 'high' | 'medium' | 'low' | 'none'
export type WindowPick = {
  // Hour of the week in UTC: 0 is Sunday 00:00 UTC.
  startHour: number
  hours: number
  // 0 is the quietest hour seen on any instance, 1 the busiest.
  load: number
  // Share of the window's hours that had readings.
  coverage: number
}
export type InstanceWindow = { uuid: string; name: string; pick: WindowPick | null; confidence: Confidence; days: number }
export type WindowsView = {
  basis: 'proxy'
  proxyNote: string
  signals: Signal[]
  hours: number
  days: number
  confidence: Confidence
  picks: WindowPick[]
  // Average proxy load for each hour of the day (UTC), 0 to 1, or null without readings.
  hourOfDay: (number | null)[]
  quietHour: { hour: number; load: number | null; rank: number | null }
  instances: InstanceWindow[]
}

// ---- Docker cleanup
export type CleanupKind = 'image' | 'container'
export type CleanupItem = {
  id: string
  kind: CleanupKind
  ref: string
  bytes: number | null
  created: number | null
  reason: string
  // Changes when anything the decision rests on changes, so a confirmed plan cannot remove something else.
  fingerprint: string
}
export type CleanupPlan = {
  planId: string
  createdAt: number
  expiresAt: number
  candidates: CleanupItem[]
  kept: (Omit<CleanupItem, 'fingerprint'> & { protectedBy: string })[]
  blocked: string | null
  executeEnabled: boolean
  minAgeDays: number
}
export type CleanupResult = { removed: string[]; skipped: { id: string; ref: string; reason: string }[] }
