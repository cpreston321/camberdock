import { Badge, Banner, Button, Checkbox, Dialog, Empty, Input, Meter, Select, Text, cn } from '@cloudflare/kumo'
import { ArrowRightIcon, ArrowsClockwiseIcon, CaretRightIcon, CheckCircleIcon, CoinsIcon, GearIcon, PlugsConnectedIcon, PlusIcon, ScalesIcon, TruckIcon, WarningCircleIcon, WarningIcon, XCircleIcon, XIcon } from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { ago, call, recall, mem, type Limits, type State } from './api'
import { Page, Panel, Rows, Sections, toasts, EmptyBerth } from './components'
import { go } from './routes'
import { CapacityCalculator, MemoryAlerts, MemorySettingsDialog, RightSizing, ServerMemorySummary, useMemory } from './ServerMemory'
import type { ServerMemoryView } from '../../shared/memory'
import type { Catalog, CostReport, CostSettings, PlanCheck, PlanOption, Price, ProvisioningStatus, ProvisionState, ProvisionView, Quote } from '../../shared/provisioning'

type Capacity = { cpus: number | null; memory: number | null; reserved: number; source: 'declared' | 'detected' | 'unknown' }
type Settings = { cpus?: number | null; memory?: string | null; reserved?: string | null; publicIp?: string | null; destinationUuid?: string | null; cordoned?: boolean; note?: string }
type ServerView = {
  uuid: string
  name: string
  ip: string | null
  local: boolean
  reachable: boolean | null
  usable: boolean | null
  destination: string | null
  destinationProblem: string | null
  settings: Settings
  capacity: Capacity
  load: { memory: number; cpus: number; instances: number; unlimited: string[] }
  instances: { uuid: string; name: string; stopped: boolean }[]
}
type MoveState = 'preparing' | 'prepared' | 'cutting-over' | 'live' | 'reconcile' | 'rolling-back' | 'rolled-back' | 'finished' | 'aborted' | 'failed'
type Move = {
  id: string
  name: string
  sourceUuid: string
  targetUuid: string | null
  fromServerName: string
  toServerName: string
  live: { api: string; site: string }
  staging: { api: string; site: string }
  dns: 'cloudflare' | 'manual'
  state: MoveState
  step: string | null
  createdAt: number
  updatedAt: number
  liveAt: number | null
  finishAfter: number | null
  attention: string | null
  error: string | null
}
type Listing = { servers: ServerView[]; migrations: Move[]; refreshedAt: number; error: string | null }
type Candidate = { uuid: string; name: string; fits: boolean; recommended: boolean; reasons: string[]; warnings: string[]; memoryAfter: number | null; available: number | null; shareAfter: number | null }
type Check = { name: string; state: 'ok' | 'warn' | 'fail'; detail: string }
type Step = 'cutover' | 'resume' | 'keep-original' | 'rollback' | 'finish' | 'abort'

const fail = (error: unknown) => toasts.add({ title: (error as Error).message, variant: 'error' })
const started = (title: string) => toasts.add({ title, description: 'Progress shows under Moves.' })
const WARN_BAR = 'from-kumo-warning via-kumo-warning to-kumo-warning'

const MOVE_LABEL: Record<MoveState, string> = {
  preparing: 'Preparing copy',
  prepared: 'Copy ready',
  'cutting-over': 'Cutting over',
  live: 'Live on new server',
  reconcile: 'Needs you',
  'rolling-back': 'Rolling back',
  'rolled-back': 'Rolled back',
  finished: 'Finished',
  aborted: 'Aborted',
  failed: 'Failed',
}
const MOVE_TONE: Record<MoveState, 'success' | 'warning' | 'error' | 'info' | 'neutral'> = {
  preparing: 'info',
  prepared: 'info',
  'cutting-over': 'warning',
  live: 'success',
  reconcile: 'error',
  'rolling-back': 'warning',
  'rolled-back': 'neutral',
  finished: 'neutral',
  aborted: 'neutral',
  failed: 'error',
}
const NEXT: Partial<Record<MoveState, Step[]>> = { prepared: ['cutover', 'abort'], live: ['finish', 'rollback'], reconcile: ['resume', 'keep-original', 'rollback'], 'rolled-back': ['abort'], failed: ['abort'] }
const STEP_LABEL: Record<Step, string> = { cutover: 'Cut over', resume: 'Complete cutover', 'keep-original': 'Keep original', rollback: 'Roll back', finish: 'Finish move', abort: 'Abort' }

const SECTIONS = [
  { value: 'servers', label: 'Servers' },
  { value: 'sizing', label: 'Right-sizing' },
  { value: 'capacity', label: 'Capacity' },
  { value: 'costs', label: 'Costs' },
]

export default function Servers({ state, section, loading }: { state: State; section?: string; loading: ReactNode }) {
  const [listing, setListing] = useState<Listing | null>(() => recall<Listing>('/servers'))
  const [error, setError] = useState('')
  const [editing, setEditing] = useState<ServerView | null>(null)
  const [moving, setMoving] = useState(false)
  const [step, setStep] = useState<{ move: Move; step: Step } | null>(null)
  const running = state.jobs.find((job) => job.status === 'running')
  const busy = Boolean(running)
  const jobKey = state.jobs.map((job) => `${job.id}:${job.status}`).join(',')
  const { memory, error: memoryError, replace: setMemory } = useMemory(jobKey)
  const [memorySettings, setMemorySettings] = useState(false)
  const [provisioning, setProvisioning] = useState<ProvisioningStatus | null>(() => recall<ProvisioningStatus>('/provisioning'))
  const [ordering, setOrdering] = useState(false)
  const [orderAction, setOrderAction] = useState<{ request: ProvisionView; action: 'retry' | 'adopt' } | null>(null)

  const load = useCallback(
    () =>
      call<Listing>('GET', '/servers').then(
        (next) => (setListing(next), setError('')),
        (problem: Error) => setError(problem.message),
      ),
    [],
  )
  useEffect(() => {
    load()
    const timer = setInterval(load, 30_000)
    return () => clearInterval(timer)
  }, [load, jobKey])

  const [ordersError, setOrdersError] = useState('')
  const loadOrders = useCallback(
    () =>
      call<ProvisioningStatus>('GET', '/provisioning').then(
        (next) => (setProvisioning(next), setOrdersError('')),
        (problem: Error) => setOrdersError(problem.message),
      ),
    [],
  )
  const inFlight = provisioning?.requests.some((request) => ACTIVE_ORDER.includes(request.state)) ?? false
  useEffect(() => {
    loadOrders()
    const timer = setInterval(loadOrders, inFlight ? 5_000 : 60_000)
    return () => clearInterval(timer)
  }, [loadOrders, inFlight])
  const ordersChanged = () => (loadOrders(), load())
  const dismiss = (request: ProvisionView) => call('POST', `/provisioning/${request.id}/dismiss`).then(ordersChanged, fail)

  const refresh = () => call<Listing>('POST', '/servers/refresh').then(load, fail)
  const validate = (server: ServerView) =>
    call('POST', `/servers/${server.uuid}/validate`).then(() => {
      toasts.add({ title: `Coolify is checking ${server.name}`, description: 'Result shows here within a minute.' })
      setTimeout(load, 8000)
    }, fail)

  if (!listing) return error ? <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Could not load servers" description={error} /> : loading
  const moves = listing.migrations.filter((move) => !['finished', 'aborted'].includes(move.state) || Date.now() - move.updatedAt < 7 * 86_400_000)
  const single = listing.servers.length === 1
  const current = SECTIONS.some((entry) => entry.value === section) ? section! : 'servers'

  return (
    <Page
      title="Servers"
      description={`${listing.servers.length === 1 ? '1 server' : `${listing.servers.length} servers`}, checked ${ago(listing.refreshedAt)}.`}
      actions={
        <>
          <Button icon={<ArrowsClockwiseIcon />} onClick={refresh}>
            Refresh
          </Button>
          {provisioning?.providers.some((provider) => provider.configured) && (
            <Button icon={<PlusIcon />} onClick={() => setOrdering(true)}>
              Order a server
            </Button>
          )}
          {listing.servers.length > 1 && (
            <Button variant="primary" icon={<TruckIcon />} disabled={busy} title={busy ? 'Another job is running' : undefined} onClick={() => setMoving(true)}>
              Move an instance
            </Button>
          )}
        </>
      }
    >
      <Sections label="Servers" value={current} onChange={(value) => go(value === 'servers' ? '/servers' : `/servers/${value}`)} tabs={SECTIONS} />
      {listing.error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Coolify did not list its servers" description={listing.error} />}
      {memory && <MemoryAlerts memory={memory} />}

      {current === 'servers' && moves.length > 0 && (
        <Panel title="Moves" description="Each step waits for you. The original keeps its data until you finish.">
          <div className="grid gap-3">
            {moves.map((move) => (
              <MoveRow key={move.id} move={move} busy={busy} onStep={(next) => setStep({ move, step: next })} />
            ))}
          </div>
        </Panel>
      )}

      {current === 'servers' && provisioning && provisioning.requests.length > 0 && (
        <Panel title="Server orders" description={ordersError ? `Not updating: ${ordersError}` : 'Each order is placed once. A retry looks for the server an earlier attempt bought before it orders again.'}>
          <div className="grid gap-3">
            {provisioning.requests.map((request) => (
              <OrderRow key={request.id} request={request} onRetry={() => setOrderAction({ request, action: 'retry' })} onAdopt={() => setOrderAction({ request, action: 'adopt' })} onDismiss={() => dismiss(request)} />
            ))}
          </div>
        </Panel>
      )}

      {current !== 'servers' ? null : listing.servers.length === 0 ? (
        <Empty icon={<EmptyBerth />} title="No servers" description="Coolify lists no servers." />
      ) : (
        <div className={cn('grid gap-4', !single && 'lg:grid-cols-2')}>
          {listing.servers.map((server) => (
            <ServerCard key={server.uuid} server={server} memory={memory?.servers.find((entry) => entry.uuid === server.uuid)} wide={single} onEdit={() => setEditing(server)} onValidate={() => validate(server)} />
          ))}
        </div>
      )}
      {current === 'servers' && single && (
        <p className="flex items-center gap-2 text-sm text-kumo-subtle">
          <TruckIcon className="shrink-0" /> Add a second server in Coolify{provisioning?.providers.some((provider) => provider.configured) ? ' or order one' : ''} to move instances.
        </p>
      )}

      {current === 'sizing' && (memory ? <RightSizing memory={memory} onSettings={() => setMemorySettings(true)} /> : memoryError ? <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Could not load memory readings" description={memoryError} /> : <Rows count={4} />)}
      {current === 'capacity' && (
        <>
          <CapacityCalculator memory={memory} />
          <PlacementPanel />
        </>
      )}
      {current === 'costs' && <CostsPanel servers={listing.servers} />}

      {memorySettings && memory && <MemorySettingsDialog settings={memory.settings} onClose={() => setMemorySettings(false)} onSaved={(next) => (setMemory(next), setMemorySettings(false))} />}
      {editing && <ServerDialog server={editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), load())} />}
      {moving && <MoveDialog state={state} servers={listing.servers} onClose={() => setMoving(false)} onStarted={() => (setMoving(false), started('Preparing copy'), load())} />}
      {ordering && provisioning && <OrderDialog status={provisioning} onClose={() => setOrdering(false)} onOrdered={() => (setOrdering(false), toasts.add({ title: 'Server ordered', description: 'Progress shows under Server orders.' }), ordersChanged())} />}
      {orderAction && <OrderActionDialog request={orderAction.request} action={orderAction.action} paid={provisioning?.paidActions ?? false} onClose={() => setOrderAction(null)} onDone={() => (setOrderAction(null), ordersChanged())} />}
      {step && <StepDialog move={step.move} step={step.step} onClose={() => setStep(null)} onStarted={() => (setStep(null), started(`${STEP_LABEL[step.step]}: ${step.move.name}`), load())} />}
    </Page>
  )
}

function ServerCard({ server, memory, wide, onEdit, onValidate }: { server: ServerView; memory: ServerMemoryView | undefined; wide: boolean; onEdit: () => void; onValidate: () => void }) {
  const { capacity, load } = server
  const available = capacity.memory == null ? null : Math.max(0, capacity.memory - capacity.reserved)
  const memoryOver = available == null ? 0 : load.memory - available
  const cpuAllowed = capacity.cpus == null ? null : capacity.cpus * 2
  const cpuOver = cpuAllowed == null ? 0 : load.cpus - cpuAllowed
  const running = server.instances.filter((inst) => !inst.stopped)
  const stopped = server.instances.filter((inst) => inst.stopped)
  return (
    <Panel
      title={server.name}
      description={[server.settings.publicIp ?? server.ip ?? 'No address', server.local ? 'runs the panel' : null, server.settings.note || null].filter(Boolean).join(' · ')}
      actions={
        <div className="flex gap-2">
          <Button size="sm" icon={<PlugsConnectedIcon />} onClick={onValidate}>
            Check
          </Button>
          <Button size="sm" icon={<GearIcon />} onClick={onEdit}>
            Settings
          </Button>
        </div>
      }
    >
      {server.destinationProblem && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={server.destinationProblem} />}
      <div className="flex flex-wrap gap-1.5">
        {server.reachable === false ? <Badge variant="error">Unreachable</Badge> : server.reachable ? <Badge variant="success">Reachable</Badge> : <Badge variant="outline">Reachability unknown</Badge>}
        {server.usable === false && <Badge variant="error">Not usable</Badge>}
        {server.settings.cordoned && <Badge variant="warning">Cordoned</Badge>}
        {capacity.source !== 'declared' && <Badge variant="outline">{capacity.source === 'detected' ? 'Size from Docker' : 'Size unknown'}</Badge>}
      </div>
      {available == null ? (
        <Text variant="secondary" size="sm">
          Set its memory and cores in Settings to place instances here.
        </Text>
      ) : (
        <div className={cn('grid gap-5', wide && 'md:grid-cols-[3fr_2fr] md:items-start md:gap-8')}>
          <div className="grid gap-2">
            <div className="flex items-end justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs text-kumo-subtle">Memory limits</div>
                <div className="text-2xl font-semibold tabular-nums">
                  {mem(load.memory)} <span className="text-sm font-normal text-kumo-subtle">of {mem(available)}</span>
                </div>
              </div>
              {memoryOver > 0 ? (
                <span className="flex shrink-0 items-center gap-1 pb-1 text-sm font-medium">
                  <WarningIcon weight="fill" className="text-kumo-warning" /> {mem(memoryOver)} over
                </span>
              ) : (
                <span className="shrink-0 pb-1 text-sm text-kumo-subtle">{mem(-memoryOver)} left</span>
              )}
            </div>
            <Meter label="Memory limits" className="[&>div:first-child]:sr-only" value={Math.min(load.memory, available)} max={available || 1} indicatorClassName={memoryOver > 0 ? WARN_BAR : undefined} />
            {load.unlimited.length > 0 && (
              <Text variant="secondary" size="sm">
                Not counted, no limit: {load.unlimited.join(', ')}.
              </Text>
            )}
            {server.instances.length > running.length && (
              <Text variant="secondary" size="sm">
                Counts {server.instances.length - running.length} stopped, which need their memory back when started.
              </Text>
            )}
          </div>
          {capacity.cpus != null && cpuAllowed != null && (
            <div className="grid gap-2">
              <Meter label="CPU limits" value={Math.min(load.cpus, cpuAllowed)} max={cpuAllowed} customValue={`${load.cpus} of ${capacity.cpus} cores`} indicatorClassName={cpuOver > 0 ? WARN_BAR : undefined} />
              <Text variant="secondary" size="sm">
                {cpuOver > 0 ? (
                  <span className="flex items-center gap-1 text-kumo-default">
                    <WarningIcon weight="fill" className="shrink-0 text-kumo-warning" /> {cpuOver} over the {cpuAllowed} allowed (2 × cores)
                  </span>
                ) : (
                  `Up to ${cpuAllowed} allowed (2 × cores).`
                )}
              </Text>
            </div>
          )}
        </div>
      )}
      <ServerMemorySummary view={memory} />
      {server.instances.length === 0 ? (
        <span className="text-sm text-kumo-subtle">No instances</span>
      ) : (
        <div className="grid gap-2">
          {running.length > 0 && (
            <div className="flex flex-wrap gap-1.5 text-sm">
              {running.map((inst) => (
                <InstanceChip key={inst.uuid} uuid={inst.uuid} name={inst.name} />
              ))}
            </div>
          )}
          {stopped.length > 0 && (
            <details className="group text-sm">
              <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-kumo-subtle [&::-webkit-details-marker]:hidden">
                <CaretRightIcon className="transition-transform group-open:rotate-90" /> {stopped.length} stopped
              </summary>
              <div className="flex flex-wrap gap-1.5 text-kumo-subtle">
                {stopped.map((inst) => (
                  <InstanceChip key={inst.uuid} uuid={inst.uuid} name={inst.name} />
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </Panel>
  )
}

function InstanceChip({ uuid, name }: { uuid: string; name: string }) {
  return (
    <a href={`#/i/${uuid}`} className="flex min-h-10 items-center rounded-lg border border-kumo-line px-3 hover:bg-kumo-tint">
      {name}
    </a>
  )
}

function MoveRow({ move, busy, onStep }: { move: Move; busy: boolean; onStep: (step: Step) => void }) {
  const soakEnds = move.finishAfter && move.finishAfter > Date.now() ? new Date(move.finishAfter) : null
  return (
    <div className="grid gap-2 rounded-lg border border-kumo-line p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 font-medium">
          <span>{move.name}</span>
          <span className="flex items-center gap-1 text-sm font-normal text-kumo-subtle">
            {move.fromServerName} <ArrowRightIcon size={12} /> {move.toServerName}
          </span>
          <Badge variant={MOVE_TONE[move.state]}>{MOVE_LABEL[move.state]}</Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {(NEXT[move.state] ?? []).map((step) => (
            <Button key={step} size="sm" variant={step === 'cutover' || step === 'finish' || step === 'resume' ? 'primary' : step === 'abort' ? 'secondary-destructive' : 'secondary'} disabled={busy} title={busy ? 'Another job is running' : undefined} onClick={() => onStep(step)}>
              {STEP_LABEL[step]}
            </Button>
          ))}
        </div>
      </div>
      <Text variant="secondary" size="sm">
        {move.state === 'prepared' && `Copy answers at https://${move.staging.api}. ${move.name} still serves ${move.live.api}. Cutover copies the data again.`}
        {move.state === 'live' && `${move.live.api} serves from ${move.toServerName}, moved ${ago(move.liveAt ?? 0)}. The original is stopped on ${move.fromServerName}${soakEnds ? `, deletable after ${soakEnds.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '. Finish deletes it'}.`}
        {move.state === 'reconcile' && `Stopped where either server may have taken writes, so nothing was put back. Check which server answers at ${move.live.api}, then choose.`}
        {move.state === 'rolled-back' && `Back on ${move.fromServerName}. The stopped copy on ${move.toServerName} stays until you abort.`}
        {(move.state === 'preparing' || move.state === 'cutting-over' || move.state === 'rolling-back') && `In progress${move.step ? `: ${move.step.replaceAll('-', ' ')}` : ''}. Updated ${ago(move.updatedAt)}.`}
        {move.state === 'failed' && 'Copy failed. Abort removes what was made.'}
        {(move.state === 'finished' || move.state === 'aborted') && `Ended ${ago(move.updatedAt)}.`}
      </Text>
      {move.attention && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={move.attention} />}
      {move.error && !move.attention && move.state !== 'finished' && move.state !== 'aborted' && <Text size="sm" variant="secondary">Last error: {move.error}</Text>}
    </div>
  )
}

function PlacementPanel() {
  const [open, setOpen] = useState(false)
  const [limits, setLimits] = useState<Limits>({ backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' })
  const [candidates, setCandidates] = useState<Candidate[] | null>(null)
  const [pending, setPending] = useState(false)
  const field = (key: keyof Limits) => ({ value: limits[key], onChange: (event: { target: { value: string } }) => setLimits((current) => ({ ...current, [key]: event.target.value })) })
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setPending(true)
    await call<{ candidates: Candidate[] }>('POST', '/servers/placement', limits).then((result) => setCandidates(result.candidates), fail)
    setPending(false)
  }
  const toggle = (
    <Button size="sm" variant={open ? 'ghost' : 'secondary'} icon={open ? <XIcon /> : <ScalesIcon />} onClick={() => setOpen(!open)} aria-expanded={open}>
      {open ? 'Close' : 'Check a fit'}
    </Button>
  )
  return (
    <Panel title="Fit a new instance" description="Memory must fit. CPU may reach 2 × cores." actions={toggle}>
      {open && (
        <>
          <form onSubmit={submit} className="grid grid-cols-2 gap-4 sm:grid-cols-5 [&>*]:min-w-0">
            <Input className="w-full" label="Backend CPU" {...field('backendCpus')} />
            <Input className="w-full" label="Backend RAM" {...field('backendMemory')} />
            <Input className="w-full" label="Postgres CPU" {...field('postgresCpus')} />
            <Input className="w-full" label="Postgres RAM" {...field('postgresMemory')} />
            <div className="col-span-2 flex items-end sm:col-span-1">
              <Button type="submit" className="w-full" loading={pending}>
                Check
              </Button>
            </div>
          </form>
          {candidates && (
            <ul className="grid gap-2">
              {candidates.map((candidate) => (
                <li key={candidate.uuid} className="flex gap-3 text-sm">
                  {candidate.fits ? <CheckCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-success" /> : <XCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="font-medium">{candidate.name}</span>
                      <span className="text-kumo-subtle">{candidate.fits ? 'fits' : 'does not fit'}</span>
                      {candidate.recommended && <Badge variant="success">Best fit</Badge>}
                    </div>
                    {candidate.fits && candidate.shareAfter != null && <div className="text-kumo-subtle">Memory limits at {Math.round(candidate.shareAfter * 100)}% after</div>}
                    {[...candidate.reasons, ...candidate.warnings].map((line) => (
                      <div key={line} className="text-kumo-subtle">
                        {line}
                      </div>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Panel>
  )
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="text-xl font-semibold">{title}</Dialog.Title>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" icon={<XIcon />} aria-label="Close" />} />
        </div>
        {children}
      </Dialog>
    </Dialog.Root>
  )
}

function Footer({ error, pending, label, disabled, danger, onClose }: { error: string; pending: boolean; label: string; disabled?: boolean; danger?: boolean; onClose: () => void }) {
  return (
    <>
      {error && <Banner className="mt-2" size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" variant={danger ? 'destructive' : 'primary'} loading={pending} disabled={disabled}>
          {label}
        </Button>
      </div>
    </>
  )
}

function useSubmit(action: () => Promise<unknown>, onDone: () => void) {
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      await action()
      onDone()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  return { error, pending, submit }
}

function ServerDialog({ server, onClose, onSaved }: { server: ServerView; onClose: () => void; onSaved: () => void }) {
  const own = server.settings
  const [form, setForm] = useState({
    cpus: own.cpus == null ? '' : String(own.cpus),
    memory: own.memory ?? '',
    reserved: own.reserved ?? '',
    publicIp: own.publicIp ?? '',
    destinationUuid: own.destinationUuid ?? '',
    note: own.note ?? '',
  })
  const [cordoned, setCordoned] = useState(Boolean(own.cordoned))
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value })) })
  const { error, pending, submit } = useSubmit(() => call('PATCH', `/servers/${server.uuid}`, { ...form, cordoned }), onSaved)
  const detected = server.capacity.source === 'detected' ? ` Docker reports ${server.capacity.cpus ?? '?'} cores and ${server.capacity.memory == null ? 'unknown memory' : mem(server.capacity.memory)}.` : ''
  return (
    <Modal title={`${server.name} settings`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          Coolify does not report server size, so the panel uses these values.{detected}
        </Text>
        <div className="grid gap-4 sm:grid-cols-3 [&>*]:min-w-0">
          <Input className="w-full" label="Cores" placeholder="8" {...field('cpus')} />
          <Input className="w-full" label="Memory" placeholder="32G" {...field('memory')} />
          <Input className="w-full" label="Kept free" placeholder="1.5G" {...field('reserved')} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Public IPv4 for DNS" placeholder={server.ip ?? '203.0.113.7'} {...field('publicIp')} />
          <Input className="w-full" label="Coolify destination UUID" placeholder={server.destination ?? ''} {...field('destinationUuid')} />
        </div>
        <Input className="w-full" label="Note" placeholder="Hetzner, Falkenstein" {...field('note')} />
        <Checkbox label="Cordoned: place or move no new instances here" checked={cordoned} onCheckedChange={setCordoned} />
        <Footer error={error} pending={pending} label="Save" onClose={onClose} />
      </form>
    </Modal>
  )
}

export function MoveDialog({ state, servers, onClose, onStarted }: { state: State; servers: ServerView[]; onClose: () => void; onStarted: () => void }) {
  const candidates = state.instances.filter((inst) => !inst.stopped)
  const [form, setForm] = useState({ instance: candidates[0]?.uuid ?? '', server: '', apiHost: '', siteHost: '' })
  const [plan, setPlan] = useState<{ ok: boolean; checks: Check[] } | null>(null)
  const [checking, setChecking] = useState(false)
  const from = servers.find((server) => server.instances.some((inst) => inst.uuid === form.instance))
  const targets = servers.filter((server) => server.uuid !== from?.uuid)
  // A reply to a check made before the last change is dropped.
  const asked = useRef(0)
  const set = (patch: Partial<typeof form>) => (asked.current++, setForm((current) => ({ ...current, ...patch })), setPlan(null))
  useEffect(() => {
    if (!form.server || form.server === from?.uuid) set({ server: targets.find((server) => !server.settings.cordoned)?.uuid ?? targets[0]?.uuid ?? '' })
  }, [form.instance])
  const check = async () => {
    setChecking(true)
    const id = ++asked.current
    await call<{ ok: boolean; checks: Check[] }>('POST', '/migrations/plan', form).then((next) => id === asked.current && setPlan(next), fail)
    setChecking(false)
  }
  const { error, pending, submit } = useSubmit(() => call('POST', '/migrations', form), onStarted)
  const field = (key: 'apiHost' | 'siteHost') => ({ value: form[key], onChange: (event: { target: { value: string } }) => set({ [key]: event.target.value.trim().toLowerCase() }) })
  return (
    <Modal title="Move an instance" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          A copy is made on the new server at temporary addresses while the instance keeps serving. Nothing stops until you cut over.
        </Text>
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Select className="w-full" label="Instance" hideLabel={false} value={form.instance} onValueChange={(value) => set({ instance: String(value ?? '') })} items={Object.fromEntries(candidates.map((inst) => [inst.uuid, inst.name]))} />
          <Select
            className="w-full"
            label={from ? `From ${from.name} to` : 'To'}
            hideLabel={false}
            value={form.server}
            onValueChange={(value) => set({ server: String(value ?? '') })}
            items={Object.fromEntries(targets.map((server) => [server.uuid, `${server.name}${server.settings.cordoned ? ' (cordoned)' : ''}`]))}
          />
          <Input className="w-full" label="Temporary API address" placeholder="cloud-move.example.com" required {...field('apiHost')} />
          <Input className="w-full" label="Temporary HTTP actions address" placeholder="site-move.example.com" required {...field('siteHost')} />
        </div>
        {plan && (
          <ul className="grid gap-1.5 text-sm">
            {plan.checks.map((check) => (
              <li key={check.name} className="flex gap-2">
                {check.state === 'ok' ? <CheckCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-success" /> : check.state === 'warn' ? <WarningIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" /> : <XCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />}
                <span>
                  <span className="font-medium">{check.name}.</span> <span className="text-kumo-subtle">{check.detail}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-start">
          <Button type="button" loading={checking} disabled={!form.instance || !form.server || !form.apiHost || !form.siteHost} onClick={check}>
            Check plan
          </Button>
        </div>
        <Footer error={error} pending={pending} label="Prepare copy" disabled={!plan?.ok} onClose={onClose} />
      </form>
    </Modal>
  )
}

const STEP_TEXT: Record<Step, (move: Move) => string> = {
  cutover: (move) =>
    `Takes a final copy of ${move.name}, stops it, loads the copy on the new server and points ${move.live.api} and ${move.live.site} there${move.dns === 'cloudflare' ? ' in Cloudflare' : ''}. If the copy does not answer, the original starts again and the addresses move back.`,
  resume: (move) =>
    `Gives the copy on ${move.toServerName} the live addresses${move.dns === 'cloudflare' ? ' and DNS' : ''}, then checks it answers. ${move.name} stays stopped on ${move.fromServerName}. Coolify must show the original stopped.`,
  'keep-original': (move) =>
    `Keeps ${move.name} serving from ${move.fromServerName}${move.dns === 'cloudflare' ? ' and points DNS back at it' : ''}. Coolify must show it running and the copy stopped. The copy stays, stopped, until you abort.`,
  rollback: (move) =>
    `Exports the copy on ${move.toServerName}, stops it, points the addresses back to ${move.fromServerName}, starts the original, imports the export and checks every table. The copy stays, stopped. Coolify must show the original stopped.`,
  finish: (move) => `Deletes the stopped original on ${move.fromServerName} and its database volume. No rolling back after this. The final export stays on the panel.`,
  abort: (move) => `Deletes the copy on ${move.toServerName} and its database volume. ${move.name} on ${move.fromServerName} is not touched.`,
}

function StepDialog({ move, step, onClose, onStarted }: { move: Move; step: Step; onClose: () => void; onStarted: () => void }) {
  const [confirm, setConfirm] = useState('')
  const [acknowledge, setAcknowledge] = useState(false)
  const [manualDnsDone, setManualDnsDone] = useState(false)
  const [withoutCopyData, setWithoutCopyData] = useState(false)
  const { error, pending, submit } = useSubmit(() => call('POST', `/migrations/${move.id}/${step}`, { confirm, acknowledge, manualDnsDone, withoutCopyData }), onStarted)
  const destructive = step === 'finish' || step === 'abort'
  return (
    <Modal title={`${STEP_LABEL[step]}: ${move.name}`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary">{STEP_TEXT[step](move)}</Text>
        {step === 'cutover' && (
          <>
            <Checkbox label="Writes during the final copy (usually a few seconds) can be lost. I paused writers or accept that." checked={acknowledge} onCheckedChange={setAcknowledge} />
            {move.dns === 'manual' && <Checkbox label="I pointed both addresses at the new server" checked={manualDnsDone} onCheckedChange={setManualDnsDone} />}
          </>
        )}
        {step === 'rollback' && (
          <>
            <Checkbox label="I paused writers. Writes to the copy after its export, or to the original during the import, are lost." checked={acknowledge} onCheckedChange={setAcknowledge} />
            <Checkbox label="If the copy does not answer, roll back without its data" checked={withoutCopyData} onCheckedChange={setWithoutCopyData} />
          </>
        )}
        {step === 'resume' && (
          <>
            <Checkbox label={`Anything ${move.name} took on ${move.fromServerName} after cutover started stays there and is not carried to the copy.`} checked={acknowledge} onCheckedChange={setAcknowledge} />
            {move.dns === 'manual' && <Checkbox label="I pointed both addresses at the new server" checked={manualDnsDone} onCheckedChange={setManualDnsDone} />}
          </>
        )}
        {step === 'keep-original' && (
          <Checkbox label={`Anything the copy took since cutover stays only on the stopped copy on ${move.toServerName}. Roll back instead to carry it over.`} checked={acknowledge} onCheckedChange={setAcknowledge} />
        )}
        <Input className="w-full" label={`Type ${move.name} to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoFocus />
        <Footer error={error} pending={pending} label={STEP_LABEL[step]} danger={destructive} disabled={confirm !== move.name || (step !== 'finish' && step !== 'abort' && !acknowledge)} onClose={onClose} />
      </form>
    </Modal>
  )
}

const ACTIVE_ORDER: ProvisionState[] = ['ordering', 'booting', 'registering', 'validating']
const ORDER_LABEL: Record<ProvisionState, string> = { ordering: 'Ordering', booting: 'Booting', registering: 'Adding to Coolify', validating: 'Validating', ready: 'Ready', attention: 'Needs you', failed: 'Not ordered', dismissed: 'Dismissed' }
const ORDER_TONE: Record<ProvisionState, 'success' | 'warning' | 'error' | 'info' | 'neutral'> = { ordering: 'info', booting: 'info', registering: 'info', validating: 'info', ready: 'success', attention: 'error', failed: 'warning', dismissed: 'neutral' }

const money = (cents: number, currency: string) => {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(cents / 100)
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`
  }
}
const specs = (cpus: number | null, memory: number | null) => [cpus == null ? null : `${cpus} cores`, memory == null ? null : mem(memory)].filter(Boolean).join(', ') || 'size unknown'
const isPrice = (prices: PlanOption['prices']): prices is Price => 'firstChargeCents' in prices

function OrderRow({ request, onRetry, onAdopt, onDismiss }: { request: ProvisionView; onRetry: () => void; onAdopt: () => void; onDismiss: () => void }) {
  const stopped = request.state === 'attention' || request.state === 'failed'
  return (
    <div className="grid gap-2 rounded-lg border border-kumo-line p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-medium">
          <span className="break-all">{request.hostname}</span>
          <span className="text-sm font-normal text-kumo-subtle">
            {request.planName} · {request.regionName}
          </span>
          <Badge variant={ORDER_TONE[request.state]}>{ORDER_LABEL[request.state]}</Badge>
        </div>
        <div className="flex flex-wrap gap-2">
          {stopped && (
            <Button size="sm" variant="primary" onClick={onRetry}>
              Retry
            </Button>
          )}
          {stopped && !request.machineId && (
            <Button size="sm" onClick={onAdopt}>
              Adopt by ID
            </Button>
          )}
          {(stopped || request.state === 'ready') && (
            <Button size="sm" variant="ghost" onClick={onDismiss}>
              Dismiss
            </Button>
          )}
        </div>
      </div>
      <Text variant="secondary" size="sm">
        {request.price.term}. {specs(request.cpus, request.memoryBytes)}
        {request.ip ? ` at ${request.ip}` : ''}. {ACTIVE_ORDER.includes(request.state) && request.step ? `Now ${request.step}. ` : ''}Started {ago(request.createdAt)}
        {request.by ? ` by ${request.by}` : ''}.
      </Text>
      {request.attention && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={request.attention} />}
      {request.error && !request.attention && <Text size="sm" variant="secondary">Last error: {request.error}</Text>}
      {request.log.length > 0 && (
        <details className="group text-sm">
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-kumo-subtle [&::-webkit-details-marker]:hidden">
            <CaretRightIcon className="transition-transform group-open:rotate-90" /> Log
          </summary>
          <pre className="max-h-60 overflow-auto rounded-lg bg-kumo-tint p-3 text-xs whitespace-pre-wrap">{request.log.join('\n')}</pre>
        </details>
      )}
    </div>
  )
}

function CheckList({ checks }: { checks: PlanCheck[] }) {
  return (
    <ul className="grid gap-1.5 text-sm">
      {checks.map((check, index) => (
        <li key={`${check.name}-${index}`} className="flex gap-2">
          {check.state === 'ok' ? <CheckCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-success" /> : check.state === 'warn' ? <WarningIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" /> : <XCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />}
          <span>
            <span className="font-medium">{check.name}.</span> <span className="text-kumo-subtle">{check.detail}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

export function OrderDialog({ status, onClose, onOrdered }: { status: ProvisioningStatus; onClose: () => void; onOrdered: () => void }) {
  const configured = status.providers.filter((provider) => provider.configured)
  const [provider, setProvider] = useState(configured[0]?.id ?? '')
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [catalogError, setCatalogError] = useState('')
  const [form, setForm] = useState({ plan: '', region: '', image: '', hostname: '' })
  const [plan, setPlan] = useState<{ ok: boolean; checks: PlanCheck[]; quote: Quote | null } | null>(null)
  const [checking, setChecking] = useState(false)
  const [confirm, setConfirm] = useState('')
  // The id of the quote that was ticked, so a tick never counts for another price.
  const [acknowledged, setAcknowledged] = useState('')
  const asked = useRef(0)
  // One key per dialog: a double click or a retried request reaches the same order.
  const [idempotencyKey] = useState(() => `ui-${crypto.randomUUID()}`)
  const unconfirm = () => (setAcknowledged(''), setConfirm(''))
  const set = (patch: Partial<typeof form>) => (asked.current++, setForm((current) => ({ ...current, ...patch })), setPlan(null), unconfirm())

  useEffect(() => {
    if (!provider) return
    let live = true
    setCatalog(null)
    setCatalogError('')
    call<Catalog>('GET', `/provisioning/catalog/${provider}`).then(
      (next) => {
        if (!live) return
        setCatalog(next)
        const monthly = next.plans.find((option) => isPrice(option.prices) && /monthly/i.test(option.prices.term)) ?? next.plans[0]
        set({ plan: monthly?.id ?? '', region: next.regions[0]?.id ?? '', image: (next.images.find((image) => image.recommended) ?? next.images[0])?.id ?? '' })
      },
      (problem: Error) => live && setCatalogError(problem.message),
    )
    return () => {
      live = false
    }
  }, [provider])

  const chosen = catalog?.plans.find((option) => option.id === form.plan)
  const regions = catalog ? catalog.regions.filter((region) => !chosen?.regions || chosen.regions.includes(region.id)) : []
  const priceIn = (option: PlanOption, region: string) => (isPrice(option.prices) ? option.prices : option.prices[region])
  const planLabel = (option: PlanOption) => {
    const price = priceIn(option, form.region)
    return `${option.name} · ${specs(option.cpus, option.memoryBytes)}${price ? ` · ${money(price.monthlyCents, price.currency)}/mo` : ''}`
  }
  const check = async () => {
    setChecking(true)
    unconfirm()
    const id = ++asked.current
    await call<{ ok: boolean; checks: PlanCheck[]; quote: Quote | null }>('POST', '/provisioning/plan', { provider, ...form }).then((next) => id === asked.current && setPlan(next), fail)
    setChecking(false)
  }
  const quote = plan?.quote ?? null
  const ticked = Boolean(quote && acknowledged === quote.id)
  const { error, pending, submit } = useSubmit(() => call('POST', '/provisioning', { quote: quote?.id, idempotencyKey, confirm, acknowledgeCents: ticked ? quote?.price.firstChargeCents : null }), onOrdered)

  return (
    <Modal title="Order a server" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          Buys a server from the provider with your account, waits for it to boot, adds it to Coolify with its SSH key and has Coolify validate it. Nothing is bought until you confirm the charge below.
        </Text>
        {!status.paidActions && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title="Ordering is off" description="You can compare plans. Set PROVISION_PAID=true on the panel to place orders." />}
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Select className="w-full" label="Provider" hideLabel={false} value={provider} onValueChange={(value) => value !== provider && (set({ plan: '', region: '', image: '' }), setProvider(String(value ?? '') as typeof provider))} items={Object.fromEntries(configured.map((entry) => [entry.id, entry.label]))} />
          <Input className="w-full" label="Server name" placeholder="convex-2.example.com" required value={form.hostname} onChange={(event) => set({ hostname: event.target.value.trim().toLowerCase() })} />
        </div>
        {catalogError && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title="Could not read the catalog" description={catalogError} />}
        {!catalog && !catalogError && <Rows count={2} />}
        {catalog && (
          <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
            <div className="sm:col-span-2">
              <Select className="w-full" label="Plan" hideLabel={false} value={form.plan} onValueChange={(value) => set({ plan: String(value ?? '') })} items={Object.fromEntries(catalog.plans.map((option) => [option.id, planLabel(option)]))} />
            </div>
            <Select className="w-full" label="Region" hideLabel={false} value={form.region} onValueChange={(value) => set({ region: String(value ?? '') })} items={Object.fromEntries(regions.map((region) => [region.id, region.name]))} />
            <Select className="w-full" label="Image" hideLabel={false} value={form.image} onValueChange={(value) => set({ image: String(value ?? '') })} items={Object.fromEntries(catalog.images.map((image) => [image.id, `${image.name}${image.recommended ? ' (recommended)' : ''}`]))} />
          </div>
        )}
        <div className="flex justify-start">
          <Button type="button" loading={checking} disabled={!catalog || !form.plan || !form.region || !form.image || !form.hostname} onClick={check}>
            Get quote
          </Button>
        </div>
        {plan && <CheckList checks={plan.checks} />}
        {quote && (
          <div className="grid gap-3 rounded-lg border border-kumo-line p-4">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs text-kumo-subtle">Charged when ordered</div>
                <div className="text-2xl font-semibold tabular-nums">{money(quote.price.firstChargeCents, quote.price.currency)}</div>
              </div>
              <div className="text-right text-sm text-kumo-subtle">
                About {money(quote.price.monthlyCents, quote.price.currency)} a month
                <br />
                {quote.planName}, {specs(quote.cpus, quote.memoryBytes)}, {quote.regionName}
              </div>
            </div>
            <Text variant="secondary" size="sm">
              {quote.price.term}. Camberdock never cancels or deletes servers: stop billing in the provider's control panel. Quote valid until {new Date(quote.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.
            </Text>
            {plan?.ok && (
              <>
                <Checkbox label={`I authorise a charge of ${money(quote.price.firstChargeCents, quote.price.currency)} to the ${status.providers.find((entry) => entry.id === quote.provider)?.label ?? quote.provider} account`} checked={ticked} onCheckedChange={(on) => setAcknowledged(on ? quote.id : '')} />
                <Input className="w-full" label={`Type ${quote.hostname} to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} />
              </>
            )}
          </div>
        )}
        <Footer error={error} pending={pending} label={quote ? `Order for ${money(quote.price.firstChargeCents, quote.price.currency)}` : 'Order'} disabled={!plan?.ok || !quote || !ticked || confirm.trim().toLowerCase() !== quote.hostname} onClose={onClose} />
      </form>
    </Modal>
  )
}

function OrderActionDialog({ request, action, paid, onClose, onDone }: { request: ProvisionView; action: 'retry' | 'adopt'; paid: boolean; onClose: () => void; onDone: () => void }) {
  const [confirm, setConfirm] = useState('')
  const [machineId, setMachineId] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const mayOrder = action === 'retry' && !request.machineId
  const charge = money(request.price.firstChargeCents, request.price.currency)
  const { error, pending, submit } = useSubmit(
    () => call('POST', `/provisioning/${request.id}/${action}`, { confirm, machineId, acknowledgeCents: acknowledged ? request.price.firstChargeCents : null }),
    onDone,
  )
  return (
    <Modal title={action === 'retry' ? `Retry ${request.hostname}` : `Adopt a server for ${request.hostname}`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary">
          {action === 'adopt'
            ? 'Use a server you can see in the provider control panel, for example one whose setup you finished there. The panel waits for it to run, adds it to Coolify and validates it. Nothing is bought.'
            : mayOrder
              ? `No server is known for this order yet. The retry first looks for one called ${request.hostname} at the provider, and orders only if there is none.`
              : `Carries on from the last step. Server ${request.machineId} is not ordered again.`}
        </Text>
        {mayOrder && !paid && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title="Ordering is off" description="Set PROVISION_PAID=true on the panel, or adopt the server by its ID instead." />}
        {action === 'adopt' && <Input className="w-full" label="Server ID at the provider" placeholder="1234567" value={machineId} onChange={(event) => setMachineId(event.target.value.trim())} />}
        {mayOrder && <Checkbox label={`If no server is found, I authorise a new charge of ${charge}`} checked={acknowledged} onCheckedChange={setAcknowledged} />}
        <Input className="w-full" label={`Type ${request.hostname} to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoFocus />
        <Footer error={error} pending={pending} label={action === 'retry' ? 'Retry' : 'Adopt'} disabled={confirm.trim().toLowerCase() !== request.hostname || (mayOrder && (!acknowledged || !paid)) || (action === 'adopt' && !machineId)} onClose={onClose} />
      </form>
    </Modal>
  )
}

function CostsPanel({ servers }: { servers: ServerView[] }) {
  const [report, setReport] = useState<CostReport | null>(() => recall<CostReport>('/costs'))
  const [error, setError] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [bill, setBill] = useState<{ uuid: string; name: string; value: string; currency: string } | null>(null)
  const load = useCallback(() => call<CostReport>('GET', '/costs').then((next) => (setReport(next), setError('')), (problem: Error) => setError(problem.message)), [])
  useEffect(() => {
    load()
    const timer = setInterval(load, 300_000)
    return () => clearInterval(timer)
  }, [load])
  const serverName = (uuid: string | null) => servers.find((server) => server.uuid === uuid)?.name ?? 'unknown'
  const actions = (
    <Button size="sm" icon={<GearIcon />} onClick={() => setSettingsOpen(true)} disabled={!report}>
      Rates
    </Button>
  )
  if (!report)
    return (
      <Panel title="Costs" description="What each instance costs, from the CPU and memory it used.">
        {error ? <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title="Could not estimate costs" description={error} /> : <Rows count={2} />}
      </Panel>
    )
  const { settings } = report
  const cur = (cents: number | null) => (cents == null ? '—' : money(cents, settings.currency))
  const running = report.instances.filter((inst) => !inst.stopped)
  const stopped = report.instances.filter((inst) => inst.stopped)
  return (
    <Panel
      title="Costs"
      description={`Average use over ${settings.windowDays === 1 ? 'the last day' : `the last ${settings.windowDays} days`}, priced at ${money(settings.cpuCoreMonthCents, settings.currency)} per core and ${money(settings.memoryGbMonthCents, settings.currency)} per GB of memory a month. Estimates, not invoices.`}
      actions={actions}
    >
      {report.totals.lowCoverage > 0 && (
        <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={`${report.totals.lowCoverage} ${report.totals.lowCoverage === 1 ? 'instance has' : 'instances have'} metrics for less than ${Math.round(settings.minCoverage * 100)}% of the window`} description="Their figures are extrapolated from what was measured. New instances and gaps in sampling lower coverage." />
      )}
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <div>
          <div className="text-xs text-kumo-subtle">At your rates</div>
          <div className="text-2xl font-semibold tabular-nums">{cur(report.totals.rateCents)}<span className="text-sm font-normal text-kumo-subtle"> /mo</span></div>
        </div>
        {report.totals.serversCents > 0 && (
          <div>
            <div className="text-xs text-kumo-subtle">Server bills split by use</div>
            <div className="text-2xl font-semibold tabular-nums">
              {cur(report.totals.shareCents)} <span className="text-sm font-normal text-kumo-subtle">of {cur(report.totals.serversCents)} /mo</span>
            </div>
          </div>
        )}
      </div>
      {running.length === 0 ? (
        <Text variant="secondary" size="sm">No running instances to estimate.</Text>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-sm tabular-nums">
            <thead className="text-xs text-kumo-subtle">
              <tr>
                <th className="px-3 py-2 font-medium">Instance</th>
                <th className="px-3 py-2 font-medium">Server</th>
                <th className="px-3 py-2 text-right font-medium">CPU</th>
                <th className="px-3 py-2 text-right font-medium">Memory</th>
                <th className="px-3 py-2 text-right font-medium">Coverage</th>
                <th className="px-3 py-2 text-right font-medium">At rates</th>
                <th className="px-3 py-2 text-right font-medium">Bill share</th>
              </tr>
            </thead>
            <tbody>
              {running.map((inst) => (
                <tr key={inst.uuid} className="border-t border-kumo-line">
                  <td className="px-3 py-2">
                    <a href={`#/i/${inst.uuid}`} className="hover:underline">{inst.name}</a>
                  </td>
                  <td className="px-3 py-2 text-kumo-subtle">{serverName(inst.server)}</td>
                  <td className="px-3 py-2 text-right">{inst.cpuCores == null ? '—' : `${inst.cpuCores.toFixed(2)} cores`}</td>
                  <td className="px-3 py-2 text-right" title={inst.peakMemoryBytes == null ? undefined : `95th percentile ${mem(inst.peakMemoryBytes)}`}>{inst.memoryBytes == null ? '—' : mem(inst.memoryBytes)}</td>
                  <td className={cn('px-3 py-2 text-right', !inst.confident && 'text-kumo-warning')}>{Math.round(inst.coverage * 100)}%</td>
                  <td className="px-3 py-2 text-right">{cur(inst.rateCents)}</td>
                  <td className="px-3 py-2 text-right">{cur(inst.shareCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {stopped.length > 0 && <Text variant="secondary" size="sm">Stopped, not measured: {stopped.map((inst) => inst.name).join(', ')}. They still hold their memory limits on their server when started.</Text>}
      <div className="grid gap-2">
        <div className="text-xs font-medium text-kumo-subtle">Server bills</div>
        {report.servers.map((server) => (
          <div key={server.uuid} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-kumo-line px-3 py-2 text-sm">
            <div className="min-w-0">
              <span className="font-medium">{server.name}</span>{' '}
              <span className="text-kumo-subtle">
                {server.monthlyCents == null
                  ? 'bill unknown'
                  : `${money(server.monthlyCents, server.currency ?? settings.currency)} a month${server.source === 'provisioned' ? ', from its order' : ''}${server.idleCents != null ? `, ${money(server.idleCents, settings.currency)} not used by instances` : ''}`}
              </span>
              {server.note && <div className="text-kumo-subtle">{server.note}</div>}
            </div>
            <Button size="sm" variant="ghost" icon={<CoinsIcon />} onClick={() => setBill({ uuid: server.uuid, name: server.name, value: server.source === 'entered' && server.monthlyCents != null ? (server.monthlyCents / 100).toFixed(2) : '', currency: server.source === 'entered' ? (server.currency ?? settings.currency) : settings.currency })}>
              {server.source === 'entered' ? 'Change bill' : 'Enter bill'}
            </Button>
          </div>
        ))}
      </div>
      {settingsOpen && <CostSettingsDialog settings={settings} onClose={() => setSettingsOpen(false)} onSaved={() => (setSettingsOpen(false), load())} />}
      {bill && <BillDialog bill={bill} onClose={() => setBill(null)} onSaved={(next) => (setBill(null), setReport(next))} />}
    </Panel>
  )
}

function CostSettingsDialog({ settings, onClose, onSaved }: { settings: CostSettings; onClose: () => void; onSaved: () => void }) {
  const [form, setForm] = useState({
    currency: settings.currency,
    cpuCoreMonth: (settings.cpuCoreMonthCents / 100).toFixed(2),
    memoryGbMonth: (settings.memoryGbMonthCents / 100).toFixed(2),
    windowDays: String(settings.windowDays),
    minCoverage: String(Math.round(settings.minCoverage * 100)),
  })
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value })) })
  const { error, pending, submit } = useSubmit(() => call('PATCH', '/costs/settings', { ...form, minCoverage: Number(form.minCoverage) / 100 }), onSaved)
  return (
    <Modal title="Cost rates" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          Rates price what instances use. A server bill is split by the same weights, so if memory costs more per server than CPU, memory decides more of each share.
        </Text>
        <div className="grid gap-4 sm:grid-cols-3 [&>*]:min-w-0">
          <Input className="w-full" label="Currency" placeholder="USD" {...field('currency')} />
          <Input className="w-full" label="Per core a month" placeholder="2.00" {...field('cpuCoreMonth')} />
          <Input className="w-full" label="Per GB memory a month" placeholder="1.00" {...field('memoryGbMonth')} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Window in days (1 to 7)" {...field('windowDays')} />
          <Input className="w-full" label="Coverage needed, %" {...field('minCoverage')} />
        </div>
        <Footer error={error} pending={pending} label="Save" onClose={onClose} />
      </form>
    </Modal>
  )
}

function BillDialog({ bill, onClose, onSaved }: { bill: { uuid: string; name: string; value: string; currency: string }; onClose: () => void; onSaved: (report: CostReport) => void }) {
  const [value, setValue] = useState(bill.value)
  const [currency, setCurrency] = useState(bill.currency)
  const { error, pending, submit } = useSubmit(() => call<CostReport>('PATCH', `/costs/servers/${bill.uuid}`, { monthly: value.trim() === '' ? null : value, currency }).then(onSaved), () => {})
  return (
    <Modal title={`${bill.name} monthly bill`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          What the provider charges for this server a month. Leave it empty to forget it; a server the panel ordered then uses its order price.
        </Text>
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Per month" placeholder="17.99" value={value} onChange={(event) => setValue(event.target.value)} />
          <Input className="w-full" label="Currency" value={currency} onChange={(event) => setCurrency(event.target.value.toUpperCase())} />
        </div>
        <Footer error={error} pending={pending} label="Save" onClose={onClose} />
      </form>
    </Modal>
  )
}
