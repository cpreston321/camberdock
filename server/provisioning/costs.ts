// What each instance costs, from the CPU and memory it actually used. Pure, so the arithmetic is tested on its own.
import type { CostReport, CostSettings, InstanceCost, ServerCost } from '../../shared/provisioning'

const GiB = 1024 ** 3
// Metric history keeps seven days, so a longer window would only lower coverage.
export const MAX_WINDOW_DAYS = 7

export type UsageSample = { at: number; cpu: number | null; memory: number | null }
export type CostInput = {
  settings: CostSettings
  sampleSeconds: number
  now: number
  servers: { uuid: string; name: string; cpus: number | null; memoryBytes: number | null; bill: { monthlyCents: number; currency: string; source: 'provisioned' | 'entered' } | null }[]
  instances: { uuid: string; name: string; server: string | null; stopped: boolean; samples: UsageSample[] }[]
}

const bad = (message: string) => Object.assign(new Error(message), { status: 400 })

export function defaultCostSettings(env: Record<string, string | undefined>): CostSettings {
  const money = (key: string, fallback: number) => {
    const value = Number(env[key] ?? fallback)
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : Math.round(fallback * 100)
  }
  const fraction = Number(env.COST_MIN_COVERAGE ?? 0.6)
  const days = Number(env.COST_WINDOW_DAYS ?? MAX_WINDOW_DAYS)
  return {
    currency: (env.COST_CURRENCY || 'USD').toUpperCase().slice(0, 3),
    cpuCoreMonthCents: money('COST_CPU_CORE_MONTH', 2),
    memoryGbMonthCents: money('COST_MEMORY_GB_MONTH', 1),
    windowDays: Number.isFinite(days) && days > 0 ? Math.min(days, MAX_WINDOW_DAYS) : MAX_WINDOW_DAYS,
    minCoverage: Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : 0.6,
  }
}

// Rates arrive in major units (2.5 means 2.50 a month), the way people read a price list.
export function parseCostSettings(body: any, current: CostSettings): CostSettings {
  const next = { ...current }
  if (body.currency !== undefined) {
    if (!/^[A-Za-z]{3}$/.test(String(body.currency))) throw bad('Currency is a three-letter code, like USD or EUR')
    next.currency = String(body.currency).toUpperCase()
  }
  for (const [key, field, label] of [['cpuCoreMonth', 'cpuCoreMonthCents', 'CPU rate'], ['memoryGbMonth', 'memoryGbMonthCents', 'Memory rate']] as const) {
    if (body[key] === undefined) continue
    const value = Number(body[key])
    if (!Number.isFinite(value) || value < 0 || value > 10_000) throw bad(`${label} is an amount per month, from 0 to 10000`)
    next[field] = Math.round(value * 100)
  }
  if (body.windowDays !== undefined) {
    const value = Number(body.windowDays)
    if (!Number.isFinite(value) || value < 1 || value > MAX_WINDOW_DAYS) throw bad(`The window is 1 to ${MAX_WINDOW_DAYS} days: the panel keeps a week of metrics`)
    next.windowDays = value
  }
  if (body.minCoverage !== undefined) {
    const value = Number(body.minCoverage)
    if (!Number.isFinite(value) || value < 0 || value > 1) throw bad('Coverage is a fraction from 0 to 1')
    next.minCoverage = value
  }
  return next
}

const mean = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null)
const percentile = (values: number[], p: number) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]
}

export function estimateCosts(input: CostInput): CostReport {
  const { settings, sampleSeconds, now } = input
  const since = now - settings.windowDays * 86_400_000
  const expected = Math.max(1, Math.floor((settings.windowDays * 86_400) / Math.max(1, sampleSeconds)))
  const cpuRate = settings.cpuCoreMonthCents
  const memRate = settings.memoryGbMonthCents

  const instances: InstanceCost[] = input.instances.map((inst) => {
    const window = inst.samples.filter((sample) => sample.at > since && sample.at <= now)
    // A sample counts toward coverage only when it measured both, so a gap in either shows.
    const both = window.filter((sample) => sample.cpu != null && sample.memory != null)
    const cpu = mean(window.flatMap((sample) => (sample.cpu == null ? [] : [sample.cpu / 100])))
    const memory = mean(window.flatMap((sample) => (sample.memory == null ? [] : [sample.memory])))
    const coverage = Math.min(1, both.length / expected)
    const rateCents = cpu === null || memory === null ? null : Math.round(cpu * cpuRate + (memory / GiB) * memRate)
    return {
      uuid: inst.uuid,
      name: inst.name,
      server: inst.server,
      stopped: inst.stopped,
      samples: both.length,
      coverage: Math.round(coverage * 1000) / 1000,
      confident: both.length > 0 && coverage >= settings.minCoverage,
      cpuCores: cpu === null ? null : Math.round(cpu * 1000) / 1000,
      memoryBytes: memory === null ? null : Math.round(memory),
      peakMemoryBytes: percentile(window.flatMap((sample) => (sample.memory == null ? [] : [sample.memory])), 0.95),
      rateCents,
      shareCents: null,
    }
  })

  const servers: ServerCost[] = input.servers.map((server) => {
    const here = instances.filter((inst) => inst.server === server.uuid)
    const base: ServerCost = { uuid: server.uuid, name: server.name, monthlyCents: server.bill?.monthlyCents ?? null, currency: server.bill?.currency ?? null, source: server.bill?.source ?? null, allocatedCents: null, idleCents: null, note: null }
    if (!server.bill) return { ...base, note: 'Its monthly bill is unknown. Enter it to split it between instances.' }
    if (server.bill.currency !== settings.currency) return { ...base, note: `Billed in ${server.bill.currency}, not ${settings.currency}, so it is not split. Change the cost currency or enter the bill in ${settings.currency}.` }
    if (!server.cpus || !server.memoryBytes) return { ...base, note: 'Its cores and memory are unknown. Set them in its settings to split the bill.' }
    // Each resource's weight is what the configured rates say it is worth on this server, so a memory-heavy bill
    // is mostly split by memory. With both rates at zero the two count equally.
    const cpuWorth = cpuRate * server.cpus
    const memWorth = memRate * (server.memoryBytes / GiB)
    const total = cpuWorth + memWorth
    const [cpuWeight, memWeight] = total > 0 ? [cpuWorth / total, memWorth / total] : [0.5, 0.5]
    let allocated = 0
    for (const inst of here) {
      if (inst.cpuCores === null || inst.memoryBytes === null) continue
      const share = cpuWeight * Math.min(1, inst.cpuCores / server.cpus) + memWeight * Math.min(1, inst.memoryBytes / server.memoryBytes)
      inst.shareCents = Math.round(server.bill.monthlyCents * share)
      allocated += inst.shareCents
    }
    return { ...base, allocatedCents: allocated, idleCents: Math.max(0, server.bill.monthlyCents - allocated) }
  })

  const sum = (values: (number | null)[]) => values.reduce<number>((total, value) => total + (value ?? 0), 0)
  return {
    settings,
    sampleSeconds,
    generatedAt: now,
    instances: instances.sort((a, b) => (b.shareCents ?? b.rateCents ?? -1) - (a.shareCents ?? a.rateCents ?? -1) || a.name.localeCompare(b.name)),
    servers,
    totals: {
      rateCents: sum(instances.map((inst) => inst.rateCents)),
      shareCents: sum(instances.map((inst) => inst.shareCents)),
      serversCents: sum(servers.filter((server) => server.currency === settings.currency).map((server) => server.monthlyCents)),
      lowCoverage: instances.filter((inst) => !inst.stopped && !inst.confident).length,
    },
  }
}
