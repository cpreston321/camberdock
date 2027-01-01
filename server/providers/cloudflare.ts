import { cfg } from '../config'
import type { RecordFate, Zone } from '../../shared/domains'
import { coolify } from './coolify'
import { isPublicV4 } from '../fleet/servers'
let resumeAt = 0
export const dnsResumeAt = () => resumeAt
export class DnsRateLimit extends Error {
  constructor() { super('Cloudflare rate limit reached. DNS checks will retry automatically.') }
}
const reads = new Map<string, Promise<any>>()
async function cloudflare(path: string, init: RequestInit = {}) {
  if (Date.now() < resumeAt) throw new DnsRateLimit()
  if (init.method && init.method !== 'GET') return request(path, init)
  const pending = reads.get(path)
  if (pending) return pending
  const result = request(path, init).finally(() => reads.delete(path))
  reads.set(path, result)
  return result
}
async function request(path: string, init: RequestInit = {}) {
  const res = await fetch(`${cfg.cloudflareUrl}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cfg.cloudflareToken}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30_000),
  })
  if (res.status === 429) {
    const retry = res.headers.get('retry-after')?.trim() ?? ''
    const now = Date.now()
    const until = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry)
    resumeAt = Math.max(resumeAt, now + 1000, Number.isFinite(until) ? until : now + 300_000)
    await res.body?.cancel().catch(() => {})
    throw new DnsRateLimit()
  }
  const body = (await res.json()) as any
  if (!res.ok || !body.success) throw new Error(`Cloudflare answered ${res.status}`)
  return body.result
}

let detectedIp: string | null = null
export async function serverIp(): Promise<string> {
  if (cfg.serverIp) return cfg.serverIp
  if (detectedIp) return detectedIp
  const servers = await coolify<any[]>('GET', '/servers').catch(() => [])
  // Only the panel's own host counts, never another server. Coolify usually lists it as host.docker.internal,
  // so fall back to the address this server reaches the internet from.
  const own = servers.find((server) => server.ip === 'host.docker.internal' || server.settings?.is_localhost === true)?.ip
  const ip = isPublicV4(own) ? own : (await (await fetch('https://cloudflare.com/cdn-cgi/trace', { signal: AbortSignal.timeout(10_000) })).text()).match(/^ip=(.+)$/m)?.[1]
  if (!isPublicV4(ip)) throw new Error('Could not work out the server address. Set SERVER_IP on the panel.')
  return (detectedIp = ip)
}

const missingZones = new Map<string, number>()
const zoneIds = new Map<string, string>()
export async function zoneFor(host: string): Promise<string> {
  const labels = host.split('.')
  // Longest match first, so app.example.co.uk finds example.co.uk and a delegated sub-zone wins over its parent.
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join('.')
    const known = zoneIds.get(name)
    if (known) return known
    if ((missingZones.get(name) ?? 0) > Date.now()) continue
    const [zone] = await cloudflare(`/zones?name=${encodeURIComponent(name)}`)
    if (!zone) {
      if (missingZones.size >= 2048) missingZones.clear()
      missingZones.set(name, Date.now() + 300_000)
    }
    if (zone) {
      zoneIds.set(name, zone.id)
      return zone.id
    }
  }
  throw new Error(`The Cloudflare token cannot see a zone for ${host}`)
}

let zoneList: { at: number; zones: Zone[] } | null = null
/** Every domain the token can see. Kept for a minute, so typing in a form does not ask again and again. */
export async function listZones(): Promise<Zone[]> {
  if (zoneList && Date.now() - zoneList.at < 60_000) return zoneList.zones
  const zones: Zone[] = []
  for (let page = 1; page <= 20; page++) {
    const found: any[] = await cloudflare(`/zones?per_page=50&page=${page}`)
    zones.push(...found.map((zone) => ({ name: String(zone.name).toLowerCase(), active: zone.status === 'active' })))
    if (found.length < 50) break
  }
  zoneList = { at: Date.now(), zones }
  return zones
}

type DnsState = { zone: string; ip: string; records: any[]; wildcard: string | null; problem: string | null; unverified: boolean }

// Follows a CNAME to the address it ends at, as far as this Cloudflare token can see.
async function addressBehind(record: any, hops = 0): Promise<string | null> {
  if (record.type === 'A') return record.content
  if (record.type !== 'CNAME' || hops >= 4) return null
  const target = String(record.content).replace(/\.$/, '')
  const zone = await zoneFor(target).catch(error => {
    if (error instanceof DnsRateLimit) throw error
    return null
  })
  if (!zone) return null
  const next: any[] = await cloudflare(`/zones/${zone}/dns_records?name=${encodeURIComponent(target)}`)
  // A zone apex often has unrelated mail and verification records alongside its address.
  const routes = next.filter(entry => ['A', 'AAAA', 'CNAME'].includes(entry.type))
  return routes.length === 1 ? addressBehind(routes[0], hops + 1) : null
}

// `target` is the address of the server the host belongs on; the panel's own server when left out.
export async function dnsState(host: string, target?: string): Promise<DnsState> {
  const [zone, ip] = await Promise.all([zoneFor(host), target ?? serverIp()])
  const records: any[] = await cloudflare(`/zones/${zone}/dns_records?name=${host}`)
  // A host with no record of its own may still resolve through a wildcard such as *.example.com.
  let covering = records
  let wildcard: string | null = null
  const labels = host.split('.')
  for (let i = 1; !records.length && !wildcard && i < labels.length - 1; i++) {
    const name = `*.${labels.slice(i).join('.')}`
    const found: any[] = await cloudflare(`/zones/${zone}/dns_records?name=${encodeURIComponent(name)}`)
    if (found.length) {
      covering = found
      wildcard = name
    }
  }
  const [only] = covering
  const subject = wildcard ? `${host} is covered by the wildcard ${wildcard}, which` : host
  const want = cfg.cloudflareProxied ? 'a proxied' : 'an unproxied'
  const routable = covering.length === 1 && (only.type === 'A' || only.type === 'CNAME')
  const address = routable ? await addressBehind(only) : null
  // A CNAME that leaves the zones this token can see cannot be judged from here.
  const unverified = routable && address === null
  const problem = !covering.length
    ? `${host} has no DNS record`
    : !routable
      ? `${subject} has ${covering.map((record) => record.type).join(' and ')} records where one A or CNAME record is needed`
      : unverified
        ? `${subject} points at ${only.content}, which the panel cannot check`
        : address !== ip
          ? `${subject} points at ${address}, not this server (${ip})`
          : // A wildcard that leads here is enough, proxied or not: a record on top of it would only be clutter.
            !wildcard && only.proxied !== cfg.cloudflareProxied
            ? `${subject} is not ${want} record`
            : null
  return { zone, ip, records, wildcard, problem, unverified }
}

// Makes the host one proxied A record at this server, which is what lets Coolify's proxy receive it.
export async function pointAtServer(host: string, comment: string, log: (line: string) => void, target?: string) {
  const { zone, ip, records, wildcard, problem, unverified } = await dnsState(host, target)
  if (!problem) return log(wildcard ? `${host} is covered by the wildcard ${wildcard}, which leads to ${ip}.` : `${host} already leads to ${ip} through Cloudflare.`)
  if (unverified) return log(`${problem}. Left as it is.`)
  const record = { type: 'A', name: host, content: ip, proxied: cfg.cloudflareProxied, ttl: 1, comment }
  if (!records.length) {
    await cloudflare(`/zones/${zone}/dns_records`, { method: 'POST', body: JSON.stringify(record) })
    return log(`${host} created as a ${cfg.cloudflareProxied ? 'proxied ' : ''}record at ${ip}.`)
  }
  // A CNAME, other record types or several records may be someone's deliberate setup, so they are not replaced.
  if (records.length > 1 || records[0].type !== 'A') throw new Error(`${problem}. Change that record in Cloudflare, then try again.`)
  // The note stays as it was, so a record somebody made by hand never passes for one of the panel's.
  const { comment: _note, ...change } = record
  await cloudflare(`/zones/${zone}/dns_records/${records[0].id}`, { method: 'PATCH', body: JSON.stringify(change) })
  log(`${host} updated: ${problem.replace(`${host} `, '')}. It is now a ${cfg.cloudflareProxied ? 'proxied ' : ''}record at ${ip}.`)
}

// The note on a record the panel made for an instance.
const MARK = ' on Coolify (Camberdock)'
const OLD_MARK = ' on Coolify (Stackberth)'
export const recordNote = (name: string) => `${name}${MARK}`
// Older records have the name without the mark. People write notes like that too, so there the name has to match.
const isOurs = (record: any, name: string) => typeof record.comment === 'string' && (record.comment.endsWith(MARK) || record.comment.endsWith(OLD_MARK) || record.comment === `${name} on Coolify`)

async function judgeRecord(host: string, ip: string, name: string): Promise<RecordFate & { path?: string }> {
  const zone = await zoneFor(host)
  const records: any[] = await cloudflare(`/zones/${zone}/dns_records?name=${encodeURIComponent(host)}`)
  const keep = (why: string) => ({ host, removable: false, why })
  if (!records.length) return keep('has no DNS record of its own')
  if (records.length > 1 || records[0].type !== 'A') return keep('has records the panel did not make')
  if (!isOurs(records[0], name)) return keep('has a record the panel did not make')
  if (records[0].content !== ip) return keep(`points at ${records[0].content}, not at this server`)
  return { host, removable: true, why: null, path: `/zones/${zone}/dns_records/${records[0].id}` }
}

/** Which records could go with these hosts. Reads only. */
export const recordFates = (hosts: string[], ip: string, name: string): Promise<RecordFate[]> =>
  Promise.all(hosts.map((host) => judgeRecord(host, ip, name).then(({ path: _path, ...fate }) => fate, (error: Error) => ({ host, removable: false, why: `could not be checked: ${error.message}` }))))

/** Removes the record of a host when it is the panel's own and leads to `ip`, judged again right before. Says what it did. */
export async function removeRecord(host: string, ip: string, name: string): Promise<string> {
  const { path, why } = await judgeRecord(host, ip, name)
  if (!path) return `${host} ${why}, so nothing was removed in Cloudflare.`
  await cloudflare(path, { method: 'DELETE' })
  return `Removed the DNS record of ${host}.`
}
