import type { CheckResult, DatabaseTrend, DiskForecast, StoragePoint, UptimeView } from '../../shared/monitoring'
import type { Message } from './notify'

export type DigestInput = {
  date: string
  instances: { uuid: string; name: string; stopped: boolean; maintenance: boolean }[]
  uptime: Record<string, UptimeView>
  results: CheckResult[]
  database: Record<string, DatabaseTrend>
  disk: DiskForecast | null
  events: { warn: number; error: number }
  storage: { latest: StoragePoint | null; weekAgo: StoragePoint | null }
}

export const bytes = (value: number) => {
  const abs = Math.abs(value)
  return abs >= 1e12 ? `${(value / 1e12).toFixed(2)} TB` : abs >= 1e9 ? `${(value / 1e9).toFixed(2)} GB` : abs >= 1e6 ? `${(value / 1e6).toFixed(1)} MB` : `${Math.round(value / 1e3)} KB`
}
const pct = (value: number) => `${value >= 99.995 ? '100' : value.toFixed(2)}%`

export function digestMessage(input: DigestInput): Message {
  const open = input.results.filter((result) => result.status === 'warn' || result.status === 'fail')
  const lines: string[] = []
  const live = input.instances.filter((inst) => !inst.stopped)
  lines.push(`${live.length} instance${live.length === 1 ? '' : 's'} running${input.instances.length > live.length ? `, ${input.instances.length - live.length} stopped` : ''}. ${open.length ? `${open.length} open problem${open.length === 1 ? '' : 's'}.` : 'No open problems.'}`)
  lines.push('')
  for (const inst of input.instances) {
    const parts: string[] = []
    if (inst.stopped) parts.push('stopped')
    if (inst.maintenance) parts.push('in maintenance')
    const up = input.uptime[inst.uuid]
    if (up?.day != null) parts.push(`up ${pct(up.day)} today, ${up.week != null ? pct(up.week) : 'n/a'} this week`)
    const db = input.database[inst.uuid]
    if (db?.bytes != null) parts.push(`database ${bytes(db.bytes)}${db.perDay != null ? ` (${db.perDay >= 0 ? '+' : ''}${bytes(db.perDay)}/day)` : ''}`)
    const tls = input.results.find((result) => result.uuid === inst.uuid && result.kind === 'tls' && result.value != null)
    if (tls?.value != null) parts.push(`certificate ${Math.floor(tls.value)} days`)
    lines.push(`• ${inst.name}: ${parts.join(', ') || 'no data yet'}`)
  }
  if (open.length) {
    lines.push('', 'Open problems:')
    for (const result of open) lines.push(`• ${result.label}: ${result.detail}${result.muted ? ' (muted for maintenance)' : ''}`)
  }
  const extra: string[] = []
  if (input.disk) extra.push(`Disk ${input.disk.usedPct.toFixed(0)}% used, ${bytes(input.disk.free)} free${input.disk.daysLeft != null ? `, full in about ${Math.round(input.disk.daysLeft)} days at this rate` : ''}.`)
  const { latest, weekAgo } = input.storage
  if (latest) extra.push(`Bucket storage ${bytes(latest.total)}${weekAgo ? ` (${latest.total >= weekAgo.total ? '+' : ''}${bytes(latest.total - weekAgo.total)} in 7 days)` : ''}.`)
  if (input.events.error || input.events.warn) extra.push(`Last 24 hours: ${input.events.error} problem${input.events.error === 1 ? '' : 's'} and ${input.events.warn} warning${input.events.warn === 1 ? '' : 's'} in Activity.`)
  if (extra.length) lines.push('', ...extra)
  return { title: `Daily health digest, ${input.date}`, lines, level: open.some((result) => result.status === 'fail' && !result.muted) ? 'problem' : open.length ? 'warning' : 'info' }
}
