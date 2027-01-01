import { Badge, Banner, Button, Checkbox, Input, Select, Switch, Text, cn } from '@cloudflare/kumo'
import { ArrowClockwiseIcon, ArrowCounterClockwiseIcon, BroomIcon, CalendarBlankIcon, MagnifyingGlassIcon, PauseIcon, PencilSimpleIcon, PlayIcon, PlusIcon, SkipForwardIcon, WarningCircleIcon, XIcon } from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { AutomationSettings, MaintenanceWindow, Occurrence, QueueAction, QueueItem, Rollout, TaskId } from '../../shared/automation'
import { CONVEX_CHANGELOG, type CleanupPlan, type CleanupResult, type Confidence, type ReleaseCategory, type ReleaseRisk, type ReleasesView, type WindowPick, type WindowsView } from '../../shared/upkeep'
import { checkConvex } from './checkConvex'
import { ago, call, recall, type Instance, type State } from './api'
import { Page, Panel, Reveal, Rows, Sections, toasts } from './components'
import { go } from './routes'

type WatchView = { uuid: string; name: string; since: number; until: number; samples: number; hasPrevious: boolean; verdict: 'ok' | 'breach' | 'wait'; reason: string; p95: number | null; baselineP95: number | null; errorRate: number }
type RolloutView = Omit<Rollout, 'watch' | 'rollback'> & { watch: WatchView[]; rollback: { whole: boolean; by: string | null; pending: number; done: number; failed: number } | null }
type ScheduleView = {
  now: number
  quietHour: number
  occurrences: Occurrence[]
  labels: Record<TaskId, string>
  windows: (MaintenanceWindow & { name: string; active: boolean })[]
  maintenance: string[]
  queue: QueueItem[]
  rollout: RolloutView | null
  settings: AutomationSettings
  autoUpgrade: boolean
  canary: string | null
  soakHours: number
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone
const when = (time: number) => new Date(time).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const utc = (time: number) => `${new Date(time).toISOString().slice(11, 16)} UTC`
const clock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const capital = (text: string) => `${text[0].toUpperCase()}${text.slice(1)}`
// datetime-local inputs speak the browser's local time without a zone.
const toLocalInput = (time: number) => {
  const date = new Date(time - new Date(time).getTimezoneOffset() * 60_000)
  return date.toISOString().slice(0, 16)
}
const fromLocalInput = (value: string) => new Date(value).getTime()

async function act(action: () => Promise<unknown>, success: string, after: () => void) {
  try {
    await action()
    toasts.add({ title: success, variant: 'success' })
    after()
  } catch (problem) {
    toasts.add({ title: (problem as Error).message, variant: 'error' })
  }
}

const list = 'divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline'
const row = 'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5'

const SECTIONS = [
  { value: 'week', label: 'This week' },
  { value: 'upgrades', label: 'Upgrades' },
  { value: 'maintenance', label: 'Maintenance' },
]

export default function Schedule({ state, section, loading }: { state: State; section?: string; loading: ReactNode }) {
  const [view, setView] = useState<ScheduleView | null>(() => recall<ScheduleView>('/schedule'))
  const [error, setError] = useState('')
  const lastLoad = useRef(0)
  const load = useCallback(async () => {
    lastLoad.current = Date.now()
    try {
      setView(await call<ScheduleView>('GET', '/schedule'))
      setError('')
    } catch (problem) {
      setError((problem as Error).message)
    }
  }, [])
  // Live updates arrive as a new state; the schedule follows them at most every two seconds.
  useEffect(() => {
    const wait = Math.max(0, 2000 - (Date.now() - lastLoad.current))
    const timer = setTimeout(load, wait)
    return () => clearTimeout(timer)
  }, [state, load])

  if (error && !view) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
  if (!view) return loading
  const current = SECTIONS.some((entry) => entry.value === section) ? section! : 'week'
  const next = view.occurrences.filter((entry) => !entry.skipped && entry.at > view.now).sort((a, b) => a.at - b.at)[0]
  return (
    <Page title="Schedule" description={next ? `Next: ${view.labels[next.task].toLowerCase()}, ${when(next.at)}.` : 'Nothing is scheduled.'}>
      <Sections label="Schedule" value={current} onChange={(value) => go(value === 'week' ? '/schedule' : `/schedule/${value}`)} tabs={SECTIONS} />
      {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      {current === 'week' && (
        <>
          <Upcoming view={view} onChanged={load} />
          <Queue view={view} instances={state.instances} onChanged={load} />
        </>
      )}
      {current === 'upgrades' && (
        <>
          <RolloutPanel view={view} instances={state.instances} onChanged={load} />
          <Upkeep state={state} />
        </>
      )}
      {current === 'maintenance' && (
        <>
          <Maintenance view={view} instances={state.instances} onChanged={load} />
          {state.role !== 'viewer' && <DockerCleanup />}
        </>
      )}
    </Page>
  )
}

const dayStart = (time: number) => new Date(time).setHours(0, 0, 0, 0)
const hourText = (time: number) => {
  const date = new Date(time)
  return date.toLocaleTimeString([], date.getMinutes() ? { hour: 'numeric', minute: '2-digit' } : { hour: 'numeric' })
}
const idOf = (entry: Occurrence) => `${entry.key}-${entry.moved}`

/** One row per task and one column per day: the same three tasks every night read as a pattern, not as a list. */
function Upcoming({ view, onChanged }: { view: ScheduleView; onChanged: () => void }) {
  const [picked, setPicked] = useState<string | null>(null)
  const tasks = [...new Set(view.occurrences.map((entry) => entry.task))]
  if (!tasks.length)
    return (
      <Panel title="Next 7 days">
        <Text variant="secondary">Nothing scheduled. Turn on tasks in Automation.</Text>
      </Panel>
    )

  const today = dayStart(view.now)
  const first = Math.min(...view.occurrences.map((entry) => dayStart(entry.at)))
  // Late in the day everything left is tomorrow's, so the week starts there and no column is empty.
  const start = new Date(first > today ? first : today)
  const days = Array.from({ length: 7 }, (_, offset) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset).getTime())
  return (
    <Panel title="Next 7 days" description={`Pick a run to skip or move it. Your local time; the quiet hour is ${clock(view.quietHour * 60)} UTC.`}>
      <div className="grid divide-y divide-kumo-hairline">
        {tasks.map((task, row) => {
          const runs = view.occurrences.filter((entry) => entry.task === task)
          const later = runs.filter((entry) => dayStart(entry.at) > days[6])
          const chosen = runs.find((entry) => idOf(entry) === picked)
          const cell = (entry: Occurrence, withDate: boolean) => {
            const on = idOf(entry) === picked
            const state = [entry.skipped && 'skipped', entry.moved && 'moved', entry.paused.length > 0 && 'paused'].filter(Boolean).join(', ')
            return (
              <button
                key={idOf(entry)}
                type="button"
                aria-pressed={on}
                aria-label={`${view.labels[task]}, ${when(entry.at)}${state ? `, ${state}` : ''}`}
                title={state ? capital(state) : undefined}
                onClick={() => setPicked(on ? null : idOf(entry))}
                className={cn(
                  'press relative min-h-10 w-full rounded-md px-0.5 text-xs tabular-nums outline-none ring-1 ring-inset focus-visible:ring-2 focus-visible:ring-kumo-brand',
                  on ? 'bg-kumo-brand text-white ring-kumo-brand' : entry.skipped ? 'text-kumo-subtle line-through ring-kumo-hairline hover:bg-kumo-tint' : 'bg-kumo-tint ring-kumo-hairline hover:bg-kumo-recessed',
                  withDate && 'w-auto px-3',
                )}
              >
                {withDate ? when(entry.at) : hourText(entry.at)}
                {(entry.moved || entry.paused.length > 0) && <span className={cn('absolute right-1 top-1 size-1.5 rounded-full', entry.paused.length ? 'bg-kumo-warning' : on ? 'bg-white' : 'bg-kumo-brand')} />}
              </button>
            )
          }
          return (
            <section key={task} className="grid gap-3 py-3 first:pt-0 last:pb-0 lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-x-6" aria-label={view.labels[task]}>
              <div className="flex items-center justify-between gap-2 lg:col-start-1 lg:h-10 lg:self-end">
                <h3 className="text-sm font-medium">{view.labels[task]}</h3>
                <Button size="sm" variant="ghost" icon={<PlayIcon />} aria-label={`Run ${view.labels[task].toLowerCase()} now`} onClick={() => act(() => call('POST', '/schedule/run', { task }), `${view.labels[task]} queued`, onChanged)}>
                  Run now
                </Button>
              </div>
              <div className="grid min-w-0 grid-cols-7 gap-1 sm:gap-1.5">
                {days.map((day) => (
                  <div key={day} className="grid min-w-0 content-start gap-1">
                    <span className={cn('truncate text-center text-[11px]', row > 0 && 'lg:sr-only', day === today ? 'font-medium text-kumo-default' : 'text-kumo-subtle')}>
                      {day === today ? 'Today' : new Date(day).toLocaleDateString([], { weekday: 'short' })}
                      <span className="hidden sm:inline"> {new Date(day).getDate()}</span>
                    </span>
                    {runs.some((entry) => dayStart(entry.at) === day) ? runs.filter((entry) => dayStart(entry.at) === day).map((entry) => cell(entry, false)) : <span className="min-h-10 rounded-md border border-dashed border-kumo-line" aria-hidden />}
                  </div>
                ))}
              </div>
              {later.some((entry) => entry.moved || entry.skipped) && <div className="flex flex-wrap gap-1.5 lg:col-start-2">{later.filter((entry) => entry.moved || entry.skipped).map((entry) => cell(entry, true))}</div>}
              {chosen && (
                <Reveal key={idOf(chosen)} className="lg:col-start-2">
                  <RunDetail entry={chosen} label={view.labels[task]} onClose={() => setPicked(null)} onChanged={onChanged} />
                </Reveal>
              )}
            </section>
          )
        })}
      </div>
    </Panel>
  )
}

function RunDetail({ entry, label, onClose, onChanged }: { entry: Occurrence; label: string; onClose: () => void; onChanged: () => void }) {
  const [moving, setMoving] = useState(false)
  const [moveTo, setMoveTo] = useState(() => toLocalInput(Math.max(entry.at, Date.now() + 3_600_000)))
  const submit = (event: FormEvent) => {
    event.preventDefault()
    void act(() => call('POST', '/schedule/reschedule', { key: entry.key, at: fromLocalInput(moveTo) }), `${label} moved to ${when(fromLocalInput(moveTo))}`, () => (onClose(), onChanged()))
  }
  return (
    <div className="grid gap-3 rounded-lg bg-kumo-recessed/60 p-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{when(entry.at)}</span>
            <span className="text-kumo-subtle">{utc(entry.at)}</span>
            {entry.skipped && <Badge variant="neutral">Skipped once</Badge>}
            {entry.moved && <Badge variant="info">Moved</Badge>}
            {entry.paused.length > 0 && <Badge variant="warning">Paused for {entry.paused.join(', ')}</Badge>}
          </div>
          {entry.note && <p className="mt-0.5 text-kumo-subtle">{entry.note}</p>}
        </div>
        <div className="flex flex-wrap gap-1">
          {entry.skipped ? (
            <Button size="sm" icon={<ArrowCounterClockwiseIcon />} onClick={() => act(() => call('POST', '/schedule/unskip', { key: entry.key }), 'Runs as planned again', onChanged)}>
              Undo skip
            </Button>
          ) : (
            <Button size="sm" icon={<SkipForwardIcon />} onClick={() => act(() => call('POST', '/schedule/skip', { key: entry.key }), `${label} skipped once`, onChanged)}>
              Skip once
            </Button>
          )}
          <Button size="sm" variant={moving ? 'ghost' : 'secondary'} icon={<CalendarBlankIcon />} aria-expanded={moving} onClick={() => setMoving(!moving)}>
            {moving ? 'Cancel move' : 'Move'}
          </Button>
        </div>
      </div>
      {moving && (
        <Reveal>
          <form className="flex flex-wrap items-end gap-2 p-0.5" onSubmit={submit}>
            <Input label="New time" type="datetime-local" value={moveTo} min={toLocalInput(Date.now())} onChange={(event) => setMoveTo(event.target.value)} />
            <Button type="submit" variant="primary" disabled={!moveTo}>
              Move this run
            </Button>
          </form>
        </Reveal>
      )}
    </div>
  )
}

const STATE_TEXT: Record<Rollout['state'], { label: string; variant: 'info' | 'success' | 'error' | 'warning' }> = {
  soaking: { label: 'Canary soaking', variant: 'info' },
  rolling: { label: 'Rolling out', variant: 'info' },
  done: { label: 'Done', variant: 'success' },
  failed: { label: 'Failed', variant: 'error' },
  halted: { label: 'Stopped', variant: 'error' },
}

function RolloutPanel({ view, instances, onChanged }: { view: ScheduleView; instances: Instance[]; onChanged: () => void }) {
  const { rollout } = view
  const [confirming, setConfirming] = useState(false)
  const canary = instances.find((instance) => instance.uuid === view.canary)?.name
  const live = rollout && (rollout.state === 'soaking' || rollout.state === 'rolling')
  const left = rollout ? instances.filter((instance) => !rollout.upgraded?.includes(instance.uuid) && !instance.stopped && !instance.held && instance.updateAvailable).length : 0
  return (
    <Panel
      title="Image rollout"
      description={!view.autoUpgrade ? 'Automatic upgrades are off. Turn them on in Automation.' : canary ? `${canary} goes first and is watched for ${plural(view.soakHours, 'hour')}.` : 'No canary. The first instance goes first.'}
      actions={rollout && <Badge variant={STATE_TEXT[rollout.state].variant}>{STATE_TEXT[rollout.state].label}</Badge>}
    >
      {rollout ? (
        <div className="grid gap-4">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm lg:grid-cols-4">
            <Fact label="Commit">{rollout.commit.slice(0, 10)}</Fact>
            <Fact label="Image" title={rollout.tested?.ref}>{rollout.tested ? `${rollout.tested.ref.split('/').pop()} (${rollout.tested.imageId.slice(7, 19)})` : 'Not chosen yet'}</Fact>
            <Fact label="Upgraded">{plural(rollout.upgraded?.length ?? 0, 'instance')}</Fact>
            <Fact label="Next batch">{rollout.state !== 'rolling' ? 'None' : !left ? 'Finishing' : rollout.nextBatchAt && rollout.nextBatchAt > Date.now() ? when(rollout.nextBatchAt) : 'After the last batch passes'}</Fact>
          </dl>
          {rollout.note && <Banner size="sm" variant={rollout.state === 'halted' || rollout.state === 'failed' ? 'error' : 'secondary'} title={rollout.note} />}
          {rollout.watch.length > 0 && (
            <ul className={list}>
              {rollout.watch.map((watch) => (
                <li key={watch.uuid} className="grid gap-1 px-3 py-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-x-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{watch.name}</span>
                      <Badge variant={watch.verdict === 'ok' ? 'success' : watch.verdict === 'breach' ? 'error' : 'neutral'}>{watch.verdict === 'ok' ? 'Within limits' : watch.verdict === 'breach' ? 'Over a limit' : 'Watching'}</Badge>
                    </div>
                    {watch.reason && (
                      <Text variant="secondary" size="sm">
                        {watch.reason}
                      </Text>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-x-4 text-sm tabular-nums text-kumo-subtle">
                    <span>{plural(watch.samples, 'check')}</span>
                    <span>
                      p95 <span className="text-kumo-default">{watch.p95 ?? '?'}</span> / {watch.baselineP95 ?? '?'} ms
                    </span>
                    <span>
                      <span className="text-kumo-default">{Math.round(watch.errorRate * 100)}%</span> failed
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
            {live && (
              <Button variant="secondary" icon={<PauseIcon />} onClick={() => act(() => call('POST', '/rollout/halt'), 'Rollout stopped', onChanged)}>
                Stop rollout
              </Button>
            )}
            {rollout.state === 'rolling' && (
              <Button variant="secondary" icon={<SkipForwardIcon />} onClick={() => act(() => call('POST', '/rollout/next'), 'Next batch queued', onChanged)}>
                Next batch now
              </Button>
            )}
            {rollout.state === 'halted' && rollout.tested && !rollout.rollback?.pending && !rollout.rollback?.whole && (
              <Button variant="secondary" icon={<PlayIcon />} onClick={() => act(() => call('POST', '/rollout/resume'), 'Rollout resumed', onChanged)}>
                Resume
              </Button>
            )}
            {(rollout.upgraded?.length ?? 0) > 0 &&
              !rollout.rollback?.pending &&
              (confirming ? (
                <span className="flex flex-wrap items-center gap-2">
                  <Text size="sm">Put {plural(rollout.upgraded!.length, 'instance')} back on the previous image? Each is backed up first.</Text>
                  <Button variant="destructive" onClick={() => act(() => call('POST', '/rollout/rollback'), 'Rollback queued', () => (setConfirming(false), onChanged()))}>
                    Roll back
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)}>
                    Keep
                  </Button>
                </span>
              ) : (
                <Button variant="ghost" icon={<ArrowCounterClockwiseIcon />} onClick={() => setConfirming(true)}>
                  Roll back this rollout
                </Button>
              ))}
          </div>
        </div>
      ) : (
        <Text variant="secondary">No rollout yet. One starts in the quiet hour ({clock(view.quietHour * 60)} UTC) when a new image is out.</Text>
      )}
      <Pacing settings={view.settings} onChanged={onChanged} />
    </Panel>
  )
}

function Fact({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-kumo-subtle">{label}</dt>
      <dd className="truncate font-medium" title={title}>
        {children}
      </dd>
    </div>
  )
}

function pacingSummary({ pacing, guard }: AutomationSettings) {
  const latency = guard.maxLatencyMs === null ? `${guard.maxLatencyFactor}x latency` : `${guard.maxLatencyFactor}x or ${guard.maxLatencyMs} ms latency`
  return [
    `${pacing.batchSize} per batch, ${pacing.batchPauseMinutes} min apart${pacing.quietOnly ? ', quiet hour only' : ''}.`,
    `Watch ${guard.watchMinutes} min. Stop at ${latency} or ${Math.round(guard.maxErrorRate * 100)}% failed checks${guard.autoRollback ? ', then roll back' : ''}.`,
  ]
}

function Pacing({ settings, onChanged }: { settings: AutomationSettings; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [edited, setEdited] = useState<AutomationSettings | null>(null)
  const [pending, setPending] = useState(false)
  const value = edited ?? settings
  const pacing = (change: Partial<AutomationSettings['pacing']>) => setEdited({ ...value, pacing: { ...value.pacing, ...change } })
  const guard = (change: Partial<AutomationSettings['guard']>) => setEdited({ ...value, guard: { ...value.guard, ...change } })
  const close = () => {
    setEdited(null)
    setOpen(false)
  }
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!edited) return close()
    setPending(true)
    await act(() => call('POST', '/automation/settings', value), 'Pacing and limits saved', () => (close(), onChanged()))
    setPending(false)
  }

  if (!open)
    return (
      <div className="grid gap-1 border-t border-kumo-hairline pt-3">
        <div className="flex items-center justify-between gap-3">
          <div className="text-sm font-medium">Pacing and limits</div>
          <Button variant="ghost" icon={<PencilSimpleIcon />} onClick={() => setOpen(true)}>
            Edit
          </Button>
        </div>
        {pacingSummary(settings).map((line) => (
          <Text key={line} variant="secondary" size="sm">
            {line}
          </Text>
        ))}
      </div>
    )
  return (
    <form className="grid gap-5 border-t border-kumo-hairline pt-4" onSubmit={save}>
      <div className="text-sm font-medium">Pacing and limits</div>
      <div className="grid gap-5 lg:grid-cols-2 lg:gap-8">
        <fieldset className="grid content-start gap-3">
          <legend className="mb-3 text-sm text-kumo-subtle">Pacing</legend>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Per batch" type="number" min={1} max={50} value={String(value.pacing.batchSize)} onChange={(event) => pacing({ batchSize: Number(event.target.value) })} />
            <Input label="Minutes apart" type="number" min={0} max={1440} value={String(value.pacing.batchPauseMinutes)} onChange={(event) => pacing({ batchPauseMinutes: Number(event.target.value) })} />
          </div>
          <Switch label="Only in the quiet hour" checked={value.pacing.quietOnly} onCheckedChange={(checked) => pacing({ quietOnly: checked })} />
        </fieldset>
        <fieldset className="grid content-start gap-3">
          <legend className="mb-3 text-sm text-kumo-subtle">Limits: going over one stops the rollout</legend>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Watch (min)" type="number" min={5} max={1440} value={String(value.guard.watchMinutes)} onChange={(event) => guard({ watchMinutes: Number(event.target.value) })} />
            <Input label="Checks first" type="number" min={3} max={1000} value={String(value.guard.minSamples)} onChange={(event) => guard({ minSamples: Number(event.target.value) })} />
            <Input label="p95 growth (x)" type="number" min={1} max={20} step={0.1} value={String(value.guard.maxLatencyFactor)} onChange={(event) => guard({ maxLatencyFactor: Number(event.target.value) })} />
            <Input label="Or p95 over (ms)" placeholder="Off" type="number" min={10} max={60000} value={value.guard.maxLatencyMs === null ? '' : String(value.guard.maxLatencyMs)} onChange={(event) => guard({ maxLatencyMs: event.target.value === '' ? null : Number(event.target.value) })} />
            <Input label="Failed checks (%)" type="number" min={0} max={50} value={String(Math.round(value.guard.maxErrorRate * 100))} onChange={(event) => guard({ maxErrorRate: Number(event.target.value) / 100 })} />
          </div>
          <Switch label="Roll back an instance that goes over" checked={value.guard.autoRollback} onCheckedChange={(checked) => guard({ autoRollback: checked })} />
        </fieldset>
      </div>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={pending}>
          Save
        </Button>
        <Button type="button" variant="ghost" onClick={close}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

function describeWindow(window: MaintenanceWindow) {
  if (window.kind === 'once') return `${when(window.start)} to ${when(window.end)}`
  const days = window.days.map((day) => DAYS[day]).join(', ')
  const hours = window.durationMinutes % 60 === 0 ? plural(window.durationMinutes / 60, 'hour') : plural(window.durationMinutes, 'minute')
  return `Every ${days} at ${clock(window.startMinute)} for ${hours} (${window.timeZone})`
}

function Maintenance({ view, instances, onChanged }: { view: ScheduleView; instances: Instance[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [uuid, setUuid] = useState(instances[0]?.uuid ?? '')
  const [kind, setKind] = useState<'now' | 'once' | 'weekly'>('now')
  const [label, setLabel] = useState('')
  const [hours, setHours] = useState('2')
  const [start, setStart] = useState(() => toLocalInput(Date.now() + 3_600_000))
  const [days, setDays] = useState<number[]>([0])
  const [time, setTime] = useState('02:00')
  const [duration, setDuration] = useState('120')
  const [pending, setPending] = useState(false)

  const add = async (event: FormEvent) => {
    event.preventDefault()
    const [h, m] = time.split(':').map(Number)
    const body =
      kind === 'weekly'
        ? { uuid, label, kind: 'weekly', days, startMinute: h * 60 + m, durationMinutes: Number(duration), timeZone: localZone }
        : { uuid, label, kind: 'once', start: kind === 'now' ? 'now' : fromLocalInput(start), hours: Number(hours) }
    setPending(true)
    await act(() => call('POST', '/maintenance', body), 'Maintenance window added', () => (setLabel(''), setOpen(false), onChanged()))
    setPending(false)
  }

  return (
    <Panel
      title="Maintenance windows"
      description="Pauses alerts and automation."
      actions={
        !open && (
          <Button variant="secondary" icon={<PlusIcon />} onClick={() => setOpen(true)}>
            Add window
          </Button>
        )
      }
    >
      {view.windows.length > 0 ? (
        <ul className={list}>
          {view.windows.map((window) => (
            <li key={window.id} className={row}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{window.name}</span>
                  {window.label && <span className="text-kumo-subtle">{window.label}</span>}
                  {window.active && <Badge variant="warning">Active now</Badge>}
                </div>
                <Text variant="secondary" size="sm">
                  {describeWindow(window)}
                </Text>
              </div>
              <Button variant="ghost" icon={<XIcon />} onClick={() => act(() => call('DELETE', `/maintenance/${window.id}`), window.active ? 'Window ended. Automation resumes now.' : 'Window removed', onChanged)}>
                {window.active ? 'End now' : 'Remove'}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        !open && <Text variant="secondary">No windows.</Text>
      )}
      {open && (
        <form className="grid max-w-2xl gap-4 rounded-lg border border-kumo-hairline p-4" onSubmit={add}>
          <div className="grid grid-cols-2 gap-3">
            <Select className="w-full" label="Instance" hideLabel={false} value={uuid} onValueChange={(value) => setUuid(String(value))} items={Object.fromEntries(instances.map((instance) => [instance.uuid, instance.name]))} />
            <Select className="w-full" label="When" hideLabel={false} value={kind} onValueChange={(value) => setKind(value as typeof kind)} items={{ now: 'Now', once: 'Later, once', weekly: 'Every week' }} />
            {kind === 'once' && (
              <div className="col-span-2">
                <Input label="Starts" type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} />
              </div>
            )}
            {kind === 'weekly' && (
              <fieldset className="col-span-2">
                <legend className="mb-2 text-sm font-medium">Days</legend>
                <div className="grid grid-cols-4 gap-x-3 sm:grid-cols-7">
                  {DAYS.map((name, day) => (
                    <div key={name} className="flex min-h-10 items-center">
                      <Checkbox label={name} checked={days.includes(day)} onCheckedChange={(checked) => setDays(checked ? [...days, day] : days.filter((entry) => entry !== day))} />
                    </div>
                  ))}
                </div>
              </fieldset>
            )}
            {kind === 'weekly' ? (
              <>
                <Input label="Starts at" type="time" value={time} onChange={(event) => setTime(event.target.value)} />
                <Input label="Minutes" type="number" min={5} max={1440} value={duration} onChange={(event) => setDuration(event.target.value)} />
              </>
            ) : (
              <Input label="Hours" type="number" min={0.25} max={720} step={0.25} value={hours} onChange={(event) => setHours(event.target.value)} />
            )}
            <div className={kind === 'weekly' ? 'col-span-2' : ''}>
              <Input label="Reason (optional)" placeholder="Migration" value={label} maxLength={80} onChange={(event) => setLabel(event.target.value)} />
            </div>
          </div>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" loading={pending} disabled={!uuid || (kind === 'weekly' && !days.length)}>
              Add window
            </Button>
            <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

const STATUS: Record<QueueItem['status'], 'info' | 'success' | 'error' | 'neutral' | 'warning'> = { queued: 'neutral', running: 'info', done: 'success', failed: 'error', skipped: 'warning', cancelled: 'neutral' }
const BULK: Record<Exclude<QueueAction, 'rollback' | 'task'>, string> = { restart: 'Restart', backup: 'Back up', upgrade: 'Upgrade', resize: 'Apply suggested size' }

function Queue({ view, instances, onChanged }: { view: ScheduleView; instances: Instance[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [action, setAction] = useState<keyof typeof BULK>('restart')
  const [picked, setPicked] = useState<string[]>([])
  const [tag, setTag] = useState('latest')
  const [pending, setPending] = useState(false)
  const eligible = instances.filter((instance) => !instance.stopped)
  const waiting = view.queue.filter((item) => item.status === 'queued')
  const batches = [...new Set(waiting.flatMap((item) => (item.batch ? [item.batch] : [])))]
  const close = () => {
    setPicked([])
    setOpen(false)
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setPending(true)
    await act(() => call('POST', '/queue', { action, uuids: picked, tag }), `${BULK[action]} queued for ${plural(picked.length, 'instance')}`, () => (close(), onChanged()))
    setPending(false)
  }

  return (
    <Panel
      title="Job queue"
      description="Runs one instance at a time."
      actions={
        <div className="flex flex-wrap gap-2">
          {batches.map((batch) => (
            <Button key={batch} variant="ghost" icon={<XIcon />} onClick={() => act(() => call('POST', `/queue/batch/${batch}`), 'Waiting jobs cancelled', onChanged)}>
              Cancel batch {batch}
            </Button>
          ))}
          {!open && (
            <Button variant="secondary" icon={<PlusIcon />} onClick={() => setOpen(true)}>
              Queue jobs
            </Button>
          )}
        </div>
      }
    >
      {view.queue.length === 0 ? (
        !open && <Text variant="secondary">Nothing queued.</Text>
      ) : (
        <ul className={list}>
          {view.queue.map((item) => (
            <li key={item.id} className={row}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{item.action === 'task' ? item.target : `${capital(item.action)} ${item.target}`}</span>
                  <Badge variant={STATUS[item.status]}>{capital(item.status)}</Badge>
                  {item.maxAttempts > 1 && item.attempts > 0 && (
                    <Text variant="secondary" size="sm">
                      Try {item.attempts} of {item.maxAttempts}
                    </Text>
                  )}
                </div>
                <Text variant="secondary" size="sm">
                  {item.status === 'queued' && item.notBefore > Date.now() ? `Next try ${when(item.notBefore)}. ` : ''}
                  {item.note ?? `Queued ${ago(item.enqueuedAt)}${item.by ? ` by ${item.by}` : ''}.`}
                </Text>
              </div>
              {item.status === 'queued' && (
                <Button variant="ghost" onClick={() => act(() => call('POST', `/queue/${item.id}/cancel`), 'Cancelled', onChanged)}>
                  Cancel
                </Button>
              )}
              {(item.status === 'failed' || item.status === 'skipped' || item.status === 'cancelled') && (
                <Button variant="ghost" icon={<ArrowCounterClockwiseIcon />} onClick={() => act(() => call('POST', `/queue/${item.id}/retry`), 'Queued again', onChanged)}>
                  Retry
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <form className="grid gap-4 rounded-lg border border-kumo-hairline p-4" onSubmit={submit}>
          <div className="grid max-w-2xl grid-cols-2 gap-3">
            <Select className="w-full" label="Action" hideLabel={false} value={action} onValueChange={(value) => setAction(value as keyof typeof BULK)} items={BULK} />
            {action === 'upgrade' && <Input label="Image tag" value={tag} onChange={(event) => setTag(event.target.value)} />}
          </div>
          <fieldset className="grid gap-1" aria-label="Instances">
            <div className="flex min-h-10 items-center justify-between gap-3">
              <span className="text-sm font-medium">Instances</span>
              <Checkbox label="All" checked={picked.length === eligible.length && eligible.length > 0} onCheckedChange={(checked) => setPicked(checked ? eligible.map((instance) => instance.uuid) : [])} />
            </div>
            <div className={cn(list, 'grid sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-3')}>
              {eligible.map((instance) => (
                <div key={instance.uuid} className="flex min-h-11 items-center px-3">
                  <Checkbox label={view.maintenance.includes(instance.uuid) ? `${instance.name} (maintenance)` : instance.name} checked={picked.includes(instance.uuid)} onCheckedChange={(checked) => setPicked(checked ? [...picked, instance.uuid] : picked.filter((uuid) => uuid !== instance.uuid))} />
                </div>
              ))}
            </div>
          </fieldset>
          <div className="flex gap-2">
            <Button type="submit" variant="primary" loading={pending} disabled={!picked.length}>
              Queue {picked.length ? plural(picked.length, 'job') : 'jobs'}
            </Button>
            <Button type="button" variant="ghost" onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      )}
    </Panel>
  )
}

// ---- Upkeep: Convex releases, upgrade windows from proxy load signals, and Docker cleanup.

type UpkeepView = { releases: ReleasesView; windows: WindowsView }
const RISK: Record<ReleaseRisk, { label: string; variant: 'error' | 'warning' | 'success' }> = { high: { label: 'High risk', variant: 'error' }, medium: { label: 'Check first', variant: 'warning' }, low: { label: 'Low risk', variant: 'success' } }
const CATEGORY: Record<ReleaseCategory, string> = { breaking: 'Breaking', migration: 'Migration', security: 'Security', storage: 'Storage', reliability: 'Fix', performance: 'Performance', feature: 'Feature', dashboard: 'Dashboard', other: 'Other' }
const CONFIDENCE: Record<Confidence, { label: string; variant: 'success' | 'info' | 'warning' | 'neutral' }> = { high: { label: 'High confidence', variant: 'success' }, medium: { label: 'Medium confidence', variant: 'info' }, low: { label: 'Low confidence', variant: 'warning' }, none: { label: 'No data yet', variant: 'neutral' } }
const size = (bytes: number | null) => (bytes == null ? '' : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`)
const percent = (value: number | null) => (value == null ? '?' : `${Math.round(value * 100)}%`)

// The next time the given hour of the week (UTC, 0 = Sunday 00:00) comes round.
function nextAt(hourOfWeek: number, now = Date.now()) {
  const date = new Date(now)
  const weekStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - date.getUTCDay())
  const at = weekStart + hourOfWeek * 3_600_000
  return at > now ? at : at + 7 * 86_400_000
}
const pickText = (pick: WindowPick) => {
  const start = nextAt(pick.startHour)
  return `${DAYS[Math.floor(pick.startHour / 24)]} ${clock((pick.startHour % 24) * 60)} to ${clock(((pick.startHour + pick.hours) % 24) * 60)} UTC, next ${when(start)}`
}

function Upkeep({ state }: { state: State }) {
  const [view, setView] = useState<UpkeepView | null>(() => recall<UpkeepView>('/upkeep?hours=2'))
  const [error, setError] = useState('')
  const [hours, setHours] = useState('2')
  const lastLoad = useRef(0)
  const load = useCallback(async () => {
    lastLoad.current = Date.now()
    try {
      setView(await call<UpkeepView>('GET', `/upkeep?hours=${hours}`))
      setError('')
    } catch (problem) {
      setError((problem as Error).message)
    }
  }, [hours])
  useEffect(() => {
    void load()
  }, [load])
  // Releases and load history change slowly: follow live updates at most once a minute.
  useEffect(() => {
    if (Date.now() - lastLoad.current < 60_000) return
    void load()
  }, [state, load])

  if (error && !view) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={`Releases and upgrade windows: ${error}`} />
  if (!view) return <Rows count={3} />
  return (
    <>
      <Releases view={view.releases} canCheck={state.role !== 'viewer'} onChanged={load} />
      <UpgradeWindows view={view.windows} hours={hours} onHours={setHours} />
    </>
  )
}

export function Releases({ view, canCheck, onChanged }: { view: ReleasesView; canCheck: boolean; onChanged: () => void }) {
  const [checking, setChecking] = useState(false)
  const check = async () => {
    setChecking(true)
    await checkConvex()
    onChanged()
    setChecking(false)
  }
  const [newest, ...older] = view.releases
  return (
    <Panel
      title="Convex releases"
      description={view.latest ? `Latest image: commit ${view.latest.commit.slice(0, 10)}, built ${view.latest.built.slice(0, 10)}. Checked ${ago(view.latest.checkedAt)}.` : 'Not checked yet. The panel checks the registry every few hours.'}
      actions={
        canCheck && (
          <Button variant="secondary" icon={<ArrowClockwiseIcon />} loading={checking} onClick={check}>
            Check now
          </Button>
        )
      }
    >
      {view.checkError && <Banner size="sm" variant="error" title={`Last check failed: ${view.checkError}`} />}
      {view.latest && (
        <Text variant="secondary" size="sm">
          {view.behind.length ? `${plural(view.behind.length, 'instance')} ${view.behind.length === 1 ? 'runs' : 'run'} an older commit: ${view.behind.map((inst) => inst.name).join(', ')}.` : view.unknown.length ? '' : 'Every instance runs the latest commit.'}
          {view.unknown.length ? ` The panel does not know which commit these run: ${view.unknown.join(', ')}.` : ''}
        </Text>
      )}
      {newest ? (
        <div className="grid gap-3">
          <ReleaseEntry release={newest} />
          {older.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer select-none text-kumo-subtle">Earlier releases ({older.length})</summary>
              <div className="mt-3 grid gap-3">
                {older.map((release) => (
                  <ReleaseEntry key={release.commit} release={release} />
                ))}
              </div>
            </details>
          )}
          <Text variant="secondary" size="sm">
            Summaries come from commit titles. Read the full comparison before a high-risk upgrade. Convex's own{' '}
            <a className="text-kumo-link underline" href={CONVEX_CHANGELOG} target="_blank" rel="noreferrer">
              self-hosted changelog
            </a>{' '}
            is rarely updated since September 2025.
          </Text>
        </div>
      ) : (
        <Text variant="secondary">No release detected yet.</Text>
      )}
    </Panel>
  )
}

function ReleaseEntry({ release }: { release: ReleasesView['releases'][number] }) {
  const { summary } = release
  return (
    <section className="grid gap-2 rounded-lg border border-kumo-hairline p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium tabular-nums">{release.commit.slice(0, 10)}</span>
        {summary && <Badge variant={RISK[summary.risk].variant}>{RISK[summary.risk].label}</Badge>}
        <Text variant="secondary" size="sm">
          Built {release.built.slice(0, 10)}, seen {ago(release.detectedAt)}
        </Text>
      </div>
      {summary ? (
        <>
          <Text size="sm">
            {summary.headline}
            {summary.read < summary.total ? ` Only the first ${summary.read} commits were read.` : ''}
          </Text>
          {summary.highlights.length > 0 && (
            <ul className="grid gap-1 text-sm">
              {summary.highlights.map((item) => (
                <li key={item.sha} className="flex min-w-0 items-baseline gap-2">
                  <Badge variant={item.category === 'breaking' || item.category === 'migration' ? 'error' : item.category === 'security' || item.category === 'storage' ? 'warning' : 'neutral'}>{CATEGORY[item.category]}</Badge>
                  <span className="min-w-0 truncate" title={item.title}>
                    {item.title}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {summary.url && (
            <a className="text-sm text-kumo-link underline" href={summary.url} target="_blank" rel="noreferrer">
              Full comparison from {summary.from.slice(0, 10)}
            </a>
          )}
        </>
      ) : (
        <Text variant="secondary" size="sm">
          No summary yet{release.summaryError ? `: ${release.summaryError}` : ''}.
        </Text>
      )}
    </section>
  )
}

export function UpgradeWindows({ view, hours, onHours }: { view: WindowsView; hours: string; onHours: (value: string) => void }) {
  const top = Math.max(0.01, ...view.hourOfDay.map((value) => value ?? 0))
  const best = view.picks[0]
  // The quiet hour repeats daily, so it is compared with hours of the day, not with the weekly windows.
  const quietest = view.hourOfDay.map((load, hour) => ({ load, hour })).filter((entry) => entry.load != null).sort((a, b) => a.load! - b.load!)[0]
  return (
    <Panel
      title="Recommended upgrade windows"
      description={view.proxyNote}
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="warning">Proxy estimate</Badge>
          <Badge variant={CONFIDENCE[view.confidence].variant}>{CONFIDENCE[view.confidence].label}</Badge>
        </div>
      }
    >
      <div className="flex flex-wrap items-end gap-3">
        <Select label="Window length" hideLabel={false} value={hours} onValueChange={(value) => onHours(String(value))} items={{ '1': '1 hour', '2': '2 hours', '3': '3 hours', '4': '4 hours' }} />
        <Text variant="secondary" size="sm">
          From {plural(view.days, 'day')} of readings.
        </Text>
      </div>
      {view.picks.length ? (
        <ol className={list}>
          {view.picks.map((pick, index) => (
            <li key={pick.startHour} className={row}>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{pickText(pick)}</span>
                  {index === 0 && <Badge variant="success">Quietest</Badge>}
                </div>
                <Text variant="secondary" size="sm">
                  Estimated load {percent(pick.load)} of peak. Readings for {percent(pick.coverage)} of its hours.
                </Text>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <Text variant="secondary">Not enough readings yet. Windows appear after a day of samples.</Text>
      )}
      {view.hourOfDay.some((value) => value != null) && (
        <figure className="grid gap-2">
          <div className="flex h-16 items-end gap-px" role="img" aria-label="Estimated load for each hour of the day, UTC">
            {view.hourOfDay.map((value, hour) => (
              <div
                key={hour}
                title={`${clock(hour * 60)} UTC: ${percent(value)}${hour === view.quietHour.hour ? ' (quiet hour)' : ''}`}
                className={cn('flex-1 rounded-t-sm', value == null ? 'bg-kumo-fill' : hour === view.quietHour.hour ? 'bg-kumo-brand' : 'bg-kumo-brand/40')}
                style={{ height: `${value == null ? 4 : Math.max(4, (value / top) * 100)}%` }}
              />
            ))}
          </div>
          <figcaption className="flex justify-between text-xs tabular-nums text-kumo-subtle">
            <span>00:00 UTC</span>
            <span>12:00</span>
            <span>23:00</span>
          </figcaption>
        </figure>
      )}
      {view.quietHour.rank != null && (
        <Text variant="secondary" size="sm">
          The quiet hour ({clock(view.quietHour.hour * 60)} UTC) ranks {view.quietHour.rank} of 24 by estimated load ({percent(view.quietHour.load)}).
          {best && view.quietHour.rank > 3 && quietest.load! < view.quietHour.load! ? ` Consider moving it to ${clock(quietest.hour * 60)} UTC in Automation.` : ''}
        </Text>
      )}
      <details className="text-sm">
        <summary className="cursor-pointer select-none text-kumo-subtle">Signals and per-instance windows</summary>
        <div className="mt-3 grid gap-3">
          <ul className="grid gap-1">
            {view.signals.map((signal) => (
              <li key={signal.id} className="flex flex-wrap gap-x-3">
                <span className="font-medium">{signal.label}</span>
                <span className="text-kumo-subtle">
                  weight {Math.round(signal.weight * 100)}%, {plural(signal.samples, 'reading')}
                </span>
              </li>
            ))}
          </ul>
          {view.instances.length > 0 && (
            <ul className={list}>
              {view.instances.map((inst) => (
                <li key={inst.uuid} className={row}>
                  <span className="font-medium">{inst.name}</span>
                  <span className="flex flex-wrap items-center gap-2 text-kumo-subtle">
                    {inst.pick ? pickText(inst.pick).split(',')[0] : 'Not enough readings'}
                    <Badge variant={CONFIDENCE[inst.confidence].variant}>{CONFIDENCE[inst.confidence].label}</Badge>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </details>
    </Panel>
  )
}

export function DockerCleanup() {
  const [plan, setPlan] = useState<CleanupPlan | null>(null)
  const [picked, setPicked] = useState<string[]>([])
  const [confirm, setConfirm] = useState('')
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState<CleanupResult | null>(null)
  const preview = async () => {
    setPending(true)
    setResult(null)
    try {
      const next = await call<CleanupPlan>('GET', '/upkeep/cleanup')
      setPlan(next)
      setPicked([])
      setConfirm('')
    } catch (problem) {
      toasts.add({ title: (problem as Error).message, variant: 'error' })
    }
    setPending(false)
  }
  const phrase = `remove ${picked.length}`
  const remove = async (event: FormEvent) => {
    event.preventDefault()
    if (!plan) return
    setPending(true)
    try {
      const done = await call<CleanupResult>('POST', '/upkeep/cleanup', { planId: plan.planId, ids: picked, confirm })
      setResult(done)
      setPlan(null)
      toasts.add({ title: `Removed ${done.removed.length}, kept ${done.skipped.length}`, variant: 'success' })
    } catch (problem) {
      toasts.add({ title: (problem as Error).message, variant: 'error' })
    }
    setPending(false)
  }
  const expired = plan ? plan.expiresAt <= Date.now() : false
  return (
    <Panel
      title="Docker cleanup"
      description="Only Convex backend images and stopped backend containers of services Coolify no longer has are considered. Images an instance runs or can roll back to, and anything part of a move, rebuild, rollout, recovery or backup, are kept."
      actions={
        <Button variant="secondary" icon={<MagnifyingGlassIcon />} loading={pending && !plan} onClick={preview}>
          {plan ? 'Preview again' : 'Preview'}
        </Button>
      }
    >
      {result && (
        <Banner
          size="sm"
          variant={result.skipped.length ? 'alert' : 'default'}
          title={`Removed ${plural(result.removed.length, 'item')}.${result.skipped.length ? ` Kept ${result.skipped.length} that changed since the preview: ${result.skipped.map((item) => `${item.ref} (${item.reason})`).join('; ')}.` : ''}`}
        />
      )}
      {!plan ? (
        !result && <Text variant="secondary">Nothing is removed by a preview.</Text>
      ) : (
        <div className="grid gap-4">
          {!plan.executeEnabled && <Banner size="sm" variant="secondary" title="Preview only. Removal is off until UPKEEP_CLEANUP=execute is set on the panel." />}
          {plan.blocked && <Banner size="sm" variant="alert" title={plan.blocked} />}
          {plan.candidates.length ? (
            <fieldset className="grid gap-1" aria-label="Unused items">
              <div className="flex min-h-10 items-center justify-between gap-3">
                <span className="text-sm font-medium">
                  {plural(plan.candidates.length, 'unused item')}, {size(plan.candidates.some((item) => item.bytes != null) ? plan.candidates.reduce((sum, item) => sum + (item.bytes ?? 0), 0) : null) || 'size unknown'}
                </span>
                {plan.executeEnabled && <Checkbox label="All" checked={picked.length === plan.candidates.length} onCheckedChange={(checked) => setPicked(checked ? plan.candidates.map((item) => item.id) : [])} />}
              </div>
              <ul className={list}>
                {plan.candidates.map((item) => (
                  <li key={item.id} className={row}>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        {plan.executeEnabled ? (
                          <Checkbox label={item.ref} checked={picked.includes(item.id)} onCheckedChange={(checked) => setPicked(checked ? [...picked, item.id] : picked.filter((id) => id !== item.id))} />
                        ) : (
                          <span className="font-medium">{item.ref}</span>
                        )}
                        <Badge variant="neutral">{item.kind === 'image' ? 'Image' : 'Container'}</Badge>
                      </div>
                      <Text variant="secondary" size="sm">
                        {item.reason}
                        {item.created ? `. Created ${ago(item.created)}` : ''}
                        {item.bytes ? `. ${size(item.bytes)}` : ''}.
                      </Text>
                    </div>
                  </li>
                ))}
              </ul>
            </fieldset>
          ) : (
            <Text variant="secondary">Nothing unused older than {plural(plan.minAgeDays, 'day')}.</Text>
          )}
          {plan.kept.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer select-none text-kumo-subtle">Kept {plan.kept.length} and why</summary>
              <ul className={cn(list, 'mt-3')}>
                {plan.kept.map((item) => (
                  <li key={item.id} className={row}>
                    <span className="min-w-0 truncate font-medium" title={item.ref}>
                      {item.ref}
                    </span>
                    <span className="text-kumo-subtle">{item.protectedBy}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {plan.executeEnabled && picked.length > 0 && !plan.blocked && (
            <form className="flex flex-wrap items-end gap-2 rounded-lg border border-kumo-hairline p-3" onSubmit={remove}>
              <Input label={`Type "${phrase}" to confirm`} value={confirm} autoComplete="off" onChange={(event) => setConfirm(event.target.value)} />
              <Button type="submit" variant="destructive" icon={<BroomIcon />} loading={pending} disabled={confirm !== phrase || expired}>
                Remove {plural(picked.length, 'item')}
              </Button>
              <Text variant="secondary" size="sm">
                {expired ? 'This preview is too old. Preview again.' : `Everything is checked again before removal. Preview valid until ${new Date(plan.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`}
              </Text>
            </form>
          )}
        </div>
      )}
    </Panel>
  )
}
