// Which managed server an instance fits on. Pure functions, so the rules are tested without Coolify.
import { describeMemory, parseMemory } from '../../sizing'
import type { Limits } from '../../shared/contracts'

const GiB = 1024 ** 3

// Kept free on every server for Coolify, its proxy and the operating system. Same figure sizing uses.
export const DEFAULT_RESERVED = 1.5 * GiB
// CPU limits are shares, not reservations, so a server may promise more cores than it has up to this factor.
export const CPU_OVERCOMMIT = 2

export type Capacity = { cpus: number | null; memory: number | null; reserved: number; source: 'declared' | 'detected' | 'unknown' }
export type Placed = { uuid: string; name: string; limits: Limits; stopped: boolean }
export type Load = { memory: number; cpus: number; instances: number; unlimited: string[] }
export type Candidate = {
  uuid: string
  name: string
  fits: boolean
  recommended: boolean
  reasons: string[]
  warnings: string[]
  memoryAfter: number | null
  available: number | null
  shareAfter: number | null
}
export type PlacementServer = {
  uuid: string
  name: string
  reachable: boolean | null
  usable: boolean | null
  cordoned: boolean
  destination: string | null
  capacity: Capacity
  load: Load
}

export function demand(limits: Limits) {
  const backend = parseMemory(limits.backendMemory)
  const postgres = parseMemory(limits.postgresMemory)
  const cpus = Number(limits.backendCpus) + Number(limits.postgresCpus)
  return { memory: backend && postgres ? backend + postgres : null, cpus: Number.isFinite(cpus) && cpus > 0 ? cpus : null }
}

// Stopped instances count too: anyone can start one from Coolify, and it then needs its memory back.
export function loadOf(instances: Placed[]): Load {
  const load: Load = { memory: 0, cpus: 0, instances: instances.length, unlimited: [] }
  for (const inst of instances) {
    const need = demand(inst.limits)
    if (need.memory === null) load.unlimited.push(inst.name)
    else load.memory += need.memory
    load.cpus += need.cpus ?? 0
  }
  return load
}

export function judge(server: PlacementServer, limits: Limits): Candidate {
  const need = demand(limits)
  const reasons: string[] = []
  const warnings: string[] = []
  const { capacity, load } = server
  if (server.reachable === false) reasons.push('Coolify cannot reach it.')
  if (server.usable === false) reasons.push('Coolify marks it as not usable.')
  if (server.reachable === null) warnings.push('Coolify did not say whether it can reach this server.')
  if (server.cordoned) reasons.push('It is cordoned and takes no new instances.')
  if (!server.destination) reasons.push('No Docker destination is known for it. Set one in its settings.')
  if (need.memory === null) reasons.push('The instance has no memory limits, so whether it fits cannot be checked. Give it limits first.')
  if (capacity.memory === null) reasons.push('Its memory is unknown. Enter it in the server settings.')

  const available = capacity.memory === null ? null : Math.max(0, capacity.memory - capacity.reserved)
  const memoryAfter = need.memory === null ? null : load.memory + need.memory
  if (available !== null && memoryAfter !== null && memoryAfter > available)
    reasons.push(`Memory limits would total ${describeMemory(memoryAfter)}, more than the ${describeMemory(available)} it can give instances.`)
  if (capacity.cpus !== null && need.cpus !== null) {
    if (need.cpus > capacity.cpus) reasons.push(`The instance asks for ${need.cpus} cores and the server has ${capacity.cpus}.`)
    else if (load.cpus + need.cpus > capacity.cpus * CPU_OVERCOMMIT)
      warnings.push(`CPU limits would total ${load.cpus + need.cpus} cores on ${capacity.cpus}. They share, but expect slowdowns when several are busy.`)
  }
  if (load.unlimited.length) warnings.push(`${load.unlimited.join(', ')} ${load.unlimited.length === 1 ? 'has' : 'have'} no memory limit and ${load.unlimited.length === 1 ? 'is' : 'are'} not counted.`)
  if (capacity.source === 'detected') warnings.push('Capacity is read from Docker on this machine. Declare it to be sure.')

  const fits = reasons.length === 0
  return { uuid: server.uuid, name: server.name, fits, recommended: false, reasons, warnings, memoryAfter, available, shareAfter: fits && available ? memoryAfter! / available : null }
}

// Fitting servers first, least full after placement first, so instances spread out.
export function rank(servers: PlacementServer[], limits: Limits): Candidate[] {
  const judged = servers.map((server) => judge(server, limits))
  judged.sort((a, b) => Number(b.fits) - Number(a.fits) || (a.shareAfter ?? 1) - (b.shareAfter ?? 1) || a.name.localeCompare(b.name))
  if (judged[0]?.fits) judged[0].recommended = true
  return judged
}

export type Choice = { uuid: string; name: string; destination: string | null; warnings: string[] }

const UNCONFIGURED = /^(Its memory is unknown|No Docker destination is known)/
const refuse = (message: string) => Object.assign(new Error(message), { status: 400 })

// The server a new instance is created on: the one asked for if it fits, otherwise the best fit.
// A lone server nobody has described yet keeps working as before the fleet existed: Coolify picks its
// destination and nothing is checked except what an operator set on purpose (cordon, unreachable).
export function choose(servers: PlacementServer[], limits: Limits, requested?: string | null): Choice {
  if (!servers.length) throw refuse('Coolify lists no server to create the instance on')
  const ranked = rank(servers, limits)
  const lone = servers.length === 1 && servers[0].capacity.source === 'unknown' ? ranked[0] : null
  const pick = (candidate: Candidate): Choice | null => {
    const server = servers.find((entry) => entry.uuid === candidate.uuid)!
    if (candidate.fits) return { uuid: server.uuid, name: server.name, destination: server.destination, warnings: candidate.warnings }
    if (candidate === lone && candidate.reasons.every((reason) => UNCONFIGURED.test(reason)))
      return { uuid: server.uuid, name: server.name, destination: server.destination, warnings: [...candidate.warnings, 'Its capacity is not known, so whether the instance fits was not checked.'] }
    return null
  }
  if (requested) {
    const candidate = ranked.find((entry) => entry.uuid === requested)
    if (!candidate) throw refuse('That server is not one Coolify lists. Refresh the Servers page and choose again.')
    const chosen = pick(candidate)
    if (!chosen) throw refuse(`${candidate.name} cannot take this instance: ${candidate.reasons.join(' ')}`)
    return chosen
  }
  for (const candidate of ranked) {
    const chosen = pick(candidate)
    if (chosen) return chosen
  }
  throw refuse(`No server can take this instance. ${ranked.map((entry) => `${entry.name}: ${entry.reasons.join(' ')}`).join(' ')}`)
}

export function capacityOf(declared: { cpus?: number | null; memory?: string | null; reserved?: string | null }, detected: { cpus: number | null; memory: number | null } | null): Capacity {
  const reserved = (declared.reserved && parseMemory(declared.reserved)) || DEFAULT_RESERVED
  const memory = declared.memory ? parseMemory(declared.memory) : null
  const cpus = declared.cpus ?? null
  if (memory !== null || cpus !== null) return { cpus: cpus ?? detected?.cpus ?? null, memory: memory ?? detected?.memory ?? null, reserved, source: 'declared' }
  if (detected && (detected.memory !== null || detected.cpus !== null)) return { ...detected, reserved, source: 'detected' }
  return { cpus: null, memory: null, reserved, source: 'unknown' }
}
