import { InstanceLabels, toggleFavorite, useLabels, exportConfig, copyClient } from './OperatorTools'
import { Badge, Banner, Breadcrumbs, Button, Textarea, Checkbox, Dialog, DropdownMenu, Empty, InlineCopyText, Input, InputGroup, LayerCard, LinkButton, Loader, Meter, Select, Sidebar, Switch, Tabs, Text, Toasty, Tooltip, TooltipProvider, cn, useSidebar } from '@cloudflare/kumo'
import {
  ArrowCounterClockwiseIcon,
  ArrowDownIcon,
  ClipboardTextIcon,
  CircleHalfIcon,
  CaretRightIcon,
  ClockCounterClockwiseIcon,
  DatabaseIcon,
  ListChecksIcon,
  SignOutIcon,
  WrenchIcon,
  ArrowsClockwiseIcon,
  GitBranchIcon,
  CopySimpleIcon,
  ArchiveIcon,
  DownloadSimpleIcon,
  GearIcon,
  LayoutIcon,
  ArrowUpIcon,
  BroomIcon,
  CheckCircleIcon,
  CopyIcon,
  DotsThreeIcon,
  GaugeIcon,
  HeartbeatIcon,
  MagnifyingGlassIcon,
  MoonIcon,
  PlusIcon,
  StackIcon,
  SunIcon,
  TerminalWindowIcon,
  TrashIcon,
  WarningCircleIcon,
  WarningIcon,
  XIcon,
  XCircleIcon,
  PlugsConnectedIcon,
  PowerIcon,
  StopIcon,
  StarIcon,
  TagIcon,
  CalendarBlankIcon,
  FunctionIcon,
  HardDrivesIcon,
  LightningIcon,
  ShieldCheckIcon,
} from '@phosphor-icons/react'
import { type CSSProperties, createContext, type FormEvent, type ReactNode, Suspense, useCallback, useContext, useEffect, useRef, useState, type ComponentProps } from 'react'
import camberdockLogo from './camberdock.svg'
import type { CommandGroup } from './Palette'
import * as theme from './theme'
// Loaded on first use, so the first page needs less to start.
const Palette = lazyPage(() => import('./Palette').then((module) => ({ default: module.Palette })))
const Trends = lazyPage(() => import('./Trends').then((module) => ({ default: module.Trends })))
import { parseDotenv } from '../../shared/dotenv'
import { blockingJob } from '../../shared/jobs'
import { ErrorBoundary, lazyPage } from './resilience'
import { ago, cadence, clock, type Part, type SizingChange, type SizingMode, type BackupEntry, call, type CodeDeploy, stream, type Changelog, type Check, day, type Deploy, downloadBackup, type Limits, mem, type Policy, type Rollout, type StorageView, type FleetEvent, type Instance, type Job, password, recall, size, type State, Unauthorised } from './api'

import { goingWord, isDown, isGoing, powerText } from '../../shared/power'
import { comingUp, downloadText, type Work, workOf } from '../../shared/work'
import { titleOf } from './title'
import { type Domain, type DomainTarget, type DomainTest, HOST_RE, MOST_DOMAINS, ownershipProblem, type RecordFate, type Zone } from '../../shared/domains'
import { flushSync } from 'react-dom'
import { go, useRoute, type Route } from './routes'
import { checkConvex } from './checkConvex'
import { CONVEX_CHANGELOG, convexChanges } from '../../shared/upkeep'
import { heldHeight, Hold, Page, Panel, Reveal, Rows, Sections, toasts, TRENDS_ROOM, PageLoading, ChartLoading, CardLoading, ListLoading, EmptyBerth, History, CopyBlock, CopyButton, JobTime } from './components'
import { UpdateCard, useNewVersion } from './PanelUpdate'
import { SetupLink, SetupSteps } from './SetupSteps'
import { DEEP, Deep, EmptyBerths, Harbour, InstanceStack, scaleOf } from './Harbour'
import { AccessDenied, Unlock } from './SignIn'
import { CapacityCard, FleetMemoryHistory, useFleetMemory, warmOverview } from './FleetMemory'
import { NeedsAttention } from './NeedsAttention'
import { attentionItems, isBackupStale } from './fleetModel'
import { DemoBanner } from './DemoBanner'
import { ServerPicker } from './ServerPicker'
const CloudflareAccess = lazyPage(() => import('./CloudflareAccess').then((module) => ({ default: module.CloudflareAccess })))
const SetupWizard = lazyPage(() => import('./SetupWizard').then((module) => ({ default: module.SetupWizard })))
const TeamView = lazyPage(() => import('./TeamView').then((module) => ({ default: module.TeamView })))
const Audit = lazyPage(() => import('./Audit').then((module) => ({ default: module.Audit })))
const ConnectCard = lazyPage(() => import('./Connect').then((module) => ({ default: module.ConnectCard })))
const Applications = lazyPage(() => import('./Applications'))
const Protection = lazyPage(() => import('./Protection'))
const Schedule = lazyPage(() => import('./Schedule'))
const Monitoring = lazyPage(() => import('./Monitoring'))
const Servers = lazyPage(() => import('./Servers'))
const Rehearsals = lazyPage(() => import('./Rehearsals').then((module) => ({ default: module.Rehearsals })))
const CodeVersions = lazyPage(() => import('./CodeVersions').then((module) => ({ default: module.CodeVersions })))
const Functions = lazyPage(() => import('./Functions'))
const CiDeploy = lazyPage(() => import('./CiDeploy').then((module) => ({ default: module.CiDeploy })))
const TokenSettings = lazyPage(() => import('./TokenSettings').then(module => ({ default: module.TokenSettings })))
const LogsPanel = lazyPage(() => import('./LogsPanel').then(module => ({ default: module.LogsPanel })))

type Modal =
  | { kind: 'create' }
  | { kind: 'automation' }
  | { kind: 'leftover'; prefix: string; bytes: number }
  | { kind: 'emptyTrash'; bytes: number }
  | { kind: 'upgrade'; instance: Instance | null }
  | { kind: 'rebuild' | 'finish' | 'undo' | 'delete' | 'rollback' | 'clone' | 'stop'; instance: Instance }
  | null

// A tag pinned to a commit is 40 characters; the first 10 identify it.
const shortTag = (tag: string) => (/^[0-9a-f]{40}$/.test(tag) ? tag.slice(0, 10) : tag)
const errorsOf = (instance: Instance) => instance.issues.filter((issue) => issue.level === 'error').length
const needsAttention = (instance: Instance) => isDown(instance) || errorsOf(instance) > 0 || Boolean(instance.rebuild)

// setup: the first-run wizard answers instead of the panel. demo: a simulated fleet, no sign-in.
type AuthMode = 'access' | 'password' | 'setup' | 'starting' | 'demo'
const DEMO_KEY = 'camberdock-explore-demo'

// Forms shown inside a page instead of a dialog: no title bar, no Cancel button.
const InlineContext = createContext(false)

// The logo itself is in index.html and shows while this is here.
const Starting = () => (
  <div className="starting" />
)

export function App() {
  const [state, setState] = useState<State | null>(null)
  const [auth, setAuth] = useState<AuthMode | null>(null)
  const [exploring, setExploring] = useState(() => {
    try {
      return sessionStorage.getItem(DEMO_KEY) === '1'
    } catch {
      return false
    }
  })
  const [connectionError, setConnectionError] = useState('')
  const [locked, setLocked] = useState(false)
  const authMode = useRef<AuthMode | null>(null)
  const signedOut = useCallback(() => {
    if (authMode.current === 'access' && renewAccess()) return
    setLocked(true)
  }, [])
  const [live, setLive] = useState(false)
  const [modal, setModal] = useState<Modal>(null)
  const route = useRoute()
  const [mode, setMode] = useState(theme.current)
  const [, setTick] = useState(0)
  const [palette, setPalette] = useState<boolean | null>(null)
  const jobStatus = useRef<Map<number, Job['status']> | null>(null)

  useEffect(() => theme.onModeChange(() => setMode(theme.current())), [])

  const pageName = route.page === 'instance' ? (state?.instances.find((instance) => instance.uuid === route.uuid)?.name ?? '') : route.page === 'overview' ? '' : (NAV.find((item) => item.page === route.page)?.label ?? '')
  const title = titleOf(state, pageName)
  useEffect(() => {
    document.title = title
    return () => void (document.title = 'Camberdock')
  }, [title])

  // How long nothing has been heard, once that is long enough to doubt what is on screen.
  const heardAt = useRef(Date.now())
  const [silent, setSilent] = useState(0)
  useEffect(() => {
    heardAt.current = Date.now()
    setSilent(0)
  }, [state])
  useEffect(() => {
    if (live) return setSilent(0)
    const timer = setInterval(() => setSilent(Date.now() - heardAt.current > 12_000 ? Date.now() - heardAt.current : 0), 1000)
    return () => clearInterval(timer)
  }, [live])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setPalette((open) => !open)
      }
    }
    const onOpen = () => setPalette(true)
    window.addEventListener('keydown', onKey)
    window.addEventListener('fleet:palette', onOpen)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('fleet:palette', onOpen)
    }
  }, [])
  // Relative times ("checked 8s ago") keep moving between updates.
  useEffect(() => {
    const timer = setInterval(() => setTick((n) => n + 1), 10_000)
    return () => clearInterval(timer)
  }, [])

  // A job started from any page reports back when it ends, wherever you are by then.
  useEffect(() => {
    if (!state) return
    const first = !jobStatus.current
    const seen = (jobStatus.current ??= new Map())
    for (const job of state.jobs) {
      const before = seen.get(job.id)
      seen.set(job.id, job.status)
      // A job can start and end between two updates, so one first seen already finished counts too.
      if (first || job.status === 'running' || (before !== undefined && before !== 'running')) continue
      const ok = job.status === 'done'
      toasts.add({
        title: `${job.kind} ${ok ? 'finished' : 'failed'}`,
        description: ok ? job.target : (job.log.at(-1)?.slice(9) ?? job.target),
        variant: ok ? 'success' : 'error',
        timeout: ok ? 6000 : 0,
        actions: [{ children: 'View log', onClick: () => go(`/jobs/${job.id}`) }],
      })
    }
  }, [state])

  const refresh = useCallback(async () => {
    try {
      setState(await call<State>('GET', '/state'))
      setConnectionError('')
    } catch (error) {
      if (error instanceof Unauthorised) signedOut()
      else setConnectionError((error as Error).message)
    }
  }, [signedOut])

  useEffect(() => {
    fetch('/api/auth')
      .then((res) => res.json())
      .then(({ mode, address }) => {
        setAddress(address ?? '')
        authMode.current = mode
        setAuth(mode)
        setLocked(mode === 'password' && !password.get())
      })
      .catch(() => setAuth('password'))
  }, [])

  const [address, setAddress] = useState('')
  // Before setup there is no fleet to watch, unless the demo is being explored.
  const waiting = !auth || auth === 'starting' || (auth === 'setup' && !exploring)
  const explore = (on: boolean) => {
    try {
      if (on) sessionStorage.setItem(DEMO_KEY, '1')
      else sessionStorage.removeItem(DEMO_KEY)
    } catch {}
    setExploring(on)
    if (!on) setState(null)
  }
  useEffect(() => {
    if (auth !== 'starting') return
    const timer = setTimeout(() => location.reload(), 2000)
    return () => clearTimeout(timer)
  }, [auth])

  const updateWaiting = useNewVersion(state?.update?.current)

  // Changes arrive as a live stream; polling only fills in while the stream is down.
  useEffect(() => {
    if (locked || waiting) return
    const controller = new AbortController()
    let retry: ReturnType<typeof setTimeout>
    const connect = async () => {
      const at = Date.now()
      try {
        await stream((next) => {
          setLive(true)
          setState(next)
        }, controller.signal)
        // The panel ends a stream now and then to see who is there. That is no interruption.
        if (!controller.signal.aborted && Date.now() - at > 30_000) return void connect()
      } catch (error) {
        if (error instanceof Unauthorised) return signedOut()
      }
      setLive(false)
      if (!controller.signal.aborted) retry = setTimeout(connect, 5000)
    }
    connect()
    refresh()
    return () => {
      controller.abort()
      clearTimeout(retry)
    }
  }, [locked, waiting, refresh])

  useEffect(() => {
    if (locked || waiting || live) return
    const timer = setInterval(refresh, 4000)
    return () => clearInterval(timer)
  }, [locked, waiting, live, refresh])

  // The overview is drawn once its slower parts are in too, or after a moment without them, so they don't push
  // the instance list around. A page already on screen never goes back to waiting.
  const [warm, setWarm] = useState(false)
  const drawn = useRef(false)
  useEffect(() => {
    if (locked || waiting) return
    const timer = setTimeout(() => setWarm(true), 1200)
    warmOverview().then(() => setWarm(true))
    return () => clearTimeout(timer)
  }, [locked, waiting])

  const toggleMode = () => theme.choose(mode === 'dark' ? 'light' : 'dark')

  if (auth === 'setup' && !exploring) return <Suspense fallback={<Starting />}><SetupWizard onDemo={() => explore(true)} /></Suspense>
  if (locked) return auth === 'access' ? <AccessDenied address={address} /> : <Unlock onDone={(next) => { setState(next); setLocked(false) }} />
  if (!state && connectionError) return <p role="alert" className="p-6">{connectionError}</p>
  if (!state || (route.page === 'overview' && !warm && !drawn.current)) return <Starting />
  drawn.current = true

  if (state.role === 'viewer' || state.role === 'operator') return <Suspense fallback={<Starting />}><TeamView state={state} /></Suspense>
  const { instances, jobs, settings } = state
  const loading = (page: ComponentProps<typeof PageLoading>['page']) => <PageLoading page={page} rows={Math.min(8, instances.filter((i) => !i.stopped).length)} />
  const running = jobs.find((job) => job.status === 'running')
  const busy = Boolean(running)
  const behind = instances.filter((i) => i.updateAvailable && !i.stopped)
  const close = () => {
    setModal(null)
    refresh()
  }
  // A job started from a page stays on that page; the running-job bar and Jobs show its progress.
  const started = (what: string) => () => {
    toasts.add({ title: what, description: 'Its progress shows at the top of the page.' })
    close()
  }
  const deployFunctions = async (instance: Instance, sha?: string) => {
    if (!instance.code) return go(`/i/${instance.uuid}/code`)
    try {
      await call('POST', `/instances/${instance.uuid}/deploy`, sha ? { sha } : {})
      toasts.add({ title: `Deploying functions to ${instance.name}`, description: 'Its progress shows at the top of the page.' })
    } catch (error) {
      toasts.add({ title: 'The deploy did not start', description: (error as Error).message, variant: 'error' })
    }
  }
  const restart = (instance: Instance) =>
    call('POST', `/instances/${instance.uuid}/restart`).then(
      () => toasts.add({ title: `Restarting ${instance.name}`, description: 'It should answer again within a minute.' }),
      (error: Error) => toasts.add({ title: 'Restart failed', description: error.message, variant: 'error' }),
    )
  const resize = (instance: Instance) =>
    call('POST', `/instances/${instance.uuid}/resize`).then(
      () => toasts.add({ title: `Resizing ${instance.name}`, description: 'It restarts once with the new limits.' }),
      (error: Error) => toasts.add({ title: 'The resize did not start', description: error.message, variant: 'error' }),
    )
  const actions: InstanceActions = { show: setModal, deploy: deployFunctions, restart, resize, refresh }
  const current = route.page === 'instance' ? instances.find((instance) => instance.uuid === route.uuid) : undefined

  const commands: CommandGroup[] = [
    { id: 'instances', label: 'Instances', items: instances.map((instance) => ({ id: `go-${instance.uuid}`, title: instance.name, hint: instance.stopped ? 'stopped' : instance.url?.replace(/^https?:\/\//, ''), icon: <StackIcon />, run: () => go(`/i/${instance.uuid}`) })) },
    {
      id: 'fleet',
      label: 'Fleet',
      items: [
        { id: 'new', title: 'New instance', icon: <PlusIcon />, run: () => setModal({ kind: 'create' }) },
        { id: 'upgrade-all', title: 'Upgrade all', icon: <ArrowUpIcon />, run: () => setModal({ kind: 'upgrade', instance: null }) },
        { id: 'automation', title: 'Automation', icon: <LightningIcon />, run: () => setModal({ kind: 'automation' }) },
        ...NAV.map((item) => ({ id: `nav-${item.path}`, title: `Go to ${item.label}`, icon: <item.icon />, run: () => go(item.path) })),
        { id: 'mode', title: mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode', icon: mode === 'dark' ? <SunIcon /> : <MoonIcon />, run: toggleMode },
        ...(theme.chosen() ? [{ id: 'mode-system', title: 'Follow the system light or dark setting', icon: <CircleHalfIcon />, run: () => theme.choose(null) }] : []),
      ],
    },
    {
      id: 'actions',
      label: 'Instance actions',
      items: instances
        .filter((instance) => !instance.stopped)
        .flatMap((instance) => [
          { id: `deploy-${instance.uuid}`, title: `Deploy functions to ${instance.name}`, hint: instance.code ? instance.code.branch : 'link a repo', icon: <GitBranchIcon />, run: () => deployFunctions(instance) },
          { id: `upgrade-${instance.uuid}`, title: `Upgrade ${instance.name}`, icon: <ArrowUpIcon />, run: () => setModal({ kind: 'upgrade', instance }) },
          ...(settings.dashboard ? [{ id: `dash-${instance.uuid}`, title: `Open dashboard for ${instance.name}`, icon: <LayoutIcon />, run: () => openDashboard(instance) }] : []),
          { id: `export-${instance.uuid}`, title: `Export settings for ${instance.name}`, icon: <DownloadSimpleIcon />, run: () => exportConfig(instance) },
          ...(['next', 'expo', 'vite'] as const).map(target => ({ id: `copy-${target}-${instance.uuid}`, title: `Copy ${target} client variable for ${instance.name}`, icon: <CopyIcon />, run: () => copyClient(instance, target) })),
          { id: `logs-${instance.uuid}`, title: `Logs of ${instance.name}`, icon: <TerminalWindowIcon />, run: () => go(`/i/${instance.uuid}/logs`) },
          { id: `backups-${instance.uuid}`, title: `Backups of ${instance.name}`, icon: <ArchiveIcon />, run: () => go(`/i/${instance.uuid}/backups`) },
          { id: `settings-${instance.uuid}`, title: `Settings for ${instance.name}`, icon: <GearIcon />, run: () => go(`/i/${instance.uuid}/settings`) },
          { id: `restart-${instance.uuid}`, title: `Restart ${instance.name}`, icon: <ArrowsClockwiseIcon />, run: () => restart(instance) },
          ...(instance.sizing?.plan && instance.sizing.mode !== 'auto' ? [{ id: `resize-${instance.uuid}`, title: `Apply the suggested size to ${instance.name}`, hint: instance.sizing.plan.changes.map(describeSizing).join(', '), icon: <GaugeIcon />, run: () => resize(instance) }] : []),
        ]),
    },
  ]

  return (
    <TooltipProvider>
      <Toasty toastManager={toasts}>
        {palette !== null && (
          <Suspense fallback={null}>
            <Palette groups={commands} open={palette} onOpenChange={setPalette} />
          </Suspense>
        )}
        <Sidebar.Provider defaultOpen collapsible="icon" mobileBreakpoint={900} className="min-h-dvh" style={{ '--sidebar-bg': 'var(--deep)', '--sidebar-active-bg': 'rgb(255 255 255 / .09)' } as CSSProperties}>
          <FleetSidebar state={state} route={route} live={live} mode={mode} onMode={toggleMode} onAutomation={() => setModal({ kind: 'automation' })} waiting={updateWaiting} onChanged={refresh} />
          <div className="flex min-w-0 flex-1 flex-col">
            <TopBar route={route} current={current} running={running} more={jobs.filter((job) => job.status === 'running').length - 1} silent={silent} onRetry={refresh} onCreate={() => setModal({ kind: 'create' })} busy={busy} />
            <main aria-busy={silent > 0} className={cn(silent > 0 && 'opacity-55', 'transition-opacity duration-500 mx-auto w-full max-w-6xl flex-1 px-4 pb-[calc(6rem+env(safe-area-inset-bottom))] pt-5 sm:px-6 lg:px-8')}>
              <ErrorBoundary resetKey={window.location.hash}>
              {(auth === 'demo' || auth === 'setup') && <DemoBanner onExit={auth === 'setup' ? () => explore(false) : undefined} />}
              {state.error && <Banner className="mb-5" variant="error" icon={<WarningCircleIcon weight="fill" />} title="Cannot reach Coolify" description={state.error} />}
              <div key={route.page === 'instance' ? route.uuid : route.page} className="page-in">
              {route.page === 'overview' && <OverviewPage state={state} busy={busy} show={setModal} actions={actions} />}
              {route.page === 'instance' &&
                (current ? (
                  <InstancePage instance={current} jobs={jobs} tab={route.tab} busy={Boolean(blockingJob(jobs, [current.uuid]))} fleetBusy={busy} settings={settings} latest={state.latest} updateError={state.updateError} hostMemory={state.host?.memory ?? null} actions={actions} />
                ) : (
                  <LayerCard>
                    <Empty icon={<EmptyBerth />} title="That instance is not here" description="It may have been deleted or renamed in Coolify." contents={<LinkButton href="#/">Back to instances</LinkButton>} />
                  </LayerCard>
                ))}
              {route.page === 'applications' && <Suspense fallback={loading('applications')}><Applications state={state} loading={loading('applications')} /></Suspense>}
              {route.page === 'protection' && <Suspense fallback={loading('protection')}><Protection loading={loading('protection')} /></Suspense>}
              {route.page === 'schedule' && <Suspense fallback={loading('schedule')}><Schedule state={state} section={route.focus} loading={loading('schedule')} /></Suspense>}
              {route.page === 'monitoring' && <Suspense fallback={loading('monitoring')}><Monitoring state={state} section={route.focus} loading={loading('monitoring')} /></Suspense>}
              {route.page === 'servers' && <Suspense fallback={loading('servers')}><Servers state={state} section={route.focus} loading={loading('servers')} /></Suspense>}
              {route.page === 'functions' && <Suspense fallback={loading('functions')}><Functions /></Suspense>}
              {route.page === 'jobs' && (
                <Page title="Jobs" description="Long-running tasks, newest first.">
                  {jobs.length ? (
                    <div className="grid gap-4">
                      {jobs.map((job) => (
                        <JobCard key={job.id} job={job} focused={route.focus === String(job.id)} />
                      ))}
                    </div>
                  ) : (
                    <LayerCard>
                      <Empty icon={<EmptyBerth />} title="Nothing has run yet" description="Backups, upgrades and deploys show their progress here." contents={<LinkButton variant="secondary" href="#/schedule">See what is planned</LinkButton>} />
                    </LayerCard>
                  )}
                </Page>
              )}
              {route.page === 'activity' && <ActivityPage state={state} section={route.focus} />}
              {route.page === 'storage' && (
                <StoragePage busy={busy} jobs={jobs.length} onStarted={() => toasts.add({ title: 'Started', description: 'Its progress shows at the top of the page.' })} show={setModal} />
              )}
              {route.page === 'setup' && route.focus === 'sign-in' && (
                <Page title="Sign in as yourself" description="Cloudflare Access asks who someone is before they reach the panel. It takes about two minutes.">
                  <Suspense fallback={<Rows />}><CloudflareAccess /></Suspense>
                </Page>
              )}
              {route.page === 'setup' && route.focus !== 'sign-in' && (
                <Page title="Setup" description="What the panel depends on, tested now.">
                  <SetupSteps steps={state.setup ?? []} onChanged={refresh} />
                  <SetupTab busy={busy} />
                  <Suspense fallback={<Rows />}><TokenSettings /></Suspense>
                </Page>
              )}
              </div>
              </ErrorBoundary>
            </main>
          </div>
        </Sidebar.Provider>

        {modal?.kind === 'create' && <CreateDialog dns={settings.dns} onClose={close} onStarted={started('Creating the instance')} />}
        {modal?.kind === 'upgrade' && <UpgradeDialog prepull={settings.prepull} latest={state.latest} oldest={(modal.instance ? [modal.instance] : behind).flatMap((i) => (i.image ? [i.image] : [])).sort((a, b) => a.built.localeCompare(b.built))[0] ?? null} instance={modal.instance} onClose={close} onStarted={started('Upgrade started')} />}
        {modal?.kind === 'rebuild' && <RebuildDialog instance={modal.instance} onClose={close} onStarted={started('Rebuild started')} />}
        {(modal?.kind === 'finish' || modal?.kind === 'undo') && <ConfirmDialog kind={modal.kind} instance={modal.instance} onClose={close} onStarted={started(modal.kind === 'finish' ? 'Freeing storage' : 'Undoing the rebuild')} />}
        {modal?.kind === 'stop' && <ConfirmDialog kind="stop" instance={modal.instance} onClose={close} onStarted={close} />}
        {modal?.kind === 'delete' && (
          <ConfirmDialog
            kind="delete"
            instance={modal.instance}
            onClose={close}
            onStarted={() => {
              toasts.add({ title: `${modal.instance.name} deleted`, variant: 'success' })
              close()
              go('/')
            }}
          />
        )}
        {modal?.kind === 'rollback' && <RollbackDialog instance={modal.instance} onClose={close} onStarted={started('Rollback started')} />}
        {modal?.kind === 'automation' && <AutomationDialog instances={instances} onClose={close} />}
        {modal?.kind === 'clone' && <CloneDialog dns={settings.dns} instance={modal.instance} onClose={close} onStarted={started('Clone started')} />}
        {modal?.kind === 'leftover' && <LeftoverDialog prefix={modal.prefix} bytes={modal.bytes} onClose={close} onStarted={started('Deleting the folder')} />}
        {modal?.kind === 'emptyTrash' && <EmptyTrashDialog bytes={modal.bytes} onClose={close} onStarted={started('Deleting the trash')} />}
      </Toasty>
    </TooltipProvider>
  )
}

const NAV = [
  { path: '/', page: 'overview', label: 'Instances', icon: StackIcon, group: 'Fleet' },
  { path: '/applications', page: 'applications', label: 'Applications', icon: LayoutIcon, group: 'Fleet' },
  { path: '/servers', page: 'servers', label: 'Servers', icon: HardDrivesIcon, group: 'Fleet' },
  { path: '/functions', page: 'functions', label: 'Functions', icon: FunctionIcon, group: 'Operations' },
  { path: '/monitoring', page: 'monitoring', label: 'Monitoring', icon: HeartbeatIcon, group: 'Operations' },
  { path: '/protection', page: 'protection', label: 'Protection', icon: ShieldCheckIcon, group: 'Operations' },
  { path: '/schedule', page: 'schedule', label: 'Schedule', icon: CalendarBlankIcon, group: 'Operations' },
  { path: '/storage', page: 'storage', label: 'Storage', icon: DatabaseIcon, group: 'Operations' },
  { path: '/jobs', page: 'jobs', label: 'Jobs', icon: ListChecksIcon, group: 'Operations' },
  { path: '/activity', page: 'activity', label: 'Activity', icon: ClockCounterClockwiseIcon, group: 'Panel' },
  { path: '/setup', page: 'setup', label: 'Setup', icon: WrenchIcon, group: 'Panel' },
] as const
const NAV_GROUPS = ['Fleet', 'Operations', 'Panel'] as const

const toneOf = (instance: Instance) => (isGoing(instance) ? 'going' : instance.stopped ? 'idle' : !instance.health.ok ? 'bad' : errorsOf(instance) ? 'warn' : 'good')

function StatusDot({ instance }: { instance: Instance }) {
  const tone = toneOf(instance)
  if (tone === 'going') return <span className="size-2.5 shrink-0 rounded-full border-2 border-kumo-success border-t-transparent motion-safe:animate-spin" role="img" aria-label={goingWord(instance.power!)} />
  return tone === 'idle' ? <span className="size-2.5 shrink-0 rounded-full bg-kumo-recessed ring-1 ring-kumo-line" aria-label="Stopped" /> : <Dot tone={tone} pulse={tone === 'bad'} />
}

const healthWord = (instance: Instance) => {
  const tone = toneOf(instance)
  if (tone === 'going') return goingWord(instance.power!).toLowerCase()
  return { good: 'healthy', warn: 'needs attention', bad: 'not responding', idle: 'stopped' }[tone]
}

const initials = (name: string) => {
  const [first = '', second] = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  return second ? [...first][0]! + [...second][0]! : [...first].slice(0, 2).join('')
}

function InstanceMark({ instance }: { instance: Instance }) {
  return (
    <span className="relative grid size-4 shrink-0 place-items-center">
      <span className="grid group-data-[state=collapsed]/sidebar:hidden"><StatusDot instance={instance} /></span>
      <span className="absolute -inset-1 hidden place-items-center rounded-md bg-white/8 group-hover/menu-button:bg-transparent group-data-[active]/menu-button:bg-transparent group-data-[state=collapsed]/sidebar:grid">
        <span aria-hidden className={cn('text-[10px]/none font-semibold tracking-wide uppercase', instance.stopped ? 'text-kumo-subtle' : 'text-kumo-default')}>{initials(instance.name)}</span>
        <span className="absolute -right-1 -bottom-0.5 grid scale-75 rounded-full bg-[var(--deep)] ring-2 ring-[var(--deep)]"><StatusDot instance={instance} /></span>
      </span>
    </span>
  )
}

function FleetSidebar({ state, route, live, mode, onMode, onAutomation, waiting, onChanged }: { state: State; route: Route; live: boolean; mode: string; onMode: () => void; onAutomation: () => void; waiting: boolean; onChanged: () => void }) {
  const labels = useLabels()
  const { isMobile, setOpenMobile } = useSidebar()
  useEffect(() => {
    if (isMobile) setOpenMobile(false)
  }, [route, isMobile, setOpenMobile])
  const running = state.jobs.filter((job) => job.status === 'running').length
  return (
    <Sidebar {...DEEP} className={cn('text-kumo-default', !isMobile && 'sticky top-0 h-dvh! self-start')}>
      <Sidebar.Header className="px-2.5 transition-[padding] group-data-[state=collapsed]/sidebar:px-2">
        <a href="#/" className="flex min-w-0 items-center gap-2.5 rounded-md px-1 py-1 outline-none focus-visible:ring-2 focus-visible:ring-kumo-brand">
          <img src={camberdockLogo} alt="" className="size-8 max-w-none shrink-0 rounded-lg ring-1 ring-white/15" />
          <span className="truncate text-[15px] font-semibold tracking-tight">Camberdock</span>
          <Tooltip content={live ? 'Live: changes appear as they happen' : 'Reconnecting'} render={<span className={cn('ml-auto size-2 shrink-0 rounded-full', live ? 'bg-kumo-success' : 'bg-kumo-warning')} aria-label={live ? 'Live' : 'Reconnecting'} />} />
        </a>
      </Sidebar.Header>
      <Sidebar.Content>
        {NAV_GROUPS.map((group) => (
          <Sidebar.Group key={group}>
            <Sidebar.GroupLabel>{group}</Sidebar.GroupLabel>
            <Sidebar.Menu>
              {NAV.filter((item) => item.group === group).map((item) => (
                <Sidebar.MenuButton key={item.path} size="sm" href={`#${item.path}`} icon={item.icon} tooltip={item.label} active={route.page === item.page}>
                  {item.label}
                  {item.page === 'jobs' && running > 0 && <Sidebar.MenuBadge>{running}</Sidebar.MenuBadge>}
                </Sidebar.MenuButton>
              ))}
              {group === 'Panel' && (
                <Sidebar.MenuButton size="sm" icon={LightningIcon} tooltip="Automation" onClick={onAutomation}>
                  Automation
                </Sidebar.MenuButton>
              )}
            </Sidebar.Menu>
          </Sidebar.Group>
        ))}
        {state.instances.length > 0 && (
          <Sidebar.Group>
            <Sidebar.GroupLabel>Instances</Sidebar.GroupLabel>
            <Sidebar.Menu>
              {[...state.instances]
                .sort((a, b) => Number(!!labels.get(b.uuid)?.favorite) - Number(!!labels.get(a.uuid)?.favorite) || Number(a.stopped) - Number(b.stopped) || a.name.localeCompare(b.name))
                .map((instance) => (
                  <Sidebar.MenuButton key={instance.uuid} size="sm" href={`#/i/${instance.uuid}`} tooltip={`${instance.name}: ${healthWord(instance)}`} active={route.page === 'instance' && route.uuid === instance.uuid} icon={<InstanceMark instance={instance} />}>
                    <span className={cn('truncate', instance.stopped && 'text-kumo-subtle')}>{instance.name}</span>
                  </Sidebar.MenuButton>
                ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        )}
      </Sidebar.Content>
      <UpdateCard update={state.update} waiting={waiting} onChanged={onChanged} />
      <SetupLink steps={state.setup ?? []} />
      <Sidebar.Footer className="group-not-data-[state=collapsed]/sidebar:px-3.5">
        <div className="flex w-full min-w-0 items-center gap-1 group-data-[state=collapsed]/sidebar:justify-center">
          <span className="min-w-0 pl-2 flex-1 truncate text-sm text-kumo-subtle group-data-[state=collapsed]/sidebar:hidden">{state.user ?? (live ? 'Live' : 'Reconnecting')}</span>
          <Tooltip content={mode === 'dark' ? 'Light mode' : 'Dark mode'} render={<Button variant="ghost" size="sm" shape="square" icon={mode === 'dark' ? <SunIcon /> : <MoonIcon />} aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} onClick={onMode} />} />
          {state.user && !state.settings.oidc && <Tooltip content="Sign out" render={<LinkButton variant="ghost" size="sm" shape="square" href="/cdn-cgi/access/logout" aria-label="Sign out" className="group-data-[state=collapsed]/sidebar:hidden"><SignOutIcon /></LinkButton>} />}
        </div>
      </Sidebar.Footer>
    </Sidebar>
  )
}

function TopBar({ route, current, running, more, busy, silent, onRetry, onCreate }: { silent: number; onRetry: () => void; route: Route; current?: Instance; running?: Job; more: number; busy: boolean; onCreate: () => void }) {
  // The bar slides shut with the job it was showing still in it.
  const last = useRef(running)
  if (running) last.current = running
  const shown = running ?? last.current
  return (
    <header className="sticky top-0 z-20 border-b border-kumo-line bg-kumo-canvas/85 pt-[env(safe-area-inset-top)] backdrop-blur-md">
      <div className="flex h-[57px] items-center gap-2 px-3 sm:px-4">
        <Sidebar.Trigger aria-label="Show or hide the sidebar" />
        <div className="min-w-0 flex-1">
          {route.page === 'instance' && current ? (
            <Breadcrumbs size="sm">
              <Breadcrumbs.Link href="#/">Instances</Breadcrumbs.Link>
              <Breadcrumbs.Separator />
              <Breadcrumbs.Current>{current.name}</Breadcrumbs.Current>
            </Breadcrumbs>
          ) : (
            <span className="bar-title block truncate text-sm font-medium">{NAV.find((item) => item.page === route.page)?.label ?? 'Instances'}</span>
          )}
        </div>
        <Button variant="ghost" icon={<MagnifyingGlassIcon />} aria-label="Search instances and actions" onClick={() => window.dispatchEvent(new Event('fleet:palette'))}>
          <span className="hidden text-kumo-subtle md:inline">Search</span>
          <kbd className="hidden rounded border border-kumo-hairline px-1.5 text-[11px] text-kumo-subtle md:inline">⌘K</kbd>
        </Button>
        <Button variant="secondary" icon={<PlusIcon />} aria-label="New instance" disabled={busy} title={busy ? BUSY : undefined} onClick={onCreate}>
          <span className="hidden sm:inline">New instance</span>
        </Button>
      </div>
      <div className="tray" data-open={silent > 0} role="status">
        <div className="bg-kumo-warning-tint">
          <div className="flex items-center gap-3 border-t border-kumo-hairline px-4 py-1.5 text-sm">
            <Loader size={14} />
            <span className="min-w-0 flex-1 truncate">
              <span className="font-medium">Reconnecting.</span> <span className="tabular-nums text-kumo-subtle" aria-live="off">Last updated {silent >= 60_000 ? `${Math.floor(silent / 60_000)} min` : `${Math.round(silent / 1000)} s`} ago</span>
            </span>
            <Button size="sm" variant="ghost" tabIndex={silent ? undefined : -1} onClick={onRetry}>
              Try now
            </Button>
          </div>
        </div>
      </div>
      <div className="tray" data-open={Boolean(running)}>
        {shown && (
          <a href="#/jobs" tabIndex={running ? undefined : -1} className="block bg-kumo-tint transition-colors hover:bg-kumo-recessed">
            <div className="flex items-center gap-3 border-t border-kumo-hairline px-4 py-2 text-sm">
              <Loader size={14} />
              <span className="shrink-0 font-medium">
                {shown.kind}
                <span className="hidden sm:inline">: {shown.target}</span>
                {more > 0 && <span className="text-kumo-subtle"> +{more}</span>}
              </span>
              <span key={shown.log.length} className="swap min-w-0 flex-1 truncate font-mono text-xs text-kumo-subtle">
                {downloadText(shown) ?? shown.log.at(-1)?.slice(10) ?? 'Starting...'}
              </span>
              <span className="hidden shrink-0 text-xs text-kumo-subtle md:inline"><JobTime job={shown} download={false} /></span>
              <CaretRightIcon size={14} className="shrink-0 text-kumo-subtle" />
            </div>
          </a>
        )}
      </div>
    </header>
  )
}

type ListFilter = 'all' | 'attention' | 'running' | 'stopped'
type ListSort = 'attention' | 'name' | 'memory'
const FILTER_KEY = 'camberdock-instance-filter'
const SORTS: Record<ListSort, string> = { attention: 'Needs attention first', name: 'Name', memory: 'Memory in use' }

function storedFilter(): ListFilter {
  try {
    const saved = localStorage.getItem(FILTER_KEY)
    if (saved === 'all' || saved === 'running' || saved === 'stopped') return saved
    // The earlier "Hide stopped" switch carries over.
    return localStorage.getItem('camberdock-hide-stopped') === '1' ? 'running' : 'all'
  } catch {
    return 'all'
  }
}

function OverviewPage({ state, busy, show, actions }: { state: State; busy: boolean; show: (modal: Modal) => void; actions: InstanceActions }) {
  const { instances, settings } = state
  const busyOn = (uuid: string) => Boolean(blockingJob(state.jobs, [uuid]))
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ListFilter>(storedFilter)
  const [sort, setSort] = useState<ListSort>('attention')
  const choose = (next: ListFilter) => {
    setFilter(next)
    try {
      // Attention is a passing look, not a preference, so it is not remembered.
      if (next !== 'attention') localStorage.setItem(FILTER_KEY, next)
    } catch {}
  }
  const fleetMemory = useFleetMemory()
  const stopped = instances.filter((i) => i.stopped).length
  // The Stopped tab is gone when nothing is stopped. The stored choice stays.
  const current = filter === 'stopped' && !stopped ? 'all' : filter
  const active = instances.length - stopped
  const down = instances.filter(isDown).length
  const going = instances.filter((i) => isGoing(i))
  // One that is stopping or starting is told apart by that, not counted as running or stopped.
  const goingText = going.length === 1 ? `${going[0].name} is ${goingWord(going[0].power!).toLowerCase()}` : `${going.length} instances are ${new Set(going.map((i) => i.power!.verb)).size === 1 ? goingWord(going[0].power!).toLowerCase() : 'stopping or starting'}`
  const problems = instances.reduce((n, i) => n + errorsOf(i), 0)
  const behind = instances.filter((i) => i.updateAvailable && !i.stopped)
  const latencies = instances.flatMap((i) => (i.health.ok && i.health.latencyMs != null ? [i.health.latencyMs] : [])).sort((a, b) => a - b)
  const reclaimable = instances.reduce((n, i) => n + (i.rebuild?.bytes ?? 0), 0)
  const backups = instances.flatMap((i) => (!i.stopped && i.backup ? [i.backup] : []))
  const backedUp = backups.filter((backup) => !isBackupStale(backup, Date.now())).length
  const backingUp = backups.some((backup) => backup.running)
  const upcoming = backups.flatMap((backup) => (backup.nextAt ? [backup.nextAt] : []))
  const nextBackup = upcoming.length ? Math.min(...upcoming) : 0
  const labels = useLabels()
  const attention = attentionItems({
    now: Date.now(),
    instances,
    alerts: fleetMemory.memory?.settings.alerts ? fleetMemory.memory.alerts : [],
    forecasts: (fleetMemory.memory?.instances ?? []).flatMap((view) =>
      (['backend', 'postgres'] as const).flatMap((part) => {
        const days = view.forecast[part]?.daysToFull
        return days == null || view.stopped ? [] : [{ uuid: view.uuid, name: view.name, part, daysToFull: days }]
      }),
    ),
    overcommit: state.host?.memory != null ? Math.max(0, state.host.memoryLimits - state.host.memory) : 0,
  })
  const flagged = new Set(attention.flatMap((item) => (item.uuid ? [item.uuid] : [])))
  const flaggedOrDown = (i: Instance) => needsAttention(i) || flagged.has(i.uuid)
  const counts: Record<ListFilter, number> = { all: instances.length, attention: instances.filter(flaggedOrDown).length, running: active, stopped }
  const shown = [...instances]
    .sort(
      (a, b) =>
        (sort === 'memory' ? (b.usage?.memory ?? -1) - (a.usage?.memory ?? -1) : 0) ||
        (sort === 'attention' ? Number(a.stopped) - Number(b.stopped) || Number(flaggedOrDown(b)) - Number(flaggedOrDown(a)) : 0) ||
        Number(!!labels.get(b.uuid)?.favorite) - Number(!!labels.get(a.uuid)?.favorite) ||
        a.name.localeCompare(b.name),
    )
    .filter((i) => (current === 'attention' ? flaggedOrDown(i) : current === 'running' ? !i.stopped : current === 'stopped' ? i.stopped : true))
    .filter((i) => `${i.name} ${i.url ?? ''} ${labels.get(i.uuid)?.tags.join(' ') ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  const list = useRef<HTMLElement>(null)
  const showAttention = () => {
    setQuery('')
    setFilter('attention')
    list.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }
  const downNames = instances.filter(isDown).map((i) => i.name)
  const coming = comingUp(state.jobs, instances)
  const headline = coming.length && !down ? `${coming[0].makes} is on its way` : !instances.length ? 'Your harbour is empty' : down === 1 ? `${downNames[0]} is not answering` : down ? `${down} instances are not answering` : going.length ? goingText : !active ? 'Everything is stopped' : attention.length ? `All answering, ${attention.length === 1 ? 'one thing' : `${attention.length} things`} to look at` : 'Everything is answering'
  const summary = coming.length && !instances.length ? 'Its layers dock here once it answers.' : !instances.length ? settings.dns ? 'Create your first Convex here.' : 'Create your first Convex. It needs nothing but a name.' : `${going.length === 1 && (going[0].power!.by || going[0].power!.via === 'auto') ? `${powerText(going[0].power!)}. ` : ''}${active - going.filter((i) => !i.stopped).length} running${stopped ? `, ${stopped} stopped` : ''}.${behind.length ? ` ${behind.length === active ? 'All have' : `${behind.length} ${behind.length === 1 ? 'has' : 'have'}`} an update.` : ''}${attention.length ? '' : ' Nothing needs you.'}`
  const byUuid = (uuid: string) => instances.find((i) => i.uuid === uuid)

  return (
    <div className="grid min-w-0 gap-6 [&>*]:min-w-0">
      <Deep className="px-5 pt-6 sm:px-8 sm:pt-8">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
          <div className="min-w-0 max-w-xl">
            <h1 className="text-[1.75rem] leading-[1.12] font-semibold tracking-[-0.025em] text-balance sm:text-[2.125rem]">{headline}</h1>
            <p className="mt-2 text-pretty text-white/65">{summary}</p>
          </div>
          {behind.length > 0 && (
          <Button icon={<ArrowUpIcon />} variant="primary" disabled={busy} title={busy ? BUSY : undefined} onClick={() => show({ kind: 'upgrade', instance: null })}>
            Upgrade {behind.length === active ? 'all' : behind.length}
          </Button>
        )}
        </div>
        {!instances.length && !coming.length && (
          <div className="pb-8">
            <Button className="mt-6" variant="primary" icon={<PlusIcon />} onClick={() => show({ kind: 'create' })}>
              New instance
            </Button>
            <EmptyBerths />
          </div>
        )}
        {(instances.length > 0 || coming.length > 0) && (
          <div className={cn('mt-6', !instances.length && 'pb-6')}>
            <Harbour jobs={state.jobs} instances={[...instances].sort((a, b) => Number(isDown(b)) - Number(isDown(a)) || Number(isGoing(b)) - Number(isGoing(a)) || Number(a.stopped) - Number(b.stopped) || (b.usage?.memory ?? 0) - (a.usage?.memory ?? 0))} />
          </div>
        )}
        {instances.length > 0 && (
          <div className="-mx-5 mt-4 border-t border-white/10 sm:-mx-8">
            <Figures
              items={[
                { label: 'Answering', value: active ? `${active - down - going.filter((i) => !i.stopped && !i.health.ok).length}/${active}` : '0', tone: down ? 'bad' : active && !going.length ? 'good' : undefined, hint: going.length ? `${going.length} ${going.length === 1 ? goingWord(going[0].power!).toLowerCase() : 'changing'}` : settings.autofix ? 'Restarted if down' : 'Restarts are off', onClick: down ? showAttention : undefined },
                { label: 'Problems', value: String(problems), tone: problems ? 'bad' : undefined, hint: problems ? 'Show them' : 'All clear', onClick: problems ? showAttention : undefined },
                ...(backups.length
                  ? [{ label: 'Backups', value: backingUp ? 'Running' : `${backedUp}/${backups.length}`, tone: backingUp || backedUp === backups.length ? undefined : ('bad' as const), hint: backingUp ? 'Backing up now' : nextBackup ? `Next ${clock(nextBackup)}` : 'No schedule', onClick: () => go('/protection') }]
                  : []),
                ...(behind.length ? [{ label: 'Updates', value: String(behind.length), hint: state.latest ? `Built ${day(state.latest.built)}` : 'Newer image', onClick: busy ? undefined : () => show({ kind: 'upgrade', instance: null }) }] : []),
                reclaimable
                  ? { label: 'To free', value: size(reclaimable), hint: 'Finish the rebuild', onClick: () => go(`/i/${instances.find((i) => i.rebuild)!.uuid}`) }
                  : { label: 'Response', value: latencies.length ? `${latencies[Math.floor(latencies.length / 2)]} ms` : 'No data', hint: latencies.length ? `Slowest ${latencies.at(-1)} ms` : `Every ${settings.checkSeconds}s` },
              ]}
            />
          </div>
        )}
      </Deep>

      {attention.length > 0 && (
        <NeedsAttention
          items={attention}
          busyOn={busyOn}
          onRestart={(uuid) => byUuid(uuid) && actions.restart(byUuid(uuid)!)}
          onResize={(uuid) => byUuid(uuid) && actions.resize(byUuid(uuid)!)}
          onDone={actions.refresh}
        />
      )}

      {instances.length > 0 && (
        <section ref={list} className="grid scroll-mt-24 gap-3" aria-label="Instances">
          <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-x-4 sm:gap-y-3">
            <InputGroup className="w-full sm:w-64">
              <InputGroup.Addon>
                <MagnifyingGlassIcon size={14} />
              </InputGroup.Addon>
              <InputGroup.Input type="search" aria-label="Filter instances" placeholder="Name, address or tag" value={query} onChange={(event) => setQuery(event.target.value)} />
            </InputGroup>
            <div className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0">
              <Tabs
                size="sm"
                variant="segmented"
                value={current}
                onValueChange={(value) => choose(value as ListFilter)}
                tabs={(['all', 'attention', 'running', 'stopped'] as const).filter((key) => key !== 'stopped' || stopped > 0).map((key) => ({ value: key, label: `${{ all: 'All', attention: 'Attention', running: 'Running', stopped: 'Stopped' }[key]} ${counts[key]}` }))}
              />
            </div>
            <div className="sm:ml-auto">
              <Select className="w-full sm:w-52" aria-label="Sort instances" value={sort} onValueChange={(value) => setSort(String(value) as ListSort)} items={SORTS} />
            </div>
          </div>
          {shown.length ? (
            <LayerCard className="divide-y divide-kumo-hairline overflow-hidden p-0">
              {shown.map((instance) => (
                <InstanceListRow key={instance.uuid} instance={instance} labels={labels.get(instance.uuid)} work={workOf(instance, state.jobs)} busy={busyOn(instance.uuid)} actions={actions} />
              ))}
            </LayerCard>
          ) : (
            <Quiet text={current === 'attention' && !query ? 'Nothing needs attention.' : 'No instance matches that filter.'} />
          )}
        </section>
      )}

      {fleetMemory.memory && fleetMemory.capacity ? (
        <div className="grid gap-4 [&>*]:min-w-0">
          <CapacityCard memory={fleetMemory.memory} capacity={fleetMemory.capacity} host={state.host} />
          {instances.length > 0 && <FleetMemoryHistory instances={instances} memory={fleetMemory.memory} />}
        </div>
      ) : fleetMemory.unavailable ? (
        state.host && <ServerCard host={state.host} />
      ) : (
        <ChartLoading className="h-72" />
      )}
    </div>
  )
}

function ServerCard({ host }: { host: NonNullable<State['host']> }) {
  const diskFull = Math.round((1 - host.diskFree / host.diskTotal) * 100)
  const total = host.memory
  const used = host.memoryUsed
  const held = Math.max(0, host.memoryLimits - used)
  const over = total != null && host.memoryLimits > total ? host.memoryLimits - total : 0
  const free = total != null ? Math.max(0, total - host.memoryLimits) : 0
  const share = (value: number) => (total ? `${Math.min(100, (value / total) * 100)}%` : '0%')
  const Key = ({ swatch, label, value }: { swatch: string; label: string; value: string }) => (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span className={cn('size-2.5 rounded-[1px]', swatch)} />
      <span className="text-kumo-subtle">{label}</span>
      <span className="tabular-nums">{value}</span>
    </span>
  )
  return (
    <LayerCard className="grid gap-4 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 className="text-sm font-semibold">Server memory</h2>
        <span className={cn('text-xs', diskFull > 90 ? 'text-kumo-danger' : diskFull > 80 ? 'text-kumo-warning' : 'text-kumo-subtle')}>
          {host.cpus != null && <span className="text-kumo-subtle">{host.cpus} CPUs · </span>}
          Disk {diskFull}% full, {size(host.diskFree)} free
        </span>
      </div>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-4xl font-semibold tracking-tight tabular-nums">{mem(used)}</span>
        <span className="text-sm text-kumo-subtle">{total != null ? `of ${mem(total)} in use` : 'in use by instances'}</span>
      </div>
      {total != null && (
        <>
          <div className="flex h-3.5 gap-0.5" role="img" aria-label={`${mem(used)} in use, ${mem(held)} more held by limits, of ${mem(total)}`}>
            <span className="level bg-kumo-success" style={{ width: share(used) }} title={`In use: ${mem(used)}`} />
            <span className={cn('level', over ? 'bg-kumo-warning' : 'bg-kumo-success/40')} style={{ width: share(held) }} title={`Held by limits: ${mem(held)}`} />
            {!over && <span className="min-w-0 flex-1 bg-kumo-fill" title={`Free: ${mem(free)}`} />}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-xs">
            <Key swatch="bg-kumo-success" label="In use" value={mem(used)} />
            <Key swatch={over ? 'bg-kumo-warning' : 'bg-kumo-success/40'} label="Held by limits" value={mem(held)} />
            {!over && <Key swatch="bg-kumo-fill" label="Free" value={mem(free)} />}
          </div>
          {over > 0 && (
            <p className="flex items-start gap-2 text-sm text-kumo-warning">
              <WarningIcon size={16} weight="fill" className="mt-0.5 shrink-0" />
              <span>Limits add up to {mem(over)} more than the server has. If several instances fill up at once, it runs out. Lower a limit in an instance's Settings.</span>
            </p>
          )}
        </>
      )}
    </LayerCard>
  )
}

const RANK = { fail: 0, warn: 1, ok: 2 } as const

function SetupTab({ busy }: { busy: boolean }) {
  const [round, setRound] = useState(0)
  const [checks, setChecks] = useState<Check[] | null>(() => recall<Check[]>('/doctor'))
  const [testing, setTesting] = useState(true)
  const [error, setError] = useState('')
  const [starting, setStarting] = useState('')
  const wasBusy = useRef(busy)
  useEffect(() => {
    setTesting(true)
    call<Check[]>('GET', '/doctor').then((next) => (setChecks(next), setError('')), (problem: Error) => setError(problem.message)).finally(() => setTesting(false))
  }, [round])
  useEffect(() => {
    if (wasBusy.current && !busy) setRound((value) => value + 1)
    wasBusy.current = busy
  }, [busy])
  const act = async (check: Check) => {
    setStarting(check.name)
    try {
      await call('POST', check.action!.path)
      toasts.add({ title: 'Started', description: 'Its progress shows at the top of the page.' })
    } catch (problem) {
      toasts.add({ title: 'Could not start it', description: (problem as Error).message, variant: 'error' })
    } finally {
      setStarting('')
    }
  }
  if (!checks && error)
    return (
      <div className="grid justify-items-start gap-4">
        <Banner className="w-full" variant="error" icon={<WarningCircleIcon weight="fill" />} title="The setup check could not run" description={error} />
        <Button size="sm" icon={<ArrowsClockwiseIcon />} loading={testing} onClick={() => setRound(round + 1)}>
          Check again
        </Button>
      </div>
    )
  if (!checks)
    return (
      <div className="grid gap-4">
        <div className="flex h-7 items-center gap-2">
          <Loader size={14} />
          <Text variant="secondary" size="sm">Testing each thing the panel depends on.</Text>
        </div>
        <ListLoading rows={7} />
      </div>
    )
  const count = (state: Check['state']) => checks.filter((check) => check.state === state).length
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        {error ? (
          // Takes the summary's place, so nothing below moves.
          <span role="alert" className="min-w-0 flex-1 truncate text-sm text-kumo-danger" title={error}>
            The setup check could not run: {error}
          </span>
        ) : (
          <Text variant="secondary" size="sm">
            {count('fail') ? `${count('fail')} to fix. ` : ''}
            {count('warn') ? `${count('warn')} optional. ` : ''}
            {count('ok')} working.
          </Text>
        )}
        <Button size="sm" className="ml-auto" icon={<ArrowsClockwiseIcon />} loading={testing} onClick={() => setRound(round + 1)}>
          Check again
        </Button>
      </div>
      <LayerCard className="divide-y divide-kumo-hairline p-0">
        {[...checks].sort((a, b) => RANK[a.state] - RANK[b.state]).map((check) => (
          <div key={check.name} className="flex items-start gap-3 px-4 py-3 text-sm">
            <span className="mt-0.5 shrink-0">
              {check.state === 'ok' ? <CheckCircleIcon size={18} weight="fill" className="text-kumo-success" /> : check.state === 'warn' ? <WarningIcon size={18} weight="fill" className="text-kumo-warning" /> : <WarningCircleIcon size={18} weight="fill" className="text-kumo-danger" />}
            </span>
            <span className="min-w-0 flex-1 sm:flex sm:gap-3">
            <span className="block font-medium sm:w-40 sm:shrink-0">{check.name}</span>
            <span className="block min-w-0 flex-1">
              <span className="break-words text-kumo-subtle sm:text-kumo-default">{check.detail}</span>
              {check.fix && <span className="mt-0.5 block break-words text-kumo-subtle">{check.fix}</span>}
              {check.action && (
                <Button size="sm" className="mt-2" loading={starting === check.name} disabled={busy} title={busy ? 'Another job is running' : undefined} onClick={() => act(check)}>
                  {check.action.label}
                </Button>
              )}
            </span>
            </span>
          </div>
        ))}
      </LayerCard>
    </div>
  )
}

async function openDashboard(instance: Instance) {
  // Opened before the request so the browser treats it as the click's own tab, not a popup.
  const tab = window.open('', '_blank')
  try {
    const { url } = await call<{ url: string }>('POST', `/instances/${instance.uuid}/dashboard`)
    if (tab) tab.location.href = url
  } catch (error) {
    tab?.close()
    toasts.add({ title: 'Could not open the dashboard', description: (error as Error).message, variant: 'error' })
  }
}

function Dot({ tone, pulse }: { tone: 'good' | 'warn' | 'bad'; pulse?: boolean }) {
  const color = tone === 'bad' ? 'bg-kumo-danger' : tone === 'warn' ? 'bg-kumo-warning' : 'bg-kumo-success'
  return (
    <span className="relative flex size-2.5 shrink-0">
      {pulse && <span className={cn('absolute inline-flex size-full rounded-full opacity-60 motion-safe:animate-ping', color)} />}
      <span className={cn('relative inline-flex size-2.5 rounded-full', color)} />
    </span>
  )
}

type Figure = { label: string; value: string; hint: string; tone?: 'good' | 'bad'; onClick?: () => void }

function Figures({ items }: { items: Figure[] }) {
  // On a phone the cells wrap into rows of two or three, so labels and values are never cut off.
  const span = (index: number) => (items.length === 4 ? 'col-span-3' : items.length === 5 && index > 2 ? 'col-span-3' : 'col-span-2')
  const wide = items.length > 4 ? 'sm:grid-cols-5' : items.length > 3 ? 'sm:grid-cols-4' : 'sm:grid-cols-3'
  return (
      <div className={cn('grid grid-cols-6 gap-px bg-white/10', wide)}>
        {items.map(({ label, value, hint, tone, onClick }, index) => {
          const body = (
            <>
              <span className="block truncate text-xs text-white/60">{label}</span>
              <span className={cn('mt-1 block truncate text-xl font-semibold tracking-tight tabular-nums transition-colors sm:text-2xl', tone === 'bad' && 'text-[#ffb3a8]', tone === 'good' && 'text-[#8ef5cb]')}>{value}</span>
              <span className="mt-0.5 block text-xs text-white/60 sm:truncate">{hint}</span>
            </>
          )
          const cell = cn('block min-w-0 bg-[var(--deep)] px-3.5 py-3.5 text-left sm:col-span-1 sm:px-6 sm:first:pl-8', span(index))
          return onClick ? (
            <button key={label} type="button" onClick={onClick} className={cn(cell, 'outline-none transition-colors hover:bg-[#17353c] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#8ef5cb]')}>
              {body}
            </button>
          ) : (
            <div key={label} className={cell}>
              {body}
            </div>
          )
        })}
      </div>
  )
}

const Quiet = ({ text }: { text: string }) => (
  <LayerCard className="p-10 text-center">
    <Text variant="secondary">{text}</Text>
  </LayerCard>
)

type InstanceActions = { show: (modal: Modal) => void; deploy: (instance: Instance, sha?: string) => void; restart: (instance: Instance) => void; resize: (instance: Instance) => void; refresh: () => void }

// While it is under way, as long as it is stopped, and for half an hour after.
const showsPower = ({ power, stopped }: Instance) => Boolean(power && (power.going ? isGoing({ power }) : stopped ? power.verb === 'stop' : Date.now() - power.at < 30 * 60_000))
const PowerWords = ({ instance: { power } }: { instance: Instance }) => (
  <>
    {powerText(power!)}
    {power!.going ? '' : `, ${ago(power!.at)}`}
  </>
)
const PowerLine = ({ instance }: { instance: Instance }) => (
  <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-kumo-subtle">
    <PowerIcon size={12} className="shrink-0" />
    <span className="truncate"><PowerWords instance={instance} /></span>
  </span>
)

function WorkLine({ work: { word, job } }: { work: Work }) {
  return (
    <span className="mt-1 flex min-w-0 items-center gap-1.5 text-xs text-kumo-subtle">
      <Loader size={12} />
      <span className="truncate">{job ? <>{job.by ? `Started by ${job.by}` : word} · <JobTime job={job} /></> : word}</span>
    </span>
  )
}

function InstanceListRow({ instance, labels, work, busy, actions }: { work: Work | null; instance: Instance; labels?: import('./operator').Preferences; busy: boolean; actions: InstanceActions }) {
  const { health, rebuild, history } = instance
  const errors = errorsOf(instance)
  return (
    <div className="group flex items-center transition-colors hover:bg-kumo-tint/60 has-[a:focus-visible]:bg-kumo-tint">
      <a href={`#/i/${instance.uuid}`} className="flex min-w-0 flex-1 items-center gap-3 py-3.5 pl-4 pr-2 outline-none sm:gap-4">
        <StatusDot instance={instance} />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {labels?.favorite && <span aria-label="Favorite">★</span>}
            <span className={cn('truncate font-semibold', instance.stopped && 'text-kumo-subtle')}>{instance.name}</span>
            {labels?.tags.map(tag => <Badge key={tag} variant="outline">{tag}</Badge>)}
            {isGoing(instance) ? <Badge variant="info">{goingWord(instance.power!)}</Badge> : instance.stopped ? <Badge variant="neutral">Stopped</Badge> : !health.ok && <Badge variant="error">Down</Badge>}
            {work && !isGoing(instance) && <Badge variant="info">{work.word}</Badge>}
            {rebuild && <Badge variant="warning">Rebuild waiting</Badge>}
            {errors > 0 && health.ok && <Badge variant="warning">{errors === 1 ? '1 problem' : `${errors} problems`}</Badge>}
            {instance.code?.behind && <Badge variant="info">New commit</Badge>}
            {instance.updateAvailable && !instance.stopped && <Badge variant="info">Update</Badge>}
            {instance.sizing?.plan && instance.sizing.mode !== 'auto' && !instance.sizing.plan.urgent && <Badge variant="outline">Resize</Badge>}
          </span>
          <span className="mt-0.5 block truncate font-mono text-xs text-kumo-subtle">{instance.url?.replace(/^https?:\/\//, '') ?? 'No address set'}</span>
          {isGoing(instance) ? <PowerLine instance={instance} /> : work ? <WorkLine work={work} /> : showsPower(instance) ? <PowerLine instance={instance} /> : !instance.stopped && instance.backup && <BackupLine backup={instance.backup} />}
        </span>
        {!instance.stopped && instance.usage && <RowMemory usage={instance.usage} parts={instance.parts} />}
        <span className="hidden w-24 shrink-0 text-right text-sm tabular-nums sm:block">
          {isGoing(instance) ? <span className="text-kumo-subtle">{goingWord(instance.power!)}</span> : instance.stopped ? <span className="text-kumo-subtle">Stopped</span> : health.ok ? `${health.latencyMs} ms` : <span className="text-kumo-danger">No answer</span>}
          <span className="block truncate font-mono text-xs text-kumo-subtle">{instance.image?.commit ? instance.image.commit.slice(0, 7) : shortTag(instance.tag)}</span>
        </span>
        <History samples={history} checkedAt={health.checkedAt} slots={30} idle={instance.stopped} className="hidden h-6 w-32 shrink-0 lg:flex" />
        <CaretRightIcon size={14} className="hidden shrink-0 text-kumo-subtle transition-transform group-hover:translate-x-0.5 sm:block" />
      </a>
      <span className="shrink-0 pr-2 sm:pr-3">
        <RowActions instance={instance} busy={busy} actions={actions} />
      </span>
    </div>
  )
}

// The everyday actions, one tap from the list, so a phone never has to open the instance first.
function RowActions({ instance, busy, actions }: { instance: Instance; busy: boolean; actions: InstanceActions }) {
  const backup = async () => {
    try {
      await call('POST', `/instances/${instance.uuid}/backups`)
      toasts.add({ title: `Backing up ${instance.name}`, description: 'Its progress shows at the top of the page.' })
    } catch (error) {
      toasts.add({ title: 'The backup did not start', description: (error as Error).message, variant: 'error' })
    }
    actions.refresh()
  }
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" icon={<DotsThreeIcon weight="bold" />} aria-label={`Actions for ${instance.name}`} />} />
      <DropdownMenu.Content align="end">
        <DropdownMenu.Item icon={ArrowsClockwiseIcon} disabled={isGoing(instance)} onClick={() => actions.restart(instance)}>
          {isGoing(instance) ? goingWord(instance.power!) : instance.stopped ? 'Start' : 'Restart'}
        </DropdownMenu.Item>
        {!instance.stopped && (
          <DropdownMenu.Item icon={ArchiveIcon} disabled={busy || Boolean(instance.backup?.running)} onClick={backup}>
            <Hint label="Back up now" why={busy ? BUSY : instance.backup?.running ? 'A backup is running' : undefined} />
          </DropdownMenu.Item>
        )}
        {instance.updateAvailable && !instance.stopped && (
          <DropdownMenu.Item icon={ArrowUpIcon} disabled={busy} onClick={() => actions.show({ kind: 'upgrade', instance })}>
            <Hint label="Upgrade" why={busy ? BUSY : undefined} />
          </DropdownMenu.Item>
        )}
        {instance.code && !instance.stopped && (
          <DropdownMenu.Item icon={GitBranchIcon} disabled={busy} onClick={() => actions.deploy(instance)}>
            <Hint label="Deploy functions" why={busy ? BUSY : undefined} />
          </DropdownMenu.Item>
        )}
        {instance.sizing?.plan && instance.sizing.mode !== 'auto' && !instance.stopped && (
          <DropdownMenu.Item icon={GaugeIcon} disabled={busy} onClick={() => actions.resize(instance)}>
            <Hint label="Apply suggested size" why={busy ? BUSY : instance.sizing.plan.changes.map(describeSizing).join(', ')} />
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={TerminalWindowIcon} onClick={() => go(`/i/${instance.uuid}/logs`)}>
          Logs
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={ArchiveIcon} onClick={() => go(`/i/${instance.uuid}/backups`)}>
          Backups
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={GearIcon} onClick={() => go(`/i/${instance.uuid}/settings`)}>
          Settings
        </DropdownMenu.Item>
        {!instance.stopped && (
          <>
            <DropdownMenu.Separator />
            <DropdownMenu.Item icon={StopIcon} variant="danger" disabled={busy || isGoing(instance)} onClick={() => actions.show({ kind: 'stop', instance })}>
              <Hint label="Stop" why={busy ? BUSY : undefined} />
            </DropdownMenu.Item>
          </>
        )}
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

function BackupLine({ backup }: { backup: NonNullable<Instance['backup']> }) {
  const stale = isBackupStale(backup, Date.now())
  if (backup.running)
    return (
      <span className="mt-1 flex items-center gap-1.5 text-xs text-kumo-link">
        <Loader size={12} /> Backing up now
      </span>
    )
  return (
    <span className={cn('mt-1 flex items-center gap-1.5 truncate text-xs', stale ? 'text-kumo-warning' : 'text-kumo-subtle')}>
      <ArchiveIcon size={12} className="shrink-0" />
      <span className="truncate" title="Newest good backup and the next scheduled one">
        <span className="sr-only">Backed up </span>
        {backup.lastAt ? ago(backup.lastAt) : 'No backup yet'}
        {backup.nextAt ? ` · next ${clock(backup.nextAt)}` : ''}
      </span>
    </span>
  )
}

function RowMemory({ usage, parts }: { usage: NonNullable<Instance['usage']>; parts: Instance['parts'] }) {
  const ratio = usage.memoryLimit ? usage.memory / usage.memoryLimit : 0
  const split = parts.backend && parts.postgres && usage.memoryLimit ? { backend: parts.backend.memory / usage.memoryLimit, postgres: parts.postgres.memory / usage.memoryLimit } : null
  const label = `${usage.memoryLimit ? `${mem(usage.memory)} of ${mem(usage.memoryLimit)} memory` : `${mem(usage.memory)} memory, no limit`}${split ? `: Convex ${mem(parts.backend!.memory)}, Postgres ${mem(parts.postgres!.memory)}` : ''}`
  return (
    <span className="w-[4.75rem] shrink-0 text-right sm:w-28" title={label} aria-label={label}>
      <span className={cn('block text-sm tabular-nums', ratio >= 0.9 && 'text-kumo-danger')}>{mem(usage.memory)}</span>
      <span className="mt-1 flex h-1.5 overflow-clip rounded-full bg-kumo-fill">
        {split ? (
          <>
            <span className={cn('level block h-full', ratio >= 0.9 ? 'bg-kumo-danger' : 'bg-convex')} style={{ width: `${Math.min(100, split.backend * 100)}%` }} />
            <span className={cn('level block h-full', ratio >= 0.9 ? 'bg-kumo-danger/70' : 'bg-postgres')} style={{ width: `${Math.min(100, split.postgres * 100)}%` }} />
          </>
        ) : (
          <span className={cn('level block h-full', ratio >= 0.9 ? 'bg-kumo-danger' : ratio >= 0.75 ? 'bg-kumo-warning' : 'bg-convex')} style={{ width: `${Math.max(3, Math.min(100, ratio * 100))}%` }} />
        )}
      </span>
    </span>
  )
}

const BUSY = 'Wait for the running job to finish'
const STOPPED = 'Start the instance first'
const REBUILDING = 'Finish or undo the rebuild first'
const reason = (...checks: [unknown, string][]) => checks.find(([failed]) => failed)?.[1]

// The one action the page leads with; the rest stay in the menu.
const leadAction = (instance: Instance) => (instance.stopped ? null : instance.code?.behind && instance.code.head ? 'deploy' : instance.updateAvailable ? 'upgrade' : null)

function Hint({ label, why }: { label: string; why?: string }) {
  if (!why) return <>{label}</>
  return (
    <span className="grid">
      <span>{label}</span>
      <span className="text-xs text-kumo-subtle">{why}</span>
    </span>
  )
}

const GiB = 1024 ** 3
const parseMemory = (value: string) => {
  const match = /^(\d+(?:\.\d+)?)\s*([kmg])?/i.exec(value.trim())
  return match ? Number(match[1]) * ({ k: 1024, m: 1024 ** 2, g: GiB }[(match[2] ?? '').toLowerCase() as 'k' | 'm' | 'g'] ?? 1) : null
}
const gb = (bytes: number) => (bytes >= GiB ? `${+(bytes / GiB).toFixed(bytes % GiB ? 1 : 0)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`)
const describeSizing = (change: SizingChange) => `${change.part === 'backend' ? 'Backend' : 'Postgres'} ${change.resource === 'memory' ? `memory ${gb(change.from)} to ${gb(change.to)}` : `CPU ${change.from} to ${change.to} cores`}`
const SIZING_LABEL: Record<SizingMode, string> = { off: 'Off', suggest: 'Suggest changes', auto: 'Change automatically' }

function ResourcesCard({ instance, busy, hostMemory, quietHour, onResize }: { instance: Instance; busy: boolean; hostMemory: number | null; quietHour: number; onResize: () => void }) {
  const sizing = instance.sizing
  const plan = sizing?.plan
  const hour = `${String(quietHour).padStart(2, '0')}:00 UTC`
  return (
    <LayerCard className="grid content-start gap-5 p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold">Resources</h2>
        {sizing && (
          <a href={`#/i/${instance.uuid}/settings`} className="text-xs text-kumo-subtle hover:text-kumo-default">
            Sizing: {SIZING_LABEL[sizing.mode].toLowerCase()}
          </a>
        )}
      </div>
      {!instance.parts?.backend && !instance.parts?.postgres && <p className="text-sm text-kumo-subtle">No reading yet. Camberdock measures containers through Docker, on its own server only.</p>}
      <div className="grid gap-5 empty:hidden sm:grid-cols-2 [&>*]:min-w-0">
        {(['backend', 'postgres'] as Part[]).map((part) => {
          const use = instance.parts?.[part]
          if (!use) return null
          const configured = parseMemory(instance.limits?.[`${part}Memory`] ?? '')
          const memoryLimit = configured ?? (hostMemory && use.limit >= hostMemory ? null : use.limit)
          const cores = Number(instance.limits?.[`${part}Cpus`]) || null
          const used = (use.cpu ?? 0) / 100
          return (
            <div key={part} className="grid content-start gap-3">
              <div className="text-xs font-medium uppercase tracking-wide text-kumo-subtle">{part === 'backend' ? 'Backend' : 'Postgres'}</div>
              <Meter label="Memory" value={memoryLimit ? use.working : 0} max={memoryLimit ?? 1} customValue={memoryLimit ? `${gb(use.working)} of ${gb(memoryLimit)}` : `${gb(use.working)}, no limit`} />
              <Meter label="CPU" value={cores ? Math.min(used, cores) : 0} max={cores ?? 1} customValue={use.cpu == null ? 'Measuring' : cores ? `${used.toFixed(used < 1 ? 2 : 1)} of ${cores} cores` : `${used.toFixed(2)} cores, no limit`} />
            </div>
          )
        })}
      </div>
      {sizing && (
        <div className="grid gap-3 border-t border-kumo-hairline pt-4 text-sm">
          {plan ? (
            <>
              <ul className="grid gap-2">
                {plan.changes.map((change) => (
                  <li key={`${change.part}-${change.resource}`} className="flex gap-2">
                    {change.to > change.from ? <ArrowUpIcon className="mt-0.5 shrink-0 text-kumo-warning" /> : <ArrowDownIcon className="mt-0.5 shrink-0 text-kumo-link" />}
                    <span className="min-w-0">
                      <span className="font-medium">{describeSizing(change)}</span>
                      <span className="block text-kumo-subtle">{change.why}</span>
                    </span>
                  </li>
                ))}
              </ul>
              {sizing.blocked && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={sizing.blocked} />}
              {sizing.mode === 'auto' && !sizing.blocked ? (
                <Text variant="secondary" size="sm">
                  {plan.urgent ? 'Being applied now.' : `Applies by itself at ${hour}.`} The instance restarts once, for a few seconds.
                </Text>
              ) : (
                <div className="flex flex-wrap items-center gap-3">
                  <Button size="sm" disabled={busy} title={busy ? BUSY : undefined} onClick={onResize}>
                    Apply now
                  </Button>
                  <Text variant="secondary" size="sm">
                    Restarts the instance for a few seconds.
                  </Text>
                </div>
              )}
            </>
          ) : (
            <span className="flex items-start gap-2 text-kumo-subtle">
              <CheckCircleIcon weight="fill" className={cn('mt-0.5 shrink-0', sizing.mode === 'off' ? 'text-kumo-inactive' : 'text-kumo-success')} />
              <span>
                {sizing.mode === 'off' ? 'Automatic sizing is off for this instance.' : 'Its limits fit what it uses.'}
                {sizing.note && sizing.mode !== 'off' ? ` ${sizing.note}` : ''}
                {sizing.lastChange ? ` Last resized ${ago(sizing.lastChange)}.` : ''}
              </span>
            </span>
          )}
        </div>
      )}
    </LayerCard>
  )
}

function SizingSettings({ instance, fleet }: { instance: Instance; fleet: SizingMode }) {
  const [pending, setPending] = useState(false)
  const value = instance.sizing?.override ?? 'default'
  const choose = async (mode: string) => {
    setPending(true)
    try {
      await call('POST', `/instances/${instance.uuid}/sizing`, { mode })
      toasts.add({ title: mode === 'default' ? `Sizing follows the fleet setting` : `Sizing: ${SIZING_LABEL[mode as SizingMode].toLowerCase()}`, variant: 'success' })
    } catch (error) {
      toasts.add({ title: 'Sizing was not changed', description: (error as Error).message, variant: 'error' })
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="grid gap-4">
      <Select className="w-full sm:w-80" label="Mode" hideLabel={false} disabled={pending} value={value} onValueChange={(mode) => choose(String(mode))} items={{ default: `Fleet setting: ${SIZING_LABEL[fleet].toLowerCase()}`, off: SIZING_LABEL.off, suggest: SIZING_LABEL.suggest, auto: SIZING_LABEL.auto }} />
      <SizingRules />
    </div>
  )
}

function HowItWorks({ children }: { children: ReactNode }) {
  return (
    <details className="text-sm text-kumo-subtle">
      <summary className="cursor-pointer select-none text-kumo-default">How it works</summary>
      <ul className="mt-2 grid list-disc gap-1 pl-5">{children}</ul>
    </details>
  )
}

function SizingRules() {
  return (
    <HowItWorks>
      <li>Memory grows right away when the instance runs out or sits above 90% for 15 minutes, and ahead of time when the daily peak keeps climbing.</li>
      <li>Memory shrinks only after a full week, to 1.5 times that week's peak. Page cache does not count.</li>
      <li>CPU grows when the limit holds the instance back. It never shrinks.</li>
      <li>The backend gets at most half the server's memory, Postgres a quarter.</li>
      <li>Each change restarts the instance briefly. A failed change is undone. After 3 in a day, the next waits for you.</li>
    </HowItWorks>
  )
}

const INSTANCE_TABS = [
  { value: 'overview', label: 'Overview' },
  { value: 'functions', label: 'Functions' },
  { value: 'code', label: 'Code' },
  { value: 'backups', label: 'Backups' },
  { value: 'env', label: 'Environment' },
  { value: 'logs', label: 'Logs' },
  { value: 'settings', label: 'Settings' },
]

function InstancePage({ instance, jobs, tab, busy, fleetBusy, settings, latest, updateError, hostMemory, actions }: { instance: Instance; jobs: Job[]; tab: string; busy: boolean; fleetBusy: boolean; settings: State['settings']; latest: State['latest']; updateError: string | null; hostMemory: number | null; actions: InstanceActions }) {
  const work = workOf(instance, jobs)
  const { health, rebuild, issues } = instance
  const { show } = actions
  const current = INSTANCE_TABS.some((entry) => entry.value === tab) ? tab : 'overview'
  const started = (title: string) => () => toasts.add({ title, description: 'Its progress shows at the top of the page.' })
  const post = (path: string, title: string, failed: string) => async () => {
    try {
      const result = await call<{ lines?: string[] }>('POST', `/instances/${instance.uuid}/${path}`)
      toasts.add({ title, description: result?.lines?.join(' '), variant: 'success' })
    } catch (error) {
      toasts.add({ title: failed, description: (error as Error).message, variant: 'error' })
    }
    actions.refresh()
  }
  const lead = leadAction(instance)
  const busyWhy = busy ? BUSY : undefined
  const primary =
    lead === 'deploy' ? (
      <Button variant="primary" icon={<GitBranchIcon />} disabled={busy} title={busyWhy} onClick={() => actions.deploy(instance)}>
        Deploy {instance.code!.head!.sha.slice(0, 7)}
      </Button>
    ) : lead === 'upgrade' ? (
      <Button variant="primary" icon={<ArrowUpIcon />} disabled={busy} title={busyWhy} onClick={() => show({ kind: 'upgrade', instance })}>
        Upgrade
      </Button>
    ) : null
  const why = {
    upgrade: reason([busy, BUSY], [instance.stopped, STOPPED]),
    rollback: reason([busy, BUSY], [instance.rollbacks === 0, 'No earlier image has run here yet']),
    clone: reason([fleetBusy, BUSY], [rebuild, REBUILDING]),
    rebuild: reason([fleetBusy, BUSY], [instance.stopped, STOPPED], [rebuild, 'A rebuild is already waiting']),
    delete: reason([rebuild, REBUILDING]),
  }

  const favorite = Boolean(useLabels().get(instance.uuid)?.favorite)
  const [labelling, setLabelling] = useState(false)
  const buttons = (
    <>
      {primary}
      {settings.dashboard && (
        <Button icon={<LayoutIcon />} disabled={instance.stopped} title={instance.stopped ? STOPPED : undefined} onClick={() => openDashboard(instance)}>
          Dashboard
        </Button>
      )}
    </>
  )
  const menu = (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="secondary" shape="square" icon={<DotsThreeIcon weight="bold" />} aria-label={`More actions for ${instance.name}`} />} />
      <DropdownMenu.Content align="end">
        {lead !== 'upgrade' && (
          <DropdownMenu.Item icon={ArrowUpIcon} disabled={Boolean(why.upgrade)} onClick={() => show({ kind: 'upgrade', instance })}>
            <Hint label="Upgrade" why={why.upgrade} />
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Item icon={ArrowsClockwiseIcon} disabled={isGoing(instance)} onClick={() => actions.restart(instance)}>
          {isGoing(instance) ? goingWord(instance.power!) : instance.stopped ? 'Start' : 'Restart'}
        </DropdownMenu.Item>
        {!instance.stopped && (
          <DropdownMenu.Item icon={StopIcon} disabled={busy || isGoing(instance)} onClick={() => show({ kind: 'stop', instance })}>
            <Hint label="Stop" why={busy ? BUSY : undefined} />
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Item icon={ArrowCounterClockwiseIcon} disabled={Boolean(why.rollback)} onClick={() => show({ kind: 'rollback', instance })}>
          <Hint label="Roll back" why={why.rollback} />
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={CopySimpleIcon} disabled={Boolean(why.clone)} onClick={() => show({ kind: 'clone', instance })}>
          <Hint label="Clone" why={why.clone} />
        </DropdownMenu.Item>
        {!rebuild && !instance.onDisk && (
          <DropdownMenu.Item icon={BroomIcon} disabled={Boolean(why.rebuild)} onClick={() => show({ kind: 'rebuild', instance })}>
            <Hint label="Rebuild storage" why={why.rebuild} />
          </DropdownMenu.Item>
        )}
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={TagIcon} onClick={() => setLabelling(true)}>
          Tags and links
        </DropdownMenu.Item>
        <DropdownMenu.Item icon={DownloadSimpleIcon} onClick={() => exportConfig(instance)}>
          Export settings
        </DropdownMenu.Item>
        <DropdownMenu.Separator />
        <DropdownMenu.Item icon={TrashIcon} variant="danger" disabled={Boolean(why.delete)} onClick={() => show({ kind: 'delete', instance })}>
          <Hint label="Delete" why={why.delete} />
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )

  return (
    <div className="grid min-w-0 gap-6 [&>*]:min-w-0">
      <header className="grid gap-4 [&>*]:min-w-0">
        <Deep className="flex items-start gap-x-4 gap-y-4 p-5 sm:items-center sm:gap-x-7 sm:px-8 sm:py-6">
          <InstanceStack instance={instance} scale={scaleOf([instance])} working={Boolean(work)} className="hidden w-32 shrink-0 sm:block" />
          <div className="min-w-0 flex-1">
            <h1 className="min-w-0 pr-24 text-[1.75rem] leading-tight font-semibold tracking-[-0.025em] [overflow-wrap:anywhere] sm:pr-0 sm:text-[2.125rem]">{instance.name}</h1>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {isGoing(instance) ? <Badge variant="info">{goingWord(instance.power!)}</Badge> : instance.stopped ? <Badge variant="neutral">Stopped</Badge> : health.ok ? <Badge variant="success">Answering</Badge> : <Badge variant="error">Down</Badge>}
              {work && !isGoing(instance) && <Badge variant="info">{work.word}</Badge>}
              {instance.held && <Badge variant="outline">Held by a rollback</Badge>}
              <span className="min-w-0 text-sm text-white/65 [overflow-wrap:anywhere]">{showsPower(instance) ? <PowerWords instance={instance} /> : instance.stopped ? 'Left alone until it is started' : health.ok ? `${health.latencyMs} ms, checked ${ago(health.checkedAt)}` : `No answer for ${health.fails} check${health.fails === 1 ? '' : 's'}`}</span>
            </div>
            {work?.job && !isGoing(instance) && (
              <a href={`#/jobs/${work.job.id}`} className="mt-1.5 block w-fit text-sm text-white/65 hover:text-white hover:underline">
                {work.job.by && <>Started by {work.job.by} · </>}<JobTime job={work.job} />
              </a>
            )}
            {instance.url && (
              <div className="mt-1.5 flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                <InlineCopyText className="min-w-0 max-w-full whitespace-normal [overflow-wrap:anywhere]" labels={{ copyAction: 'Copy the API address', copied: 'Copied' }} value={instance.url}>
                  {instance.url.replace(/^https?:\/\//, '')}
                </InlineCopyText>
                {instance.domains.length > 0 && (
                  <a href={`#/i/${instance.uuid}/settings`} className="text-xs text-white/60 hover:text-white hover:underline" title={instance.domains.map((domain) => domain.host).join(', ')}>
                    and {instance.domains.length} more
                  </a>
                )}
              </div>
            )}
          </div>
          <div className="absolute top-4 right-4 flex shrink-0 items-center gap-2 sm:static">
            <span className="hidden items-center gap-2 sm:flex">{buttons}</span>
            <Button variant="ghost" shape="square" aria-pressed={favorite} aria-label={favorite ? `Remove ${instance.name} from favorites` : `Add ${instance.name} to favorites`} icon={<StarIcon weight={favorite ? 'fill' : 'regular'} className={favorite ? 'text-kumo-warning' : undefined} />} onClick={() => toggleFavorite(instance.uuid)} />
            {menu}
          </div>
        </Deep>
        <InstanceLabels key={instance.uuid} instance={instance} editing={labelling} onDone={() => setLabelling(false)} />
        {(primary || settings.dashboard) && <div className="flex gap-2 sm:hidden [&>*]:flex-1">{buttons}</div>}

        {rebuild && (
          <Banner
            variant="alert"
            icon={<BroomIcon weight="fill" />}
            title={`Rebuilt onto fresh storage ${ago(rebuild.startedAt)}`}
            description={`Deploy your functions, check the app, then finish. Finishing deletes the old copy and frees ${size(rebuild.bytes)} (${rebuild.objects.toLocaleString()} objects).`}
            action={
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={fleetBusy} title={fleetBusy ? BUSY : undefined} onClick={() => show({ kind: 'undo', instance })}>
                  Undo
                </Button>
                <Button size="sm" variant={lead ? 'secondary' : 'primary'} disabled={fleetBusy} title={fleetBusy ? BUSY : undefined} onClick={() => show({ kind: 'finish', instance })}>
                  Finish and free storage
                </Button>
              </div>
            }
          />
        )}
        {issues.map((issue) => (
          <Banner
            key={issue.text}
            variant={issue.level === 'error' ? 'error' : 'secondary'}
            icon={issue.level === 'error' ? <WarningCircleIcon weight="fill" /> : <WarningIcon weight="fill" />}
            title={issue.text}
            description={issue.fix}
            action={
              issue.action === 'dns' ? (
                <Button size="sm" onClick={post('dns', 'DNS fixed', 'DNS was not changed')}>
                  Fix DNS
                </Button>
              ) : issue.action === 'resize' ? (
                <Button size="sm" disabled={busy} title={busyWhy} onClick={() => actions.resize(instance)}>
                  Apply
                </Button>
              ) : issue.action === 'r2fix' ? (
                <Button size="sm" disabled={busy} title={busyWhy} onClick={post('r2-fix', `Applying the R2 fix to ${instance.name}`, 'The fix did not start')}>
                  Apply fix
                </Button>
              ) : undefined
            }
          />
        ))}
      </header>

      <div className="-mx-4 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0">
        <Tabs variant="underline" value={current} onValueChange={(value) => go(`/i/${instance.uuid}${value === 'overview' ? '' : `/${value}`}`)} tabs={INSTANCE_TABS} />
      </div>

      <InlineContext.Provider value={true}>
        {current === 'overview' && <InstanceOverview instance={instance} busy={busy} latest={latest} updateError={updateError} hostMemory={hostMemory} quietHour={settings.quietHour} actions={actions} />}
        {current === 'functions' && <Suspense fallback={<Rows />}><Functions key={instance.uuid} uuid={instance.uuid} /></Suspense>}
        {current === 'code' && (
          <div className="grid gap-6">
            <Suspense fallback={<div style={{ minHeight: heldHeight('versions', [390, 310]) }} />}>
              <CodeVersions key={instance.uuid} instance={instance} jobs={jobs} busy={busy} />
            </Suspense>
            <Suspense fallback={<div style={{ minHeight: heldHeight('ci', [230, 200]) }} />}>
              <CiDeploy key={instance.uuid} instance={instance} />
            </Suspense>
            <Panel title="Deploy from git">
              <CodeSettings key={instance.uuid} instance={instance} onStarted={started(`Deploying functions to ${instance.name}`)} />
            </Panel>
            <Suspense fallback={<div style={{ minHeight: heldHeight('rehearsals', [230, 170]) }} />}>
              <Rehearsals key={instance.uuid} instance={instance} jobs={jobs} latest={latest?.commit ?? null} />
            </Suspense>
            <Panel title="Deploy from your machine" description="What the Convex CLI needs. The admin key gives full access to this instance's data.">
              <DeployCommands key={instance.uuid} instance={instance} />
            </Panel>
          </div>
        )}
        {current === 'backups' && (
          <BackupsPanel key={instance.uuid} instance={instance} busy={busy} offsite={settings.offsite} onStarted={started} />
        )}
        {current === 'env' && (
          <Panel title="Environment variables" description="The variables your Convex functions read. Changes apply at once, with no restart.">
            <EnvSettings key={instance.uuid} instance={instance} />
          </Panel>
        )}
        {current === 'logs' && <Suspense fallback={<Rows />}><LogsPanel key={instance.uuid} instance={instance} /></Suspense>}
        {current === 'settings' && (
          <div className="grid gap-6">
            <Panel title="Name and limits" description="Changing a limit restarts the instance for a few seconds.">
              <GeneralSettings key={instance.uuid} instance={instance} onClose={() => {}} onStarted={() => toasts.add({ title: 'Settings saved', variant: 'success' })} />
            </Panel>
            <Panel title="Automatic sizing" description="Limits follow what the instance uses.">
              <SizingSettings instance={instance} fleet={settings.sizing} />
            </Panel>
            <Panel title="Domains" description="The addresses clients and HTTP actions use.">
              {rebuild ? <Text variant="secondary">Finish or undo the rebuild before changing domains.</Text> : <DomainsDialog key={JSON.stringify([instance.uuid, instance.url, instance.siteUrl, instance.domains])} instance={instance} dns={settings.dns} onClose={() => {}} onStarted={started('Moving to the new domains')} />}
            </Panel>
            <Panel title="Danger zone" tone="danger">
              <div className="grid divide-y divide-kumo-hairline">
                <DangerRow title="Rebuild onto fresh storage" text="Moves the data to an empty bucket folder, so the old one can be deleted." action={<Button disabled={Boolean(why.rebuild)} title={why.rebuild} onClick={() => show({ kind: 'rebuild', instance })}>Rebuild</Button>} />
                <DangerRow title="Delete this instance" text="Removes the service and its database. Bucket folders stay." action={<Button variant="secondary-destructive" disabled={Boolean(why.delete)} title={why.delete} onClick={() => show({ kind: 'delete', instance })}>Delete</Button>} />
              </div>
            </Panel>
          </div>
        )}
      </InlineContext.Provider>
    </div>
  )
}

function DangerRow({ title, text, action }: { title: string; text: string; action: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-4 first:pt-0 last:pb-0">
      <div className="min-w-0 max-w-prose">
        <div className="text-sm font-medium">{title}</div>
        <div className="text-sm text-kumo-subtle">{text}</div>
      </div>
      {action}
    </div>
  )
}

function ImageCard({ instance, busy, latest, updateError, actions }: { instance: Instance; busy: boolean; latest: State['latest']; updateError: string | null; actions: InstanceActions }) {
  const [checking, setChecking] = useState(false)
  const { image } = instance
  const problem = instance.updateProblem ?? updateError
  const newer = instance.updateAvailable
  const check = async () => {
    setChecking(true)
    await checkConvex(instance.uuid)
    setChecking(false)
  }
  return (
    <LayerCard className="grid content-start gap-3 p-4 sm:p-5">
      <div className="flex items-center gap-2 text-sm text-kumo-subtle">
        <StackIcon size={16} /> Image
        <Button className="-my-1.5 -mr-1.5 ml-auto" size="sm" shape="square" variant="ghost" icon={<ArrowsClockwiseIcon />} loading={checking} onClick={check} aria-label="Check for a newer Convex" title="Check for a newer Convex" />
      </div>
      <div className="truncate font-mono text-xl font-semibold tracking-tight sm:text-2xl">{image?.commit ? image.commit.slice(0, 7) : shortTag(instance.tag)}</div>
      <div className="text-sm text-kumo-subtle">
        {image ? `Built ${day(image.built)}` : 'Not inspected yet'} · {instance.held ? 'held by a rollback' : instance.tag === 'latest' ? 'not pinned yet' : 'pinned'}
      </div>
      {newer && !instance.stopped && leadAction(instance) !== 'upgrade' ? (
        <Button size="sm" className="justify-self-start" icon={<ArrowUpIcon />} disabled={busy} title={busy ? BUSY : undefined} onClick={() => actions.show({ kind: 'upgrade', instance })}>
          Upgrade to {latest?.commit.slice(0, 7) ?? 'latest'}
        </Button>
      ) : newer ? (
        <span className="flex min-w-0 items-start gap-1.5 text-sm text-kumo-link">
          <ArrowUpIcon className="mt-0.5 shrink-0" />
          <span className="min-w-0">{latest ? `${latest.commit.slice(0, 7)} is out, built ${day(latest.built)}` : 'A newer image is out'}</span>
        </span>
      ) : problem ? (
        <span className="flex min-w-0 items-start gap-1.5 text-sm text-kumo-warning">
          <WarningIcon weight="fill" className="mt-0.5 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">Updates unknown. {problem}.</span>
        </span>
      ) : latest && image ? (
        <span className="flex items-center gap-1.5 text-sm text-kumo-success">
          <CheckCircleIcon weight="fill" /> Up to date
        </span>
      ) : (
        <span className="text-sm text-kumo-subtle">{latest ? 'Cannot tell if it is up to date' : 'Not checked for updates yet'}</span>
      )}
      {latest && (
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs text-kumo-subtle">
          <span>Checked {ago(latest.checkedAt)}</span>
          {image?.commit && (
            <a className="text-kumo-link hover:underline" href={convexChanges(image.commit, newer ? latest.commit : image.commit)} target="_blank" rel="noopener">
              {newer ? 'What changed' : 'Convex changes'}
            </a>
          )}
        </div>
      )}
    </LayerCard>
  )
}

function InstanceOverview({ instance, busy, latest, updateError, hostMemory, quietHour, actions }: { instance: Instance; busy: boolean; latest: State['latest']; updateError: string | null; hostMemory: number | null; quietHour: number; actions: InstanceActions }) {
  // A container without a limit reports the whole machine as its limit, which is not a limit.
  const configured = [instance.limits?.backendMemory, instance.limits?.postgresMemory].map((value) => parseMemory(value ?? ''))
  const memoryLimit = configured.every((value) => value) ? configured[0]! + configured[1]! : instance.usage && (!hostMemory || instance.usage.memoryLimit < hostMemory) ? instance.usage.memoryLimit : undefined
  const { health, history, code } = instance
  const answered = history.length ? Math.round((history.filter((sample) => sample >= 0).length / history.length) * 100) : null
  return (
    <div className="grid min-w-0 gap-6 [&>*]:min-w-0">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4 [&>*]:min-w-0">
        <LayerCard className="col-span-2 grid content-start gap-3 p-5 lg:col-span-1">
          <div className="flex items-center gap-2 text-sm text-kumo-subtle">
            <HeartbeatIcon size={16} /> Health
          </div>
          <div className="text-2xl font-semibold tabular-nums tracking-tight">{isGoing(instance) ? goingWord(instance.power!) : instance.stopped ? 'Stopped' : health.ok ? `${health.latencyMs} ms` : 'No answer'}</div>
          <History samples={history} checkedAt={health.checkedAt} idle={instance.stopped} className="h-7" />
          <div className="flex justify-between text-xs text-kumo-subtle">
            <span>Last {history.length} checks</span>
            <span>{instance.stopped ? 'Left alone' : answered == null ? 'Waiting' : `${answered}% answered`}</span>
          </div>
        </LayerCard>

        <ImageCard instance={instance} busy={busy} latest={latest} updateError={updateError} actions={actions} />

        <LayerCard className="grid content-start gap-3 p-4 sm:p-5">
          <div className="flex items-center gap-2 text-sm text-kumo-subtle">
            <GitBranchIcon size={16} /> Functions
          </div>
          {!code ? (
            <>
              <div className="text-xl font-semibold tracking-tight sm:text-2xl">Not linked</div>
              <div className="text-sm text-kumo-subtle">Deploy from git.</div>
              <LinkButton size="sm" variant="secondary" className="justify-self-start" href={`#/i/${instance.uuid}/code`}>
                Link a repo
              </LinkButton>
            </>
          ) : (
            <>
              <div className="truncate font-mono text-xl font-semibold tracking-tight sm:text-2xl">{code.live ? code.live.commit.slice(0, 7) : 'Not deployed'}</div>
              <div className="truncate text-sm text-kumo-subtle" title={code.live?.message}>
                {code.live ? `${code.live.message} · ${ago(code.live.at)}` : `${code.repo} · ${code.branch}`}
              </div>
              {code.behind && code.head ? (
                <a href={`#/i/${instance.uuid}/code`} className="flex min-w-0 items-center gap-1.5 text-sm text-kumo-link hover:underline">
                  <GitBranchIcon className="shrink-0" />
                  <span className="truncate">
                    {code.head.sha.slice(0, 7)} is waiting: {code.head.message}
                  </span>
                </a>
              ) : code.live ? (
                <span className="flex items-center gap-1.5 text-sm text-kumo-success">
                  <CheckCircleIcon weight="fill" /> Matches {code.branch}
                </span>
              ) : (
                <Button size="sm" className="justify-self-start" disabled={busy || instance.stopped} title={reason([busy, BUSY], [instance.stopped, STOPPED])} onClick={() => actions.deploy(instance)}>
                  Deploy now
                </Button>
              )}
            </>
          )}
        </LayerCard>
        {instance.backup && (
          <LayerCard className="col-span-2 grid content-start gap-3 p-4 sm:p-5 lg:col-span-1">
            <div className="flex items-center gap-2 text-sm text-kumo-subtle">
              <ArchiveIcon size={16} /> Backups
            </div>
            <div className="flex items-center gap-2 truncate text-xl font-semibold tracking-tight sm:text-2xl">
              {instance.backup.running ? (
                <>
                  <Loader size={18} /> Running
                </>
              ) : instance.backup.lastAt ? (
                ago(instance.backup.lastAt)
              ) : (
                'None yet'
              )}
            </div>
            <div className="text-sm text-kumo-subtle">
              {cadence(instance.backup.every, instance.backup.nightlyHour)}
              {instance.backup.nextAt && !instance.stopped ? ` · next ${clock(instance.backup.nextAt)}` : ''}
            </div>
            <LinkButton size="sm" variant="secondary" className="justify-self-start" href={`#/i/${instance.uuid}/backups`}>
              See backups
            </LinkButton>
          </LayerCard>
        )}
      </div>

      {!instance.stopped && (
        <Suspense fallback={<div style={{ minHeight: heldHeight('trends', TRENDS_ROOM) }} />}>
          <Trends uuid={instance.uuid} memoryLimit={memoryLimit} instance={instance} />
        </Suspense>
      )}
      <div className={cn('grid items-start gap-4 [&>*]:min-w-0', instance.usage && 'lg:grid-cols-2')}>
        {instance.usage && <ResourcesCard instance={instance} busy={busy} hostMemory={hostMemory} quietHour={quietHour} onResize={() => actions.resize(instance)} />}
        <Suspense fallback={<CardLoading className="min-h-80" />}><ConnectCard key={instance.uuid} instance={instance} /></Suspense>
      </div>

    </div>
  )
}

function JobCard({ job, focused }: { job: Job; focused?: boolean }) {
  const log = useRef<HTMLPreElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(Boolean(focused) || job.status !== 'done')
  useEffect(() => {
    if (focused) {
      setOpen(true)
      card.current?.scrollIntoView({ block: 'start' })
    }
  }, [focused])
  useEffect(() => {
    if (job.status === 'running' && log.current) log.current.scrollTop = log.current.scrollHeight
  }, [job.log.length, job.status])
  const last = job.log.at(-1)?.slice(10)
  return (
    <LayerCard ref={card} className={cn('scroll-mt-24 overflow-hidden p-0', focused && 'ring-2 ring-kumo-brand')}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-start gap-3 px-4 py-3 text-left outline-none transition-colors hover:bg-kumo-tint/60 focus-visible:bg-kumo-tint">
        <span className="mt-0.5 shrink-0">{job.status === 'running' ? <Loader size={16} /> : job.status === 'done' ? <CheckCircleIcon size={18} weight="fill" className="text-kumo-success" /> : <WarningCircleIcon size={18} weight="fill" className="text-kumo-danger" />}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold [overflow-wrap:anywhere]">
            {job.kind}: {job.target}
          </span>
          <span className={cn('block text-sm', job.status === 'failed' ? 'text-kumo-danger' : 'text-kumo-subtle')}>
            {job.status === 'done' ? 'Finished' : job.status === 'failed' ? 'Failed' : 'Running'} · started {ago(job.startedAt)}{job.by ? ` by ${job.by}` : ''}
            {(job.status === 'running' || job.finishedAt) && <> · <JobTime job={job} /></>}
          </span>
          {!open && last && <span className="mt-1 block truncate font-mono text-xs text-kumo-subtle">{last}</span>}
        </span>
        <CaretRightIcon size={14} className={cn('mt-1 shrink-0 text-kumo-subtle transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <Reveal>
        <pre ref={log} className="max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-kumo-hairline bg-kumo-recessed/40 px-4 py-3 font-mono text-[13px] leading-relaxed text-kumo-strong">
          {job.log.length
            ? job.log.map((line, index) => (
                <span key={index} className={cn('block', /Failed|did not come back|Rolling back/.test(line) && 'text-kumo-danger', /skipped/.test(line) && 'text-kumo-warning')}>
                  <span className="text-kumo-subtle">{line.slice(0, 8)}</span>
                  {line.slice(8)}
                </span>
              ))
            : 'Starting...'}
        </pre>
        </Reveal>
      )}
    </LayerCard>
  )
}

function ActivityPage({ state, section }: { state: State; section?: string }) {
  const requests = section === 'requests'
  return (
    <Page title="Activity" description={requests ? 'Every change asked for through the panel, and who asked.' : 'What happened to the fleet, newest first.'}>
      <Sections label="Activity" value={requests ? 'requests' : 'events'} onChange={(value) => go(value === 'requests' ? '/activity/requests' : '/activity')} tabs={[{ value: 'events', label: 'Events' }, { value: 'requests', label: 'Requests' }]} />
      {requests ? <Suspense fallback={<Rows />}><Audit state={state} /></Suspense> : <ActivityList state={state} />}
    </Page>
  )
}

function ActivityList({ state: { events, instances } }: { state: State }) {
  const [problems, setProblems] = useState(false)
  const count = events.filter((event) => event.level !== 'info').length
  if (!events.length) return <Quiet text="No activity yet." />
  const days = new Map<string, FleetEvent[]>()
  for (const event of events) {
    if (problems && event.level === 'info') continue
    const name = dayName(event.t)
    days.set(name, [...(days.get(name) ?? []), event])
  }
  return (
    <div className="grid gap-5">
      <Tabs className="justify-self-start" size="sm" variant="segmented" aria-label="Which events" value={problems ? 'problems' : 'all'} onValueChange={(value) => setProblems(value === 'problems')} tabs={[{ value: 'all', label: `All ${events.length}` }, { value: 'problems', label: `Problems ${count}` }]} />
      {!days.size && <Quiet text="No problems in the recorded events." />}
      {[...days].map(([name, list]) => (
        <section key={name} className="grid gap-2">
          <h2 className="text-sm font-medium text-kumo-subtle">{name}</h2>
          <LayerCard className="divide-y divide-kumo-hairline p-0">
            {list.map((event, index) => {
              const uuid = instances.find((instance) => instance.name === event.instance)?.uuid
              return (
                <div key={`${event.t}-${index}`} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                  <span className="mt-0.5 shrink-0">
                    {event.level === 'error' ? <WarningCircleIcon size={16} weight="fill" className="text-kumo-danger" /> : event.level === 'warn' ? <WarningIcon size={16} weight="fill" className="text-kumo-warning" /> : <CheckCircleIcon size={16} weight="fill" className="text-kumo-success" />}
                  </span>
                  <span className="min-w-0 flex-1 sm:flex sm:gap-3">
                    <span className="block font-medium sm:w-44 sm:shrink-0 sm:truncate">{uuid ? <a href={`#/i/${uuid}`} className="hover:underline">{event.instance}</a> : event.instance}</span>
                    <span className="block min-w-0 text-kumo-strong [overflow-wrap:anywhere]">{event.text}</span>
                  </span>
                  <time className="shrink-0 text-xs leading-5 tabular-nums text-kumo-subtle" title={new Date(event.t).toLocaleString()}>
                    {Date.now() - event.t < 3_600_000 ? ago(event.t) : new Date(event.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </time>
                </div>
              )
            })}
          </LayerCard>
        </section>
      ))}
    </div>
  )
}

const dayName = (time: number) => {
  const back = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(time).setHours(0, 0, 0, 0)) / 86_400_000)
  return back === 0 ? 'Today' : back === 1 ? 'Yesterday' : new Date(time).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
}

function Modal({ title, onClose, children, size: width = 'base' }: { title: string; onClose: () => void; children: ReactNode; size?: 'sm' | 'base' | 'lg' | 'xl' }) {
  if (useContext(InlineContext)) return <>{children}</>
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog size={width} className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="text-xl font-semibold">{title}</Dialog.Title>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" icon={<XIcon />} aria-label="Close" />} />
        </div>
        {children}
      </Dialog>
    </Dialog.Root>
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

function Footer({ error, pending, label, onClose, danger, disabled }: { disabled?: boolean; error: string; pending: boolean; label: string; onClose: () => void; danger?: boolean }) {
  const inline = useContext(InlineContext)
  return (
    <>
      {error && <Banner className="mt-4" size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className={cn('flex justify-end gap-2', inline ? 'mt-2' : 'mt-6')}>
        {!inline && (
          <Button type="button" onClick={onClose}>
            Cancel
          </Button>
        )}
        <Button type="submit" disabled={disabled} variant={danger ? 'destructive' : 'primary'} loading={pending}>
          {label}
        </Button>
      </div>
    </>
  )
}

// Cloudflare Access gives this panel its own short-lived cookie. While the Access sign-in itself is
// still valid, a full page load renews that cookie without asking anything, so one quiet reload is
// enough. The guard stops a reload loop once the Access sign-in has run out too.
function renewAccess() {
  const last = Number(sessionStorage.getItem('camberdock-access-renew') ?? 0)
  if (Date.now() - last < 120_000) return false
  sessionStorage.setItem('camberdock-access-renew', String(Date.now()))
  location.reload()
  return true
}

const SIZES = [
  { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' },
  { backendCpus: '1', backendMemory: '2G', postgresCpus: '1', postgresMemory: '1G' },
  { backendCpus: '1', backendMemory: '1G', postgresCpus: '1', postgresMemory: '512M' },
]
const SIZE_KEYS = ['backendCpus', 'backendMemory', 'postgresCpus', 'postgresMemory'] as const

function CreateDialog({ dns, onClose, onStarted }: { dns: boolean; onClose: () => void; onStarted: () => void }) {
  const [projects, setProjects] = useState<{ uuid: string; name: string }[]>([])
  const [form, setForm] = useState({ name: '', projectUuid: '', apiHost: '', siteHost: '', tag: 'latest', ...SIZES[0], serverUuid: '' })
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value })) })
  useEffect(() => {
    call<{ uuid: string; name: string }[]>('GET', '/projects')
      .then((list) => {
        setProjects(list)
        setForm((current) => ({ ...current, projectUuid: current.projectUuid || list[0]?.uuid || '' }))
      })
      .catch(() => {})
  }, [])
  // The usual size does not fit a small server, so start from the largest that does.
  useEffect(() => {
    const largestThatFits = async () => {
      for (const size of SIZES) {
        const { candidates } = await call<{ candidates: { fits: boolean }[] }>('POST', '/servers/placement', size)
        if (candidates.some((candidate) => candidate.fits)) return size
      }
      return null
    }
    largestThatFits().then((size) => size && setForm((current) => (SIZE_KEYS.every((key) => current[key] === SIZES[0][key]) ? { ...current, ...size } : current)), () => {})
  }, [])
  const { error, pending, submit } = useSubmit(() => call('POST', '/instances', form), onStarted)
  return (
    <Modal title="New instance" onClose={onClose} size="lg">
      <form onSubmit={submit} className="grid gap-4">
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Name" placeholder="Acme backend" required {...field('name')} />
          <Select
            className="w-full"
            label="Coolify project"
            hideLabel={false}
            value={form.projectUuid}
            onValueChange={(value) => setForm((current) => ({ ...current, projectUuid: String(value ?? '') }))}
            items={projects.length ? Object.fromEntries(projects.map((project) => [project.uuid, project.name])) : { '': 'A new one called Convex' }}
          />
          <Input className="w-full" label="API address" placeholder={dns ? 'cloud-convex.example.com' : 'Empty for a free one'} required={dns || Boolean(form.siteHost)} {...field('apiHost')} />
          <Input className="w-full" label="HTTP actions address" placeholder={dns ? 'site-convex.example.com' : 'Empty for a free one'} required={dns || Boolean(form.apiHost)} {...field('siteHost')} />
        </div>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 [&>*]:min-w-0">
          <Input className="w-full" label="Backend CPU" {...field('backendCpus')} />
          <Input className="w-full" label="Backend RAM" {...field('backendMemory')} />
          <Input className="w-full" label="Postgres CPU" {...field('postgresCpus')} />
          <Input className="w-full" label="Postgres RAM" {...field('postgresMemory')} />
        </div>
        <Input className="w-full" label="Image tag" {...field('tag')} />
        <ServerPicker
          limits={{ backendCpus: form.backendCpus, backendMemory: form.backendMemory, postgresCpus: form.postgresCpus, postgresMemory: form.postgresMemory }}
          value={form.serverUuid}
          onChange={(serverUuid) => setForm((current) => ({ ...current, serverUuid }))}
        />
        <Text variant="secondary" size="sm">
          {dns ? 'Both addresses get proxied DNS records in Cloudflare, pointing at the server it is created on.' : 'Leave both addresses empty to get free ones that work right away. To use your own domain, point both at the server first.'} The instance secret, database password and admin key are generated for you.
        </Text>
        <Footer error={error} pending={pending} label="Create instance" onClose={onClose} />
      </form>
    </Modal>
  )
}

function WhatsNew({ from, latest }: { from: string; latest: NonNullable<State['latest']> }) {
  const { data, error } = useLoaded(() => call<Changelog>('GET', `/changelog?from=${from}`))
  const [all, setAll] = useState(false)
  if (error) return <Text variant="secondary" size="sm">The changelog could not be loaded: {error}</Text>
  if (!data) return <Rows />
  const notable = data.commits.filter((commit) => commit.notable)
  const shown = all ? data.commits : notable
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span>
          <span className="font-medium">{data.total} changes</span> <span className="text-kumo-subtle">since the oldest image here · latest built {day(latest.built)}</span>
        </span>
        <a href={data.url} target="_blank" rel="noopener" className="text-kumo-link hover:underline">
          Open on GitHub
        </a>
      </div>
      <Tabs
        size="sm"
        variant="segmented"
        value={all ? 'all' : 'notable'}
        onValueChange={(value) => setAll(value === 'all')}
        tabs={[
          { value: 'notable', label: `Likely to matter (${notable.length})` },
          { value: 'all', label: `All shown (${data.commits.length})` },
        ]}
      />
      <ul className="max-h-56 divide-y divide-kumo-hairline overflow-auto rounded-lg border border-kumo-hairline text-sm">
        {shown.length ? (
          shown.map((commit) => (
            <li key={commit.sha} className="flex gap-3 px-3 py-2">
              <span className="shrink-0 font-mono text-xs leading-5 text-kumo-subtle">{commit.sha.slice(0, 7)}</span>
              <span className="min-w-0 flex-1">{commit.title}</span>
            </li>
          ))
        ) : (
          <li className="px-3 py-3 text-kumo-subtle">Nothing matched the self-hosting keywords. See all changes.</li>
        )}
      </ul>
      <Text variant="secondary" size="sm">
        Convex rarely updates its{' '}
        <a href={CONVEX_CHANGELOG} target="_blank" rel="noopener" className="text-kumo-link hover:underline">
          self-hosted changelog
        </a>
        , so this is the commit list. "Likely to matter" is a keyword match, not a judgement.
      </Text>
    </div>
  )
}

function UpgradeDialog({ instance, prepull, latest, oldest, onClose, onStarted }: { instance: Instance | null; prepull: boolean; latest: State['latest']; oldest: { commit: string; built: string } | null; onClose: () => void; onStarted: () => void }) {
  const [tag, setTag] = useState('latest')
  const [backup, setBackup] = useState(true)
  const [includeFiles, setIncludeFiles] = useState(true)
  const { error, pending, submit } = useSubmit(() => call('POST', '/upgrade', { tag, backup, includeFiles, uuids: instance ? [instance.uuid] : [] }), onStarted)
  return (
    <Modal title={instance ? `Upgrade ${instance.name}` : 'Upgrade all instances'} onClose={onClose} size="lg">
      <form onSubmit={submit} className="grid gap-4">
        {latest && oldest && oldest.commit !== latest.commit && oldest.built < latest.built ? (
          <WhatsNew from={oldest.commit} latest={latest} />
        ) : latest ? (
          <Banner size="sm" variant="secondary" icon={<CheckCircleIcon weight="fill" />} title={oldest ? 'Already on the latest image' : `Latest image: commit ${latest.commit.slice(0, 10)}, built ${day(latest.built)}`} description={oldest ? `Commit ${latest.commit.slice(0, 10)}, checked ${ago(latest.checkedAt)}.` : 'Give the panel Docker access to see which commit each instance runs and what changed.'} />
        ) : null}
        <Input label="Image tag" value={tag} onChange={(event) => setTag(event.target.value)} required />
        <Checkbox label="Take a backup first" checked={backup} onCheckedChange={setBackup} />
        <Checkbox label="Include file storage in the backup" checked={includeFiles} disabled={!backup} onCheckedChange={setIncludeFiles} />
        <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">
          <li>{prepull ? 'The image is downloaded first, so an instance is only down for its restart.' : 'The panel has no Docker access, so each instance is down while its image downloads.'}</li>
          {!instance && <li>Instances upgrade one at a time and the run stops at the first failure.</li>}
          <li>An instance that does not come back is returned to its previous tag.</li>
        </ul>
        <Footer error={error} pending={pending} label="Upgrade" onClose={onClose} />
      </form>
    </Modal>
  )
}

const BACKUP_KIND: Record<NonNullable<BackupEntry['kind']>, string> = { manual: 'By hand', nightly: 'Nightly', retry: 'Nightly retry', interval: 'Scheduled', safety: 'Safety', upgrade: 'Before upgrade' }

function BackupBadges({ entry }: { entry: BackupEntry }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {entry.kind && <Badge variant="neutral">{BACKUP_KIND[entry.kind]}</Badge>}
      {entry.verified === true ? <Badge variant="success">Checked</Badge> : entry.verified === false ? <Badge variant="error">Damaged</Badge> : <Badge variant="outline">Not checked</Badge>}
      {entry.offsite && (entry.offsiteVerified ? <Badge variant="success">Off-site checked</Badge> : <Badge variant="outline">Off-site</Badge>)}
      {entry.restoreTest && (entry.restoreTest.ok ? <Badge variant="success">Restore tested</Badge> : <Badge variant="error">Restore test failed</Badge>)}
      {entry.protected && <Badge variant="info">{entry.protected}</Badge>}
    </span>
  )
}

function BackupsPanel({ instance, busy, offsite, onStarted }: { instance: Instance; busy: boolean; offsite: boolean; onStarted: (what: string) => () => void }) {
  const [data, setData] = useState<BackupEntry[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [restoring, setRestoring] = useState<BackupEntry | null>(null)
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  // Reading backups never needs the job lock. Refresh again when a job finishes.
  const request = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const timer = setTimeout(() => controller.abort(), 20_000)
    setLoadError('')
    try {
      const entries = await call<BackupEntry[]>('GET', `/instances/${instance.uuid}/backups`, undefined, undefined, controller.signal)
      if (!Array.isArray(entries)) throw new Error('Could not read the backup list. Check your sign-in.')
      if (request.current === controller) setData(entries)
    } catch (problem) {
      if (request.current === controller) setLoadError(controller.signal.aborted ? 'Loading backups timed out.' : (problem as Error).message)
    } finally {
      clearTimeout(timer)
    }
  }, [instance.uuid])
  const previousBusy = useRef(busy)
  useEffect(() => {
    void load()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [load])
  useEffect(() => {
    if (previousBusy.current && !busy) void load()
    previousBusy.current = busy
  }, [busy, load])
  const act = (work: () => Promise<unknown>, done?: () => void) => async () => {
    setError('')
    try {
      await work()
      done?.()
    } catch (problem) {
      setError((problem as Error).message)
    }
  }
  const when = (time: number) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
  return (
    <Panel
      title="Backups"
      description={`Data and files. Each backup is read back before it counts${offsite ? ', then copied off-site' : '. Kept on this server only'}.`}
      actions={
        <Button icon={<ArchiveIcon />} disabled={busy} title={busy ? BUSY : undefined} onClick={act(() => call('POST', `/instances/${instance.uuid}/backups`), onStarted('Backup started'))}>
          Back up now
        </Button>
      }
    >
      <div className="grid gap-4">
        {busy && <Text variant="secondary">Another job is in the way. Backup actions will be available when it finishes.</Text>}
        {loadError && <div className="flex flex-wrap items-center gap-2">
          <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
          <Button size="sm" onClick={() => void load()}>Retry</Button>
        </div>}
        {!data ? loadError ? null : (
          <Rows />
        ) : !data.length ? (
          <Text variant="secondary">No backups yet.</Text>
        ) : (
          <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
            {data.map((entry) => (
              <li key={entry.name} className="grid gap-2 px-3 py-2.5 sm:flex sm:flex-wrap sm:items-center sm:gap-x-3">
                <span className="grid min-w-0 flex-1 gap-1">
                  <span>{when(entry.time)}</span>
                  <span className="text-xs text-kumo-subtle">
                    {size(entry.size)}
                    {entry.documents !== undefined && ` · ${entry.tables} tables, ${entry.documents} documents`} · {entry.offsite && entry.local ? 'on the server and off-site' : entry.offsite ? 'off-site only' : 'on the server'}
                  </span>
                  <BackupBadges entry={entry} />
                  {entry.problem && <span className="text-xs text-kumo-danger">{entry.problem}</span>}
                  {entry.restoreTest && !entry.restoreTest.ok && <span className="text-xs text-kumo-danger">{entry.restoreTest.detail}</span>}
                </span>
                <span className="flex flex-wrap gap-1">
                  <Button size="sm" variant="ghost" icon={<DownloadSimpleIcon />} onClick={act(() => downloadBackup(instance.uuid, entry))}>
                    Download
                  </Button>
                  <Button size="sm" variant="ghost" icon={<CheckCircleIcon />} disabled={busy} title={busy ? BUSY : 'Read it back in full and, with a test backend set up, restore it there'} onClick={act(() => call('POST', `/instances/${instance.uuid}/backups/${entry.name}/verify`), onStarted('Check started'))}>
                    Check
                  </Button>
                  <Button size="sm" disabled={busy || entry.verified === false} title={busy ? BUSY : entry.verified === false ? 'This backup is damaged and cannot be restored' : undefined} onClick={() => (setRestoring(entry), setConfirm(''))}>
                    Restore
                  </Button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {restoring && (
          <form onSubmit={(event) => (event.preventDefault(), act(() => call('POST', `/instances/${instance.uuid}/backups/${restoring.name}/restore`, { confirm }), () => (setRestoring(null), onStarted('Restore started')()))())} className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
            <Text>
              Restoring the backup from {when(restoring.time)} replaces all data in {instance.name}. A safety backup of the current data is taken and checked first. If that fails, nothing is changed. Afterwards every table is compared with the backup. Functions and environment variables are not changed.
            </Text>
            {restoring.verified === null && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title="This backup has no recorded checksum" description="It is still read back in full before anything is replaced." />}
            <Input className="w-full" label={`Type "${instance.name}" to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" required />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setRestoring(null)}>
                Cancel
              </Button>
              <Button type="submit" variant="destructive" disabled={busy || confirm !== instance.name}>
                Replace data with this backup
              </Button>
            </div>
          </form>
        )}
        {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      </div>
    </Panel>
  )
}

function CodeSettings({ instance, onStarted }: { instance: Instance; onStarted: () => void }) {
  const { data, error: loadError } = useLoaded(() => call<{ code: Instance['code']; history: CodeDeploy[]; token: boolean }>('GET', `/instances/${instance.uuid}/source`), `/instances/${instance.uuid}/source`)
  const [form, setForm] = useState<{ repo: string; branch: string; path: string; autoDeploy: boolean } | null>(null)
  const [allowDeletes, setAllowDeletes] = useState(false)
  const [saved, setSaved] = useState(false)
  const current = form ?? (data ? { repo: data.code?.repo ?? '', branch: data.code?.branch ?? 'main', path: data.code?.path ?? '', autoDeploy: data.code?.autoDeploy ?? false } : null)
  const field = (key: 'repo' | 'branch' | 'path') => ({ value: current?.[key] ?? '', onChange: (event: { target: { value: string } }) => current && (setSaved(false), setForm({ ...current, [key]: event.target.value })) })
  const save = useSubmit(async () => {
    await call('POST', `/instances/${instance.uuid}/source`, current)
    setSaved(true)
  }, () => {})
  const deploy = (sha?: string) => call('POST', `/instances/${instance.uuid}/deploy`, { sha, allowIndexDeletes: allowDeletes }).then(onStarted, (problem: Error) => toasts.add({ title: 'The deploy did not start', description: problem.message, variant: 'error' }))
  if (loadError) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
  if (!data || !current) return <div style={{ minHeight: heldHeight('code', CODE_ROOM) }}><Rows /></div>
  const linked = Boolean(data.code) || saved
  return (
    <Hold id="code" ready min={CODE_ROOM} className="grid gap-5">
      <form onSubmit={save.submit} className="grid gap-4">
        <Text variant="secondary" size="sm">
          The panel fetches the commit, installs it, does a dry run, then deploys with the project&apos;s own Convex version.
          {data.token ? '' : ' Private repositories need GITHUB_TOKEN set on the panel.'}
        </Text>
        <div className="grid gap-4 sm:grid-cols-[2fr_1fr_1fr] [&>*]:min-w-0">
          <Input className="w-full" label="Repository" placeholder="owner/name" required {...field('repo')} />
          <Input className="w-full" label="Branch" {...field('branch')} />
          <Input className="w-full" label="Folder" placeholder="repository root" {...field('path')} />
        </div>
        <Switch label="Deploy every new commit" checked={current.autoDeploy} onCheckedChange={(checked) => (setSaved(false), setForm({ ...current, autoDeploy: checked }))} />
        <Text variant="secondary" size="sm">
          Checked every 2 minutes, after the first deploy from here. Never deletes an index on its own.
        </Text>
        {save.error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={save.error} />}
        <div className="flex justify-end">
          <Button type="submit" loading={save.pending} icon={saved ? <CheckCircleIcon weight="fill" /> : undefined}>
            {saved ? 'Saved' : 'Save'}
          </Button>
        </div>
      </form>

      {linked && (
        <section className="grid gap-3 border-t border-kumo-hairline pt-4">
          <div className="flex flex-wrap items-center gap-3">
            <Checkbox label="Allow index deletions" checked={allowDeletes} onCheckedChange={setAllowDeletes} />
            <Button className="ml-auto" variant="primary" icon={<GitBranchIcon />} onClick={() => deploy()}>
              Deploy latest {current.branch}
            </Button>
          </div>
          {data.history.length > 0 && (
            <ul className="max-h-56 divide-y divide-kumo-hairline overflow-auto rounded-lg border border-kumo-hairline text-sm">
              {data.history.map((entry, index) => (
                <li key={`${entry.commit}-${entry.at}`} className="flex items-center gap-3 px-3 py-2">
                  {entry.ok ? <CheckCircleIcon size={16} weight="fill" className="shrink-0 text-kumo-success" /> : <WarningCircleIcon size={16} weight="fill" className="shrink-0 text-kumo-danger" />}
                  <span className="min-w-0 flex-1">
                    <span className="font-mono text-[13px]">{entry.commit.slice(0, 7)}</span> <span>{entry.message}</span>
                    <span className="block truncate text-xs text-kumo-subtle" title={entry.note}>
                      {ago(entry.at)}
                      {entry.by ? ` · ${entry.by}` : ''}
                      {entry.ok ? '' : ` · ${entry.note ?? 'failed'}`}
                    </span>
                  </span>
                  {entry.ok && index > 0 && (
                    <Button size="sm" variant="ghost" onClick={() => deploy(entry.commit)}>
                      Redeploy
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </Hold>
  )
}

function GeneralSettings({ instance, onClose, onStarted }: { instance: Instance; onClose: () => void; onStarted: () => void }) {
  const { data, error: loadError } = useLoaded(() => call<{ name: string; limits: Limits }>('GET', `/instances/${instance.uuid}/settings`), `/instances/${instance.uuid}/settings`)
  const [name, setName] = useState(instance.name)
  const [limits, setLimits] = useState<Limits | null>(null)
  const current = limits ?? data?.limits ?? null
  const field = (key: keyof Limits) => ({ value: current?.[key] ?? '', onChange: (event: { target: { value: string } }) => current && setLimits({ ...current, [key]: event.target.value }) })
  const { error, pending, submit } = useSubmit(() => call('POST', `/instances/${instance.uuid}/settings`, { name, limits: current }), onStarted)
  if (loadError) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
  if (!data) return <div style={{ minHeight: heldHeight('general', GENERAL_ROOM) }}><Rows /></div>
  return (
    <Hold id="general" ready min={GENERAL_ROOM}>
    <form onSubmit={submit} className="grid gap-4">
      <Input className="w-full" label="Name" value={name} onChange={(event) => setName(event.target.value)} required />
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4 [&>*]:min-w-0">
        <Input className="w-full" label="Backend CPU" {...field('backendCpus')} />
        <Input className="w-full" label="Backend RAM" {...field('backendMemory')} />
        <Input className="w-full" label="Postgres CPU" {...field('postgresCpus')} />
        <Input className="w-full" label="Postgres RAM" {...field('postgresMemory')} />
      </div>
      <Footer error={error} pending={pending} label="Save" onClose={onClose} />
    </form>
    </Hold>
  )
}

function EnvSettings({ instance }: { instance: Instance }) {
  const [vars, setVars] = useState<{ name: string; value: string; secret?: boolean }[] | null>(null)
  const [shown, setShown] = useState<Record<string, boolean>>({})
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [pasting, setPasting] = useState<string | null>(null)
  const load = useCallback(() => call<{ name: string; value: string; secret?: boolean }[]>('GET', `/instances/${instance.uuid}/env`).then(setVars, (problem: Error) => setError(problem.message)), [instance.uuid])
  useEffect(() => void load(), [load])
  const change = async (work: () => Promise<unknown>) => {
    setPending(true)
    setError('')
    try {
      await work()
      await load()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="grid gap-4">
      {!vars ? (
        error ? null : <Rows />
      ) : !vars.length ? (
        <Text variant="secondary">None set.</Text>
      ) : (
        <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
          {vars.map((entry) => (
            <li key={entry.name} className="flex items-center gap-3 px-3 py-2">
              <span className="w-2/5 shrink-0 truncate font-mono text-[13px]" title={entry.name}>{entry.name}</span>
              {entry.secret ? (
                <span className="min-w-0 flex-1 text-kumo-subtle">Secret. Its value cannot be read.</span>
              ) : (
                <>
                  <button type="button" onClick={() => setShown({ ...shown, [entry.name]: !shown[entry.name] })} className="min-w-0 flex-1 truncate text-left font-mono text-[13px] text-kumo-subtle hover:text-kumo-default" aria-label={`${shown[entry.name] ? 'Hide' : 'Show'} the value of ${entry.name}`}>
                    {shown[entry.name] ? entry.value || '(empty)' : '••••••••'}
                  </button>
                  <CopyButton size="sm" variant="ghost" shape="square" aria-label={`Copy the value of ${entry.name}`} copy={() => navigator.clipboard.writeText(entry.value)} />
                </>
              )}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setName(entry.name)
                  setValue(entry.value)
                }}
              >
                Edit
              </Button>
              <Button size="sm" variant="ghost" shape="square" icon={<TrashIcon />} aria-label={`Remove ${entry.name}`} disabled={pending} onClick={() => change(() => call('DELETE', `/instances/${instance.uuid}/env/${entry.name}`))} />
            </li>
          ))}
        </ul>
      )}
      <form
        className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end [&>*]:min-w-0"
        onSubmit={(event) => {
          event.preventDefault()
          change(async () => {
            await call('POST', `/instances/${instance.uuid}/env`, { name, value })
            setName('')
            setValue('')
          })
        }}
      >
        <Input className="w-full" label="Name" placeholder="RESEND_API_KEY" value={name} onChange={(event) => setName(event.target.value)} required />
        {/* A one-line field drops line breaks, so a value that has them, or is pasted with them, gets a box. */}
        {value.includes('\n') ? (
          <Textarea className="w-full font-mono text-[13px]" label="Value" autoFocus value={value} onValueChange={setValue} />
        ) : (
          <Input
            className="w-full"
            label="Value"
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onPaste={(event) => {
              const text = event.clipboardData.getData('text').replace(/\r\n/g, '\n')
              if (!/\n./.test(text)) return
              event.preventDefault()
              setValue(text)
            }}
          />
        )}
        <Button type="submit" variant="primary" loading={pending}>
          {vars?.some((entry) => entry.name === name) ? 'Update' : 'Add'}
        </Button>
      </form>
      {pasting == null ? (
        <Button className="justify-self-start" variant="ghost" icon={<ClipboardTextIcon />} onClick={() => setPasting('')}>
          Paste a .env file
        </Button>
      ) : (
        <PasteEnv
          text={pasting}
          onChange={setPasting}
          existing={vars ?? []}
          pending={pending}
          onCancel={() => setPasting(null)}
          onApply={(entries) =>
            change(async () => {
              for (const entry of entries) await call('POST', `/instances/${instance.uuid}/env`, entry)
              toasts.add({ title: `Saved ${entries.length} variable${entries.length === 1 ? '' : 's'}`, variant: 'success' })
              setPasting(null)
            })
          }
        />
      )}
      {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
    </div>
  )
}

function PasteEnv({ text, onChange, existing, pending, onCancel, onApply }: { text: string; onChange: (text: string) => void; existing: { name: string; value: string }[]; pending: boolean; onCancel: () => void; onApply: (entries: { name: string; value: string }[]) => void }) {
  const { entries, problems } = parseDotenv(text)
  const changed = entries.filter((entry) => existing.find((old) => old.name === entry.name)?.value !== entry.value)
  const updates = changed.filter((entry) => existing.some((old) => old.name === entry.name)).length
  return (
    <div className="grid gap-3 rounded-lg border border-kumo-hairline p-3">
      <Textarea label="Paste KEY=value lines" className="min-h-36 w-full font-mono text-[13px]" value={text} onValueChange={onChange} placeholder={'RESEND_API_KEY=re_...\nOPENAI_API_KEY=sk-...'} autoFocus />
      <div className="flex flex-wrap items-center gap-2">
        {/* Two lines are held, so a problem showing up moves nothing. */}
        <div className="flex min-h-10 min-w-0 flex-1 basis-60 items-center" role="status">
          {problems.length ? (
            <span className="line-clamp-2 text-sm text-kumo-warning [overflow-wrap:anywhere]" title={problems.join('\n')}>
              {problems.length > 1 ? `${problems.length} lines to fix. ` : ''}
              {problems[0]}
            </span>
          ) : (
            <Text variant="secondary" size="sm">
              {!entries.length ? 'Nothing to add yet.' : !changed.length ? 'Everything here is already set.' : `Adds ${changed.length - updates}, changes ${updates}${entries.length > changed.length ? `, ${entries.length - changed.length} already match` : ''}.`}
            </Text>
          )}
        </div>
        <span className="ml-auto flex gap-2">
          <Button onClick={onCancel}>Cancel</Button>
          <Button variant="primary" loading={pending} disabled={!changed.length || problems.length > 0} onClick={() => onApply(changed)}>
            Save {changed.length || ''}
          </Button>
        </span>
      </div>
    </div>
  )
}

function RollbackDialog({ instance, onClose, onStarted }: { instance: Instance; onClose: () => void; onStarted: () => void }) {
  const { data, error: loadError } = useLoaded(() => call<Deploy[]>('GET', `/instances/${instance.uuid}/deploys`))
  const choices = (data ?? []).filter((deploy) => !deploy.current)
  const [picked, setPicked] = useState('')
  const [restoreData, setRestoreData] = useState(false)
  const [confirmed, setConfirmed] = useState(false)
  const offline = !instance.health.ok
  const imageId = picked || choices[0]?.imageId || ''
  const chosen = choices.find((deploy) => deploy.imageId === imageId)
  const { error, pending, submit } = useSubmit(() => call('POST', `/instances/${instance.uuid}/rollback`, { imageId, withoutSafetyBackup: offline && confirmed, restoreData: !offline && restoreData && Boolean(chosen?.hasBackup) }), onStarted)
  return (
    <Modal title={`Roll back ${instance.name}`} onClose={onClose}>
      {loadError ? (
        <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
      ) : !data ? (
        <Rows />
      ) : (
        <form onSubmit={submit} className="grid gap-4">
          <Text variant="secondary" size="sm">
            These are the images this instance ran while it was answering, newest first. They stay on the server, so going back is a restart with no download.
          </Text>
          <div className="grid gap-2" role="radiogroup" aria-label="Image to go back to">
            {choices.map((deploy, index) => (
              <button
                key={deploy.imageId}
                type="button"
                role="radio"
                aria-checked={deploy.imageId === imageId}
                onClick={() => setPicked(deploy.imageId)}
                className={cn('flex items-center gap-3 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors', deploy.imageId === imageId ? 'border-kumo-brand bg-kumo-tint' : 'border-kumo-hairline hover:bg-kumo-tint')}
              >
                <span className={cn('grid size-4 shrink-0 place-items-center rounded-full border', deploy.imageId === imageId ? 'border-kumo-brand' : 'border-kumo-line')}>{deploy.imageId === imageId && <span className="size-2 rounded-full bg-kumo-brand" />}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-mono text-[13px]">{deploy.commit.slice(0, 10) || 'unknown commit'}</span>
                  <span className="block text-xs text-kumo-subtle">
                    built {day(deploy.built)} · first seen here {ago(deploy.since)}
                  </span>
                </span>
                {index === 0 && <Badge variant="info">Previous</Badge>}
                {deploy.hasBackup && <Badge variant="outline">Backup</Badge>}
              </button>
            ))}
          </div>
          {offline ? (
            <Checkbox label="The backend is unreachable. Roll back the image without a safety backup and leave data unchanged." checked={confirmed} onCheckedChange={setConfirmed} />
          ) : <Checkbox label="Also restore the data backup taken while that image was running" checked={restoreData && Boolean(chosen?.hasBackup)} disabled={!chosen?.hasBackup} onCheckedChange={setRestoreData} />}
          <Banner
            size="sm"
            variant="alert"
            icon={<WarningIcon weight="fill" />}
            title="An older backend may not open newer data"
            description="If the instance does not come back on the older image, it is returned to what it runs now. Restoring the backup replaces all data and loses everything written since."
          />
          <Footer error={error} pending={pending} label="Roll back" disabled={!chosen || (offline && !confirmed)} onClose={onClose} />
        </form>
      )}
    </Modal>
  )
}

function DomainResults({ results }: { results: DomainTest[] }) {
  const icon = { ok: <CheckCircleIcon weight="fill" className="shrink-0 text-kumo-success" />, fail: <XCircleIcon weight="fill" className="shrink-0 text-kumo-danger" />, unknown: <WarningIcon weight="fill" className="shrink-0 text-kumo-inactive" /> }
  return (
    <Reveal>
      <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm" role="status" aria-label="Test results">
        {results.map(({ host, ok, ms, steps }) => (
          <li key={host} className="grid gap-1.5 px-3 py-2.5">
            <div className="flex items-center gap-2">
              {icon[ok ? 'ok' : 'fail']}
              <span className="min-w-0 flex-1 truncate font-medium">{host}</span>
              <span className={cn('shrink-0 tabular-nums', ok ? 'text-kumo-subtle' : 'text-kumo-danger')}>{ok ? `Works${ms == null ? '' : `, ${ms} ms`}` : 'Does not work'}</span>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 pl-5.5 text-xs text-kumo-subtle">
              {steps.map((step) => (
                <span key={step.name} className="flex items-center gap-1" title={step.detail}>
                  {icon[step.state]}
                  {step.name}
                  <span className="sr-only">: {step.detail}</span>
                </span>
              ))}
            </div>
            {steps.filter((step) => step.state === 'fail').map((step) => (
              <p key={step.name} className="pl-5.5">{step.detail}</p>
            ))}
          </li>
        ))}
      </ul>
    </Reveal>
  )
}

const TARGETS: Record<DomainTarget, string> = { api: 'API', site: 'HTTP actions' }

function DomainsDialog({ instance, dns, onClose, onStarted }: { instance: Instance; dns: boolean; onClose: () => void; onStarted: () => void }) {
  const host = (url: string | null) => (url?.startsWith('https://') ? new URL(url).host : '')
  const [main, setMain] = useState<Record<DomainTarget, string>>({ api: host(instance.url), site: host(instance.siteUrl) })
  const [extra, setExtra] = useState<Domain[]>(instance.domains)
  const added = useRef<HTMLInputElement>(null)
  const [removeDns, setRemoveDns] = useState(false)
  const { data: cloudflare } = useLoaded(() => call<{ managed: boolean; zones: Zone[] }>('GET', `/instances/${instance.uuid}/domains`))
  const [results, setResults] = useState<DomainTest[] | null>(null)
  const [testing, setTesting] = useState(false)
  const { error, pending, submit } = useSubmit(() => call('POST', `/instances/${instance.uuid}/domains`, { apiHost: main.api, siteHost: main.site, domains: extra, removeDns }), onStarted)
  const clean = (value: string) => value.trim().toLowerCase()
  const before: Domain[] = [...(['api', 'site'] as const).flatMap((to) => (host(to === 'api' ? instance.url : instance.siteUrl) ? [{ host: host(to === 'api' ? instance.url : instance.siteUrl), to }] : [])), ...instance.domains]
  const after = new Set([main.api, main.site, ...extra.map((domain) => domain.host)].map(clean))
  const dropped = before.filter((domain) => !after.has(domain.host))
  const changed = JSON.stringify([clean(main.api), clean(main.site), extra.map((domain) => [clean(domain.host), domain.to])]) !== JSON.stringify([host(instance.url), host(instance.siteUrl), instance.domains.map((domain) => [domain.host, domain.to])])
  // Domains that were there before stay, wherever they are. Only new ones have to be theirs.
  const problemOf = (value: string) => {
    const name = clean(value)
    if (!cloudflare?.managed || !HOST_RE.test(name) || before.some((domain) => domain.host === name)) return null
    return ownershipProblem(name, cloudflare.zones)
  }
  const isTheirs = (value: string) => Boolean(cloudflare?.managed && HOST_RE.test(clean(value)) && !ownershipProblem(clean(value), cloudflare.zones))
  const blocked = [main.api, main.site, ...extra.map((domain) => domain.host)].some(problemOf)
  const test = async () => {
    setTesting(true)
    try {
      setResults(await call<DomainTest[]>('POST', `/instances/${instance.uuid}/domains/test`))
    } catch (problem) {
      toasts.add({ title: 'The test did not run', description: (problem as Error).message, variant: 'error' })
    } finally {
      setTesting(false)
    }
  }
  const edit = (index: number, next: Partial<Domain>) => setExtra(extra.map((domain, at) => (at === index ? { ...domain, ...next } : domain)))
  const promote = (index: number) => {
    const { host: chosen, to } = extra[index]
    const old = main[to]
    setMain({ ...main, [to]: chosen })
    setExtra(old ? extra.map((domain, at) => (at === index ? { host: old, to } : domain)) : extra.filter((_, at) => at !== index))
  }
  return (
    <Modal title={`Domains for ${instance.name}`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-6">
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Main API address" placeholder="cloud-convex.example.com" value={main.api} onChange={(event) => setMain({ ...main, api: event.target.value })} required />
          <Input className="w-full" label="Main HTTP actions address" placeholder="site-convex.example.com" value={main.site} onChange={(event) => setMain({ ...main, site: event.target.value })} required />
          {[main.api, main.site].map(problemOf).filter(Boolean).map((problem) => <p key={problem} className="text-sm text-kumo-danger sm:col-span-2">{problem}.</p>)}
          <p className="text-sm text-kumo-subtle sm:col-span-2">Convex uses these two in file links and as the sign-in issuer, whichever domain a visitor came through.</p>
        </div>
        <fieldset className="grid gap-3">
          <legend className="contents">
            <span className="block text-sm font-medium">More domains</span>
            <span className="-mt-2 block text-sm text-kumo-subtle">They lead to the same backend and the same data.</span>
          </legend>
          {extra.length > 0 && (
            <ul className="grid divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline">
              {extra.map((domain, index) => (
                <li key={index} className="p-2">
                  <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                  <Input ref={index === extra.length - 1 ? added : undefined} className="w-full sm:w-auto sm:flex-1" aria-label={`Domain ${index + 1}`} placeholder="convex.example.org" value={domain.host} onChange={(event) => edit(index, { host: event.target.value })} required />
                  <Select className="min-w-0 flex-1 sm:w-36 sm:flex-none" aria-label={`What domain ${index + 1} leads to`} value={domain.to} onValueChange={(value) => edit(index, { to: value as DomainTarget })} items={TARGETS} />
                  <Button type="button" variant="ghost" disabled={!domain.host.trim()} title={`Use it as the main ${TARGETS[domain.to]} address`} onClick={() => promote(index)}>
                    Make main
                  </Button>
                  <Button type="button" variant="ghost" shape="square" icon={<XIcon />} aria-label={`Remove ${domain.host || `domain ${index + 1}`}`} onClick={() => setExtra(extra.filter((_, at) => at !== index))} />
                  </div>
                  {HOST_RE.test(clean(domain.host)) && (problemOf(domain.host) || isTheirs(domain.host)) && (
                    <p className={cn('flex items-center gap-1.5 px-1 pt-1.5 text-xs', problemOf(domain.host) ? 'text-kumo-danger' : 'text-kumo-subtle')}>
                      {problemOf(domain.host) ? <WarningCircleIcon weight="fill" className="shrink-0" /> : <CheckCircleIcon weight="fill" className="shrink-0 text-kumo-success" />}
                      {problemOf(domain.host) ? `${problemOf(domain.host)}.` : 'In your Cloudflare account'}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            icon={<PlusIcon />}
            disabled={extra.length >= MOST_DOMAINS}
            onClick={() => {
              flushSync(() => setExtra([...extra, { host: '', to: 'api' }]))
              added.current?.focus()
            }}
          >
            Add a domain
          </Button>
          <Button type="button" icon={<PlugsConnectedIcon />} loading={testing} disabled={changed || !before.length} title={changed ? 'Set the domains first, then test them' : undefined} onClick={test}>
            Test domains
          </Button>
          </div>
          {results && !changed && <DomainResults results={results} />}
        </fieldset>
        {dropped.length > 0 && (
          <Banner
            size="sm"
            variant="alert"
            icon={<WarningIcon weight="fill" />}
            title={`${dropped.map((domain) => domain.host).join(' and ')} will stop working`}
            description="Apps that still connect there lose their backend."
            action={
              <Button type="button" size="sm" onClick={() => setExtra([...extra.filter((domain) => domain.host.trim()), ...dropped])}>
                Keep {dropped.length === 1 ? 'it' : 'them'}
              </Button>
            }
          />
        )}
        {dns && dropped.length > 0 && <RecordsChoice uuid={instance.uuid} hosts={dropped.map((domain) => domain.host)} checked={removeDns} onChange={setRemoveDns} />}
        <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">
          <li>{dns ? 'A new domain must be active in your Cloudflare account. Its DNS record is made for you.' : 'Cloudflare is not connected, so point new domains at the server yourself. Test them after you set them.'}</li>
          <li>Restarts the instance, which can take half a minute. If its main address does not answer, everything is put back.</li>
        </ul>
        <Footer error={error} pending={pending} label="Set domains" disabled={!changed || blocked} onClose={onClose} />
      </form>
    </Modal>
  )
}

function RebuildDialog({ instance, onClose, onStarted }: { instance: Instance; onClose: () => void; onStarted: () => void }) {
  const { error, pending, submit } = useSubmit(() => call('POST', `/instances/${instance.uuid}/rebuild`), onStarted)
  return (
    <Modal title={`Rebuild ${instance.name} onto fresh storage`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-3 text-sm">
        <p>Convex never deletes old function packages or replaced search index files, so an instance's bucket folders only grow. A rebuild moves the data to a new, empty folder so the old one can be deleted.</p>
        <ol className="grid list-decimal gap-1 pl-5 text-kumo-strong">
          <li>Back up the data and files, and save the Convex environment variables.</li>
          <li>Stop this copy and start a fresh one on the same addresses with the same admin key.</li>
          <li>Import the backup into the fresh copy.</li>
          <li>You run "npx convex deploy" from your project, then press Finish.</li>
        </ol>
        <Banner
          size="sm"
          variant="alert"
          icon={<WarningIcon weight="fill" />}
          title="Pick a quiet time"
          description="The app is down from step 2 until you deploy. Writes made while the backup runs, pending scheduled functions and cron state are not carried over. Nothing is deleted until you press Finish, and Undo puts the old copy back."
        />
        <Footer error={error} pending={pending} label="Start rebuild" onClose={onClose} />
      </form>
    </Modal>
  )
}

const CONFIRM = {
  stop: {
    title: (name: string) => `Stop ${name}`,
    text: 'Every app that uses this backend loses its connection until you start it again. Its data stays, and nothing starts it on its own.',
    label: 'Stop instance',
    path: (uuid: string) => ['POST', `/instances/${uuid}/stop`] as const,
  },
  finish: {
    title: (name: string) => `Finish rebuild of ${name}`,
    text: 'This deletes the old copy, its database volume and every object in its old bucket folder. After this there is no Undo.',
    label: 'Delete old copy and free storage',
    path: (uuid: string) => ['POST', `/instances/${uuid}/rebuild/finish`] as const,
  },
  undo: {
    title: (name: string) => `Undo rebuild of ${name}`,
    text: 'This deletes the new copy and starts the old one again. Anything written to the new copy since the rebuild is lost.',
    label: 'Put the old copy back',
    path: (uuid: string) => ['POST', `/instances/${uuid}/rebuild/undo`] as const,
  },
  delete: {
    title: (name: string) => `Delete ${name}`,
    text: 'This removes the Coolify service and its Postgres volume. The data cannot be recovered from here. Its bucket folders are left in place.',
    label: 'Delete instance',
    path: (uuid: string) => ['DELETE', `/instances/${uuid}`] as const,
  },
}

/** Which DNS records go too, asked for only when something is given up. */
function RecordsChoice({ uuid, hosts, checked, onChange }: { uuid: string; hosts?: string[]; checked: boolean; onChange: (value: boolean) => void }) {
  const { data } = useLoaded(() => call<RecordFate[]>('GET', `/instances/${uuid}/domains/records`))
  // Ticked only once the list is there to read, and never left on behind a form that no longer shows it.
  useEffect(() => {
    if (data) onChange(true)
    return () => onChange(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data])
  const mine = data?.filter((record) => !hosts || hosts.includes(record.host)) ?? []
  const going = mine.filter((record) => record.removable)
  const staying = mine.filter((record) => !record.removable && record.why !== 'has no DNS record of its own')
  if (!going.length && !staying.length) return null
  return (
    <Reveal>
      <div className="grid gap-2 text-sm">
        {going.length > 0 && <Checkbox label={`Also remove ${going.length} DNS ${going.length === 1 ? 'record' : 'records'} in Cloudflare`} checked={checked} onCheckedChange={(value) => onChange(value === true)} />}
        <ul className="grid gap-0.5 pl-6 text-xs text-kumo-subtle [overflow-wrap:anywhere]">
          {going.map((record) => <li key={record.host} className={cn('font-mono', !checked && 'line-through')}>{record.host}</li>)}
          {staying.map((record) => <li key={record.host}><span className="font-mono">{record.host}</span> stays: it {record.why}.</li>)}
        </ul>
      </div>
    </Reveal>
  )
}

function ConfirmDialog({ kind, instance, onClose, onStarted }: { kind: keyof typeof CONFIRM; instance: Instance; onClose: () => void; onStarted: () => void }) {
  const copy = CONFIRM[kind]
  const [confirm, setConfirm] = useState('')
  const [removeDns, setRemoveDns] = useState(false)
  const { error, pending, submit } = useSubmit(async () => {
    const [method, path] = copy.path(instance.uuid)
    const done = await call<{ dns?: string[] }>(method, path, { confirm, ...(kind === 'delete' ? { removeDns } : {}) })
    const left = done.dns?.filter((line) => line.includes(' stay'))
    if (left?.length) toasts.add({ title: 'A DNS record was left in Cloudflare', description: left.join(' ') })
  }, onStarted)
  return (
    <Modal title={copy.title(instance.name)} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text>{copy.text}</Text>
        {kind === 'delete' && <RecordsChoice uuid={instance.uuid} checked={removeDns} onChange={setRemoveDns} />}
        {kind !== 'stop' && <Input label={`Type "${instance.name}" to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" required />}
        <Footer error={error} pending={pending} label={copy.label} onClose={onClose} danger={kind !== 'undo'} />
      </form>
    </Modal>
  )
}

const GENERAL_ROOM: [number, number] = [287, 206]
const CODE_ROOM: [number, number] = [459, 242]
const DEPLOY_ROOM: [number, number] = [297, 234]

function useLoaded<T>(load: () => Promise<T>, path?: string) {
  const [result, setResult] = useState<{ data?: T; error?: string }>({ data: (path && recall<T>(path)) || undefined })
  useEffect(() => {
    load().then(
      (data) => setResult({ data }),
      (error: Error) => setResult({ error: error.message }),
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return result
}

function DeployCommands({ instance }: { instance: Instance }) {
  const { data, error } = useLoaded(() => call<{ adminKey: string; url: string }>('GET', `/instances/${instance.uuid}/admin-key`))
  const [tab, setTab] = useState('once')
  const text = !data
    ? ''
    : tab === 'once'
      ? `# Run from your project folder\nCONVEX_SELF_HOSTED_URL='${data.url}' \\\n  CONVEX_SELF_HOSTED_ADMIN_KEY='${data.adminKey}' \\\n  npx convex deploy`
      : `# Add to .env.local in your project, then run: npx convex deploy\nCONVEX_SELF_HOSTED_URL=${data.url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${data.adminKey}`
  return (
    <>
      {error ? (
        <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
      ) : !data ? (
        <div style={{ minHeight: heldHeight('deploy', DEPLOY_ROOM) }}><Rows /></div>
      ) : (
        <Hold id="deploy" ready min={DEPLOY_ROOM} className="grid gap-4">
          <Tabs
            className="w-fit max-w-full"
            variant="segmented"
            value={tab}
            onValueChange={setTab}
            tabs={[
              { value: 'once', label: 'One command' },
              { value: 'file', label: '.env.local' },
            ]}
          />
          <CopyBlock key={tab} text={text} />
        </Hold>
      )}
    </>
  )
}

function CloneDialog({ instance, dns, onClose, onStarted }: { instance: Instance; dns: boolean; onClose: () => void; onStarted: () => void }) {
  const [form, setForm] = useState({ name: `${instance.name} staging`, apiHost: '', siteHost: '' })
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => setForm({ ...form, [key]: event.target.value }) })
  const { error, pending, submit } = useSubmit(() => call('POST', `/instances/${instance.uuid}/clone`, form), onStarted)
  return (
    <Modal title={`Clone ${instance.name}`} onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Input className="w-full" label="Name of the copy" required {...field('name')} />
        <Input className="w-full" label="API address" placeholder="cloud-staging.example.com" required {...field('apiHost')} />
        <Input className="w-full" label="HTTP actions address" placeholder="site-staging.example.com" required {...field('siteHost')} />
        <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">
          <li>The copy gets the same limits, a copy of the data, files and environment variables, and its own secret and database.</li>
          <li>{instance.name} keeps running and is not changed. It is backed up first; that backup is what gets copied.</li>
          <li>{dns ? 'DNS records for both addresses are created in Cloudflare.' : 'DNS is not set up on this panel, so both addresses must already point at the server.'}</li>
          <li>The copy has no functions until you deploy to it. Its Code tab has the commands.</li>
        </ul>
        <Footer error={error} pending={pending} label="Clone instance" onClose={onClose} />
      </form>
    </Modal>
  )
}

const BACKUP_EVERY = { 0: 'Nightly only', 1: 'Every hour', 2: 'Every 2 hours', 4: 'Every 4 hours', 6: 'Every 6 hours', 12: 'Every 12 hours' }

function AutomationDialog({ instances, onClose }: { instances: Instance[]; onClose: () => void }) {
  const { data, error: loadError } = useLoaded(() => call<{ policy: Policy; rollout: Rollout | null; latest: State['latest']; canUpgrade: boolean }>('GET', '/policy'))
  const [edited, setEdited] = useState<Policy | null>(null)
  const policy = edited ?? data?.policy ?? null
  const set = (change: Partial<Policy>) => policy && setEdited({ ...policy, ...change })
  const { error, pending, submit } = useSubmit(() => call('POST', '/policy', policy), onClose)
  const hours = Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), `${String(hour).padStart(2, '0')}:00 UTC`]))
  const rollout = data?.rollout && data.latest?.commit === data.rollout.commit ? data.rollout : null
  const canaryName = instances.find((instance) => instance.uuid === policy?.canary)?.name
  const runningInstances = instances.filter((instance) => !instance.stopped)
  const chosen = new Set(runningInstances.map((instance) => policy?.backupEvery?.[instance.uuid] ?? 0))
  const sameEvery = chosen.size === 1 ? String([...chosen][0]) : 'mixed'
  // Stopped instances are not listed here, so "All instances" keeps what they have saved.
  const stoppedEvery = Object.fromEntries(Object.entries(policy?.backupEvery ?? {}).filter(([uuid]) => !runningInstances.some((instance) => instance.uuid === uuid)))
  return (
    <Modal title="Automation" onClose={onClose} size="lg">
      {loadError ? (
        <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
      ) : !data || !policy ? (
        <Rows />
      ) : (
        <form onSubmit={submit} className="grid gap-5">
          <Select className="w-full" label="Quiet hour" hideLabel={false} description="When upgrades and nightly restarts may start." value={String(policy.quietHour)} onValueChange={(value) => set({ quietHour: Number(value) })} items={hours} />

          <section className="grid gap-3 rounded-lg border border-kumo-hairline p-4">
            <Switch label="Upgrade automatically" checked={policy.autoUpgrade} disabled={!data.canUpgrade} onCheckedChange={(checked) => set({ autoUpgrade: checked })} />
            {!data.canUpgrade && <Text variant="secondary" size="sm">Needs Docker access on the panel.</Text>}
            <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
              <Select className="w-full" label="Upgrade this one first" hideLabel={false} disabled={!policy.autoUpgrade} value={policy.canary ?? 'none'} onValueChange={(value) => set({ canary: value === 'none' ? null : String(value) })} items={{ none: 'No canary: the first one goes first', ...Object.fromEntries(instances.map((instance) => [instance.uuid, instance.name])) }} />
              <Input className="w-full" label="Then wait (hours)" type="number" min={0} max={720} disabled={!policy.autoUpgrade || !policy.canary} value={String(policy.soakHours)} onChange={(event) => set({ soakHours: Number(event.target.value) })} />
            </div>
            <HowItWorks>
              <li>Each instance is backed up, then upgraded one at a time. A failure stops the run and puts that instance back.</li>
              <li>If {canaryName ?? 'the first one'} is not healthy through the wait, the rest are left alone.</li>
              <li>A failed image is not tried again. An instance you rolled back stays where you put it.</li>
            </HowItWorks>
            {rollout && (
              <Banner
                size="sm"
                variant={rollout.state === 'failed' || rollout.state === 'halted' ? 'error' : 'secondary'}
                icon={<LightningIcon weight="fill" />}
                title={
                  rollout.state === 'soaking'
                    ? `Commit ${rollout.commit.slice(0, 10)} reached the canary ${ago(rollout.canaryAt)}. The rest follow after ${policy.soakHours} hours.`
                    : rollout.state === 'rolling'
                      ? `Commit ${rollout.commit.slice(0, 10)} is rolling out in batches. Schedule shows each instance's checks.`
                      : rollout.state === 'done'
                      ? `Commit ${rollout.commit.slice(0, 10)} was rolled out ${ago(rollout.canaryAt)}.`
                      : `Commit ${rollout.commit.slice(0, 10)} was stopped: ${rollout.note}`
                }
              />
            )}
          </section>

          <section className="grid gap-3 rounded-lg border border-kumo-hairline p-4">
            <div>
              <div className="font-medium">Restart every night</div>
              <Text variant="secondary" size="sm">
                Convex holds on to memory until it restarts. A restart takes a few seconds.
              </Text>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {instances.map((instance) => (
                <Checkbox
                  key={instance.uuid}
                  label={instance.name}
                  checked={policy.restarts.includes(instance.uuid)}
                  onCheckedChange={(checked) => set({ restarts: checked ? [...policy.restarts, instance.uuid] : policy.restarts.filter((uuid) => uuid !== instance.uuid) })}
                />
              ))}
            </div>
          </section>
          <section className="grid gap-3 rounded-lg border border-kumo-hairline p-4">
            <div>
              <div className="font-medium">Back up more often</div>
              <Text variant="secondary" size="sm">
                On top of the nightly backup. Off-site, copies older than 2 days are thinned to one a day.
              </Text>
            </div>
            <Select
              className="w-full sm:w-80"
              label="All instances"
              hideLabel={false}
              value={sameEvery}
              onValueChange={(value) => value !== 'mixed' && set({ backupEvery: Number(value) ? { ...stoppedEvery, ...Object.fromEntries(runningInstances.map((instance) => [instance.uuid, Number(value)])) } : stoppedEvery })}
              items={{ ...(sameEvery === 'mixed' ? { mixed: 'Different per instance' } : {}), ...BACKUP_EVERY }}
            />
            <div className="grid gap-3 border-t border-kumo-hairline pt-3 sm:grid-cols-2 [&>*]:min-w-0">
              {instances
                .filter((instance) => !instance.stopped)
                .map((instance) => (
                  <Select
                    key={instance.uuid}
                    className="w-full"
                    label={instance.name}
                    hideLabel={false}
                    value={String(policy.backupEvery?.[instance.uuid] ?? 0)}
                    onValueChange={(value) => {
                      const next = { ...policy.backupEvery }
                      if (Number(value)) next[instance.uuid] = Number(value)
                      else delete next[instance.uuid]
                      set({ backupEvery: next })
                    }}
                    items={BACKUP_EVERY}
                  />
                ))}
            </div>
          </section>
          <section className="grid gap-3 rounded-lg border border-kumo-hairline p-4">
            <Switch label="Apply known fixes automatically" checked={policy.fixes} onCheckedChange={(checked) => set({ fixes: checked })} />
            <HowItWorks>
              <li>R2 uploads: adds the equal-part setting when uploads fail, or at the quiet hour before they do.</li>
              <li>DNS: creates a missing record, and corrects a wrong one once the instance stops answering. Working instances, CNAMEs and hosts with several records are left alone.</li>
              <li>Each fix runs at most once a day. One that does not hold waits for you.</li>
            </HowItWorks>
          </section>

          <section className="grid gap-3 rounded-lg border border-kumo-hairline p-4">
            <div>
              <div className="font-medium">Size memory and CPU to usage</div>
              <Text variant="secondary" size="sm">
                Each instance can pick its own mode in Settings.
              </Text>
            </div>
            <Select className="w-full sm:w-80" label="Mode" hideLabel={false} value={policy.sizing} onValueChange={(value) => set({ sizing: value as SizingMode })} items={SIZING_LABEL} />
            <SizingRules />
          </section>
          <section className="grid gap-2 rounded-lg border border-kumo-hairline p-4">
            <Switch label="Clean unused bucket files weekly" checked={policy.cleanStorage} onCheckedChange={(checked) => set({ cleanStorage: checked })} />
            <Text variant="secondary" size="sm">
              Moves function packages and search index files that nothing uses to a trash folder, then deletes them a week later. Uploaded user files are never touched.
            </Text>
          </section>
          <Footer error={error} pending={pending} label="Save" onClose={onClose} />
        </form>
      )}
    </Modal>
  )
}

function StoragePage({ busy, jobs, onStarted, show }: { busy: boolean; jobs: number; onStarted: () => void; show: (modal: Modal) => void }) {
  const [view, setView] = useState<StorageView | null>(() => recall<StorageView>('/storage'))
  const [loadError, setLoadError] = useState('')
  const [actionError, setError] = useState('')
  const error = actionError || loadError
  useEffect(() => {
    call<StorageView>('GET', '/storage').then((next) => (setView(next), setLoadError('')), (problem: Error) => setLoadError(problem.message))
  }, [busy, jobs])
  const run = (path: string) => async () => {
    setError('')
    try {
      await call('POST', path)
      onStarted()
    } catch (problem) {
      setError((problem as Error).message)
    }
  }
  const scan = run('/storage/scan')
  const total = view?.folders.reduce((sum, folder) => sum + folder.bytes, 0) ?? 0
  const leftover = view?.folders.filter((folder) => folder.state === 'leftover') ?? []
  const scanned = Boolean(view?.scannedAt)
  const actions = scanned && (
    <>
      <Button icon={<BroomIcon />} disabled={busy} title={busy ? BUSY : undefined} onClick={run('/storage/clean')}>
        Clean now
      </Button>
      <Button icon={<ArrowsClockwiseIcon />} disabled={busy} title={busy ? BUSY : undefined} onClick={scan}>
        Scan again
      </Button>
    </>
  )
  const description = view?.scannedAt
    ? `${size(total)} in ${view.folders.length} folders, scanned ${ago(view.scannedAt)}.${leftover.length ? ` ${size(leftover.reduce((sum, folder) => sum + folder.bytes, 0))} belongs to no instance.` : ''}`
    : 'What each instance keeps in your buckets.'
  return (
    <Page title="Storage" description={description} actions={actions}>
      {error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      {!view && !error && <ListLoading rows={5} />}
      {view && !scanned && (
        <LayerCard>
          <Empty
            icon={<EmptyBerth />}
            title="Not scanned yet"
            description="A scan lists every folder, its size and the instance it belongs to. It changes nothing."
            contents={
              <Button variant="primary" icon={<MagnifyingGlassIcon />} disabled={busy} title={busy ? BUSY : undefined} onClick={scan}>
                Scan storage
              </Button>
            }
          />
        </LayerCard>
      )}
      {view && (
      <div className="grid gap-4 empty:hidden">
      {view.unidentified.length > 0 && view.scannedAt && (
        <Banner
          size="sm"
          variant="secondary"
          icon={<WarningIcon weight="fill" />}
          title={`No known folder yet for ${view.unidentified.join(', ')}`}
          description="A folder is learned from the instance's first backup. Until then, left-over folders cannot be deleted. For a stopped instance, start it and back it up, or delete it in Coolify."
        />
      )}
      {view.folders.length > 0 && (
        <LayerCard className="divide-y divide-kumo-hairline p-0">
          {view.folders.map((folder) => {
            const [name, note] = (folder.owner ?? 'No instance').split(/,\s*/, 2)
            return (
              <div key={folder.prefix} className="flex items-center gap-3 px-4 py-3 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium">{name}</span>
                    {folder.state === 'leftover' && <Badge variant="warning">Left over</Badge>}
                    {folder.state === 'rebuild' && <Badge variant="info">Waiting on a rebuild</Badge>}
                  </span>
                  <span className="block text-xs text-kumo-subtle">
                    {note ? `${note[0].toUpperCase()}${note.slice(1)} · ` : ''}
                    {folder.objects.toLocaleString()} objects · written {ago(folder.newest)}
                  </span>
                  <span className="hidden truncate font-mono text-xs text-kumo-subtle sm:block">{folder.prefix}</span>
                  <span className="mt-1.5 block h-1 overflow-hidden rounded-full bg-kumo-recessed" aria-hidden>
                    <span className={cn('block h-full rounded-full', folder.state === 'live' ? 'bg-kumo-brand' : 'bg-kumo-line')} style={{ width: `${total ? Math.max(1, (folder.bytes / total) * 100) : 0}%` }} />
                  </span>
                </span>
                <span className="shrink-0 text-right font-medium tabular-nums">{size(folder.bytes)}</span>
                {folder.state === 'trash' && (
                  <DropdownMenu>
                    <DropdownMenu.Trigger render={<Button size="sm" className="shrink-0" shape="square" icon={<DotsThreeIcon weight="bold" />} aria-label="Trash actions" />} />
                    <DropdownMenu.Content align="end">
                      <DropdownMenu.Item icon={ArrowCounterClockwiseIcon} disabled={busy} onClick={run('/storage/restore')}>
                        <Hint label="Restore" why={busy ? BUSY : 'Puts every file back'} />
                      </DropdownMenu.Item>
                      <DropdownMenu.Item icon={TrashIcon} variant="danger" disabled={busy} onClick={() => show({ kind: 'emptyTrash', bytes: folder.bytes })}>
                        <Hint label="Delete permanently" why={busy ? BUSY : undefined} />
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu>
                )}
                {folder.state === 'leftover' && (
                  <Button size="sm" className="shrink-0" variant="secondary-destructive" disabled={busy || view.unidentified.length > 0} title={reason([busy, BUSY], [view.unidentified.length > 0, 'Every instance needs a backup first, so its folder is known'])} onClick={() => show({ kind: 'leftover', prefix: folder.prefix, bytes: folder.bytes })}>
                    Delete
                  </Button>
                )}
              </div>
            )
          })}
        </LayerCard>
      )}
      </div>
      )}
    </Page>
  )
}

function EmptyTrashDialog({ bytes, onClose, onStarted }: { bytes: number; onClose: () => void; onStarted: () => void }) {
  const [confirm, setConfirm] = useState('')
  const { error, pending, submit } = useSubmit(() => call('POST', '/storage/empty-trash', { confirm: confirm.trim().toLowerCase() }), onStarted)
  return (
    <Modal title="Delete the trash permanently" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text>This deletes everything in the trash and frees {size(bytes)}. It cannot be undone.</Text>
        <Banner
          size="sm"
          variant="alert"
          icon={<WarningIcon weight="fill" />}
          title="Restore stops working"
          description="The trash is the only way to put back a file an instance turns out to need. If the last cleanup was recent, give your apps a day or two first."
        />
        <Input className="w-full" label="Type delete to confirm" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" autoCapitalize="none" required />
        <Footer error={error} pending={pending} label="Delete permanently" onClose={onClose} danger />
      </form>
    </Modal>
  )
}

function LeftoverDialog({ prefix, bytes, onClose, onStarted }: { prefix: string; bytes: number; onClose: () => void; onStarted: () => void }) {
  const [confirm, setConfirm] = useState('')
  const { error, pending, submit } = useSubmit(() => call('POST', '/storage/delete', { prefix, confirm }), onStarted)
  return (
    <Modal title="Delete a left-over folder" onClose={onClose}>
      <form onSubmit={submit} className="grid gap-4">
        <Text>
          This deletes every object under this folder in all five buckets and frees {size(bytes)}. It cannot be undone.
        </Text>
        <Banner
          size="sm"
          variant="alert"
          icon={<WarningIcon weight="fill" />}
          title="Only safe if no other server uses these buckets"
          description="The panel knows the folders of the instances it manages, and refuses if anything was written here in the last 7 days. It cannot see a quiet instance running somewhere else."
        />
        <pre className="overflow-auto rounded-lg bg-kumo-recessed p-3 font-mono text-[13px]">{prefix}</pre>
        <Input className="w-full" label="Type the folder name to confirm" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" required />
        <Footer error={error} pending={pending} label="Delete folder" onClose={onClose} danger />
      </form>
    </Modal>
  )
}
