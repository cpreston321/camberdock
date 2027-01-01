import { cn } from '@cloudflare/kumo'
import { type KeyboardEvent, type PointerEvent, useEffect, useRef, useState } from 'react'
import { type MemoryPoint, type MemoryRange, pointTotal } from '../../shared/memory-history'
import { mem } from './api'

export const CONVEX = { label: 'Convex', fill: 'fill-convex', stroke: 'stroke-convex', swatch: 'bg-convex' }
export const POSTGRES = { label: 'Postgres', fill: 'fill-postgres', stroke: 'stroke-postgres', swatch: 'bg-postgres' }

export const when = (time: number, range: MemoryRange) =>
  new Date(time).toLocaleString(
    [],
    range === '30d' ? { day: 'numeric', month: 'short' } : range === '7d' ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' },
  )

function niceMax(value: number) {
  if (value <= 0) return 2 ** 30
  const step = 2 ** Math.floor(Math.log2(value))
  for (const factor of [1, 1.25, 1.5, 2]) if (factor * step >= value) return factor * step
  return 2 * step
}

const HEIGHT = 168
const PAD = { top: 10, bottom: 2 }

type Props = {
  points: MemoryPoint[]
  from: number
  to: number
  bucketMs: number
  range: MemoryRange
  // A dashed line the stack is read against: the servers' memory, or the instance's limits.
  ceiling?: { value: number; label: string } | null
  label: string
  height?: number
}

/** Convex and Postgres memory stacked, so the top edge is the total. Gaps in readings break the area. */
export function MemoryChart({ points, from, to, bucketMs, range, ceiling, label, height = HEIGHT }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  const [active, setActive] = useState<number | null>(null)

  useEffect(() => {
    if (!box.current) return
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(160, entry.contentRect.width)))
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [])

  const real = points.filter((point) => pointTotal(point) != null)
  const peak = Math.max(0, ...real.map((point) => pointTotal(point)!))
  // The scale reaches the ceiling only when the stack comes within reach of it; otherwise the line would flatten.
  const top = ceiling && ceiling.value <= peak * 2.5 ? Math.max(ceiling.value, niceMax(peak * 1.1)) : niceMax(peak * 1.1)
  const x = (time: number) => (to === from ? width / 2 : ((time - from) / (to - from)) * width)
  const y = (value: number) => PAD.top + (1 - Math.min(value, top) / top) * (height - PAD.top - PAD.bottom)

  const runs: MemoryPoint[][] = []
  for (const point of real) {
    const last = runs.at(-1)?.at(-1)
    if (!last || point[0] - last[0] > bucketMs * 2.5) runs.push([])
    runs.at(-1)!.push(point)
  }
  const band = (run: MemoryPoint[], lower: (point: MemoryPoint) => number, upper: (point: MemoryPoint) => number) => {
    if (run.length === 1) {
      const [point] = run
      const half = Math.max(2, (bucketMs / (to - from || 1)) * width * 0.4)
      return `M${x(point[0]) - half},${y(lower(point))}L${x(point[0]) - half},${y(upper(point))}L${x(point[0]) + half},${y(upper(point))}L${x(point[0]) + half},${y(lower(point))}Z`
    }
    const forward = run.map((point, index) => `${index ? 'L' : 'M'}${x(point[0]).toFixed(1)},${y(upper(point)).toFixed(1)}`).join('')
    const back = [...run].reverse().map((point) => `L${x(point[0]).toFixed(1)},${y(lower(point)).toFixed(1)}`).join('')
    return `${forward}${back}Z`
  }
  const line = (run: MemoryPoint[], value: (point: MemoryPoint) => number) => run.map((point, index) => `${index ? 'L' : 'M'}${x(point[0]).toFixed(1)},${y(value(point)).toFixed(1)}`).join('')
  const convex = (point: MemoryPoint) => point[1] ?? 0
  const total = (point: MemoryPoint) => pointTotal(point) ?? 0

  const nearest = (pointerX: number) => {
    let best: number | null = null
    real.forEach((point, index) => {
      if (best == null || Math.abs(x(point[0]) - pointerX) < Math.abs(x(real[best][0]) - pointerX)) best = index
    })
    return best
  }
  const onMove = (event: PointerEvent<HTMLDivElement>) => setActive(nearest(event.clientX - event.currentTarget.getBoundingClientRect().left))
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const step = event.key === 'ArrowLeft' ? -1 : 1
    const next = (active ?? (step < 0 ? real.length : -1)) + step
    if (next >= 0 && next < real.length) setActive(next)
  }
  const shown = active != null ? real[active] : null
  const tickCount = Math.max(2, Math.min(5, Math.floor(width / 96)))
  const ticks = Array.from({ length: tickCount }, (_, index) => index / (tickCount - 1))

  return (
    <div className="min-w-0">
      <div
        ref={box}
        tabIndex={real.length ? 0 : -1}
        role="img"
        aria-label={`${label}. Use the arrow keys to read values.`}
        className="relative touch-pan-y rounded outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand"
        onPointerMove={onMove}
        onPointerDown={onMove}
        onPointerLeave={(event) => event.pointerType === 'mouse' && setActive(null)}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
      >
        <svg width={width} height={height} className="block overflow-visible">
          <line x1={0} x2={width} y1={y(0)} y2={y(0)} className="stroke-kumo-hairline" strokeWidth={1} />
          <line x1={0} x2={width} y1={y(top)} y2={y(top)} className="stroke-kumo-hairline" strokeWidth={1} />
          <line x1={0} x2={width} y1={y(top / 2)} y2={y(top / 2)} className="stroke-kumo-hairline" strokeWidth={1} strokeDasharray="2 4" />
          {runs.map((run) => (
            <g key={run[0][0]}>
              <path d={band(run, () => 0, convex)} className={CONVEX.fill} fillOpacity={0.55} />
              <path d={band(run, convex, total)} className={POSTGRES.fill} fillOpacity={0.55} />
              {run.length > 1 && <path d={line(run, total)} fill="none" className="stroke-kumo-contrast" strokeOpacity={0.55} strokeWidth={1.25} strokeLinejoin="round" />}
            </g>
          ))}
          {ceiling && ceiling.value <= top && <line x1={0} x2={width} y1={y(ceiling.value)} y2={y(ceiling.value)} className="stroke-kumo-danger" strokeWidth={1.25} strokeDasharray="5 4" />}
          {shown && (
            <g>
              <line x1={x(shown[0])} x2={x(shown[0])} y1={0} y2={height} className="stroke-kumo-line" strokeWidth={1} />
              <circle cx={x(shown[0])} cy={y(total(shown))} r={4} className="fill-kumo-base stroke-kumo-contrast" strokeWidth={2} />
            </g>
          )}
        </svg>
        {!(ceiling && ceiling.value === top) && <span className="pointer-events-none absolute left-1 top-0 text-[11px] text-kumo-subtle tabular-nums">{mem(top)}</span>}
        {ceiling && ceiling.value <= top && (
          <span className="pointer-events-none absolute right-1 -translate-y-full text-[11px] font-medium text-kumo-danger tabular-nums" style={{ top: y(ceiling.value) }}>
            {ceiling.label}
          </span>
        )}
        {shown && (
          <div
            className="pointer-events-none absolute top-0 z-10 -translate-y-[calc(100%+4px)] whitespace-nowrap rounded-md border border-kumo-line bg-kumo-base px-2.5 py-1.5 text-xs shadow-sm"
            style={{ left: Math.min(Math.max(x(shown[0]) - 80, 0), Math.max(0, width - 160)) }}
          >
            <span className="block font-semibold tabular-nums">{mem(total(shown))}</span>
            <span className="flex items-center gap-1.5 tabular-nums">
              <span className={cn('size-2 rounded-[1px]', CONVEX.swatch)} /> Convex {shown[1] == null ? 'none' : mem(shown[1])}
            </span>
            <span className="flex items-center gap-1.5 tabular-nums">
              <span className={cn('size-2 rounded-[1px]', POSTGRES.swatch)} /> Postgres {shown[2] == null ? 'none' : mem(shown[2])}
            </span>
            <span className="block text-kumo-subtle">{when(shown[0], range)}</span>
          </div>
        )}
      </div>
      <div className="relative mt-1 h-4 text-[11px] text-kumo-subtle tabular-nums" aria-hidden>
        {ticks.map((fraction) => (
          <span key={fraction} className={cn('absolute top-0 whitespace-nowrap', fraction === 0 ? 'left-0' : fraction === 1 ? 'right-0' : '-translate-x-1/2')} style={fraction > 0 && fraction < 1 ? { left: fraction * width } : undefined}>
            {fraction === 1 && range !== '30d' ? 'now' : when(from + fraction * (to - from), range)}
          </span>
        ))}
      </div>
    </div>
  )
}

/** A small stacked bar per bucket, for a row in the per-instance list. */
export function Spark({ points, from, to, className }: { points: MemoryPoint[]; from: number; to: number; className?: string }) {
  const slots = 24
  const span = (to - from) / slots
  const peaks = Array.from({ length: slots }, (_, index) => {
    const inSlot = points.filter((point) => point[0] >= from + index * span && point[0] < from + (index + 1) * span + (index === slots - 1 ? 1 : 0))
    let best: MemoryPoint | null = null
    for (const point of inSlot) if (pointTotal(point) != null && (best == null || pointTotal(point)! > pointTotal(best)!)) best = point
    return best
  })
  const top = Math.max(1, ...peaks.map((point) => (point ? pointTotal(point)! : 0)))
  return (
    <span className={cn('flex items-end gap-px', className)} aria-hidden>
      {peaks.map((point, index) =>
        point ? (
          <span key={index} className="flex min-w-0 flex-1 flex-col justify-end" style={{ height: `${Math.max(8, (pointTotal(point)! / top) * 100)}%` }}>
            <span className={POSTGRES.swatch} style={{ flexGrow: point[2] ?? 0, minHeight: point[2] ? 1 : 0 }} />
            <span className={CONVEX.swatch} style={{ flexGrow: point[1] ?? 0, minHeight: point[1] ? 1 : 0 }} />
          </span>
        ) : (
          <span key={index} className="h-[2px] min-w-0 flex-1 self-end bg-kumo-recessed" />
        ),
      )}
    </span>
  )
}

export function Legend({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-3 text-xs text-kumo-subtle', className)}>
      {[CONVEX, POSTGRES].map((part) => (
        <span key={part.label} className="flex items-center gap-1.5">
          <span className={cn('size-2.5 rounded-[1px]', part.swatch)} />
          {part.label}
        </span>
      ))}
    </span>
  )
}
