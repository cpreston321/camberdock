import { LayerCard, Tabs, cn } from '@cloudflare/kumo'
import { ArrowRightIcon, WarningIcon } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import type { CapacityResult, MemoryView } from '../../shared/memory'
import { DEFAULT_PROFILES } from '../../shared/memory'
import { fleetSeries, type MemoryHistory, type MemoryPoint, type MemoryRange, MEMORY_RANGES, RANGE_SPEC, summarize, withLive, pointTotal } from '../../shared/memory-history'
import { call, keep, recall, type Instance, mem, size, type State } from './api'
import { capacityHeadline, type Headline } from './fleetModel'
import { ChartLoading } from './components'
import { Legend, MemoryChart, when } from './MemoryChart'

const REFRESH: Record<MemoryRange, number> = { '1h': 60_000, '24h': 300_000, '7d': 900_000, '30d': 1_800_000 }
const RANGE_KEY = 'camberdock-memory-range'
const SHORT: Record<MemoryRange, string> = { '1h': '1h', '24h': '24h', '7d': '7d', '30d': '30d' }

const CAPACITY = 'capacity for one more'

/** Fetches what the overview shows around the instance list, so it can be drawn whole the first time. */
export async function warmOverview() {
  await Promise.allSettled([
    call('GET', '/memory').then(() => call('POST', '/memory/capacity', { devCount: 0, prodCount: 0 }).then((fits) => keep(CAPACITY, fits))),
    call('GET', `/memory/history/${storedRange()}`),
  ])
}

/**
 * The memory view and how many more default-sized instances fit, refreshed each minute. Both are
 * owner routes, so for anyone else `unavailable` turns the panels off quietly.
 */
export function useFleetMemory() {
  const [memory, setMemory] = useState<MemoryView | null>(() => recall<MemoryView>('/memory'))
  const [capacity, setCapacity] = useState<CapacityResult | null>(() => recall<CapacityResult>(CAPACITY))
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    let live = true
    let loaded = false
    const load = async () => {
      try {
        const view = await call<MemoryView>('GET', '/memory')
        if (!live) return
        loaded = true
        setMemory(view)
        setUnavailable(false)
        // Asked only once the view answers, so a panel without this route gets one failed request, not two.
        const fits = await call<CapacityResult>('POST', '/memory/capacity', { devCount: 0, prodCount: 0 })
        keep(CAPACITY, fits)
        if (live) setCapacity(fits)
      } catch {
        if (live && !loaded) setUnavailable(true)
      }
    }
    load()
    const timer = setInterval(load, 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [])
  return { memory, capacity, unavailable }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const profileSize = (limits: typeof DEFAULT_PROFILES.prod) => `${limits.backendMemory.replace('G', ' GB')} + ${limits.postgresMemory.replace('G', ' GB')}`

export function CapacityCard({ memory, capacity, host }: { memory: MemoryView; capacity: CapacityResult; host: State['host'] }) {
  const headline: Headline = capacityHeadline(
    capacity.servers,
    memory.servers.map((server) => ({ uuid: server.uuid, usage: server.usage, available: server.available })),
  )
  const { available, committed, uncommitted, used, fitsProd, fitsDev } = headline
  const inUse = Math.min(used ?? 0, available)
  const held = Math.max(0, Math.min(committed, available) - inUse)
  const over = Math.max(0, committed - available)
  const share = (value: number) => `${available ? Math.min(100, (value / available) * 100) : 0}%`
  const diskFull = host ? Math.round((1 - host.diskFree / host.diskTotal) * 100) : null
  const tight = fitsProd === 0
  return (
    <LayerCard className="grid content-start gap-4 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-semibold">Room to grow</h2>
        <a href="#/servers/capacity" className="flex items-center gap-1 text-xs text-kumo-link hover:underline">
          Plan capacity <ArrowRightIcon size={12} />
        </a>
      </div>
      <div className="grid gap-x-10 gap-y-4 lg:grid-cols-[22rem_minmax(0,1fr)] lg:items-center">
      <div className="grid grid-cols-2 gap-3">
        <div className="min-w-0">
          <div className={cn('text-4xl font-semibold tracking-tight tabular-nums', tight && 'text-kumo-warning')}>{fitsProd}</div>
          <div className="text-sm">more production</div>
          <div className="text-xs text-kumo-subtle tabular-nums">{profileSize(DEFAULT_PROFILES.prod)} each</div>
        </div>
        <div className="min-w-0">
          <div className="text-4xl font-semibold tracking-tight tabular-nums">{fitsDev}</div>
          <div className="text-sm">or development</div>
          <div className="text-xs text-kumo-subtle tabular-nums">{profileSize(DEFAULT_PROFILES.dev)} each</div>
        </div>
      </div>
      {available > 0 && (
        <div className="grid gap-2">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
            <span>
              <span className="font-semibold tabular-nums">{mem(uncommitted)}</span> <span className="text-kumo-subtle">not yet claimed by limits</span>
            </span>
            <span className="text-xs text-kumo-subtle tabular-nums">of {mem(available)}</span>
          </div>
          <div className="flex h-3 gap-0.5" role="img" aria-label={`${used == null ? 'Use not measured' : `${mem(inUse)} in use`}, ${mem(committed)} claimed by limits, ${mem(uncommitted)} unclaimed, of ${mem(available)}`}>
            <span className="level bg-kumo-success" style={{ width: share(inUse) }} title={`In use: ${mem(inUse)}`} />
            <span className={cn('level', over ? 'bg-kumo-warning' : 'bg-kumo-success/40')} style={{ width: share(held) }} title={`Claimed by limits, not in use: ${mem(held)}`} />
            {!over && <span className="min-w-0 flex-1 bg-kumo-fill" title={`Unclaimed: ${mem(uncommitted)}`} />}
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
            <Key swatch="bg-kumo-success" label="In use" value={used == null ? 'not measured' : mem(inUse)} />
            <Key swatch={over ? 'bg-kumo-warning' : 'bg-kumo-success/40'} label="Limits" value={mem(committed)} />
            {!over && <Key swatch="bg-kumo-fill" label="Unclaimed" value={mem(uncommitted)} />}
          </div>
        </div>
      )}
      </div>
      {headline.servers.length > 1 && (
        <ul className="grid divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
          {headline.servers.map((server) => (
            <li key={server.uuid} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-medium">{server.name}</span>
              {server.available == null ? (
                <span className="text-xs text-kumo-subtle">Size unknown</span>
              ) : (
                <span className="text-xs text-kumo-subtle tabular-nums">
                  {mem(Math.max(0, server.available - server.committed))} free · {server.fitsProd} prod / {server.fitsDev} dev
                </span>
              )}
              {server.reasons[0] && <span className="w-full truncate text-xs text-kumo-warning">{server.reasons[0]}</span>}
            </li>
          ))}
        </ul>
      )}
      {over > 0 && (
        <p className="flex items-start gap-2 text-sm text-kumo-warning">
          <WarningIcon size={16} weight="fill" className="mt-0.5 shrink-0" />
          <span>Limits add up to {mem(over)} more than the servers have.</span>
        </p>
      )}
      {headline.unknown.length > 0 && <p className="text-xs text-kumo-subtle">{headline.unknown.join(', ')}: size unknown, so it takes nothing. Enter it under Servers.</p>}
      {host && diskFull != null && (
        <p className={cn('text-xs', diskFull > 90 ? 'text-kumo-danger' : diskFull > 80 ? 'text-kumo-warning' : 'text-kumo-subtle')}>
          {host.cpus != null && `${host.cpus} CPUs · `}Disk {diskFull}% full, {size(host.diskFree)} free
        </p>
      )}
    </LayerCard>
  )
}

function Key({ swatch, label, value }: { swatch: string; label: string; value: string }) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span className={cn('size-2.5 rounded-[1px]', swatch)} />
      <span className="text-kumo-subtle">{label}</span>
      <span className="tabular-nums">{value}</span>
    </span>
  )
}

function storedRange(): MemoryRange {
  try {
    const value = localStorage.getItem(RANGE_KEY)
    return (MEMORY_RANGES as readonly string[]).includes(value ?? '') ? (value as MemoryRange) : '24h'
  } catch {
    return '24h'
  }
}

/**
 * Readings from the live update stream, kept for an hour, so the 1-hour view moves between samples.
 * Each stream update brings new instance objects, so each object is read once; that keeps this
 * idempotent when React renders twice, and needs no state of its own.
 */
export function useLiveReadings(instances: Instance[]) {
  const buffer = useRef(new Map<string, MemoryPoint[]>())
  const seen = useRef(new WeakSet<Instance>())
  const now = Date.now()
  for (const inst of instances) {
    if (seen.current.has(inst)) continue
    seen.current.add(inst)
    const backend = inst.parts?.backend?.working ?? null
    const postgres = inst.parts?.postgres?.working ?? null
    if (inst.stopped || (backend == null && postgres == null)) continue
    const list = (buffer.current.get(inst.uuid) ?? []).filter((point) => now - point[0] < 3_600_000)
    if (!list.length || now - list[list.length - 1][0] >= 10_000) list.push([now, backend, postgres])
    buffer.current.set(inst.uuid, list)
  }
  return buffer.current
}

export function FleetMemoryHistory({ instances, memory, uuid }: { instances: Instance[]; memory: MemoryView | null; uuid?: string }) {
  const [range, setRange] = useState<MemoryRange>(storedRange)
  const path = `/memory/history/${range}${uuid ? `/${uuid}` : ''}`
  const [loaded, setData] = useState<MemoryHistory | null>(() => recall<MemoryHistory>(path))
  // Until the chosen range arrives, the last one keeps its place, hidden.
  const data = loaded?.range === range ? loaded : (recall<MemoryHistory>(path) ?? loaded)
  const [failed, setFailed] = useState(false)
  const live = useLiveReadings(instances)

  useEffect(() => {
    let active = true
    const load = () =>
      call<MemoryHistory>('GET', path).then(
        (next) => active && (setData(next), setFailed(false)),
        () => active && setFailed(true),
      )
    load()
    const timer = setInterval(load, REFRESH[range])
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [range, path])

  const choose = (value: MemoryRange) => {
    setRange(value)
    setFailed(false)
    try {
      localStorage.setItem(RANGE_KEY, value)
    } catch {}
  }

  // The live buffer changes with every stream update, which re-renders this, so nothing here is memoised.
  const now = Date.now()
  const shown = data?.range ?? range
  const stale = shown !== range
  const merged = (data?.instances ?? []).map((inst) => (shown === '1h' ? { ...inst, points: withLive(inst.points, live.get(inst.uuid) ?? [], now - RANGE_SPEC['1h'].span) } : inst))
  if (failed && !data) return null
  if (!data) return <ChartLoading className="h-96" />

  const to = shown === '1h' ? now : data.to
  const from = shown === '1h' ? now - RANGE_SPEC['1h'].span : data.from
  const focus = uuid ? merged[0] : undefined
  const measured = merged.filter((inst) => inst.points.length)
  const points = focus ? focus.points : fleetSeries(measured)
  const { latest, peak } = summarize(points)
  const serverRoom = memory?.servers.filter((server) => server.measured && server.available != null).reduce((sum, server) => sum + server.available!, 0) ?? 0
  const focusLimit = focus && focus.limits.backend != null && focus.limits.postgres != null ? focus.limits.backend + focus.limits.postgres : null
  const ceiling = focus ? (focusLimit ? { value: focusLimit, label: `Limit ${mem(focusLimit)}` } : null) : serverRoom ? { value: serverRoom, label: `Server ${mem(serverRoom)}` } : null
  const unmeasured = merged.filter((inst) => !inst.measured && !inst.stopped)
  const summed = !focus && measured.length > 1 && data.bucketMs > (memory?.intervalSeconds ?? 300) * 1000

  return (
    <LayerCard className="grid min-w-0 content-start gap-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">{uuid ? 'Memory' : 'Fleet memory'}</h2>
          <Legend className="mt-1" />
        </div>
        <Tabs size="sm" variant="segmented" value={range} onValueChange={(value) => choose(value as MemoryRange)} tabs={MEMORY_RANGES.map((value) => ({ value, label: SHORT[value] }))} />
      </div>

      <div className="relative min-w-0">
      {stale && (
        <p role="status" className="absolute inset-0 grid place-content-center text-center text-sm text-kumo-subtle">
          {failed ? 'Could not load these readings. Trying again later.' : 'Loading these readings.'}
        </p>
      )}
      <div className={cn('grid min-w-0 content-start gap-4', stale && 'invisible')}>
      <div className="flex flex-wrap items-end gap-x-6 gap-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs text-kumo-subtle">
            <span>{shown === '1h' ? 'Now' : 'Latest'}</span>
            {shown === '1h' && <span className="flex items-center gap-1 text-kumo-success"><span className="size-1.5 rounded-full bg-kumo-success motion-safe:animate-pulse" />Live</span>}
          </div>
          <div className="text-3xl font-semibold tracking-tight tabular-nums">{latest ? mem(pointTotal(latest)!) : 'No readings'}</div>
          {latest && (
            <div className="text-xs text-kumo-subtle tabular-nums">
              Convex {latest[1] == null ? 'none' : mem(latest[1])} · Postgres {latest[2] == null ? 'none' : mem(latest[2])}
            </div>
          )}
        </div>
        {peak && (
          <div className="min-w-0">
            <div className="text-xs text-kumo-subtle">Peak in {RANGE_SPEC[shown].label}</div>
            <div className="text-lg font-semibold tabular-nums">{mem(pointTotal(peak)!)}</div>
            <div className="text-xs text-kumo-subtle">{when(peak[0], shown)}</div>
          </div>
        )}
      </div>

      {points.length ? (
        <MemoryChart key={`${shown}-${focus?.uuid ?? 'fleet'}`} points={points} from={from} to={to} bucketMs={data.bucketMs} range={shown} ceiling={ceiling} label={`${focus ? focus.name : 'Fleet'} memory over ${RANGE_SPEC[shown].label}`} />
      ) : (
        <p className="py-6 text-center text-sm text-kumo-subtle">
          {focus && !focus.measured ? 'Not measured: Camberdock reads memory through Docker on its own host only.' : shown === '30d' ? 'Daily peaks start with the first full day of readings.' : 'Collecting. A reading is taken every few minutes.'}
        </p>
      )}
      {summed && <p className="text-xs text-kumo-subtle">Each point adds every instance's own peak in that {shown === '30d' ? 'day' : shown === '7d' ? 'hour' : '15 minutes'}, so it can read higher than the fleet used at any one moment.</p>}

      {!uuid && unmeasured.length > 0 && (
        <p className="text-xs text-kumo-subtle">
          {plural(unmeasured.length, 'instance')} on other servers {unmeasured.length === 1 ? 'is' : 'are'} not measured. Camberdock reads memory through Docker on its own host only.
        </p>
      )}
      {failed && !stale && <p className="text-xs text-kumo-warning">Could not refresh. Showing the last readings; trying again shortly.</p>}
      </div>
      </div>
    </LayerCard>
  )
}
