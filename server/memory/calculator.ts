// How many more development and production instances the servers can take, by the same placement
// rules new instances follow (server/fleet/capacity.ts). Pure, so it is tested without Coolify.
import { describeMemory } from '../../sizing'
import type { CapacityRequest, CapacityResult, CapacityServer } from '../../shared/memory'
import type { Limits } from '../../shared/contracts'
import { demand, judge, rank, type PlacementServer } from '../fleet/capacity'

const MAX_COUNT = 500

// Memory each server's existing instances would give back (negative) or need (positive) if every
// right-sizing recommendation were applied.
export type Adjustments = Record<string, number>
export type ServerOutlook = { daysToFull: number | null }

const withLoad = (server: PlacementServer, memory: number, cpus: number): PlacementServer => ({ ...server, load: { ...server.load, memory: server.load.memory + memory, cpus: server.load.cpus + cpus } })

// How many copies of `limits` fit one after another on a server, with nothing else added.
export function fitCount(server: PlacementServer, limits: Limits, cap = MAX_COUNT): number {
  const need = demand(limits)
  if (need.memory === null) return 0
  let count = 0
  while (count < cap && judge(withLoad(server, need.memory * count, (need.cpus ?? 0) * count), limits).fits) count++
  return count
}

export function calculate(servers: PlacementServer[], request: CapacityRequest, adjustments: Adjustments = {}, outlook: Record<string, ServerOutlook> = {}): CapacityResult {
  const notes: string[] = []
  const base = servers.map((server) => (request.rightSized && adjustments[server.uuid] ? withLoad(server, adjustments[server.uuid], 0) : server))
  const rows: CapacityServer[] = base.map((server) => {
    const probe = judge(server, request.dev)
    const prod = judge(server, request.prod)
    const warnings = [...new Set([...probe.warnings, ...prod.warnings])]
    const days = outlook[server.uuid]?.daysToFull
    if (days != null && days < 60) warnings.push(`Memory use here grows and would fill it in about ${Math.max(1, Math.round(days))} days at the current rate.`)
    // Reasons that apply whatever the size: an unreachable or cordoned server takes nothing.
    const reasons = [...new Set([...probe.reasons, ...prod.reasons])].filter((reason) => !/^Memory limits would total|^The instance asks for/.test(reason))
    return {
      uuid: server.uuid,
      name: server.name,
      available: server.capacity.memory == null ? null : Math.max(0, server.capacity.memory - server.capacity.reserved),
      committed: server.load.memory,
      fitsDev: fitCount(server, request.dev),
      fitsProd: fitCount(server, request.prod),
      placedDev: 0,
      placedProd: 0,
      reasons,
      warnings,
    }
  })

  // Production first, since it is larger: placing small instances first can leave no single gap big enough.
  let current = base
  let why: string | null = null
  const unplaced = { dev: 0, prod: 0 }
  for (const [kind, limits, count] of [['prod', request.prod, request.prodCount], ['dev', request.dev, request.devCount]] as const) {
    const need = demand(limits)
    for (let index = 0; index < count; index++) {
      const best = rank(current, limits).find((candidate) => candidate.fits)
      if (!best || need.memory === null) {
        unplaced[kind] += count - index
        const top = rank(current, limits)[0]
        why ??= top ? `${top.name}: ${top.reasons.join(' ')}` : 'No server is listed.'
        break
      }
      const row = rows.find((entry) => entry.uuid === best.uuid)!
      if (kind === 'prod') row.placedProd++
      else row.placedDev++
      current = current.map((server) => (server.uuid === best.uuid ? withLoad(server, need.memory!, need.cpus ?? 0) : server))
    }
  }

  const saved = servers.reduce((sum, server) => sum + (adjustments[server.uuid] ?? 0), 0)
  if (request.rightSized && saved < 0) notes.push(`Counts assume the right-sizing recommendations are applied first, giving back ${describeMemory(-saved)} across the fleet.`)
  if (request.rightSized && saved > 0) notes.push(`Right-sizing would require ${describeMemory(saved)} more across the fleet.`)
  if (rows.some((row) => row.available === null)) notes.push('A server with unknown memory takes nothing. Enter its size in Settings.')
  notes.push('Limits are what must fit: stopped instances count, and CPU may reach 2 × cores.')
  return {
    rightSized: request.rightSized,
    servers: rows,
    totals: { dev: rows.reduce((sum, row) => sum + row.fitsDev, 0), prod: rows.reduce((sum, row) => sum + row.fitsProd, 0) },
    placed: { dev: rows.reduce((sum, row) => sum + row.placedDev, 0), prod: rows.reduce((sum, row) => sum + row.placedProd, 0) },
    unplaced: { ...unplaced, why: unplaced.dev + unplaced.prod ? why : null },
    notes,
  }
}
