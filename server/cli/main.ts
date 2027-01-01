import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { SCOPES, ROLE_SCOPES } from '../access/scopes'
import { isRevokeBy, TokenStore } from '../access/tokens'
import { encodeId, v1Client } from '../../shared/v1-client'

const USAGE = `camberdock <command>

Token admin (runs on the panel host, against its data directory):
  token create --name <name> --scopes <a,b> [--expires 90d]   Print a new token once
               --scopes code:deploy --instance <uuid>         One that only deploys code to that instance
  token list                                                  Names, scopes, expiry, last use
  token revoke <id|name> [--by id|name]                       Asks for --by if the target is one token's id and another's name
  scopes                                                      Every scope, and what each role may grant
  Options: --data-dir <dir> (default: $DATA_DIR or ./data)

API (needs CAMBERDOCK_URL and CAMBERDOCK_TOKEN):
  whoami
  instances | instance <uuid>
  events [--limit 60] | jobs | job <id>
  metrics <uuid> [--range 24h|7d] | logs <uuid> [--lines 200]
  backups <uuid> | backup <uuid>
  restart <uuid> | stop <uuid> | start <uuid>
  upgrade <uuid> --tag <tag>
  Add --json for raw output.`

const { values: flags, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    'data-dir': { type: 'string' }, name: { type: 'string' }, scopes: { type: 'string' }, expires: { type: 'string' }, by: { type: 'string' }, instance: { type: 'string' },
    limit: { type: 'string' }, range: { type: 'string' }, lines: { type: 'string' }, tag: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
})
const [command, ...rest] = positionals
const date = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) : 'never')
const table = (rows: (string | number)[][]) => {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => String(row[column]).length)))
  return rows.map((row) => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd()).join('\n')
}
const need = (value: string | undefined, what: string) => {
  if (!value) throw new Error(`Give ${what}. Run with --help for usage.`)
  return value
}

async function tokenCommand(sub: string | undefined, args: string[]) {
  const store = new TokenStore(resolve(flags['data-dir'] ?? process.env.DATA_DIR ?? './data'))
  if (sub === 'create') {
    // Whoever can run this on the host already controls the panel, so it may grant every scope.
    const { token, record } = await store.create({ name: flags.name, scopes: flags.scopes, expires: flags.expires, instance: flags.instance, createdBy: 'cli', ceiling: 'owner' })
    if (flags.json) return console.log(JSON.stringify({ token, ...record }, null, 2))
    console.error(`Created ${record.name} (${record.id}) with ${record.scopes.join(', ')}, expiring ${date(record.expiresAt)} UTC.`)
    console.error('This is the only time the token is shown:')
    return console.log(token)
  }
  if (sub === 'list') {
    const list = await store.list()
    if (flags.json) return console.log(JSON.stringify(list, null, 2))
    if (!list.length) return console.log('No tokens.')
    return console.log(table([['ID', 'NAME', 'SCOPES', 'EXPIRES', 'LAST USED', 'BY'], ...list.map((t) => [t.id, t.name, t.scopes.join(','), date(t.expiresAt) + (t.expiresAt < Date.now() ? ' (expired)' : ''), date(t.lastUsedAt), t.createdBy])]))
  }
  if (sub === 'revoke') {
    const target = need(args[0], 'a token id or name')
    if (flags.by !== undefined && !isRevokeBy(flags.by)) throw new Error('--by must be id or name')
    const revoked = await store.revoke(target, flags.by)
    if (!revoked) throw new Error(`No token ${target}`)
    return console.log(`Revoked ${revoked.name} (${revoked.id}).`)
  }
  throw new Error('token create | list | revoke')
}

async function apiCommand(name: string, args: string[]) {
  const request = v1Client(process.env.CAMBERDOCK_URL, process.env.CAMBERDOCK_TOKEN, process.env.CAMBERDOCK_ALLOW_HTTP === 'true', { id: process.env.CF_ACCESS_CLIENT_ID, secret: process.env.CF_ACCESS_CLIENT_SECRET })
  const id = () => encodeId(need(args[0], 'an instance uuid'))
  const out = (data: unknown, pretty: () => string) => console.log(flags.json ? JSON.stringify(data, null, 2) : pretty())
  switch (name) {
    case 'whoami': {
      const data = await request('GET', '/whoami')
      return out(data, () => `${data.token.name} (${data.token.id})\nScopes: ${data.scopes.join(', ')}`)
    }
    case 'instances': {
      const { instances } = await request('GET', '/instances')
      return out(instances, () => instances.length ? table([['UUID', 'NAME', 'STATE', 'VERSION', 'LATENCY', 'ISSUES'], ...instances.map((i: any) => [i.uuid, i.name, i.stopped ? 'stopped' : i.healthy ? 'healthy' : 'down', i.version ?? '-', i.latencyMs == null ? '-' : `${i.latencyMs}ms`, i.issues.length])]) : 'No instances.')
    }
    case 'instance': {
      const { instance } = await request('GET', `/instances/${id()}`)
      return out(instance, () => [`${instance.name} (${instance.uuid})`, `State:   ${instance.stopped ? 'stopped' : instance.healthy ? 'healthy' : 'down'}`, `URL:     ${instance.url ?? '-'}`, `Tag:     ${instance.tag}${instance.updateAvailable ? ' (update available)' : ''}`, ...instance.issues.map((issue: any) => `${issue.level.toUpperCase()}: ${issue.text}`)].join('\n'))
    }
    case 'events': {
      const { events } = await request('GET', `/events?limit=${Number(flags.limit) || 60}`)
      return out(events, () => events.map((e: any) => `${date(e.t)}  ${e.level.padEnd(5)}  ${e.instance}: ${e.text}`).join('\n') || 'No events.')
    }
    case 'jobs': {
      const { jobs } = await request('GET', '/jobs')
      return out(jobs, () => jobs.length ? table([['ID', 'KIND', 'TARGET', 'STATUS', 'STARTED'], ...jobs.map((j: any) => [j.id, j.kind, j.target, j.status, date(j.startedAt)])]) : 'No recent jobs.')
    }
    case 'job': {
      const { job } = await request('GET', `/jobs/${need(args[0], 'a job id').replace(/\D/g, '')}`)
      return out(job, () => [`${job.kind} of ${job.target}: ${job.status}`, ...job.log].join('\n'))
    }
    case 'metrics': {
      const data = await request('GET', `/instances/${id()}/metrics?range=${flags.range === '7d' ? '7d' : '24h'}`)
      return out(data, () => table([data.columns, ...data.points.map((p: any[]) => [date(p[0]), ...p.slice(1).map((v) => (v == null ? '-' : Math.round(v)))])]))
    }
    case 'logs': {
      const { logs } = await request('GET', `/instances/${id()}/logs?lines=${Number(flags.lines) || 200}`)
      return flags.json ? console.log(JSON.stringify({ logs })) : console.log(logs)
    }
    case 'backups': {
      const { backups } = await request('GET', `/instances/${id()}/backups`)
      return out(backups, () => backups.length ? table([['NAME', 'TIME', 'SIZE', 'WHERE'], ...backups.map((b: any) => [b.name, date(b.time), `${(b.size / 1e6).toFixed(1)} MB`, [b.local && 'local', b.offsite && 'offsite'].filter(Boolean).join('+')])]) : 'No backups.')
    }
    case 'backup': {
      const { job } = await request('POST', `/instances/${id()}/backups`)
      return out({ job }, () => `Backup started as job ${job}.`)
    }
    case 'restart':
    case 'stop':
    case 'start': {
      await request('POST', `/instances/${id()}/${name}`)
      return out({ ok: true }, () => `${name[0].toUpperCase()}${name.slice(1)} requested.`)
    }
    case 'upgrade': {
      const { job } = await request('POST', `/instances/${id()}/upgrade`, { tag: need(flags.tag, '--tag') })
      return out({ job }, () => `Upgrade started as job ${job}. A backup runs first.`)
    }
  }
  throw new Error(`Unknown command ${name}. Run with --help for usage.`)
}

try {
  if (!command || flags.help) console.log(USAGE)
  else if (command === 'token') await tokenCommand(rest[0], rest.slice(1))
  else if (command === 'scopes') console.log([`Scopes: ${SCOPES.join(', ')}`, ...Object.entries(ROLE_SCOPES).map(([role, scopes]) => `${role}: ${scopes.join(', ')}`)].join('\n'))
  else await apiCommand(command, rest)
} catch (error) {
  console.error(`Error: ${(error as Error).message}`)
  process.exit(1)
}
