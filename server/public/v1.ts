import { promptOf, type FunctionsView } from '../../shared/functions'
import type { Scope } from '../access/scopes'
import type { TokenIdentity } from '../access/tokens'

// Calls the panel's own router as the token's actor. Only paths built in this file ever reach it.
export type Internal = (method: string, path: string, body?: unknown) => Promise<Response>

type Route = { method: string; pattern: RegExp; scope: Scope | null; handle: (call: Internal, match: string[], url: URL, body: any, who: TokenIdentity) => Promise<Response> }

const UUID = '([A-Za-z0-9_-]{1,64})'
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
const fail = (status: number, error: string) => json({ error }, status)

async function inner(res: Response): Promise<{ ok: boolean; status: number; body: any }> {
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) }
}

// Passes the internal status through, but never internal fields: only `error` (already redacted) or `job`.
async function relay(res: Response, pick: (body: any) => unknown): Promise<Response> {
  const { ok, status, body } = await inner(res)
  if (!ok) return fail(status, typeof body?.error === 'string' ? body.error : 'Request failed')
  return json(pick(body), status)
}

type Snapshot = { instances: any[]; jobs: any[]; events: any[] }
const state = async (call: Internal): Promise<Snapshot> => {
  const { ok, body } = await inner(await call('GET', '/api/state'))
  if (!ok) throw Object.assign(new Error('Fleet state is unavailable'), { status: 503 })
  return body
}

export const instanceView = (inst: any) => ({
  uuid: String(inst.uuid),
  name: String(inst.name),
  url: inst.url ?? null,
  siteUrl: inst.siteUrl ?? null,
  domains: inst.domains ?? [],
  tag: inst.tag ?? null,
  version: inst.health?.version ?? null,
  status: inst.status ?? null,
  stopped: Boolean(inst.stopped),
  held: Boolean(inst.held),
  healthy: Boolean(inst.health?.ok),
  latencyMs: inst.health?.latencyMs ?? null,
  checkedAt: inst.health?.checkedAt ?? null,
  updateAvailable: Boolean(inst.updateAvailable),
  issues: (inst.issues ?? []).map((issue: any) => ({ level: issue.level, text: String(issue.text) })),
  usage: inst.usage ? { cpu: inst.usage.cpu ?? null, memory: inst.usage.memory ?? null, memoryLimit: inst.usage.memoryLimit ?? null } : null,
})
const jobView = (job: any, withLog: boolean) => ({
  id: job.id, kind: job.kind, target: job.target, status: job.status, startedAt: job.startedAt, finishedAt: job.finishedAt ?? null,
  ...(withLog ? { log: (job.log ?? []).map(String) } : {}),
})
const BACKUP_FIELDS = ({ name, time, size, local, offsite }: any) => ({ name, time, size, local, offsite })

const ROUTES: Route[] = [
  { method: 'GET', pattern: /^\/api\/v1\/whoami$/, scope: null, handle: async (_c, _m, _u, _b, who) => json({ token: { id: who.id, name: who.name }, scopes: who.scopes }) },
  {
    method: 'GET', pattern: /^\/api\/v1\/instances$/, scope: 'fleet:read',
    handle: async (call) => json({ instances: (await state(call)).instances.map(instanceView) }),
  },
  {
    method: 'GET', pattern: new RegExp(`^/api/v1/instances/${UUID}$`), scope: 'fleet:read',
    handle: async (call, [uuid]) => {
      const inst = (await state(call)).instances.find((entry) => entry.uuid === uuid)
      return inst ? json({ instance: instanceView(inst) }) : fail(404, 'No such instance')
    },
  },
  {
    method: 'GET', pattern: /^\/api\/v1\/events$/, scope: 'events:read',
    handle: async (call, _m, url) => {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 60, 1), 60)
      return json({ events: (await state(call)).events.slice(0, limit).map(({ t, level, instance, text }: any) => ({ t, level, instance, text })) })
    },
  },
  { method: 'GET', pattern: /^\/api\/v1\/jobs$/, scope: 'jobs:read', handle: async (call) => json({ jobs: (await state(call)).jobs.map((job) => jobView(job, false)) }) },
  {
    method: 'GET', pattern: /^\/api\/v1\/jobs\/(\d{1,16})$/, scope: 'jobs:read',
    handle: async (call, [id]) => {
      const job = (await state(call)).jobs.find((entry) => String(entry.id) === id)
      return job ? json({ job: jobView(job, true) }) : fail(404, 'No such job among the five most recent')
    },
  },
  {
    method: 'GET', pattern: new RegExp(`^/api/v1/instances/${UUID}/metrics$`), scope: 'metrics:read',
    handle: async (call, [uuid], url) => {
      const range = url.searchParams.get('range') === '7d' ? '7d' : '24h'
      return relay(await call('GET', `/api/instances/${uuid}/metrics?range=${range}`), (body) => ({
        range,
        columns: ['time', 'latencyMs', 'memoryBytes', 'cpu', 'databaseBytes'],
        points: (body.points ?? []).map((point: unknown[]) => point.slice(0, 5)),
      }))
    },
  },
  {
    method: 'GET', pattern: new RegExp(`^/api/v1/instances/${UUID}/logs$`), scope: 'logs:read',
    handle: async (call, [uuid], url) => {
      const lines = Math.min(Math.max(Number(url.searchParams.get('lines')) || 200, 1), 2000)
      return relay(await call('GET', `/api/instances/${uuid}/logs?lines=${lines}`), (body) => ({ logs: typeof body.logs === 'string' ? body.logs : '' }))
    },
  },
  {
    // What to fix, with the brief to fix it. An error's text can quote the app's data, so this needs the logs scope.
    method: 'GET', pattern: new RegExp(`^/api/v1/instances/${UUID}/functions$`), scope: 'logs:read',
    handle: async (call, [uuid], url) => {
      const range = url.searchParams.get('range') === '7d' ? '7d' : '24h'
      return relay(await call('GET', `/api/instances/${uuid}/functions?range=${range}`), (body: FunctionsView) => ({
        range,
        measured: body.functions.length,
        functions: body.functions
          .filter((fn) => fn.findings.length || fn.change)
          .sort((a, b) => b.totalMs - a.totalMs)
          .map((fn) => ({ name: fn.name, kind: fn.kind, component: fn.component, runs: fn.runs, docsPerRun: Math.round(fn.docsPerRun), averageMs: Math.round(fn.avgMs), errors: fn.errors, findings: fn.findings, change: fn.change, lastError: fn.lastError, causes: fn.diagnosis?.causes ?? [], confirmed: fn.diagnosis?.confirmed ?? false, brief: fn.findings.length ? promptOf([fn], range) : null })),
      }))
    },
  },
  {
    method: 'GET', pattern: new RegExp(`^/api/v1/instances/${UUID}/backups$`), scope: 'backups:read',
    handle: async (call, [uuid]) => relay(await call('GET', `/api/instances/${uuid}/backups`), (body) => ({ backups: (Array.isArray(body) ? body : []).map(BACKUP_FIELDS) })),
  },
  {
    method: 'POST', pattern: new RegExp(`^/api/v1/instances/${UUID}/backups$`), scope: 'backups:create',
    handle: async (call, [uuid]) => relay(await call('POST', `/api/instances/${uuid}/backups`, {}), (body) => ({ job: body.job })),
  },
  {
    method: 'POST', pattern: new RegExp(`^/api/v1/instances/${UUID}/(restart|stop|start)$`), scope: 'instances:operate',
    handle: async (call, [uuid, action]) => relay(await call('POST', `/api/instances/${uuid}/${action}`, {}), () => ({ ok: true })),
  },
  {
    method: 'POST', pattern: new RegExp(`^/api/v1/instances/${UUID}/upgrade$`), scope: 'instances:upgrade',
    handle: async (call, [uuid], _u, body) => {
      const tag = String(body?.tag ?? '').trim()
      if (!/^[\w.-]{1,128}$/.test(tag)) return fail(400, 'Give an image tag, like latest')
      // A backup always runs first through this API; skipping it is a panel-only choice.
      return relay(await call('POST', '/api/upgrade', { uuids: [uuid], tag, backup: true, includeFiles: true }), (res) => ({ job: res.job }))
    },
  },
]

export async function handleV1(req: Request, url: URL, who: TokenIdentity, call: Internal): Promise<Response> {
  const candidates = ROUTES.filter((route) => route.pattern.test(url.pathname))
  if (!candidates.length) return fail(404, 'Not found')
  const route = candidates.find((entry) => entry.method === req.method)
  if (!route) return json({ error: 'Method not allowed' }, 405)
  if (route.scope && !who.scopes.includes(route.scope)) return fail(403, `This token lacks the ${route.scope} scope`)
  const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}))
  const match = route.pattern.exec(url.pathname)!.slice(1)
  return route.handle(call, match, url, body, who)
}

export const V1_ROUTES = ROUTES.map(({ method, pattern, scope }) => ({ method, path: pattern.source, scope }))
