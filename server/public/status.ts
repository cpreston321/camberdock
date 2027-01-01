// An opt-in, unauthenticated status page. It shows only operator-chosen labels and a coarse state per instance:
// no uuids, hostnames, versions, error text, latencies or counts of unlisted instances.

export type StatusConfig = { enabled: boolean; title: string; entries: { uuid: string; label: string }[] }
export type ComponentState = 'operational' | 'degraded' | 'down' | 'maintenance' | 'unknown'
export type PublicStatus = { title: string; overall: ComponentState; updatedAt: string; components: { name: string; state: ComponentState; uptime: number | null }[] }

const LABEL_RE = /^[\p{L}\p{N} ._()-]{1,40}$/u

// PUBLIC_STATUS_INSTANCES="uuid1=API,uuid2=Staging API"
export function parseStatusConfig(env: Record<string, string | undefined>): StatusConfig {
  const enabled = env.PUBLIC_STATUS === 'true'
  const title = (env.PUBLIC_STATUS_TITLE || 'Service status').trim()
  if (!LABEL_RE.test(title)) throw new Error('PUBLIC_STATUS_TITLE: up to 40 letters, digits, spaces or . _ ( ) -')
  const entries: StatusConfig['entries'] = []
  for (const part of (env.PUBLIC_STATUS_INSTANCES ?? '').split(',').map((item) => item.trim()).filter(Boolean)) {
    const at = part.indexOf('=')
    const uuid = part.slice(0, at).trim()
    const label = part.slice(at + 1).trim()
    if (at < 1 || !/^[A-Za-z0-9_-]{1,64}$/.test(uuid) || !LABEL_RE.test(label)) throw new Error(`PUBLIC_STATUS_INSTANCES entry "${part}" must look like uuid=Label`)
    entries.push({ uuid, label })
  }
  if (enabled && !entries.length) throw new Error('PUBLIC_STATUS=true needs PUBLIC_STATUS_INSTANCES, listing uuid=Label for each instance to show')
  return { enabled, title, entries }
}

function stateOf(inst: any): ComponentState {
  if (!inst) return 'unknown'
  if (inst.stopped || inst.maintenance) return 'maintenance'
  if (!inst.health?.checkedAt) return 'unknown'
  if (!inst.health.ok) return 'down'
  // Configuration warnings stay private; only recent failed checks show as degraded.
  const recent: number[] = Array.isArray(inst.history) ? inst.history.slice(-5) : []
  return recent.some((value) => value < 0) ? 'degraded' : 'operational'
}

// History holds the latest checks: a latency, or -1 for a failed check.
function uptimeOf(inst: any): number | null {
  const history: number[] = Array.isArray(inst?.history) ? inst.history : []
  if (history.length < 5) return null
  return Math.round((history.filter((value) => value >= 0).length / history.length) * 1000) / 10
}

const RANK: ComponentState[] = ['operational', 'unknown', 'maintenance', 'degraded', 'down']

export function buildStatus(config: StatusConfig, instances: any[], now = Date.now()): PublicStatus {
  const byUuid = new Map(instances.map((inst) => [inst.uuid, inst]))
  const components = config.entries.map(({ uuid, label }) => ({ name: label, state: stateOf(byUuid.get(uuid)), uptime: uptimeOf(byUuid.get(uuid)) }))
  const overall = components.reduce<ComponentState>((worst, item) => (RANK.indexOf(item.state) > RANK.indexOf(worst) ? item.state : worst), 'operational')
  return { title: config.title, overall, updatedAt: new Date(Math.floor(now / 60_000) * 60_000).toISOString(), components }
}

const WORDS: Record<ComponentState, string> = { operational: 'Operational', degraded: 'Degraded', down: 'Down', maintenance: 'Maintenance', unknown: 'Unknown' }
const OVERALL: Record<ComponentState, string> = { operational: 'All systems operational', degraded: 'Some systems are degraded', down: 'Some systems are down', maintenance: 'Maintenance in progress', unknown: 'Status unknown' }
const escape = (text: string) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

export function renderStatus(status: PublicStatus): string {
  const rows = status.components
    .map((item) => `<li><span>${escape(item.name)}</span><span class="s ${item.state}">${WORDS[item.state]}${item.uptime === null ? '' : ` <small>${item.uptime}% of recent checks</small>`}</span></li>`)
    .join('')
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="60"><title>${escape(status.title)}</title>
<style>:root{color-scheme:light dark;--fg:#18181b;--bg:#fafafa;--line:#e4e4e7;--muted:#71717a}@media(prefers-color-scheme:dark){:root{--fg:#f4f4f5;--bg:#09090b;--line:#27272a;--muted:#a1a1aa}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}main{max-width:40rem;margin:0 auto;padding:3rem 1rem}h1{font-size:1.4rem;margin:0 0 .25rem}
.overall{font-size:1.1rem;margin:1.5rem 0}ul{list-style:none;padding:0;margin:0;border:1px solid var(--line);border-radius:10px}li{display:flex;justify-content:space-between;gap:1rem;flex-wrap:wrap;padding:.8rem 1rem;border-top:1px solid var(--line)}li:first-child{border-top:0}
.s{font-weight:600}.operational{color:#16a34a}.degraded,.maintenance{color:#d97706}.down{color:#dc2626}.unknown{color:var(--muted)}small{font-weight:400;color:var(--muted)}footer{color:var(--muted);font-size:.85rem;margin-top:1rem}</style></head>
<body><main><h1>${escape(status.title)}</h1><p class="overall s ${status.overall}">${OVERALL[status.overall]}</p><ul>${rows}</ul><footer>Updated ${escape(status.updatedAt.replace('T', ' ').slice(0, 16))} UTC</footer></main></body></html>`
}

const HEADERS = {
  'cache-control': 'public, max-age=30',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}

// Built at most once every 30 seconds no matter how often it is fetched, so the page cannot be used to load the panel.
export function statusHandler(config: StatusConfig, readInstances: () => Promise<any[]>) {
  let cached: { at: number; status: PublicStatus } | null = null
  let pending: Promise<PublicStatus> | null = null
  const current = async () => {
    if (cached && Date.now() - cached.at < 30_000) return cached.status
    pending ??= readInstances()
      .then((instances) => buildStatus(config, instances))
      .catch(() => buildStatus(config, []))
      .then((status) => ((cached = { at: Date.now(), status }), status))
      .finally(() => (pending = null))
    return pending
  }
  return async (req: Request, url: URL): Promise<Response | null> => {
    if (!config.enabled || (url.pathname !== '/status' && url.pathname !== '/status.json')) return null
    if (req.method !== 'GET' && req.method !== 'HEAD') return new Response('Method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
    const status = await current()
    if (url.pathname === '/status.json') return Response.json(status, { headers: { ...HEADERS, 'access-control-allow-origin': '*' } })
    return new Response(renderStatus(status), { headers: { ...HEADERS, 'content-type': 'text/html; charset=utf-8' } })
  }
}
