import { cn } from '@cloudflare/kumo'
import { type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { goingWord, isDown, isGoing } from '../../shared/power'
import { comingUp, workOf } from '../../shared/work'
import { type Instance, type Job, mem } from './api'
import { ARCH, block } from './block'


/** The deep green of setup and sign-in. What sits on it uses the dark colours, in either mode. */
// The attributes make Kumo and the panel work out their colours again from here down.
export const DEEP = { 'data-mode': 'dark', 'data-theme': 'kumo' } as const
export function Deep({ children, className }: { children: ReactNode; className?: string }) {
  return <section {...DEEP} className={cn('relative isolate overflow-clip rounded-2xl bg-[var(--deep)] text-white', className)}>{children}</section>
}

const BONE = ['#f2faf7', '#c5d8d2', '#a9c1ba']
const TEAL = ['#31caa7', '#23a88a', '#1a8f76']
const MINT = ['#8ef5cb', '#62dbb1', '#47c49b']
const CORAL = ['#ff9d8f', '#e07b6d', '#c4665a']
const GAP = 5
const CAP = 5

function Plate({ layer, y, height, faces, arch, ghost, className, style }: { layer: number; y: number; height: number; faces: string[]; arch?: number; ghost?: string; className?: string; style?: CSSProperties }) {
  const paint = (at: number, dim: string) => (ghost ? { fill: dim, stroke: ghost } : { fill: faces[at] })
  const shape = block(46, height, arch)
  return (
    <g className="berth-layer" style={{ translate: `0 ${y}px`, ...style }}>
      <g className="berth-plate" style={{ '--layer': layer } as CSSProperties}>
      <g className={className} strokeWidth="1" strokeLinejoin="round">
        <path d={shape.left} {...paint(1, 'var(--ghost-left)')} />
        <path d={shape.right} {...paint(2, 'var(--ghost-right)')} />
        <path d={shape.top} {...paint(0, 'var(--ghost-top)')} />
      </g>
      </g>
    </g>
  )
}

/**
 * An instance as the logo's stack. Bone is Postgres and teal is Convex, each as high as the memory it uses. The mint
 * cap is on while it answers, and floats when a newer image could go on. `scale` is pixels of height per byte.
 */
export function InstanceStack({ instance, scale, working, className }: { instance: Instance; scale: number; working?: boolean; className?: string }) {
  const { parts } = instance
  const down = isDown(instance)
  // Under way: its cap is off and hovers as an outline, in mint and not in the coral of an outage.
  const going = isGoing(instance)
  const stopped = instance.stopped && !going
  const wasDown = useRef(down)
  const [back, setBack] = useState(0)
  useEffect(() => {
    if (wasDown.current && instance.health.ok) setBack((count) => count + 1)
    if (down || instance.health.ok || stopped) wasDown.current = down
  }, [down, stopped, instance.health.ok])
  const tall = (bytes: number | undefined) => (stopped ? 9 : bytes == null ? 9 : Math.min(48, Math.max(5, bytes * scale)))
  const postgres = tall(parts.postgres?.memory)
  const convex = tall(parts.backend?.memory)
  const base = 118
  const first = base - postgres
  const second = first - GAP - convex
  const third = second - GAP - CAP
  const ghost = stopped ? 'rgb(255 255 255 / .24)' : undefined
  const floats = instance.updateAvailable && !stopped && !down && !going
  return (
    <svg viewBox="-62 12 124 138" className={className} aria-hidden="true">
      <path d="M0 89 58 118 0 147-58 118Z" fill="#fff" fillOpacity=".025" stroke="#fff" strokeOpacity=".08" />
      <path d="M-10 94 0 89 10 94M48 113 58 118 48 123M10 142 0 147-10 142M-48 123-58 118-48 113" fill="none" stroke={down ? '#ff9d8f' : '#8ef5cb'} strokeOpacity={stopped ? 0.3 : 0.7} strokeLinecap="round" strokeLinejoin="round" />
      {(working || going) && <path d="M0 89 58 118 0 147-58 118Z" pathLength="100" className="berth-light" fill="none" stroke="#8ef5cb" strokeWidth="1.75" strokeLinecap="round" />}
      {back > 0 && <path key={back} d="M0 89 58 118 0 147-58 118Z" className="berth-back" fill="none" stroke="#8ef5cb" strokeWidth="2" />}
      <Plate layer={0} y={first} height={postgres} faces={BONE} ghost={ghost} />
      <Plate layer={1} y={second} height={convex} faces={down ? CORAL : TEAL} ghost={ghost} />
      {!stopped && <Plate layer={2} y={third - (down || going ? 16 : floats ? 12 : 0)} height={CAP} faces={MINT} arch={ARCH} ghost={down ? 'rgb(255 157 143 / .8)' : going ? 'rgb(142 245 203 / .85)' : undefined} className={down || going || floats ? 'berth-hover' : undefined} />}
    </svg>
  )
}

const MOST = 12
const used = ({ stopped, parts }: Instance) => (stopped ? 0 : (parts.backend?.memory ?? 0) + (parts.postgres?.memory ?? 0))
/** So the tallest of these fills its berth, with room for a floating cap. */
export const scaleOf = (instances: Instance[]) => 48 / Math.max(1, ...instances.map(used))

/** Berths with nothing in them yet. */
export function EmptyBerths() {
  return (
    <div className="mt-8 flex justify-center gap-4 sm:justify-start sm:gap-10" aria-hidden="true">
      {[1, 0.6, 0.35].map((opacity) => (
        <svg key={opacity} viewBox="-62 84 124 66" className="w-24 sm:w-36" style={{ opacity }}>
          <path d="M0 89 58 118 0 147-58 118Z" fill="#fff" fillOpacity=".03" stroke="#fff" strokeOpacity=".12" />
          <path d="M-10 94 0 89 10 94M48 113 58 118 48 123M10 142 0 147-10 142M-48 123-58 118-48 113" fill="none" stroke="#8ef5cb" strokeOpacity=".8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ))}
    </div>
  )
}

/** The berth of an instance that is being made, before Coolify knows it. */
function ComingUp({ job }: { job: Job }) {
  return (
    <li className="min-w-0">
      <a href={`#/jobs/${job.id}`} className="grid min-w-0 justify-items-center rounded-xl px-1 pt-1 pb-3 text-center outline-none transition-colors hover:bg-white/[.04] focus-visible:ring-2 focus-visible:ring-[#8ef5cb]">
        <svg viewBox="-62 12 124 138" className="w-full max-w-32" aria-hidden="true">
          <path d="M0 89 58 118 0 147-58 118Z" fill="#fff" fillOpacity=".025" stroke="#fff" strokeOpacity=".08" />
          <path d="M0 89 58 118 0 147-58 118Z" pathLength="100" className="berth-light" fill="none" stroke="#8ef5cb" strokeWidth="1.75" strokeLinecap="round" />
          {[109, 91, 73].map((y, layer) => <Plate key={y} layer={layer} y={y} height={7} faces={BONE} arch={layer === 2 ? ARCH : 0} ghost="rgb(142 245 203 / .5)" className="berth-hover" style={{ '--layer': layer } as CSSProperties} />)}
        </svg>
        <span className="mt-1 max-w-full truncate text-sm font-medium">{job.makes}</span>
        <span className="text-xs text-[#8ef5cb]">Creating</span>
      </a>
    </li>
  )
}

// Outlives the page, because deleting an instance leads to it from another one.
let before: { at: number; list: Instance[] } | null = null
const SINK_MS = 700

/** The ones that were just deleted, for as long as they take to sink, and those that were not here a moment ago. */
function useComings(instances: Instance[]) {
  const [leaving, setLeaving] = useState<{ instance: Instance; index: number }[]>([])
  const [fresh, setFresh] = useState<Set<string>>(new Set())
  useLayoutEffect(() => {
    const last = before && Date.now() - before.at < 60_000 ? before.list : null
    before = { at: Date.now(), list: instances }
    // More than one at a time is another list, not a deletion.
    const gone = last?.map((instance, index) => ({ instance, index })).filter(({ instance }) => !instances.some((one) => one.uuid === instance.uuid)) ?? []
    const added = last ? instances.filter((instance) => !last.some((one) => one.uuid === instance.uuid)).map((instance) => instance.uuid) : []
    if (gone.length === 1) setLeaving(gone)
    if (added.length) setFresh((known) => new Set([...known, ...added]))
  }, [instances])
  useEffect(() => {
    if (!leaving.length) return
    const timer = setTimeout(() => setLeaving([]), SINK_MS)
    return () => clearTimeout(timer)
  }, [leaving])
  return { leaving, fresh }
}

/** The fleet at a glance, on one scale so the stacks can be compared. */
export function Harbour({ instances, jobs }: { instances: Instance[]; jobs: Job[] }) {
  const { leaving, fresh } = useComings(instances)
  const shown = instances.slice(0, MOST)
  for (const { instance, index } of leaving) if (index <= shown.length && !shown.includes(instance)) shown.splice(index, 0, instance)
  const sinking = new Set(leaving.map(({ instance }) => instance.uuid))
  const scale = scaleOf(shown)
  return (
    <>
    <ul className="-mx-2 grid grid-cols-3 gap-y-2 sm:grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))]">
      {shown.map((instance) => {
        const down = isDown(instance)
        const work = workOf(instance, jobs)
        const note = isGoing(instance) ? goingWord(instance.power!) : work && !down ? work.word : instance.stopped ? 'Stopped' : down ? 'No answer' : instance.usage ? mem(instance.usage.memory) : `${instance.health.latencyMs ?? 0} ms`
        return (
          <li key={instance.uuid} className={cn('min-w-0', sinking.has(instance.uuid) ? 'sinking' : fresh.has(instance.uuid) && 'docking')} aria-hidden={sinking.has(instance.uuid) || undefined}>
            <a href={`#/i/${instance.uuid}`} className="group grid min-w-0 justify-items-center rounded-xl px-1 pt-1 pb-3 text-center outline-none transition-colors hover:bg-white/[.04] focus-visible:ring-2 focus-visible:ring-[#8ef5cb]">
              <InstanceStack instance={instance} scale={scale} working={Boolean(work)} className="w-full max-w-32 transition-transform duration-300 ease-[var(--ease-snap)] group-hover:-translate-y-1 motion-reduce:transform-none" />
              <span className={cn('mt-1 max-w-full truncate text-sm font-medium', instance.stopped && 'text-white/60')}>{instance.name}</span>
              <span className={cn('text-xs tabular-nums', down ? 'text-[#ffb3a8]' : isGoing(instance) || work ? 'text-[#8ef5cb]' : 'text-white/60')}>{note}</span>
              {instance.updateAvailable && !instance.stopped && !down && <span className="sr-only">An update is available</span>}
            </a>
          </li>
        )
      })}
      {comingUp(jobs, instances).map((job) => <ComingUp key={job.id} job={job as Job} />)}
    </ul>
    {instances.length > MOST && <p className="mt-1 text-sm text-white/60">And {instances.length - MOST} more in the list below.</p>}
    </>
  )
}
