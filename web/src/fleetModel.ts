// What the fleet dashboard shows, worked out without React so it is tested with the server.
import { isDown, type Power } from '../../shared/power'
import type { CapacityServer, MemoryAlertView, MemoryPart } from '../../shared/memory'
import { type InstanceHistory, type MemoryPoint, pointTotal } from '../../shared/memory-history'

export type Share = {
  uuid: string
  name: string
  stopped: boolean
  measured: boolean
  backend: number | null
  postgres: number | null
  total: number | null
  // This instance's part of everything the fleet uses now.
  share: number
  limit: number | null
  pctOfLimit: number | null
  points: MemoryPoint[]
}

export function sharesOf(instances: InstanceHistory[]): Share[] {
  const rows = instances.map((inst) => {
    const latest = [...inst.points].reverse().find((point) => pointTotal(point) != null) ?? null
    const limit = inst.limits.backend != null && inst.limits.postgres != null ? inst.limits.backend + inst.limits.postgres : null
    const total = latest ? pointTotal(latest) : null
    return { uuid: inst.uuid, name: inst.name, stopped: inst.stopped, measured: inst.measured, backend: latest?.[1] ?? null, postgres: latest?.[2] ?? null, total, share: 0, limit, pctOfLimit: total != null && limit ? total / limit : null, points: inst.points }
  })
  const sum = rows.reduce((total, row) => total + (row.total ?? 0), 0)
  for (const row of rows) row.share = sum && row.total ? row.total / sum : 0
  return rows.sort((a, b) => (b.total ?? -1) - (a.total ?? -1) || a.name.localeCompare(b.name))
}

export type Headline = {
  available: number
  committed: number
  // Memory no limit has claimed yet, server by server, so an over-committed server never hides another's room.
  uncommitted: number
  used: number | null
  fitsProd: number
  fitsDev: number
  unknown: string[]
  servers: { uuid: string; name: string; available: number | null; committed: number; fitsProd: number; fitsDev: number; usage: number | null; reasons: string[]; warnings: string[] }[]
}

export function capacityHeadline(servers: CapacityServer[], usage: { uuid: string; usage: number | null; available: number | null }[]): Headline {
  const known = servers.filter((server) => server.available != null)
  const measured = usage.filter((entry) => entry.usage != null)
  return {
    available: known.reduce((sum, server) => sum + server.available!, 0),
    committed: known.reduce((sum, server) => sum + server.committed, 0),
    uncommitted: known.reduce((sum, server) => sum + Math.max(0, server.available! - server.committed), 0),
    used: measured.length ? measured.reduce((sum, entry) => sum + entry.usage!, 0) : null,
    fitsProd: servers.reduce((sum, server) => sum + server.fitsProd, 0),
    fitsDev: servers.reduce((sum, server) => sum + server.fitsDev, 0),
    unknown: servers.filter((server) => server.available == null).map((server) => server.name),
    servers: servers.map((server) => ({
      uuid: server.uuid,
      name: server.name,
      available: server.available,
      committed: server.committed,
      fitsProd: server.fitsProd,
      fitsDev: server.fitsDev,
      usage: usage.find((entry) => entry.uuid === server.uuid)?.usage ?? null,
      reasons: server.reasons,
      warnings: server.warnings,
    })),
  }
}

export type AttentionAction =
  | { kind: 'restart' | 'resize' | 'dns' | 'r2fix' | 'backup'; label: string }
  | { kind: 'link'; label: string; href: string }

export type AttentionItem = {
  id: string
  tone: 'error' | 'warning'
  uuid: string | null
  title: string
  detail: string | null
  action: AttentionAction | null
}

// The few fields of a panel instance this needs, so tests can describe one in a line.
export type AttentionInstance = {
  uuid: string
  name: string
  stopped: boolean
  power?: Power | null
  health: { ok: boolean }
  issues: { level: 'error' | 'warn'; text: string; fix?: string; action?: 'dns' | 'r2fix' | 'resize' }[]
  rebuild: unknown
  backup: { limitHours?: number; lastAt: number | null; running: boolean } | null
}

export type AttentionInput = {
  now: number
  instances: AttentionInstance[]
  alerts?: MemoryAlertView[]
  forecasts?: { uuid: string; name: string; part: MemoryPart; daysToFull: number }[]
  // Memory the limits on the panel's host add up to past its size.
  overcommit?: number
}


export const isBackupStale = (backup: NonNullable<AttentionInstance['backup']>, now: number) => !backup.lastAt || now - backup.lastAt > (backup.limitHours ?? 26) * 3_600_000

const FORECAST_DAYS = 14
const PART: Record<MemoryPart, string> = { backend: 'Convex', postgres: 'Postgres' }
const ISSUE_ACTION = { dns: 'Fix DNS', resize: 'Apply', r2fix: 'Apply fix' } as const
const open = (uuid: string, tab = ''): AttentionAction => ({ kind: 'link', label: 'Open', href: `#/i/${uuid}${tab ? `/${tab}` : ''}` })
const days = (value: number) => (value < 1 ? 'within a day' : `in about ${Math.round(value)} day${Math.round(value) === 1 ? '' : 's'}`)

/** Everything an owner should act on, errors first, each with the one action that fixes it. */
export function attentionItems({ now, instances, alerts = [], forecasts = [], overcommit = 0 }: AttentionInput): AttentionItem[] {
  const items: AttentionItem[] = []
  for (const inst of instances)
    if (isDown(inst)) items.push({ id: `down:${inst.uuid}`, tone: 'error', uuid: inst.uuid, title: `${inst.name} is not answering`, detail: 'Health checks fail. A restart usually brings it back.', action: { kind: 'restart', label: 'Restart' } })
  for (const inst of instances)
    if (inst.rebuild) items.push({ id: `rebuild:${inst.uuid}`, tone: 'warning', uuid: inst.uuid, title: `${inst.name} has a rebuild waiting`, detail: 'Finish it to free the old storage, or undo it.', action: { ...open(inst.uuid), label: 'Review' } })
  for (const inst of instances)
    for (const issue of inst.issues) {
      if (issue.text.startsWith('DNS could not be checked: Cloudflare rate limit')) {
        if (!items.some(item => item.id === 'dns-rate-limit'))
          items.push({ id: 'dns-rate-limit', tone: 'warning', uuid: null, title: 'Cloudflare paused DNS checks', detail: 'Camberdock will retry automatically. No DNS changes are needed.', action: { kind: 'link', label: 'Setup', href: '#/setup' } })
        continue
      }
      // The server reports a down instance as an issue too; the restart item above already covers it.
      if (!inst.stopped && !inst.health.ok && !issue.action && issue.text.startsWith('Not answering')) continue
      items.push({
        id: `issue:${inst.uuid}:${issue.text}`,
        tone: issue.level === 'error' ? 'error' : 'warning',
        uuid: inst.uuid,
        title: `${inst.name}: ${issue.text}`,
        detail: issue.fix ?? null,
        action: issue.action ? { kind: issue.action, label: ISSUE_ACTION[issue.action] } : open(inst.uuid),
      })
    }
  for (const alert of alerts) {
    if (alert.level == null && !alert.delivery?.gaveUp) continue
    const href = alert.scope === 'instance' ? `#/i/${alert.uuid}` : '#/servers'
    items.push({
      id: `alert:${alert.key}`,
      tone: alert.level != null && alert.level >= 95 ? 'error' : 'warning',
      uuid: alert.scope === 'instance' ? alert.uuid : null,
      title: alert.level != null ? `${alert.label} at ${Math.round(alert.pct ?? alert.level)}% of its memory` : `Memory notice for ${alert.label} was not delivered`,
      detail: alert.level != null ? `Above ${alert.level}% for a sustained stretch.` : (alert.delivery?.error ?? 'Check the notification channels.'),
      action: { kind: 'link', label: alert.level != null ? 'Open' : 'Channels', href: alert.level != null ? href : '#/monitoring' },
    })
  }
  if (overcommit > 0)
    items.push({ id: 'overcommit', tone: 'warning', uuid: null, title: 'Memory limits exceed the server', detail: 'If several instances fill up at once, the server runs out. Lower a limit or move an instance.', action: { kind: 'link', label: 'Servers', href: '#/servers' } })
  for (const forecast of [...forecasts].sort((a, b) => a.daysToFull - b.daysToFull))
    if (forecast.daysToFull <= FORECAST_DAYS)
      items.push({ id: `forecast:${forecast.uuid}:${forecast.part}`, tone: 'warning', uuid: forecast.uuid, title: `${forecast.name}: ${PART[forecast.part]} fills its limit ${days(forecast.daysToFull)}`, detail: 'Memory has grown steadily. Raise the limit before it is reached.', action: { ...open(forecast.uuid, 'settings'), label: 'Limits' } })
  for (const inst of instances)
    if (!inst.stopped && inst.backup && !inst.backup.running && isBackupStale(inst.backup, now))
      items.push({ id: `backup:${inst.uuid}`, tone: 'warning', uuid: inst.uuid, title: inst.backup.lastAt ? `${inst.name} has no backup in the last ${inst.backup.limitHours ?? 26} hours` : `${inst.name} has never been backed up`, detail: null, action: { kind: 'backup', label: 'Back up now' } })
  const rank = { error: 0, warning: 1 }
  return items.map((item, index) => ({ item, index })).sort((a, b) => rank[a.item.tone] - rank[b.item.tone] || a.index - b.index).map(({ item }) => item)
}
