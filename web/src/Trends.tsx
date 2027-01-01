import { Hold, PlotLoading, TRENDS_ROOM } from './components'
import { Button, Tabs, Text, cn } from '@cloudflare/kumo'
import { ChartLineIcon, TableIcon } from '@phosphor-icons/react'
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react'
import { MEMORY_RANGES, type MemoryHistory, type MemoryRange, RANGE_SPEC, summarize, withLive } from '../../shared/memory-history'
import { call, recall, type Instance, mem, type Sample, size } from './api'
import { useLiveReadings } from './FleetMemory'
import { Legend, MemoryChart } from './MemoryChart'

type Metric = { key: 1 | 2 | 3 | 4; title: string; format: (value: number) => string }

const METRICS: Metric[] = [
  { key: 2, title: 'Memory', format: mem },
  { key: 1, title: 'Response time', format: (value) => `${Math.round(value)} ms` },
  { key: 3, title: 'CPU', format: (value) => `${value.toFixed(value < 10 ? 1 : 0)}% of a core` },
  { key: 4, title: 'Database size', format: size },
]

const when = (time: number, range: string) =>
  new Date(time).toLocaleString([], range === '7d' ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' })

// Rounds the top of the scale up to a clean number, so the one tick label reads well.
function niceMax(value: number) {
  if (value <= 0) return 1
  const step = 10 ** Math.floor(Math.log10(value))
  for (const factor of [1, 2, 2.5, 5, 10]) if (factor * step >= value) return factor * step
  return 10 * step
}

// Wider charts get more time labels; each needs about 90px.
const ticks = (width: number) => {
  const count = Math.max(2, Math.min(5, Math.floor(width / 90)))
  return Array.from({ length: count }, (_, index) => index / (count - 1))
}

// Docker counts memory limits in binary units, so "4G" reads as 4 GB here too.
const binary = (bytes: number) => (bytes >= 1024 ** 3 ? `${+(bytes / 1024 ** 3).toFixed(bytes % 1024 ** 3 ? 1 : 0)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`)

const HEIGHT = 96
const PAD = { top: 8, bottom: 4 }

function Chart({ metric, points, range, limit }: { metric: Metric; points: Sample[]; range: string; limit?: number }) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  const [active, setActive] = useState<number | null>(null)

  useEffect(() => {
    if (!box.current) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(120, entry.contentRect.width)))
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])

  const values = points.map((point) => point[metric.key])
  const real = values.filter((value): value is number => value != null)
  const latest = [...values].reverse().find((value) => value != null) ?? null
  const peak = Math.max(...real, 0)
  // With a limit the scale runs to it, so the line reads as a share of what the instance may use.
  const top = limit && limit >= peak ? limit : niceMax(peak * 1.1)
  const start = points[0]?.[0] ?? Date.now()
  const end = points.at(-1)?.[0] ?? Date.now()
  const x = (time: number) => (end === start ? width / 2 : ((time - start) / (end - start)) * width)
  const y = (value: number) => PAD.top + (1 - value / top) * (HEIGHT - PAD.top - PAD.bottom)

  // A missing sample breaks the line instead of drawing across the gap.
  const runs: [number, number][][] = []
  points.forEach((point, index) => {
    const value = values[index]
    if (value == null) return
    if (index === 0 || values[index - 1] == null) runs.push([])
    runs.at(-1)!.push([x(point[0]), y(value)])
  })
  const line = runs.map((run) => run.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('')).join('')
  const area = runs.map((run) => `M${run[0][0]},${y(0)}${run.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join('')}L${run.at(-1)![0]},${y(0)}Z`).join('')

  const nearest = (pointerX: number) => {
    let best: number | null = null
    points.forEach((point, index) => {
      if (values[index] == null) return
      if (best == null || Math.abs(x(point[0]) - pointerX) < Math.abs(x(points[best][0]) - pointerX)) best = index
    })
    return best
  }
  const onMove = (event: PointerEvent<HTMLDivElement>) => setActive(nearest(event.clientX - event.currentTarget.getBoundingClientRect().left))
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const step = event.key === 'ArrowLeft' ? -1 : 1
    let index = active ?? (step < 0 ? points.length : -1)
    do index += step
    while (index >= 0 && index < points.length && values[index] == null)
    if (index >= 0 && index < points.length) setActive(index)
  }
  const shown = active != null ? values[active] : null

  return (
    <figure className="min-w-0">
      <figcaption className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-kumo-subtle">{metric.title}</span>
        <span className="font-medium tabular-nums">{latest == null ? 'No data' : metric.format(latest)}</span>
      </figcaption>
      <div
        ref={box}
        tabIndex={real.length ? 0 : -1}
        role="img"
        aria-label={`${metric.title}${latest == null ? ': no data yet' : `, latest ${metric.format(latest)}`}. Use the arrow keys to read values.`}
        className="relative mt-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand"
        onPointerMove={onMove}
        onPointerLeave={() => setActive(null)}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <svg width={width} height={HEIGHT} className="block overflow-visible">
          <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-kumo-hairline" strokeWidth={1} />
          <line x1={0} x2={width} y1={y(top)} y2={y(top)} className="stroke-kumo-hairline" strokeWidth={1} />
          {limit != null && limit <= top && <line x1={0} x2={width} y1={y(limit)} y2={y(limit)} className="stroke-kumo-subtle" strokeWidth={1} strokeDasharray="4 4" />}
          <path d={area} className="fill-kumo-brand" fillOpacity={0.1} />
          <path d={line} fill="none" className="stroke-kumo-brand" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {active != null && shown != null && (
            <g>
              <line x1={x(points[active][0])} x2={x(points[active][0])} y1={0} y2={HEIGHT} className="stroke-kumo-line" strokeWidth={1} />
              <circle cx={x(points[active][0])} cy={y(shown)} r={4} className="fill-kumo-brand stroke-kumo-base" strokeWidth={2} />
            </g>
          )}
        </svg>
        <span className="pointer-events-none absolute left-0 top-0 -translate-y-1/2 text-[11px] text-kumo-subtle tabular-nums">
          {limit != null && limit === top ? `${binary(limit)} limit` : metric.format(top)}
        </span>
        {active != null && shown != null && (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-y-full whitespace-nowrap rounded-md border border-kumo-line bg-kumo-base px-2 py-1 text-xs shadow-sm"
            style={{ left: Math.min(Math.max(x(points[active][0]) - 60, 0), width - 120) }}
          >
            <span className="flex items-center gap-1.5 font-semibold tabular-nums">
              <span className="inline-block h-0.5 w-3 rounded bg-kumo-brand" />
              {metric.format(shown)}
            </span>
            <span className="block text-kumo-subtle">{when(points[active][0], range)}</span>
          </div>
        )}
      </div>
      <div className="relative mt-1 h-4 text-[11px] text-kumo-subtle tabular-nums" aria-hidden>
        {points.length > 0 &&
          ticks(width).map((fraction) => (
            <span key={fraction} className={cn('absolute top-0 whitespace-nowrap', fraction === 0 ? 'left-0' : fraction === 1 ? 'right-0' : '-translate-x-1/2')} style={fraction > 0 && fraction < 1 ? { left: fraction * width } : undefined}>
              {when(start + fraction * (end - start), range)}
            </span>
          ))}
      </div>
    </figure>
  )
}

const OLDER = 'Response time, CPU and database size are kept for 7 days. Memory peaks are kept for 90.'

export function Trends({ uuid, memoryLimit, instance }: { uuid: string; memoryLimit?: number; instance?: Instance }) {
  const [range, setRange] = useState<MemoryRange>('24h')
  const [points, setPoints] = useState<Sample[] | null>(() => recall<{ points: Sample[] }>(`/instances/${uuid}/metrics?range=24h`)?.points ?? null)
  const [history, setHistory] = useState<MemoryHistory | 'none' | null>(() => recall<MemoryHistory>(`/memory/history/24h/${uuid}`))
  const [table, setTable] = useState(false)
  const live = useLiveReadings(instance ? [instance] : [])
  const every = range === '1h' ? 60_000 : 300_000

  useEffect(() => {
    let active = true
    if (range === '30d') return
    // The metrics route serves 24 hours or 7 days; the last hour is cut from the 24.
    const load = () =>
      call<{ points: Sample[] }>('GET', `/instances/${uuid}/metrics?range=${range === '7d' ? '7d' : '24h'}`).then(
        (data) => active && setPoints(range === '1h' ? data.points.filter((point) => point[0] >= Date.now() - 3_600_000) : data.points),
        () => {},
      )
    load()
    const timer = setInterval(load, every)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [uuid, range, every])

  useEffect(() => {
    let active = true
    const load = () =>
      call<MemoryHistory>('GET', `/memory/history/${range}/${uuid}`).then(
        (data) => active && setHistory(data),
        () => active && setHistory((current) => (current && current !== 'none' ? current : 'none')),
      )
    load()
    const timer = setInterval(load, every)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [uuid, range, every])

  const now = Date.now()
  const own = history && history !== 'none' && history.range === range ? history.instances[0] : null
  const memoryPoints = own ? (range === '1h' ? withLive(own.points, live.get(uuid) ?? [], now - 3_600_000) : own.points) : []
  const latest = summarize(memoryPoints).latest
  const ceiling = memoryLimit ? { value: memoryLimit, label: `Limit ${binary(memoryLimit)}` } : null
  const others = METRICS.filter((metric) => metric.key !== 2 || history === 'none')

  return (
    <Hold id="trends" ready={(range === '30d' || points !== null) && history !== null} min={TRENDS_ROOM}>
    <section className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Text variant="secondary" size="sm">
          Trends
        </Text>
        <Tabs size="sm" variant="segmented" value={range} onValueChange={(value) => setRange(value as MemoryRange)} tabs={MEMORY_RANGES.map((value) => ({ value, label: value }))} />
        {range !== '30d' && (
          <Button size="sm" variant="ghost" className="ml-auto" icon={table ? <ChartLineIcon /> : <TableIcon />} onClick={() => setTable(!table)}>
            {table ? 'Charts' : 'Table'}
          </Button>
        )}
      </div>
      {!own && history !== 'none' && <PlotLoading className="h-[212px] sm:h-[188px]" />}
      {own && history && history !== 'none' && (
        <figure className="grid min-w-0 gap-2">
          <figcaption className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span className="text-kumo-subtle">Memory</span>
              <Legend />
            </span>
            <span className="font-medium tabular-nums">
              {latest ? `${mem((latest[1] ?? 0) + (latest[2] ?? 0))}` : 'No data'}
              {latest && (
                <span className="ml-2 text-xs font-normal text-kumo-subtle">
                  Convex {latest[1] == null ? 'none' : mem(latest[1])} · Postgres {latest[2] == null ? 'none' : mem(latest[2])}
                </span>
              )}
            </span>
          </figcaption>
          {memoryPoints.length ? (
            <MemoryChart key={range} points={memoryPoints} from={range === '1h' ? now - 3_600_000 : history.from} to={range === '1h' ? now : history.to} bucketMs={history.bucketMs} range={range} ceiling={ceiling} label={`Memory over ${RANGE_SPEC[range].label}`} height={140} />
          ) : (
            <Text variant="secondary" size="sm">
              {!own.measured ? 'Not measured: Camberdock reads memory through Docker on its own host only.' : range === '30d' ? 'Daily peaks start with the first full day of readings.' : 'Collecting. A reading is taken every few minutes.'}
            </Text>
          )}
        </figure>
      )}
      {range === '30d' ? (
        <Text variant="secondary" size="sm">
          {OLDER}
        </Text>
      ) : !points ? <PlotLoading count={3} className="h-[137px]" /> : points.length < 2 ? (
        <Text variant="secondary" size="sm">
          Collecting. A sample is taken every 5 minutes, so the first lines appear shortly.
        </Text>
      ) : table ? (
        <div className="max-h-64 overflow-auto rounded-lg border border-kumo-hairline">
          <table className="w-full text-left text-xs tabular-nums">
            <thead className="sticky top-0 bg-kumo-base text-kumo-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">Time</th>
                {METRICS.map((metric) => (
                  <th key={metric.key} className="px-3 py-2 text-right font-medium">
                    {metric.title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-kumo-hairline">
              {[...points].reverse().map((point) => (
                <tr key={point[0]}>
                  <td className="px-3 py-1.5">{when(point[0], range)}</td>
                  {METRICS.map((metric) => (
                    <td key={metric.key} className={cn('px-3 py-1.5 text-right', point[metric.key] == null && 'text-kumo-subtle')}>
                      {point[metric.key] == null ? 'none' : metric.format(point[metric.key]!)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={cn('grid gap-x-6 gap-y-5 [&>*]:min-w-0', others.length > 3 ? 'sm:grid-cols-2' : 'sm:grid-cols-2 lg:grid-cols-3')}>
          {others.map((metric) => (
            <Chart key={metric.key} metric={metric} points={points} range={range} limit={metric.key === 2 ? memoryLimit : undefined} />
          ))}
        </div>
      )}
    </section>
    </Hold>
  )
}
