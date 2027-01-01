import { appendFile, readFile, rename, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { AuditEntry } from '../../shared/audit'

// Keep request bodies, query strings, environment names and arbitrary URL segments out of the log.
const resources = new Set('panel-update access tokens instances policy storage dashboard updates applications protection schedule servers monitoring maintenance jobs app-templates previews migrations automation queue rollout upgrade provisioning upkeep config-backup memory costs app-presets setup-steps'.split(' '))
const operations = new Set('auto skip seen connect protect create start stop restart upgrade rollback restore delete clone rebuild finish undo backup backups env deploy source settings resize sizing domains dashboard r2-fix dns admin-key update scan clean test pause resume retry cancel batch provision promote copy environments previews poll extend reconcile adopt verify recovery approve code rehearsals sleep wake sync refresh reconcile preset development plan auto-wake order dismiss capacity cleanup run config digest check next halt unskip reschedule empty-trash servers placement validate cutover keep-original abort'.split(' '))
export function describeRequest(path: string) {
  const [, , resource, id, operation, step, detail] = path.split('/')
  const scoped = resource === 'instances'
  // In these the segment after the resource names one thing, unless nothing follows it.
  const nested = ['applications', 'queue', 'provisioning', 'servers', 'migrations'].includes(resource)
  const verb = scoped ? operation : nested ? operation ?? id : id
  const parts = [resources.has(resource) ? resource : 'other']
  if (operations.has(verb)) parts.push(verb)
  for (const more of [step, detail]) if (operations.has(more)) parts.push(more)
  if (resource === 'provisioning' && !id) parts.push('order')
  if (resource === 'queue' && id === 'batch') parts.push('batch')
  return { action: parts.join('/'), target: scoped && /^[a-zA-Z0-9_-]{1,80}$/.test(id ?? '') ? id : '' }
}

export function auditLog(dir: string, maxBytes = 2_000_000) {
  const file = join(dir, 'audit.jsonl')
  let pending = Promise.resolve()
  const write = (entry: AuditEntry) => {
    pending = pending.then(async () => {
      const size = (await stat(file).catch(() => null))?.size ?? 0
      if (size >= maxBytes) await rename(file, file + '.1')
      await appendFile(file, JSON.stringify(entry) + '\n', {mode:0o600})
    }).catch(() => console.error('Could not persist operator audit entry'))
    return pending
  }
  async function search(query: string) {
    await pending
    const terms = query.toLowerCase().slice(0,120).split(/\s+/).slice(0,10)
    const matches: AuditEntry[] = []
    for (const path of [file,file+'.1']) {
      const lines = (await readFile(path,'utf8').catch(() => '')).split('\n').reverse()
      for (const line of lines) {
        if (!line) continue
        try {
          const entry: AuditEntry = JSON.parse(line)
          const text = [entry.actor,entry.target,entry.action,entry.method,entry.status].join(' ').toLowerCase()
          if (terms.every(term => text.includes(term))) matches.push(entry)
          if (matches.length === 250) return matches
        } catch { /* Ignore an interrupted final write. */ }
      }
    }
    return matches
  }
  return { write, search }
}
