// Memory forecasts, sustained alerts, right-sizing advice and the capacity calculator behind
// /api/memory. Readings come from the panel's own Docker host only: other servers are reported as
// unmeasured, never estimated from this one.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Limits } from '../../shared/contracts'
import type { MaintenanceWindow } from '../../shared/automation'
import {
  type CapacityRequest,
  DEFAULT_MEMORY_SETTINGS,
  DEFAULT_PROFILES,
  type Growth,
  type InstanceMemoryView,
  type MemoryAlertView,
  type MemoryPart,
  type MemorySettings,
  type MemoryView,
  type PartRightSize,
  type ServerMemoryView,
} from '../../shared/memory'
import { describeMemory, parseMemory } from '../../sizing'
import type { Capacity, PlacementServer } from '../fleet/capacity'
import { parseLimits } from '../fleet/routes'
import type { Message } from '../monitoring/notify'
import { covers, listWindows } from '../services/maintenance'
import { finished, type MemoryAlert, markFailed, markSent, migrateAlert, observeAlert, type Observation, owedNotice, pruneChannels } from './alerts'
import { coverageOf, DAY, type DayPeak, dayKey, dayStart, detectGrowth, forecastExhaustion, gapMs, isComplete, type Point, recentWindow, rightSizePart } from './analysis'
import { calculate } from './calculator'
import { buildMemoryHistory } from './series'
import { isMemoryRange } from '../../shared/memory-history'
import { emptyHistory, type HistoryStore, type InstanceDay, type InstanceSample, mergeDays, partComplete, pruneHistory, rollupInstance, rollupServer, serverSeries } from './history'

export type MemoryInstance = { uuid: string; name: string; limits: Limits; stopped: boolean; server: string | null }
export type MemoryServer = { uuid: string; name: string; local: boolean; capacity: Capacity }
export type MemoryDeps = {
  dataDir: string
  intervalMs: number
  instances: () => MemoryInstance[]
  servers: () => MemoryServer[]
  placement: () => PlacementServer[]
  samples: (uuid: string) => InstanceSample[]
  windows?: () => MaintenanceWindow[]
  // True while a move involves the instance: its memory is not its own then (imports, two copies).
  paused?: (uuid: string) => boolean
  // The enabled channels notices go to. Each hears, and is retried, on its own.
  channels?: () => { id: string; name: string }[]
  send?: (channel: string, message: Message) => Promise<{ ok: boolean; error?: string }>
  record?: (level: 'info' | 'warn' | 'error', instance: string, text: string) => Promise<void>
  now?: () => number
}

const PARTS: MemoryPart[] = ['backend', 'postgres']
const PART_LABEL: Record<MemoryPart, string> = { backend: 'backend', postgres: 'Postgres' }
const PART_TITLE: Record<MemoryPart, string> = { backend: 'Backend', postgres: 'Postgres' }
const UNMEASURED = 'Camberdock reads memory through Docker on its own host only.'
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const refuse = (message: string, status = 400) => Object.assign(new Error(message), { status })

async function atomicWrite(file: string, text: string) {
  await writeFile(`${file}.tmp`, text)
  await rename(`${file}.tmp`, file)
}

export function parseMemorySettings(body: any, current: MemorySettings): MemorySettings {
  const next = { ...current }
  for (const key of ['alerts', 'notify'] as const) if (body?.[key] !== undefined) next[key] = body[key] === true
  const ranges = { sustainMinutes: [5, 240, 'Sustained for is 5 to 240 minutes'], hysteresis: [0, 20, 'Recovery margin is 0 to 20 points'], lookbackDays: [7, 90, 'Look back is 7 to 90 days'] } as const
  for (const [key, [low, high, message]] of Object.entries(ranges) as [keyof typeof ranges, (typeof ranges)[keyof typeof ranges]][]) {
    if (body?.[key] === undefined) continue
    const value = Number(body[key])
    if (!Number.isInteger(value) || value < low || value > high) throw refuse(message)
    next[key] = value
  }
  return next
}

export function parseCapacityRequest(body: any): CapacityRequest {
  const count = (value: unknown, label: string) => {
    const number = value === undefined || value === '' ? 0 : Number(value)
    if (!Number.isInteger(number) || number < 0 || number > 500) throw refuse(`${label} is a whole number from 0 to 500`)
    return number
  }
  return {
    dev: body?.dev ? parseLimits(body.dev) : DEFAULT_PROFILES.dev,
    prod: body?.prod ? parseLimits(body.prod) : DEFAULT_PROFILES.prod,
    devCount: count(body?.devCount, 'Development instances'),
    prodCount: count(body?.prodCount, 'Production instances'),
    rightSized: body?.rightSized === true,
  }
}

export function createMemoryWatch(deps: MemoryDeps) {
  const now = deps.now ?? Date.now
  const stateFile = join(deps.dataDir, 'memory.json')
  const historyFile = join(deps.dataDir, 'memory-history.json')
  let settings: MemorySettings = { ...DEFAULT_MEMORY_SETTINGS }
  let alerts: Record<string, MemoryAlert> = {}
  let history: HistoryStore = emptyHistory()
  let rolledOnce = false
  let running: Promise<void> | null = null
  let delivering: Promise<void> | null = null
  let saving: Promise<void> = Promise.resolve()
  let lastPrune = ''

  const interval = deps.intervalMs
  const gap = gapMs(interval)
  const measuredServer = (server: MemoryServer | undefined) => Boolean(server?.local)
  const maintenanceOf = (uuid: string): ((time: number) => boolean) | null => {
    const own = (deps.windows ?? listWindows)().filter((window) => window.uuid === uuid)
    return own.length ? (time) => own.some((window) => covers(window, time)) : null
  }
  const partLimit = (inst: MemoryInstance, part: MemoryPart) => parseMemory(inst.limits[`${part}Memory`] ?? '') || null
  const availableOf = (server: MemoryServer) => (server.capacity.memory == null ? null : Math.max(0, server.capacity.memory - server.capacity.reserved))

  async function load() {
    await mkdir(deps.dataDir, { recursive: true })
    const saved = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}'))
    settings = { ...DEFAULT_MEMORY_SETTINGS, ...saved.settings }
    const enabled = settings.notify ? (deps.channels?.() ?? []).map((channel) => channel.id) : []
    alerts = Object.fromEntries(Object.entries(saved.alerts ?? {}).map(([key, alert]) => [key, migrateAlert(alert as MemoryAlert, enabled, now())]))
    const stored = JSON.parse(await readFile(historyFile, 'utf8').catch(() => 'null'))
    history = stored?.version === 1 ? stored : emptyHistory()
  }

  // Delivery finishes after a pass, so writes are queued instead of racing on the same temporary file.
  const saveState = () => {
    const write = () => atomicWrite(stateFile, JSON.stringify({ settings, alerts }, null, 2))
    saving = saving.then(write, write)
    return saving
  }
  const saveHistory = () => atomicWrite(historyFile, JSON.stringify(history))

  function membersOf(server: MemoryServer, instances: MemoryInstance[], from: number) {
    return instances
      .filter((inst) => inst.server === server.uuid)
      .map((inst) => ({ uuid: inst.uuid, samples: deps.samples(inst.uuid).filter((sample) => sample.time >= from), inMaintenance: maintenanceOf(inst.uuid), running: !inst.stopped }))
  }

  // ---- Daily rollups. The first pass after a start folds in all 7 days held in memory, later ones today and yesterday.
  function rollup(instances: MemoryInstance[], servers: MemoryServer[], at: number) {
    const from = rolledOnce ? dayStart(dayKey(at - DAY)) : 0
    for (const inst of instances) {
      if (!measuredServer(servers.find((server) => server.uuid === inst.server))) continue
      const days = rollupInstance(deps.samples(inst.uuid), inst.server, maintenanceOf(inst.uuid), from)
      if (Object.keys(days).length) history.instances[inst.uuid] = mergeDays(history.instances[inst.uuid], days)
    }
    for (const server of servers) {
      if (!measuredServer(server)) continue
      const members = membersOf(server, instances, from - gap)
      if (!members.length) continue
      const days = rollupServer(serverSeries(members, interval, at), from)
      if (Object.keys(days).length) history.servers[server.uuid] = mergeDays(history.servers[server.uuid], days)
    }
    rolledOnce = true
    if (lastPrune !== dayKey(at)) {
      pruneHistory(history, at)
      lastPrune = dayKey(at)
    }
  }

  // ---- Alerts
  function instanceObservation(inst: MemoryInstance, part: MemoryPart, server: MemoryServer | undefined, at: number, sustainMs: number): Observation {
    if (inst.stopped) return { status: 'closed', why: `${inst.name} was stopped.` }
    if (!server) return { status: 'closed', why: 'Coolify no longer says which server runs it.' }
    if (!measuredServer(server)) return { status: 'closed', why: `It runs on ${server.name}. ${UNMEASURED}` }
    const limit = partLimit(inst, part)
    if (!limit) return { status: 'closed', why: 'It has no memory limit.' }
    const inWindow = maintenanceOf(inst.uuid)
    if (inWindow?.(at) || deps.paused?.(inst.uuid)) return { status: 'maintenance' }
    const points: Point[] = deps
      .samples(inst.uuid)
      .filter((sample) => sample.time > at - sustainMs - 2 * gap)
      .map((sample) => ({ time: sample.time, value: sample[part] == null ? null : (sample[part]! / limit) * 100, maintenance: inWindow?.(sample.time) ?? false }))
    return recentWindow(points, at, interval, sustainMs)
  }

  function serverObservation(server: MemoryServer, instances: MemoryInstance[], at: number, sustainMs: number): Observation {
    if (!measuredServer(server)) return { status: 'closed', why: UNMEASURED }
    const available = availableOf(server)
    if (!available) return { status: 'closed', why: 'Its memory is unknown.' }
    const members = membersOf(server, instances, at - sustainMs - 3 * gap)
    if (!members.length) return { status: 'closed', why: 'No instance runs there.' }
    if (members.some((member) => member.inMaintenance?.(at) || deps.paused?.(member.uuid))) return { status: 'maintenance' }
    const points: Point[] = serverSeries(members, interval, at, at - sustainMs - gap).map((point) => ({ ...point, value: point.value == null ? null : (point.value / available) * 100 }))
    return recentWindow(points, at, interval, sustainMs)
  }

  const labelOf = (key: string, instances: MemoryInstance[], servers: MemoryServer[]) => {
    const [kind, uuid, part] = key.split(':')
    if (kind === 'server') return servers.find((server) => server.uuid === uuid)?.name ?? alerts[key]?.name ?? uuid
    const name = instances.find((inst) => inst.uuid === uuid)?.name ?? alerts[key]?.name ?? uuid
    return `${name} ${PART_LABEL[part as MemoryPart] ?? part}`
  }

  function message(key: string, alert: MemoryAlert, notice: 'problem' | 'recovered', instances: MemoryInstance[], servers: MemoryServer[]): Message {
    const [kind, uuid, part] = key.split(':')
    const label = labelOf(key, instances, servers)
    const latest = alert.pct == null ? '' : ` Latest reading ${Math.round(alert.pct)}%.`
    if (notice === 'recovered') {
      const line = alert.closed ?? `Under ${(alert.from ?? 80) - settings.hysteresis}% for ${settings.sustainMinutes} minutes.${latest}`
      return { title: `Recovered: ${label} memory`, lines: [line], level: 'recovered' }
    }
    const level = alert.level!
    if (kind === 'server') {
      const server = servers.find((entry) => entry.uuid === uuid)
      const available = server ? availableOf(server) : null
      return {
        title: `Memory: ${label} at ${level}%`,
        lines: [`Its instances used over ${level}% of the ${available ? describeMemory(available) : 'memory'} it can give them for ${settings.sustainMinutes} minutes.${latest}`, 'Move an instance, lower limits that right-sizing says are too high, or add memory.'],
        level: level >= 95 ? 'problem' : 'warning',
      }
    }
    const inst = instances.find((entry) => entry.uuid === uuid)
    const limit = inst ? partLimit(inst, part as MemoryPart) : null
    return {
      title: `Memory: ${label} at ${level}%`,
      lines: [
        `${PART_TITLE[part as MemoryPart]} memory stayed above ${level}% of its${limit ? ` ${describeMemory(limit)}` : ''} limit for ${settings.sustainMinutes} minutes.${latest}`,
        'A container that reaches its limit is stopped by the kernel. Raise the limit under the instance’s Sizing.',
      ],
      level: level >= 95 ? 'problem' : 'warning',
    }
  }

  const activityText = (alert: MemoryAlert, change: 'raised' | 'eased' | 'cleared', label: string) =>
    change === 'raised'
      ? `Memory of ${label} stayed above ${alert.level}% for ${settings.sustainMinutes} minutes.`
      : change === 'eased'
        ? `Memory of ${label} eased to the ${alert.level}% level.`
        : alert.closed
          ? `Memory alert for ${label} closed: ${alert.closed}`
          : `Memory of ${label} is back under ${(alert.from ?? 80) - settings.hysteresis}%.`

  async function evaluate(instances: MemoryInstance[], servers: MemoryServer[], at: number) {
    if (!settings.alerts) {
      alerts = {}
      return
    }
    const sustainMs = settings.sustainMinutes * 60_000
    const observations = new Map<string, { observation: Observation; name: string }>()
    for (const inst of instances) {
      const server = servers.find((entry) => entry.uuid === inst.server)
      for (const part of PARTS) observations.set(`instance:${inst.uuid}:${part}`, { observation: instanceObservation(inst, part, server, at, sustainMs), name: inst.name })
    }
    for (const server of servers) observations.set(`server:${server.uuid}`, { observation: serverObservation(server, instances, at, sustainMs), name: server.name })
    for (const key of Object.keys(alerts)) if (!observations.has(key)) observations.set(key, { observation: { status: 'closed', why: key.startsWith('server:') ? 'Coolify no longer lists the server.' : 'The instance no longer exists.' }, name: alerts[key].name ?? key.split(':')[1] })

    for (const [key, { observation, name }] of observations) {
      const before = alerts[key]
      if (!before && observation.status !== 'ok') continue
      const { alert, change } = observeAlert(before, observation, at, settings.hysteresis)
      alerts[key] = { ...alert, name }
      if (change) await deps.record?.('info', name, activityText(alert, change, labelOf(key, instances, servers))).catch(() => {})
    }

    // Without notices on, or with no channel, nobody heard anything: nothing is owed and nothing counts as told.
    const enabled = new Set(settings.notify && deps.send ? (deps.channels?.() ?? []).map((channel) => channel.id) : [])
    for (const [key, alert] of Object.entries(alerts)) {
      alerts[key] = pruneChannels(alert, enabled)
      if (finished(alerts[key])) delete alerts[key]
    }
  }

  /**
   * Sends what each channel is owed, all at once and off the monitoring loop, so one slow webhook
   * delays nobody. Results land on the alert as it is when they arrive. One round at a time: a pass
   * while it runs sends nothing new, so no notice is sent twice.
   */
  function deliver(instances: MemoryInstance[], servers: MemoryServer[], at: number) {
    if (delivering || !settings.notify || !deps.send) return
    const send = deps.send
    const jobs: Promise<void>[] = []
    for (const channel of deps.channels?.() ?? []) {
      for (const [key, alert] of Object.entries(alerts)) {
        if (alert.held === 'maintenance') continue
        const due = owedNotice(alert, channel.id, at)
        if (!due) continue
        const text = message(key, alert, due.notice, instances, servers)
        jobs.push(
          send(channel.id, text)
            .catch((error: Error) => ({ ok: false, error: error.message }))
            .then((result) => {
              const current = alerts[key]
              if (!current) return
              const settled = result.ok ? markSent(current, channel.id, due, now()) : markFailed(current, channel.id, due, now(), result.error ?? 'Not delivered')
              if (finished(settled)) delete alerts[key]
              else alerts[key] = settled
              if (!result.ok) console.error(`Memory notice "${text.title}" to ${channel.name} failed: ${result.error ?? 'not delivered'}.`)
            }),
        )
      }
    }
    if (!jobs.length) return
    delivering = Promise.all(jobs)
      .then(() => saveState())
      .catch((error: Error) => console.error('memory notices', error.message))
      .finally(() => (delivering = null))
  }

  async function pass() {
    const at = now()
    const instances = deps.instances()
    const servers = deps.servers()
    rollup(instances, servers, at)
    await evaluate(instances, servers, at)
    await saveHistory()
    await saveState()
    deliver(instances, servers, at)
  }

  // Ticks coalesce: one that arrives while a pass runs is dropped, the next sample brings another.
  function tick(): Promise<void> {
    if (running) return running
    running = pass().finally(() => (running = null))
    return running
  }

  // Resolves once notices in flight have landed. For tests and shutdown; the monitoring loop never waits on it.
  const idle = async () => {
    await running
    await delivering
  }

  // ---- Views
  function daysFor(uuid: string, server: string | null, at: number): { entries: (InstanceDay & { day: string })[]; peaks: Record<MemoryPart, DayPeak[]> } {
    const oldest = dayKey(at - settings.lookbackDays * DAY)
    const today = dayKey(at)
    // Readings from another server are left out: limits and neighbours differ there.
    const entries = Object.entries(history.instances[uuid] ?? {})
      .filter(([day, entry]) => day >= oldest && entry.server === server)
      .map(([day, entry]) => ({ day, ...entry }))
    const peaks = Object.fromEntries(
      PARTS.map((part) => [
        part,
        entries.filter((entry) => entry[part] != null).map((entry): DayPeak => ({ day: entry.day, peak: entry[part]!, complete: entry.day !== today && partComplete(entry, part, interval) })),
      ]),
    ) as Record<MemoryPart, DayPeak[]>
    return { entries, peaks }
  }

  const noGrowth = (detail: string): Growth => ({ growing: false, perDay: null, r2: null, days: 0, detail })

  function instanceView(inst: MemoryInstance, servers: MemoryServer[], at: number): InstanceMemoryView {
    const server = servers.find((entry) => entry.uuid === inst.server)
    const limits = { backend: partLimit(inst, 'backend'), postgres: partLimit(inst, 'postgres') }
    const base = { uuid: inst.uuid, name: inst.name, server: inst.server, serverName: server?.name ?? null, stopped: inst.stopped, limits }
    if (!server || !measuredServer(server)) {
      const reason = !server ? 'Coolify does not say which server runs it.' : `It runs on ${server.name}. ${UNMEASURED}`
      return {
        ...base,
        measured: false,
        reason,
        at: null,
        usage: { backend: null, postgres: null },
        growth: { backend: noGrowth(reason), postgres: noGrowth(reason) },
        forecast: { backend: null, postgres: null },
        rightSize: PARTS.map((part): PartRightSize => ({ part, limit: limits[part], peak: null, recommended: null, change: 0, verdict: 'unmeasured', detail: reason })),
        savings: 0,
        needs: 0,
        coverage: { days: 0, complete: 0, maintenance: 0, firstDay: null },
      }
    }
    const latest = deps.samples(inst.uuid).findLast((sample) => sample.backend != null || sample.postgres != null)
    const fresh = latest && at - latest.time <= gap ? latest : null
    const { entries, peaks } = daysFor(inst.uuid, inst.server, at)
    const growth = { backend: detectGrowth(peaks.backend), postgres: detectGrowth(peaks.postgres) }
    const rightSize = PARTS.map((part) => rightSizePart(part, limits[part], peaks[part], growth[part], server.capacity.memory))
    return {
      ...base,
      measured: true,
      reason: null,
      at: fresh?.time ?? null,
      usage: { backend: fresh?.backend ?? null, postgres: fresh?.postgres ?? null },
      growth,
      forecast: { backend: forecastExhaustion(peaks.backend, growth.backend, limits.backend, at), postgres: forecastExhaustion(peaks.postgres, growth.postgres, limits.postgres, at) },
      rightSize,
      savings: rightSize.reduce((sum, entry) => sum + (entry.verdict === 'shrink' ? -entry.change : 0), 0),
      needs: rightSize.reduce((sum, entry) => sum + (entry.verdict === 'grow' ? entry.change : 0), 0),
      // Complete only when both containers were read enough, as right-sizing needs.
      coverage: coverageOf(
        entries.map((entry) => ({ ...entry, complete: PARTS.every((part) => partComplete(entry, part, interval)) })),
        interval,
      ),
    }
  }

  function serverView(server: MemoryServer, instances: MemoryInstance[], views: InstanceMemoryView[], at: number): ServerMemoryView {
    const here = views.filter((view) => view.server === server.uuid)
    const savings = here.reduce((sum, view) => sum + view.savings, 0)
    const needs = here.reduce((sum, view) => sum + view.needs, 0)
    const available = availableOf(server)
    const empty = { days: 0, complete: 0, maintenance: 0, firstDay: null }
    if (!measuredServer(server)) return { uuid: server.uuid, name: server.name, measured: false, reason: UNMEASURED, available, usage: null, at: null, pct: null, growth: null, forecast: null, savings, needs, coverage: empty }
    const members = membersOf(server, instances, at - 3 * gap)
    const latest = members.length ? serverSeries(members, interval, at).filter((point) => point.value != null && at - point.time <= gap).at(-1) : undefined
    const oldest = dayKey(at - settings.lookbackDays * DAY)
    const today = dayKey(at)
    const entries = Object.entries(history.servers[server.uuid] ?? {})
      .filter(([day]) => day >= oldest)
      .map(([day, entry]) => ({ day, ...entry }))
    const peaks = entries.filter((entry) => entry.peak != null).map((entry): DayPeak => ({ day: entry.day, peak: entry.peak!, complete: entry.day !== today && isComplete(entry.samples - entry.maintenance, interval) }))
    const growth = detectGrowth(peaks)
    return {
      uuid: server.uuid,
      name: server.name,
      measured: true,
      reason: available == null ? 'Its memory is unknown. Enter it in Settings to see how full it is.' : null,
      available,
      usage: latest?.value ?? null,
      at: latest?.time ?? null,
      pct: latest?.value != null && available ? (latest.value / available) * 100 : null,
      growth,
      forecast: forecastExhaustion(peaks, growth, available, at),
      savings,
      needs,
      coverage: coverageOf(entries, interval),
    }
  }

  function alertViews(instances: MemoryInstance[], servers: MemoryServer[]): MemoryAlertView[] {
    return Object.entries(alerts)
      .map(([key, alert]): MemoryAlertView => {
        const [kind, uuid, part] = key.split(':')
        const told = Object.values(alert.channels).reduce<MemoryAlert['level']>((high, entry) => (entry.told != null && (high == null || entry.told > high) ? entry.told : high), null)
        const failing = Object.entries(alert.channels).filter(([, entry]) => entry.attempts > 0)
        const name = (id: string) => deps.channels?.().find((channel) => channel.id === id)?.name ?? id
        const waiting = failing.filter(([, entry]) => !entry.parked).map(([, entry]) => entry.retryAt)
        return {
          key,
          scope: kind === 'server' ? 'server' : 'instance',
          uuid,
          part: kind === 'server' ? null : (part as MemoryPart),
          label: labelOf(key, instances, servers),
          level: alert.level,
          since: alert.since,
          told,
          held: alert.held,
          pct: alert.pct,
          // One line for the panel: the most tries any channel took, the next retry, and each failing channel's error.
          delivery: failing.length
            ? {
                attempts: Math.max(...failing.map(([, entry]) => entry.attempts)),
                retryAt: waiting.length ? Math.min(...waiting) : null,
                error: failing.map(([id, entry]) => (failing.length > 1 ? `${name(id)}: ${entry.error ?? 'failed'}` : (entry.error ?? null))).filter(Boolean).join('; ') || null,
                gaveUp: !waiting.length,
              }
            : null,
        }
      })
      .sort((a, b) => (b.level ?? 0) - (a.level ?? 0) || a.label.localeCompare(b.label))
  }

  function view(): MemoryView {
    const at = now()
    const instances = deps.instances()
    const servers = deps.servers()
    const views = instances.map((inst) => instanceView(inst, servers, at)).sort((a, b) => a.name.localeCompare(b.name))
    return {
      settings,
      intervalSeconds: Math.round(interval / 1000),
      generatedAt: at,
      servers: servers.map((server) => serverView(server, instances, views, at)),
      instances: views,
      alerts: alertViews(instances, servers),
    }
  }

  async function handle(method: string, segments: string[], body: any): Promise<Response> {
    const [first] = segments
    if (!first && method === 'GET') return json(view())
    if (first === 'settings' && (method === 'POST' || method === 'PATCH')) {
      settings = parseMemorySettings(body, settings)
      if (!settings.alerts) alerts = {}
      await saveState()
      return json(view())
    }
    if (first === 'history' && method === 'GET') {
      const [, range = '24h', only] = segments
      if (!isMemoryRange(range)) throw refuse('Range is 1h, 24h, 7d or 30d')
      const servers = deps.servers()
      const instances = deps.instances().filter((inst) => !only || inst.uuid === only)
      if (only && !instances.length) throw refuse('No such instance', 404)
      return json(
        buildMemoryHistory({
          range,
          now: now(),
          intervalMs: interval,
          instances: instances.map((inst) => ({ uuid: inst.uuid, name: inst.name, server: inst.server, stopped: inst.stopped, measured: measuredServer(servers.find((server) => server.uuid === inst.server)), limits: { backend: partLimit(inst, 'backend'), postgres: partLimit(inst, 'postgres') } })),
          readings: deps.samples,
          days: (uuid) => {
            const server = instances.find(inst => inst.uuid === uuid)?.server
            return Object.fromEntries(Object.entries(history.instances[uuid] ?? {}).filter(([, day]) => day.server === server))
          },
        }),
      )
    }
    if (first === 'capacity' && method === 'POST') {
      const request = parseCapacityRequest(body)
      const current = view()
      const adjustments = Object.fromEntries(current.servers.map((server) => [server.uuid, server.needs - server.savings]))
      const outlook = Object.fromEntries(current.servers.map((server) => [server.uuid, { daysToFull: server.forecast?.daysToFull ?? null }]))
      return json(calculate(deps.placement(), request, adjustments, outlook))
    }
    throw refuse('Not found', 404)
  }

  return { load, tick, idle, view, handle, settings: () => settings }
}

export type MemoryWatch = ReturnType<typeof createMemoryWatch>
