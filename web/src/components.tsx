import { Button, LayerCard, Tabs, cn, createKumoToastManager } from '@cloudflare/kumo'
import { CheckIcon, CopyIcon } from '@phosphor-icons/react'
import { type ComponentProps, type CSSProperties, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { downloadText, timeText, type WorkJob } from '../../shared/work'
import type { Language } from './highlight'

export const toasts = createKumoToastManager()
export function Rows({ count = 3 }: { count?: number }) {
  return (
    <Bones className="grid gap-3 py-1">
      {Array.from({ length: count }, (_, index) => (
        <Bone key={index} at={index} className="h-3.5" style={{ width: `${[72, 58, 84, 46, 66][index % 5]}%` }} />
      ))}
    </Bones>
  )
}

const Bones = ({ children, className }: { children: ReactNode; className?: string }) => (
  <div className={cn('bones', className)} aria-label="Loading" role="status">
    {children}
  </div>
)
const Bone = ({ at = 0, className, style }: { at?: number; className?: string; style?: CSSProperties }) => <span className={cn('bone block', className)} style={{ '--at': at, ...style } as CSSProperties} />

/** A list whose rows are still coming. `at` continues the wave of what stands above it. */
function ListBones({ rows, at = 0 }: { rows: number; at?: number }) {
  return (
    <LayerCard className="divide-y divide-kumo-hairline overflow-hidden p-0">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="flex h-14 items-center gap-3 px-4">
          <Bone at={at + index} className="size-2.5 rounded-full" />
          <Bone at={at + index} className="h-3.5" style={{ width: `${[16, 22, 14, 19][index % 4]}%` }} />
          <Bone at={at + index} className="ml-auto h-3 w-24" />
        </div>
      ))}
    </LayerCard>
  )
}

function CardBones({ at = 0, className }: { at?: number; className?: string }) {
  return (
    <LayerCard className={cn('grid content-start gap-4 p-5 sm:p-6', className)}>
      <Bone at={at} className="h-4 w-32" />
      <Bone at={at + 1} className="h-3 w-3/5" />
      <Bone at={at + 2} className="mt-2 h-2 w-full" />
      <Bone at={at + 3} className="h-3 w-2/5" />
    </LayerCard>
  )
}

export const ListLoading = ({ rows }: { rows: number }) => (
  <Bones>
    <ListBones rows={rows} />
  </Bones>
)

export const CardLoading = ({ className }: { className?: string }) => (
  <Bones>
    <CardBones className={className} />
  </Bones>
)

/** Charts without a card, side by side, at the height they will have. */
export function PlotLoading({ count = 1, className }: { count?: number; className: string }) {
  return (
    <Bones className={count > 1 ? 'grid gap-x-6 gap-y-5 sm:grid-cols-2 lg:grid-cols-3' : undefined}>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className={cn('flex flex-col gap-3', className)}>
          <Bone at={index} className="h-3 w-24" />
          <Bone at={index + 1} className="min-h-0 w-full flex-1 opacity-50" />
        </div>
      ))}
    </Bones>
  )
}

/** A card with a chart in it, at the height it will have. */
export function ChartLoading({ className }: { className?: string }) {
  return (
    <Bones>
      <LayerCard className={cn('flex flex-col gap-4 p-5', className)}>
        <Bone className="h-4 w-32" />
        <Bone at={1} className="h-7 w-24" />
        <Bone at={2} className="min-h-0 w-full flex-1 opacity-50" />
      </LayerCard>
    </Bones>
  )
}

const LOADING = {
  applications: { title: 'Applications', tabs: 0, body: 'cards' },
  servers: { title: 'Servers', tabs: 4, body: 'card' },
  functions: { title: 'Functions', tabs: 0, body: 'list' },
  monitoring: { title: 'Monitoring', tabs: 4, body: 'list' },
  protection: { title: 'Protection', tabs: 0, body: 'list' },
  schedule: { title: 'Schedule', tabs: 3, body: 'card' },
} as const

/** The page someone asked for, before its data: the real title at once, and the rest in the shape it will have. */
export function PageLoading({ page, rows = 5 }: { page: keyof typeof LOADING; rows?: number }) {
  const { title, tabs, body } = LOADING[page]
  return (
    <Page title={title} description={<Bones className="flex h-[1lh] items-center"><Bone className="h-3 w-44" /></Bones>}>
      {tabs > 0 && (
        <Bones className="flex h-9 items-center gap-7 border-b border-kumo-hairline px-2">
          {Array.from({ length: tabs }, (_, index) => (
            <Bone key={index} at={1} className="h-3 w-14" />
          ))}
        </Bones>
      )}
      <Bones className={body === 'cards' ? 'grid gap-4 lg:grid-cols-2' : 'grid'}>
        {body === 'list' ? <ListBones rows={Math.max(1, rows)} at={2} /> : <CardBones at={2} className="min-h-52" />}
        {body === 'cards' && <CardBones at={3} className="min-h-52" />}
      </Bones>
    </Page>
  )
}

/** Copies, and says so where the finger is: its icon turns into a tick. `copy` gives false when it has told of a failure itself. */
export function CopyButton({ copy, icon, children, ...rest }: { copy: () => Promise<unknown> } & Omit<ComponentProps<typeof Button>, 'onClick'>) {
  const [copied, setCopied] = useState(0)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(0), 1800)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <Button
      {...(rest as ComponentProps<typeof Button>)}
      icon={copied ? <CheckIcon key="tick" weight="bold" className="swap text-kumo-success" /> : (icon ?? <CopyIcon key="copy" />)}
      onClick={() =>
        copy().then(
          (done) => done !== false && setCopied(Date.now()),
          (error: Error) => toasts.add({ title: 'Could not copy', description: error.message, variant: 'error' }),
        )
      }
    >
      {children}
      {copied > 0 && <span className="sr-only" role="status">Copied</span>}
    </Button>
  )
}

/** Code to copy. It stands there plain at once and takes its colors when Shiki has loaded. */
export function CopyBlock({ text, lang = 'shellscript' }: { text: string; lang?: Language }) {
  const [colored, setColored] = useState<{ text: string; lines: { content: string; color?: string }[][] } | null>(null)
  useEffect(() => {
    let live = true
    import('./highlight').then(({ highlight }) => live && setColored({ text, lines: highlight(text, lang) }), () => {})
    return () => void (live = false)
  }, [text, lang])
  return (
    <div className="grid gap-3">
      <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-kumo-recessed p-4 font-mono text-[13px] leading-relaxed">
        {colored?.text === text ? colored.lines.map((line, row) => [row > 0 && '\n', ...line.map(({ content, color }, at) => <span key={`${row}:${at}`} style={{ color }}>{content}</span>)]) : text}
      </pre>
      <div className="flex justify-end">
        <CopyButton copy={() => navigator.clipboard.writeText(text)}>Copy</CopyButton>
      </div>
    </div>
  )
}

/** What a job is downloading, how long it has run and usually takes, counting while it runs. */
export function JobTime({ job, download: showDownload = true }: { job: WorkJob; download?: boolean }) {
  const [, tick] = useState(0)
  useEffect(() => {
    if (job.status !== 'running') return
    const timer = setInterval(() => tick((count) => count + 1), 1000)
    return () => clearInterval(timer)
  }, [job.status])
  const download = showDownload && downloadText(job)
  return <span className="tabular-nums">{download && `${download} · `}{timeText(job)}</span>
}

/** An empty berth, for a page with nothing on it yet. */
export const EmptyBerth = () => (
  <svg viewBox="-62 84 124 66" className="w-28 text-kumo-brand" aria-hidden="true">
    <path d="M0 89 58 118 0 147-58 118Z" fill="currentColor" fillOpacity=".06" stroke="currentColor" strokeOpacity=".22" />
    <path d="M-10 94 0 89 10 94M48 113 58 118 48 123M10 142 0 147-10 142M-48 123-58 118-48 113" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
)

/** The last health checks as a row of bars. */
export function History({ samples, checkedAt, slots = 60, className, idle }: { samples: number[]; checkedAt: number; slots?: number; className?: string; idle?: boolean }) {
  // Only a check that arrives while this is on screen rises into place, not the ones already there.
  const first = useRef(checkedAt)
  const recent = samples.slice(-slots)
  const bars = [...Array(slots - recent.length).fill(null), ...recent] as (number | null)[]
  const up = recent.filter((sample) => sample >= 0).length
  return (
    <div className={cn('flex items-stretch gap-px', className)} role="img" aria-label={recent.length ? `${up} of the last ${recent.length} checks answered` : 'No checks yet'}>
      {bars.map((sample, index) => (
        <span
          key={index === slots - 1 ? `check-${checkedAt}` : index}
          title={sample == null ? undefined : sample < 0 ? (idle ? 'Stopped' : 'No answer') : `${sample} ms`}
          className={cn('min-w-0 flex-1 rounded-[2px] transition-colors', index === slots - 1 && checkedAt !== first.current && 'check-in', sample == null || (idle && sample < 0) ? 'bg-kumo-recessed' : sample < 0 ? 'bg-kumo-danger' : 'bg-kumo-success/80 hover:bg-kumo-success')}
        />
      ))}
    </div>
  )
}

export const TRENDS_ROOM: [number, number] = [715, 375]

const HEIGHTS = 'camberdock-heights'
const sizeClass = () => (innerWidth < 640 ? 's' : innerWidth < 1024 ? 'm' : 'l')
const heights = (): Record<string, number> => {
  try {
    return JSON.parse(localStorage.getItem(HEIGHTS) ?? '{}')
  } catch {
    return {}
  }
}
/** `min` is what it measures on a phone and on a wide screen, for a browser that has not seen it yet. */
export const heldHeight = (id: string, [phone, wide]: [number, number]) => heights()[`${id}@${sizeClass()}`] ?? (sizeClass() === 's' ? phone : wide)

/** Keeps the room its content will take while that loads, so nothing below it moves when it arrives. */
export function Hold({ id, ready, min, children, className }: { id: string; ready: boolean; min: [number, number]; children: ReactNode; className?: string }) {
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!ready || !box.current) return
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.round(entry.contentRect.height)
      try {
        if (height) localStorage.setItem(HEIGHTS, JSON.stringify({ ...heights(), [`${id}@${sizeClass()}`]: height }))
      } catch {}
    })
    observer.observe(box.current)
    return () => observer.disconnect()
  }, [id, ready])
  return (
    <div ref={box} className={className} style={ready ? undefined : { minHeight: heldHeight(id, min) }}>
      {children}
    </div>
  )
}

export function Panel({ title, description, actions, tone, large, children }: { title: string; description?: string; actions?: ReactNode; tone?: 'danger'; large?: boolean; children: ReactNode }) {
  return (
    <LayerCard className={cn('grid gap-4 p-5 sm:p-6', tone === 'danger' && 'ring-1 ring-kumo-danger/30')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-40">
          <h2 className={cn(large ? 'text-lg leading-6' : 'text-base', 'font-semibold', tone === 'danger' && 'text-kumo-danger')}>{title}</h2>
          {description && <p className="mt-1 max-w-prose text-sm text-kumo-subtle">{description}</p>}
        </div>
        {actions}
      </div>
      {children}
    </LayerCard>
  )
}

export function Page({ title, description, actions, children }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <div className="page grid min-w-0 gap-6 [&>*]:min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-[1.75rem] leading-tight font-semibold tracking-[-0.022em]">{title}</h1>
          {description && <div className="mt-1 text-sm text-kumo-subtle">{description}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  )
}

/** Sections of one page. Each has its own address, so a link or a reload lands on the same one. */
export function Sections({ label, value, onChange, tabs }: { label: string; value: string; onChange: (value: string) => void; tabs: { value: string; label: ReactNode }[] }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0">
      <Tabs variant="underline" aria-label={label} value={value} onValueChange={onChange} tabs={tabs} />
    </div>
  )
}

export type Fact = { label: string; value: ReactNode; title?: string }
export function Facts({ items }: { items: Fact[] }) {
  return (
    <dl className="flex flex-wrap gap-x-8 gap-y-3 text-sm">
      {items.map(({ label, value, title }) => (
        <div key={label} className="min-w-0" title={title}>
          <dt className="text-xs text-kumo-subtle">{label}</dt>
          <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Opens in place. Give it no padding or margin of its own: those would jump while the height moves. */
export const Reveal = ({ children, className }: { children: ReactNode; className?: string }) => <div className={cn('reveal', className)}>{children}</div>
