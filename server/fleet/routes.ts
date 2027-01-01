// /api/servers and /api/migrations. Every step that stops, moves or deletes something runs as a job
// that a person started, and the destructive ones need the instance name typed.
import type { Limits } from '../../shared/contracts'
import { loadOf, rank, type PlacementServer, type Placed } from './capacity'
import type { Migration, Migrations } from './migration'
import { validateSettings, type Inventory, type ManagedServer } from './servers'

type Log = (line: string) => void
export type FleetRoutesContext = {
  inventory: Inventory
  migrations: Migrations
  placed: () => (Placed & { server: string | null })[]
  startJob: (kind: string, target: string, work: (log: Log) => Promise<void>) => { id: number }
  record: (level: 'info' | 'warn' | 'error', instance: string, text: string) => Promise<void>
  actor: () => string | null
  soakMinutes: number
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const LIMIT_KEYS = ['backendCpus', 'backendMemory', 'postgresCpus', 'postgresMemory'] as const

export function parseLimits(body: any): Limits {
  const limits = Object.fromEntries(LIMIT_KEYS.map((key) => [key, String(body?.[key] ?? '').trim()])) as Limits
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 })
  if (![limits.backendCpus, limits.postgresCpus].every((value) => /^\d+(\.\d+)?$/.test(value) && Number(value) > 0)) throw bad('CPUs must be a number above zero')
  if (![limits.backendMemory, limits.postgresMemory].every((value) => /^\d+[MG]$/i.test(value))) throw bad('Memory looks like 2G or 512M')
  return limits
}

export function placementServers(servers: ManagedServer[], placed: (Placed & { server: string | null })[], exceptUuid?: string): PlacementServer[] {
  return servers.map((server) => ({
    uuid: server.uuid,
    name: server.name,
    reachable: server.reachable,
    usable: server.usable,
    cordoned: server.settings.cordoned === true,
    destination: server.destination,
    capacity: server.capacity,
    load: loadOf(placed.filter((inst) => inst.server === server.uuid && inst.uuid !== exceptUuid)),
  }))
}

export function serverViews(ctx: FleetRoutesContext) {
  const placed = ctx.placed()
  return ctx.inventory.list().map((server) => {
    const here = placed.filter((inst) => inst.server === server.uuid)
    return {
      uuid: server.uuid,
      name: server.name,
      ip: server.ip,
      local: server.local,
      reachable: server.reachable,
      usable: server.usable,
      destination: server.destination,
      destinationProblem: server.destinationProblem,
      settings: server.settings,
      capacity: server.capacity,
      load: placementServers([server], placed)[0].load,
      instances: here.map(({ uuid, name, stopped }) => ({ uuid, name, stopped })),
    }
  })
}

const view = ({ id, name, sourceUuid, targetUuid, fromServerName, toServerName, live, staging, dns, state, step, createdAt, updatedAt, liveAt, attention, error }: Migration, soakMinutes: number) => ({
  id, name, sourceUuid, targetUuid, fromServerName, toServerName, live, staging, dns, state, step, createdAt, updatedAt, liveAt, attention, error,
  finishAfter: liveAt ? liveAt + soakMinutes * 60_000 : null,
})

export async function fleetApi(req: Request, url: URL, body: any, ctx: FleetRoutesContext): Promise<Response | null> {
  const [, , resource, id, action] = url.pathname.split('/')
  const method = req.method
  const by = () => (ctx.actor() ? ` by ${ctx.actor()}` : '')

  if (resource === 'servers') {
    if (!id && method === 'GET') {
      if (!ctx.inventory.status().refreshedAt) await ctx.inventory.refresh()
      return json({ ...ctx.inventory.status(), servers: serverViews(ctx), migrations: ctx.migrations.list().map((move) => view(move, ctx.soakMinutes)) })
    }
    if (id === 'refresh' && method === 'POST') {
      await ctx.inventory.refresh()
      return json({ ...ctx.inventory.status(), servers: serverViews(ctx) })
    }
    if (id === 'placement' && method === 'POST') {
      const limits = parseLimits(body)
      return json({ candidates: rank(placementServers(ctx.inventory.list(), ctx.placed()), limits) })
    }
    if (id && !action && method === 'PATCH') {
      const settings = validateSettings(body)
      const server = ctx.inventory.get(id)
      await ctx.inventory.update(id, settings)
      await ctx.record('info', server?.name ?? id, `Server settings changed${by()}.${settings.cordoned && !server?.settings.cordoned ? ' It is cordoned.' : ''}`)
      return json({ servers: serverViews(ctx) })
    }
    if (id && action === 'validate' && method === 'POST') {
      await ctx.inventory.validate(id)
      return json({ ok: true })
    }
    return json({ error: 'Not found' }, 404)
  }

  if (resource === 'migrations') {
    if (!id && method === 'GET') return json(ctx.migrations.list().map((move) => view(move, ctx.soakMinutes)))
    const input = () => ({ instance: String(body.instance ?? ''), server: String(body.server ?? ''), apiHost: String(body.apiHost ?? ''), siteHost: String(body.siteHost ?? '') })
    if (id === 'plan' && method === 'POST') {
      await ctx.inventory.refresh()
      const { ok, checks } = await ctx.migrations.plan(input())
      return json({ ok, checks })
    }
    if (!id && method === 'POST') {
      await ctx.inventory.refresh()
      const migration = await ctx.migrations.begin(input())
      try {
        const job = ctx.startJob('Prepare move', `${migration.name} to ${migration.toServerName}`, (log) => ctx.migrations.prepare(migration, log))
        return json({ id: migration.id, job: job.id }, 202)
      } catch (error) {
        await ctx.migrations.discard(migration)
        throw error
      }
    }
    if (!id) return json({ error: 'Not found' }, 404)
    const migration = ctx.migrations.find(id)
    if (method !== 'POST') return json({ error: 'Not found' }, 404)
    if (body.confirm !== migration.name) return json({ error: 'Type the instance name to confirm' }, 400)
    const target = `${migration.name} to ${migration.toServerName}`
    if (action === 'cutover') {
      if (body.acknowledge !== true) return json({ error: 'Confirm that writes during the final copy can be lost' }, 400)
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Cut over', target, (log) => ctx.migrations.cutover(migration, { manualDnsDone: body.manualDnsDone === true }, log)).id }, 202)
    }
    if (action === 'rollback') {
      if (body.acknowledge !== true) return json({ error: 'Confirm that writers are paused: writes to the copy after its last export are lost' }, 400)
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Roll back move', target, (log) => ctx.migrations.rollback(migration, { withoutCopyData: body.withoutCopyData === true, acknowledge: true }, log)).id }, 202)
    }
    if (action === 'resume') {
      if (body.acknowledge !== true) return json({ error: 'Confirm that anything the original took since it stopped stays on the original' }, 400)
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Complete cutover', target, (log) => ctx.migrations.resume(migration, { manualDnsDone: body.manualDnsDone === true }, log)).id }, 202)
    }
    if (action === 'keep-original') {
      if (body.acknowledge !== true) return json({ error: 'Confirm that anything the copy took since cutover stays on the stopped copy' }, 400)
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Keep original', target, (log) => ctx.migrations.keepOriginal(migration, log)).id }, 202)
    }
    if (action === 'finish') {
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Finish move', target, (log) => ctx.migrations.finish(migration, log)).id }, 202)
    }
    if (action === 'abort') {
      await ctx.inventory.refresh()
      return json({ job: ctx.startJob('Abort move', target, (log) => ctx.migrations.abort(migration, log)).id }, 202)
    }
    return json({ error: 'Not found' }, 404)
  }
  return null
}
