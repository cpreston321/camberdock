import { normalizeCoolifyUrl } from './validate'

// Read-only checks the wizard runs against what the operator typed. None of them changes anything,
// and none of them returns a token, a value from Coolify or an upstream error body.

type Fetch = (input: string, init?: RequestInit) => Promise<Response>
const IMAGE = /convex-backend/

export type CoolifyProbe = {
  ok: boolean
  version: string | null
  servers: { uuid: string; name: string; ip: string | null }[]
  services: number
  convex: string[]
  sensitive: boolean | null
  problems: string[]
}

async function getJson(fetcher: Fetch, url: string, token: string): Promise<{ status: number; data: any }> {
  // A redirect would carry the token to wherever it points, so none is followed.
  const res = await fetcher(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(10_000) })
  const text = await res.text().catch(() => '')
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  return { status: res.status, data }
}

export async function probeCoolify(rawUrl: string, token: string, fetcher: Fetch = fetch): Promise<CoolifyProbe> {
  const out: CoolifyProbe = { ok: false, version: null, servers: [], services: 0, convex: [], sensitive: null, problems: [] }
  const base = normalizeCoolifyUrl(rawUrl)
  if (!/^https?:\/\/[^/@\s]+(\/[^@\s]*)?$/.test(base)) return { ...out, problems: ['Enter an http or https address without a user name or password.'] }
  if (!token) return { ...out, problems: ['Enter the Coolify API token.'] }
  const api = `${base}/api/v1`
  let version
  try {
    version = await getJson(fetcher, `${api}/version`, token)
  } catch (error) {
    const timeout = (error as Error).name === 'TimeoutError'
    return { ...out, problems: [timeout ? 'Coolify did not answer within 10 seconds.' : 'Could not reach that address. Check the host name and port, and that the panel shares a network with Coolify.'] }
  }
  if (version.status >= 300 && version.status < 400) return { ...out, problems: ['That address redirects. Use the final address, usually with https.'] }
  if (version.status === 401 || version.status === 403) return { ...out, problems: ['Coolify refused the token. Create a new one under Keys & Tokens.'] }
  if (version.status === 404) return { ...out, problems: ['Nothing answers at /api/v1 there. Check that this is the Coolify address and that the API is enabled in Settings.'] }
  if (version.status !== 200) return { ...out, problems: [`Coolify answered ${version.status}.`] }
  out.version = typeof version.data === 'string' ? version.data.replace(/"/g, '').trim().slice(0, 40) : null

  const servers = await getJson(fetcher, `${api}/servers`, token).catch(() => null)
  if (servers?.status === 200 && Array.isArray(servers.data))
    out.servers = servers.data.map((server: any) => ({ uuid: String(server.uuid ?? ''), name: String(server.name ?? ''), ip: typeof server.ip === 'string' ? server.ip : null })).filter((server: { uuid: string }) => server.uuid)
  else out.problems.push('Could not list servers. The token needs read access.')

  const services = await getJson(fetcher, `${api}/services`, token).catch(() => null)
  if (services?.status === 200 && Array.isArray(services.data)) {
    out.services = services.data.length
    const convex = services.data.filter((service: any) => (service.applications ?? []).some((app: any) => IMAGE.test(`${app.image ?? ''}`)) || IMAGE.test(`${service.docker_compose_raw ?? ''}`))
    out.convex = convex.map((service: any) => String(service.name ?? service.uuid)).slice(0, 50)
    if (convex[0]?.uuid) {
      const envs = await getJson(fetcher, `${api}/services/${encodeURIComponent(convex[0].uuid)}/envs`, token).catch(() => null)
      if (envs?.status === 200 && Array.isArray(envs.data) && envs.data.length) out.sensitive = envs.data.some((row: any) => 'value' in row || 'real_value' in row)
    }
    if (out.sensitive === false) out.problems.push('The token cannot read sensitive values, so instance admin keys cannot be derived. Add read:sensitive.')
  } else out.problems.push('Could not list services. The token needs read access.')

  out.ok = out.problems.length === 0
  return out
}

export type CloudflareProbe = { ok: boolean; zones: string[]; covers: boolean | null; problems: string[] }

export async function probeCloudflare(token: string, hostname: string, apiUrl = 'https://api.cloudflare.com/client/v4', fetcher: Fetch = fetch): Promise<CloudflareProbe> {
  const out: CloudflareProbe = { ok: false, zones: [], covers: null, problems: [] }
  if (!token) return { ...out, problems: ['Enter a Cloudflare API token.'] }
  const api = apiUrl.replace(/\/$/, '')
  let zones
  try {
    zones = await getJson(fetcher, `${api}/zones?per_page=50&status=active`, token)
  } catch {
    return { ...out, problems: ['Could not reach the Cloudflare API.'] }
  }
  if (zones.status === 401 || zones.status === 403 || zones.data?.success === false) return { ...out, problems: ['Cloudflare refused the token. It needs Zone, Zone, Read and Zone, DNS, Edit.'] }
  if (zones.status !== 200 || !Array.isArray(zones.data?.result)) return { ...out, problems: [`Cloudflare answered ${zones.status}.`] }
  out.zones = zones.data.result.map((zone: any) => String(zone.name ?? '')).filter(Boolean)
  if (!out.zones.length) out.problems.push('The token works but sees no active zone. Give it access to the zones your instances use.')
  const host = hostname.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (host) {
    out.covers = out.zones.some((zone) => host === zone || host.endsWith(`.${zone}`))
    if (!out.covers) out.problems.push(`No zone the token can see contains ${host}.`)
  }
  out.ok = out.problems.length === 0
  return out
}

export function normalizeTeam(raw: string): string {
  const team = raw.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
  return team && !team.includes('.') ? `${team}.cloudflareaccess.com` : team
}

export async function probeAccess(rawTeam: string, fetcher: Fetch = fetch): Promise<{ ok: boolean; team: string; problems: string[] }> {
  const team = normalizeTeam(rawTeam)
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(team)) return { ok: false, team, problems: ['Enter your team domain, like myteam.cloudflareaccess.com.'] }
  try {
    const res = await fetcher(`https://${team}/cdn-cgi/access/certs`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
    const data: any = await res.json().catch(() => null)
    if (res.status === 200 && Array.isArray(data?.keys) && data.keys.length) return { ok: true, team, problems: [] }
    return { ok: false, team, problems: ['That team domain has no Access signing keys. Check the name under Zero Trust, Settings, Custom Pages.'] }
  } catch {
    return { ok: false, team, problems: ['Could not reach that team domain.'] }
  }
}
