// api: where clients connect, port 3210. site: HTTP actions, port 3211.
export type DomainTarget = 'api' | 'site'
export type Domain = { host: string; to: DomainTarget }

export const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
export const MOST_DOMAINS = 20

const PORT: Record<DomainTarget, string> = { api: '3210', site: '3211' }
const bare = (address: string) => address.replace(/:321[01]$/, '').replace(/\/$/, '')

/**
 * What Coolify routes to a backend, apart from its two main addresses. `other` is anything the panel does not manage,
 * such as an address with a path, kept as it is so that no change here drops it.
 */
export function readRoutes(routed: string, main: (string | null | undefined)[]): { domains: Domain[]; other: string[] } {
  const known = new Set(main.flatMap((address) => (address ? [bare(address)] : [])))
  const domains: Domain[] = []
  const other: string[] = []
  for (const address of new Set(routed.split(',').map((entry) => entry.trim().replace(/\/$/, '')).filter(Boolean))) {
    if (known.has(bare(address))) continue
    const [, host, port] = address.match(/^https:\/\/([a-z0-9.-]+):(321[01])$/i) ?? []
    if (host) domains.push({ host: host.toLowerCase(), to: port === PORT.api ? 'api' : 'site' })
    else other.push(address)
  }
  return { domains, other }
}

/** Every address of a backend in the form Coolify takes. The main two come first. */
export const writeRoutes = (api: string, site: string, domains: Domain[] = [], other: string[] = []) =>
  [`https://${api}:${PORT.api}`, `https://${site}:${PORT.site}`, ...domains.map(({ host, to }) => `https://${host}:${PORT[to]}`), ...other].join(',')

/** Reads the extra domains of a request. Throws what is wrong with them, in words for the person. */
export function parseDomains(value: unknown, main: string[]): Domain[] {
  if (!Array.isArray(value)) throw new Error('The extra domains must be a list')
  if (value.length > MOST_DOMAINS) throw new Error(`An instance can have at most ${MOST_DOMAINS} extra domains`)
  const seen = new Set(main)
  return value.map((entry) => {
    const host = String(entry?.host ?? '').trim().toLowerCase()
    if (!HOST_RE.test(host)) throw new Error(`${host ? `"${host.slice(0, 80)}"` : 'An empty line'} is not a plain hostname, like convex.example.com`)
    if (entry.to !== 'api' && entry.to !== 'site') throw new Error(`Choose what ${host} leads to`)
    if (seen.has(host)) throw new Error(`${host} is there twice. A domain leads to the API or to HTTP actions, not both.`)
    seen.add(host)
    return { host, to: entry.to as DomainTarget }
  })
}

/** A domain in the Cloudflare account. Only an active one is proven: anybody can add any name, and it then stays pending. */
export type Zone = { name: string; active: boolean }
export const zoneOf = (host: string, zones: Zone[]) =>
  zones.filter(({ name }) => host === name || host.endsWith(`.${name}`)).sort((a, b) => b.name.length - a.name.length)[0] ?? null

/** Why a new domain cannot be taken, or null when it is theirs. */
export function ownershipProblem(host: string, zones: Zone[]): string | null {
  const zone = zoneOf(host, zones)
  if (!zone) return `${host} is not in your Cloudflare account`
  return zone.active ? null : `${zone.name} is in your Cloudflare account but not active yet. Set its nameservers to Cloudflare first`
}

/** The DNS record of a domain, and whether the panel may remove it. `why` says why not. */
export type RecordFate = { host: string; removable: boolean; why: string | null }

export type DomainStep = { name: string; state: 'ok' | 'fail' | 'unknown'; detail: string }
export type DomainTest = { host: string; to: DomainTarget; ok: boolean; ms: number | null; steps: DomainStep[] }
