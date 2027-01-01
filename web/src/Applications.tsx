import { Badge, Banner, Button, Checkbox, DropdownMenu, Empty, Input, Select, Switch, Tabs, cn } from '@cloudflare/kumo'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ArrowsClockwiseIcon,
  ArrowsLeftRightIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CircleIcon,
  ClockCounterClockwiseIcon,
  CopySimpleIcon,
  DotsThreeIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  LinkBreakIcon,
  MoonIcon,
  PencilSimpleIcon,
  PlusIcon,
  SlidersHorizontalIcon,
  StackIcon,
  SunIcon,
  TagIcon,
  TrashIcon,
  WarningCircleIcon,
  XCircleIcon,
} from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { ago, call, recall, type Limits, type State } from './api'
import { EmptyBerth, Page, Panel, Reveal, toasts } from './components'
import { go } from './routes'
import { ServerPicker } from './ServerPicker'

type Stage = 'production' | 'development' | 'preview'
type StageSpec = { limits: Limits; tag: string; apiHost: string; siteHost: string; branch: string; autoDeploy: boolean; backup: boolean }
type Template = { id: string; name: string; description: string; builtIn: boolean; stages: Record<Stage, StageSpec>; env: Record<string, string>; updatedAt: number }
type Step = { id: string; stage: Stage; label: string; state: 'pending' | 'running' | 'done' | 'failed' | 'skipped'; detail?: string }
type Run = { id: number; kind: 'provision' | 'preview' | 'promote' | 'copy' | 'refresh'; startedAt: number; finishedAt?: number; by: string | null; steps: Step[]; ok?: boolean }
type Drift = { field: string; expected: string; actual: string; fix: 'limits' | 'source' | 'manual' }
type EnvView = {
  uuid: string
  stage: Stage
  name: string
  pr?: number
  headSha?: string
  createdAt: number
  expiresAt?: number
  missing: boolean
  baseline: StageSpec
  instance: { name: string; url: string | null; healthy: boolean; version: string | null; tag: string | null; liveCommit: string | null; branch: string | null; autoDeploy: boolean } | null
  drift: Drift[]
  templateChanges: { field: string; provisioned: string; template: string }[]
  power?: { state: 'asleep' | 'waking'; since: number; by: string | null; reason: string }
  sleepStatus: { at: number; text: string; ready: boolean } | null
  savings: Savings | null
  github?: { commentId?: number; problem?: string; at?: number }
  starting?: boolean
}
type Savings = { days: number; hoursAsleep: number; cpuHours: number; gbHours: number; cost: number | null }
type SleepSettings = { enabled: boolean; idleHours: number; cpuPercent: number; pricePerCpuHour: number | null; pricePerGbHour: number | null }
type RefreshSettings = { enabled: boolean; everyHours: number; tables: Record<string, string[]>; allowPersonal: boolean; nextAt: number | null; last: { at: number; ok: boolean; note: string; safety: string | null } | null; bound?: { production: { uuid: string }; development: { uuid: string } } | null }
type Preset = { id: string; name: string; stage: 'production' | 'development'; limits: Limits; builtIn: boolean }
type Promotion = { at: number; by: string | null; from: string; to: string; sha: string; ok: boolean; note?: string }
type AppView = {
  id: string
  name: string
  slug: string
  domain: string
  repo: string
  path: string
  templateId: string
  template: string
  previewSuppressions?: { pr: number; reason: string; headSha: string }[]
  previews: PreviewSettings
  environments: EnvView[]
  runs: Run[]
  promotions: Promotion[]
  previewStatus: { at: number; error: string | null; notes: string[] } | null
  sleep: SleepSettings
  refresh: RefreshSettings
  savings: Savings
}
type PreviewSettings = { enabled: boolean; label: string; ttlHours: number; maxActive: number; github: { status: boolean; comment: boolean } }
type Listing = { applications: AppView[]; templates: Template[]; presets: Preset[]; features: { git: boolean; dns: boolean; githubWrite?: boolean } }
type DevPlan = { production: { uuid: string; name: string }; plan: PlanStage; commit: { sha: string; from: 'production' | 'branch' } | null; notInherited: string[]; variables: { name: string; secret: boolean }[] | null; resuming: boolean; problems: string[] }
type SyncPlan = {
  ready: boolean
  problems: string[]
  pair: { production: { uuid: string; name: string; createdAt: number }; development: { uuid: string; name: string; createdAt: number } } | null
  tables: Record<string, string[]>
  personal: string[]
  confirmed: boolean
  allowPersonal: boolean
  schedule: { enabled: boolean; everyHours: number; nextAt: number | null }
  last: RefreshSettings['last']
  busy: boolean
}
type PlanStage = { stage: Stage; name: string; spec: StageSpec; steps: { id: string; label: string; skip?: string }[] }
type Compare = { left: string; right: string; rows: { field: string; left: string; right: string; same: boolean; note?: string }[]; env: { name: string; state: 'same' | 'different' | 'unknown' | 'only-left' | 'only-right'; secret: boolean }[] | null }
type Tab = 'environments' | 'previews' | 'promote' | 'copy' | 'refresh' | 'sleep' | 'compare' | 'history'

const STAGE_LABEL: Record<Stage, string> = { production: 'Production', development: 'Development', preview: 'Preview' }
const STAGE_TONE: Record<Stage, 'info' | 'neutral'> = { production: 'neutral', development: 'info', preview: 'neutral' }
// Red is kept for trouble, so production stands out by weight instead.
const PRODUCTION = 'bg-postgres text-kumo-inverse'
const STAGE_ORDER: Record<Stage, number> = { production: 0, development: 1, preview: 2 }
const RUN_LABEL: Record<Run['kind'], string> = { provision: 'Provisioning', preview: 'Preview setup', promote: 'Promotion', copy: 'Copy', refresh: 'Refresh' }
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : 'none')
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const memory = (value: string) => value.replace(/^(\d+(?:\.\d+)?)\s*([gm])i?b?$/i, (_, amount: string, unit: string) => `${amount} ${unit.toUpperCase()}B`)
const sizeLine = (limits: Limits) => `Backend ${limits.backendCpus} CPU, ${memory(limits.backendMemory)} · Postgres ${limits.postgresCpus} CPU, ${memory(limits.postgresMemory)}`
const fail = (error: unknown) => toasts.add({ title: (error as Error).message, variant: 'error' })
const done = (title: string) => toasts.add({ title, variant: 'success' })

function useAction() {
  const [pending, setPending] = useState('')
  const act = async (key: string, work: () => Promise<unknown>, success?: string) => {
    setPending(key)
    try {
      await work()
      if (success) done(success)
      return true
    } catch (error) {
      fail(error)
      return false
    } finally {
      setPending('')
    }
  }
  return { pending, act }
}


type View = { kind: 'list' } | { kind: 'new' } | { kind: 'templates' } | { kind: 'app'; id: string; tab?: Tab }

export default function Applications({ state, loading }: { state: State; loading: ReactNode }) {
  const [listing, setListing] = useState<Listing | null>(() => recall<Listing>('/applications'))
  const [error, setError] = useState('')
  const [view, setView] = useState<View>({ kind: 'list' })
  const load = useCallback(() => call<Listing>('GET', '/applications').then(setListing, (problem: Error) => setError(problem.message)), [])
  // Jobs drive every change here, so a finished or advanced job is the cue to reload.
  const jobKey = state.jobs.map((job) => `${job.id}:${job.status}:${job.log.length}`).join('|')
  useEffect(() => {
    load()
  }, [load, jobKey])
  const busy = state.jobs.some((job) => job.status === 'running')

  if (error && !listing) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Applications could not load" description={error} />
  if (!listing) return loading
  const app = view.kind === 'app' ? listing.applications.find((candidate) => candidate.id === view.id) : null
  const toList = () => setView({ kind: 'list' })
  const toNew = () => setView({ kind: 'new' })
  const heading =
    view.kind === 'new'
      ? { title: 'New application', text: 'Review the plan before anything is created.' }
      : view.kind === 'templates'
        ? { title: 'Templates', text: 'Sizes, addresses and settings for new environments, and resource presets.' }
        : app
          ? { title: app.name, text: [app.repo || 'No repository', app.domain, `${app.template} template`].join(' · ') }
          : { title: 'Applications', text: "Production, development and previews per project." }

  return (
    <Page
      title={heading.title}
      description={<span className="[overflow-wrap:anywhere]">{heading.text}</span>}
      actions={
        view.kind === 'list' ? (
          <>
            <Button onClick={() => setView({ kind: 'templates' })}>Templates</Button>
            {listing.applications.length > 0 && <NewButton busy={busy} onClick={toNew} />}
          </>
        ) : (
          <Button icon={<ArrowLeftIcon />} onClick={toList}>
            Applications
          </Button>
        )
      }
    >
      {!listing.features.git && view.kind !== 'templates' && <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="Deploys, promotion and previews need ALLOW_GIT_DEPLOYS=true." />}
      {view.kind === 'list' && <AppList listing={listing} busy={busy} onOpen={(id, tab) => setView({ kind: 'app', id, tab })} onNew={toNew} />}
      {view.kind === 'new' && <NewApplication listing={listing} busy={busy} onStarted={(id) => (load(), setView({ kind: 'app', id }))} />}
      {view.kind === 'templates' && <Templates templates={listing.templates} usedBy={listing.applications} onSaved={load} />}
      {view.kind === 'templates' && <Presets presets={listing.presets} onSaved={load} />}
      {view.kind === 'app' && (app ? <AppDetail app={app} listing={listing} state={state} busy={busy} initialTab={view.tab} reload={load} onRemoved={() => (load(), toList())} /> : <Empty title="That application is gone" contents={<Button onClick={toList}>Back</Button>} />)}
    </Page>
  )
}

function NewButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <Button variant="primary" icon={<PlusIcon />} disabled={busy} title={busy ? 'Another job is running' : undefined} onClick={onClick}>
      New application
    </Button>
  )
}

function StageBadge({ env }: { env: Pick<EnvView, 'stage' | 'pr'> }) {
  return <Badge variant={STAGE_TONE[env.stage]} className={env.stage === 'production' ? PRODUCTION : undefined}>{env.stage === 'preview' ? `PR #${env.pr}` : STAGE_LABEL[env.stage]}</Badge>
}

function Health({ env }: { env: EnvView }) {
  if (env.power)
    return (
      <span className="flex items-center gap-1 text-kumo-subtle">
        <MoonIcon className="text-kumo-brand" weight="fill" />
        {env.power.state === 'waking' ? 'Waking' : 'Asleep'}
      </span>
    )
  const [ok, word] = env.missing ? [false, 'Missing'] : env.instance?.healthy ? [true, 'Answering'] : [false, 'Down']
  return (
    <span className={cn('flex items-center gap-1', ok ? 'text-kumo-subtle' : 'text-kumo-default')}>
      {ok ? <CheckCircleIcon className="text-kumo-success" weight="fill" /> : <XCircleIcon className="text-kumo-danger" weight="fill" />}
      {word}
    </span>
  )
}

function Fold({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="grid gap-1">
      <button type="button" aria-expanded={open} className="-mx-1 flex min-h-10 items-center gap-1.5 rounded-md px-1 text-left text-sm text-kumo-subtle hover:text-kumo-default" onClick={() => setOpen(!open)}>
        <CaretRightIcon className={cn('transition-transform', open && 'rotate-90')} />
        {label}
      </button>
      {open && <Reveal>{children}</Reveal>}
    </div>
  )
}

function IconButton({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled?: boolean }) {
  return <Button variant="ghost" shape="square" className="size-10" icon={icon} aria-label={label} title={label} disabled={disabled} onClick={onClick} />
}

const openInstance = (env: EnvView) => go(`/i/${env.uuid}`)
const sortEnvs = (envs: EnvView[]) => [...envs].sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || (a.pr ?? 0) - (b.pr ?? 0))

// One environment as a compact two-line row: who it is, then how it is.
function EnvRow({ env, actions, full, extra, children }: { env: EnvView; actions?: ReactNode; full?: boolean; extra?: ReactNode; children?: ReactNode }) {
  const instance = env.instance
  const commit = instance?.liveCommit ?? env.headSha
  return (
    <li className="grid gap-3 py-3 first:pt-0 last:pb-0">
      <div className="flex items-center gap-2">
        <div className="grid min-w-0 flex-1 gap-1">
          <span className="truncate text-base font-medium">{env.name}</span>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-kumo-subtle">
            <StageBadge env={env} />
            <Health env={env} />
            {commit ? <span className="font-mono text-[13px]" title="Deployed commit">{short(commit)}</span> : <span>Not deployed</span>}
            {full && instance?.branch && <span className="flex items-center gap-1" title="Branch"><GitBranchIcon />{instance.branch}</span>}
            {full && instance?.tag && <span className="flex min-w-0 items-center gap-1 font-mono text-[13px]" title="Image tag"><TagIcon className="shrink-0" /><span className="truncate">{instance.tag}</span></span>}
            {env.drift.length > 0 && <Badge variant="warning">{env.drift.length === 1 ? '1 drift' : `${env.drift.length} drifts`}</Badge>}
            {extra}
          </div>
          {full && instance?.url && (
            <a href={instance.url} target="_blank" rel="noreferrer" className="truncate text-xs text-kumo-subtle hover:underline">
              {instance.url.replace(/^https?:\/\//, '')}
            </a>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {children}
    </li>
  )
}

function AppList({ listing, busy, onOpen, onNew }: { listing: Listing; busy: boolean; onOpen: (id: string, tab?: Tab) => void; onNew: () => void }) {
  if (!listing.applications.length)
    return <Empty icon={<EmptyBerth />} title="No applications yet" description="Group one project's production, development and preview instances." contents={<NewButton busy={busy} onClick={onNew} />} />
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
      {listing.applications.map((app) => (
        <AppCard key={app.id} app={app} onOpen={(tab) => onOpen(app.id, tab)} />
      ))}
    </div>
  )
}

function AppCard({ app, onOpen }: { app: AppView; onOpen: (tab?: Tab) => void }) {
  const envs = sortEnvs(app.environments)
  const main = envs.filter((env) => env.stage !== 'preview')
  const previews = envs.filter((env) => env.stage === 'preview')
  const run = app.runs[0]
  const production = envs.some((env) => env.stage === 'production')
  const open = (env: EnvView) => <IconButton label={`Open ${env.name}`} icon={<CaretRightIcon />} disabled={env.missing} onClick={() => openInstance(env)} />
  return (
    <Panel
      large
      title={app.name}
      description={`${app.repo || 'No repository'} · ${app.domain}`}
      actions={
        <div className="flex items-center gap-1">
          <Button onClick={() => onOpen()}>Open</Button>
          <DropdownMenu>
            <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" className="size-10" icon={<DotsThreeIcon weight="bold" />} aria-label={`More for ${app.name}`} />} />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item icon={GitPullRequestIcon} onClick={() => onOpen('previews')}>Previews</DropdownMenu.Item>
              <DropdownMenu.Item icon={CopySimpleIcon} onClick={() => onOpen('copy')}>Copy to development</DropdownMenu.Item>
              <DropdownMenu.Item icon={ArrowsLeftRightIcon} onClick={() => onOpen('compare')}>Compare</DropdownMenu.Item>
              <DropdownMenu.Item icon={ClockCounterClockwiseIcon} onClick={() => onOpen('history')}>History</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </div>
      }
    >
      {run && (!run.finishedAt || run.ok === false) && <RunSummary run={run} />}
      {main.length > 0 ? (
        <ul className="divide-y divide-kumo-hairline">
          {main.map((env) => (
            <EnvRow
              key={env.uuid}
              env={env}
              actions={
                <>
                  {env.power ? <WakeButton app={app} env={env} /> : env.stage === 'development' && production && <Button onClick={() => onOpen('promote')}>Promote</Button>}
                  {open(env)}
                </>
              }
            />
          ))}
        </ul>
      ) : (
        <p className="text-sm text-kumo-subtle">No production or development yet.</p>
      )}
      {previews.length > 0 && (
        <Fold label={plural(previews.length, 'preview')}>
          <ul className="divide-y divide-kumo-hairline border-l border-kumo-hairline pl-3">
            {previews.map((env) => <EnvRow key={env.uuid} env={env} actions={open(env)} />)}
          </ul>
        </Fold>
      )}
    </Panel>
  )
}

const runState = (run: Run) => {
  const counted = run.steps.filter((step) => step.state !== 'skipped')
  return {
    total: counted.length,
    finished: counted.filter((step) => step.state === 'done').length,
    failed: run.steps.find((step) => step.state === 'failed'),
    current: run.steps.find((step) => step.state === 'running'),
  }
}

// The run that needs attention, in one block: what, how far, and where it stopped.
function RunSummary({ run }: { run: Run }) {
  const { total, finished, failed, current } = runState(run)
  const step = failed ?? current
  return (
    <div className={cn('grid gap-2 rounded-lg p-3 text-sm', failed ? 'bg-kumo-danger-tint' : 'bg-kumo-tint')}>
      <div className="flex items-center gap-2">
        {failed ? <XCircleIcon className="shrink-0 text-kumo-danger" weight="fill" /> : <CircleIcon className="shrink-0 animate-pulse text-kumo-brand" weight="fill" />}
        <span className="font-medium">{RUN_LABEL[run.kind]} {failed ? 'failed' : 'running'}</span>
        <span className="ml-auto shrink-0 text-kumo-subtle">{finished} of {total} steps</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-kumo-recessed" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={finished} aria-label="Steps done">
        <div className={cn('level h-full rounded-full', failed ? 'bg-kumo-danger' : 'bg-kumo-brand')} style={{ width: `${total ? (finished / total) * 100 : 0}%` }} />
      </div>
      {step && (
        <p className="[overflow-wrap:anywhere]">
          {failed ? 'Stopped at' : 'Now'}: {STAGE_LABEL[step.stage]}, {step.label}
          {step.detail && <span className="block text-kumo-subtle">{step.detail}</span>}
        </p>
      )}
    </div>
  )
}

// ---- Guided provisioning: fill in, review the exact plan, then start it.
export function NewApplication({ listing, busy, onStarted }: { listing: Listing; busy: boolean; onStarted: (id: string) => void }) {
  const [form, setForm] = useState({ name: '', domain: '', projectUuid: '', templateId: listing.templates[0]?.id ?? 'standard', repo: '', path: '' })
  const [stages, setStages] = useState<Record<'production' | 'development', boolean>>({ production: true, development: true })
  const [projects, setProjects] = useState<{ uuid: string; name: string }[]>([])
  const [plan, setPlan] = useState<{ plan: PlanStage[]; problems: string[] } | null>(null)
  const [error, setError] = useState('')
  const [projectsError, setProjectsError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    call<{ uuid: string; name: string }[]>('GET', '/projects')
      .then((list) => {
        setProjects(list)
        setForm((current) => ({ ...current, projectUuid: current.projectUuid || list[0]?.uuid || '' }))
      })
      .catch((problem: Error) => setProjectsError(problem.message))
  }, [])
  const field = (key: keyof typeof form) => ({ value: form[key], onChange: (event: { target: { value: string } }) => (setPlan(null), setForm((current) => ({ ...current, [key]: event.target.value }))) })
  const [servers, setServers] = useState<Record<'production' | 'development', string>>({ production: '', development: '' })
  const body = { ...form, stages: (Object.keys(stages) as (keyof typeof stages)[]).filter((stage) => stages[stage]), servers }
  async function submit(event: FormEvent) {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      if (!plan) setPlan(await call('POST', '/applications/plan', body))
      else {
        const started = await call<{ application: AppView }>('POST', '/applications', body)
        done(`Provisioning ${started.application.name}`)
        onStarted(started.application.id)
      }
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  const template = listing.templates.find((candidate) => candidate.id === form.templateId)
  return (
    <form onSubmit={submit} className="grid gap-6">
      <Panel title="Application">
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Name" placeholder="Shop" required {...field('name')} />
          <Input className="w-full" label="Domain" placeholder="example.com" description="Addresses go under it." required {...field('domain')} />
          <Select className="w-full" label="Template" hideLabel={false} value={form.templateId} onValueChange={(value) => (setPlan(null), setForm({ ...form, templateId: String(value) }))} items={Object.fromEntries(listing.templates.map((t) => [t.id, t.name]))} />
          <Select className="w-full" label="Coolify project" hideLabel={false} placeholder={projectsError ? 'Could not load projects' : undefined} value={form.projectUuid} onValueChange={(value) => (setPlan(null), setForm({ ...form, projectUuid: String(value) }))} items={Object.fromEntries(projects.map((project) => [project.uuid, project.name]))} />
        </div>
        {template?.description && <p className="text-sm text-kumo-subtle">{template.description}</p>}
      </Panel>
      <Panel title="Repository">
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="GitHub repository (optional)" placeholder="owner/name" {...field('repo')} />
          <Input className="w-full" label="Convex folder" placeholder="Repository root" {...field('path')} />
        </div>
      </Panel>
      <Panel title="Environments">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Checkbox label="Production" checked={stages.production} onCheckedChange={(value) => (setPlan(null), setStages({ ...stages, production: value === true }))} />
          <Checkbox label="Development" checked={stages.development} onCheckedChange={(value) => (setPlan(null), setStages({ ...stages, development: value === true }))} />
          <span className="text-sm text-kumo-subtle">Previews are set up later.</span>
        </div>
        {template && (
          <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0 empty:hidden">
            {(['production', 'development'] as const)
              .filter((stage) => stages[stage])
              .map((stage) => (
                <ServerPicker
                  key={stage}
                  label={`${STAGE_LABEL[stage]} server`}
                  limits={template.stages[stage].limits}
                  value={servers[stage]}
                  onChange={(uuid) => (setPlan(null), setServers((current) => ({ ...current, [stage]: uuid })))}
                />
              ))}
          </div>
        )}
        <p className="text-sm text-kumo-subtle">Each gets its own instance, database, secret and addresses. No production data or secrets are copied.</p>
      </Panel>
      {plan && <PlanReview plan={plan} />}
      {error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" loading={pending} disabled={(plan ? plan.problems.length > 0 || busy : false) || !body.stages.length}>
          {plan ? `Provision ${plural(body.stages.length, 'environment')}` : 'Review plan'}
        </Button>
        {plan && <Button onClick={() => setPlan(null)}>Edit</Button>}
        {plan && busy && <span className="text-sm text-kumo-subtle">Wait for the running job to finish.</span>}
      </div>
      {projectsError && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Coolify projects could not be loaded" description={projectsError} />}
    </form>
  )
}

function PlanReview({ plan }: { plan: { plan: PlanStage[]; problems: string[] } }) {
  return (
    <Panel title="Plan">
      {plan.problems.length > 0 && (
        <Banner
          variant="error"
          icon={<WarningCircleIcon weight="fill" />}
          title="Fix these first"
          description={
            <ul className="grid list-disc gap-1 pl-4">
              {plan.problems.map((problem) => <li key={problem}>{problem}</li>)}
            </ul>
          }
        />
      )}
      <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
        {plan.plan.map((stage) => (
          <div key={stage.stage} className="grid content-start gap-2 rounded-lg border border-kumo-hairline p-4">
            <div className="flex min-w-0 items-center gap-2">
              <StageBadge env={stage} />
              <span className="truncate font-medium">{stage.name}</span>
            </div>
            <p className="text-xs text-kumo-subtle">{sizeLine(stage.spec.limits)}</p>
            <ol className="grid gap-1 text-sm">
              {stage.steps.map((step, index) => (
                <li key={step.id} className={cn('flex gap-2', step.skip && 'text-kumo-inactive')}>
                  <span className="w-4 shrink-0 text-right tabular-nums text-kumo-subtle">{index + 1}.</span>
                  <span className="min-w-0">
                    {step.label}
                    {step.skip && <span className="block text-xs">Skipped: {step.skip}</span>}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        ))}
      </div>
    </Panel>
  )
}

function StepIcon({ step }: { step: Step }) {
  if (step.state === 'done') return <CheckCircleIcon className="text-kumo-success" weight="fill" aria-label="Done" />
  if (step.state === 'failed') return <XCircleIcon className="text-kumo-danger" weight="fill" aria-label="Failed" />
  if (step.state === 'running') return <CircleIcon className="animate-pulse text-kumo-brand" weight="fill" aria-label="Running" />
  return <CircleIcon className="text-kumo-inactive" aria-label={step.state === 'skipped' ? 'Skipped' : 'Waiting'} />
}

function RunSteps({ run }: { run: Run }) {
  const stages = [...new Set(run.steps.map((step) => step.stage))]
  return (
    <div className="grid gap-3 sm:grid-cols-2 [&>*]:min-w-0">
      {stages.map((stage) => (
        <div key={stage} className="grid content-start gap-1.5">
          <h3 className="text-xs font-medium text-kumo-subtle">{STAGE_LABEL[stage]}</h3>
          <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
            {run.steps
              .filter((step) => step.stage === stage)
              .map((step) => (
                <li key={`${step.stage}-${step.id}`} className="flex items-start gap-2.5 px-3 py-2">
                  <span className="mt-0.5 shrink-0"><StepIcon step={step} /></span>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    <span className={step.state === 'skipped' ? 'text-kumo-inactive' : undefined}>{step.label}{step.state === 'skipped' && ' (skipped)'}</span>
                    {step.detail && <span className="block text-xs text-kumo-subtle">{step.detail}</span>}
                  </span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </div>
  )
}

const TABS: { value: Tab; label: string }[] = [
  { value: 'environments', label: 'Environments' },
  { value: 'previews', label: 'Previews' },
  { value: 'promote', label: 'Promote' },
  { value: 'copy', label: 'Copy' },
  { value: 'refresh', label: 'Refresh' },
  { value: 'sleep', label: 'Sleep' },
  { value: 'compare', label: 'Compare' },
  { value: 'history', label: 'History' },
]

function AppDetail({ app, listing, state, busy, initialTab, reload, onRemoved }: { app: AppView; listing: Listing; state: State; busy: boolean; initialTab?: Tab; reload: () => void; onRemoved: () => void }) {
  const [tab, setTab] = useState<Tab>(initialTab ?? 'environments')
  const run = app.runs[0]
  const failed = run?.finishedAt && run.ok === false
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      {run && (!run.finishedAt || run.ok === false) && (
        <Panel
          tone={failed ? 'danger' : undefined}
          title={`${RUN_LABEL[run.kind]} ${failed ? 'failed' : 'running'}`}
          description={failed ? 'Fix the failed step, then run again. Done steps are skipped.' : `Started ${ago(run.startedAt)}${run.by ? ` by ${run.by}` : ''}.`}
          actions={failed && run.kind === 'provision' ? <RetryButton app={app} busy={busy} onDone={reload} /> : undefined}
        >
          <RunSteps run={run} />
        </Panel>
      )}
      <div className="overflow-x-auto">
        <Tabs variant="underline" value={tab} onValueChange={(value) => setTab(value as Tab)} tabs={TABS} />
      </div>
      {tab === 'environments' && <EnvironmentsTab app={app} listing={listing} state={state} busy={busy} reload={reload} onRemoved={onRemoved} />}
      {tab === 'compare' && <CompareTab app={app} />}
      {tab === 'promote' && <PromoteTab app={app} busy={busy} reload={reload} git={listing.features.git} />}
      {tab === 'copy' && <CopyTab app={app} busy={busy} reload={reload} />}
      {tab === 'refresh' && <RefreshTab key={JSON.stringify(app.environments.map(({ uuid, createdAt, stage }) => [uuid, createdAt, stage]))} app={app} busy={busy} reload={reload} />}
      {tab === 'sleep' && <>
        <SleepTab app={app} busy={busy} reload={reload} />
        <WakeSettings key={app.id} app={app} />
      </>}
      {tab === 'previews' && <PreviewsTab app={app} busy={busy} reload={reload} git={listing.features.git} githubWrite={Boolean(listing.features.githubWrite)} />}
      {tab === 'history' && <HistoryTab app={app} />}
    </div>
  )
}

function RetryButton({ app, busy, onDone }: { app: AppView; busy: boolean; onDone: () => void }) {
  const { pending, act } = useAction()
  const stages = [...new Set(app.runs[0].steps.map((step) => step.stage))].filter((stage) => stage !== 'preview')
  return (
    <Button variant="primary" loading={Boolean(pending)} disabled={busy} title={busy ? 'Another job is running' : undefined} onClick={() => act('retry', () => call('POST', `/applications/${app.id}/provision`, { stages }), 'Provisioning resumed').then(onDone)}>
      Run again
    </Button>
  )
}

export function EnvironmentsTab({ app, listing, state, busy, reload, onRemoved }: { app: AppView; listing: Listing; state: State; busy: boolean; reload: () => void; onRemoved: () => void }) {
  const { pending, act } = useAction()
  const missing = (['production', 'development'] as const).filter((stage) => !app.environments.some((env) => env.stage === stage))
  const grouped = new Set(listing.applications.flatMap((other) => other.environments.map((env) => env.uuid)))
  const free = state.instances.filter((inst) => !grouped.has(inst.uuid))
  const [attach, setAttach] = useState({ uuid: '', stage: missing[0] ?? 'production' })
  const [presetFor, setPresetFor] = useState('')
  // A reload can group the picked instance or fill the picked stage.
  const chosen = { uuid: free.some((inst) => inst.uuid === attach.uuid) ? attach.uuid : '', stage: missing.includes(attach.stage) ? attach.stage : missing[0] }
  const main = sortEnvs(app.environments.filter((env) => env.stage !== 'preview'))
  const production = app.environments.find((env) => env.stage === 'production')
  const development = app.environments.find((env) => env.stage === 'development')
  const fromProduction = Boolean(production && !production.missing && (!development || development.starting))
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      {main.length > 0 && (
        <Panel title="Environments">
          <ul className="divide-y divide-kumo-hairline">
            {main.map((env) => (
              <EnvRow
                key={env.uuid}
                env={env}
                full
                actions={
                  <>
                    {env.power && <WakeButton app={app} env={env} />}
                    <IconButton label={`Open ${env.name}`} icon={<CaretRightIcon />} disabled={env.missing} onClick={() => openInstance(env)} />
                    <DropdownMenu>
                      <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" className="size-10" loading={pending === env.uuid} icon={<DotsThreeIcon weight="bold" />} aria-label={`More for ${env.name}`} />} />
                      <DropdownMenu.Content align="end">
                        <DropdownMenu.Item icon={SlidersHorizontalIcon} disabled={Boolean(env.power) || env.missing} onClick={() => setPresetFor(env.uuid)}>
                          Apply resource preset
                        </DropdownMenu.Item>
                        <DropdownMenu.Item icon={LinkBreakIcon} onClick={() => act(env.uuid, () => call('DELETE', `/applications/${app.id}/environments/${env.uuid}`), `${env.name} detached. The instance was kept.`).then(reload)}>
                          Detach (keeps the instance)
                        </DropdownMenu.Item>
                      </DropdownMenu.Content>
                    </DropdownMenu>
                  </>
                }
              >
                {presetFor === env.uuid && <PresetPicker app={app} env={env} presets={listing.presets} busy={busy} onClose={() => setPresetFor('')} reload={reload} />}
                <DriftReview app={app} env={env} busy={busy} reload={reload} />
              </EnvRow>
            ))}
          </ul>
        </Panel>
      )}
      {fromProduction && <CreateDevelopment app={app} busy={busy} reload={reload} />}
      {missing.length > 0 && (
        <Panel title="Add an environment" description={`No ${missing.join(' or ')} yet.`}>
          <div className="flex flex-wrap gap-3">
            {missing.filter((stage) => !(fromProduction && stage === 'development')).map((stage) => (
              <Button key={stage} icon={<PlusIcon />} disabled={busy} loading={pending === `new-${stage}`} onClick={() => act(`new-${stage}`, () => call('POST', `/applications/${app.id}/provision`, { stages: [stage] }), `Provisioning ${stage}`).then(reload)}>
                Provision {stage}
              </Button>
            ))}
          </div>
          {free.length > 0 && (
            <div className="grid gap-2">
              <h3 className="text-sm font-medium">Or group one you already run</h3>
              <div className="grid gap-3 sm:flex sm:flex-wrap sm:items-end">
                <Select className="w-full sm:w-72" label="Instance" hideLabel={false} value={chosen.uuid} onValueChange={(value) => setAttach({ ...attach, uuid: String(value) })} items={Object.fromEntries(free.map((inst) => [inst.uuid, inst.name]))} />
                <Select className="w-full sm:w-48" label="As" hideLabel={false} value={chosen.stage} onValueChange={(value) => setAttach({ ...attach, stage: value as 'production' })} items={Object.fromEntries(missing.map((stage) => [stage, STAGE_LABEL[stage]]))} />
                <Button className="justify-self-start" disabled={!chosen.uuid} loading={pending === 'attach'} onClick={() => act('attach', () => call('POST', `/applications/${app.id}/environments`, chosen), 'Grouped. The instance was not changed.').then(reload)}>
                  Group
                </Button>
              </div>
            </div>
          )}
        </Panel>
      )}
      <Panel title="Template">
        <Select className="w-full sm:w-72" label="Template" hideLabel value={app.templateId} onValueChange={(value) => act('template', () => call('PATCH', `/applications/${app.id}`, { templateId: value }), 'Template changed').then(reload)} items={Object.fromEntries(listing.templates.map((t) => [t.id, t.name]))} />
        <p className="text-sm text-kumo-subtle">Used for environments added later. Existing ones keep theirs until they adopt it.</p>
      </Panel>
      <RemoveApplication app={app} onRemoved={onRemoved} />
    </div>
  )
}

// ---- One click from production to a fresh development: its plan is shown before anything is created.
function CreateDevelopment({ app, busy, reload }: { app: AppView; busy: boolean; reload: () => void }) {
  const [code, setCode] = useState<'production' | 'branch'>('production')
  const [server, setServer] = useState('')
  const [plan, setPlan] = useState<DevPlan | null>(null)
  const [error, setError] = useState('')
  const { pending, act } = useAction()
  const production = app.environments.find((env) => env.stage === 'production')
  const key = `${production?.uuid}:${production?.instance?.liveCommit}:${code}:${server}:${app.environments.length}`
  useEffect(() => {
    let live = true
    setError('')
    call<DevPlan>('POST', `/applications/${app.id}/development/plan`, { code, ...(server ? { serverUuid: server } : {}) }).then(
      (next) => live && setPlan(next),
      (problem: Error) => live && (setPlan(null), setError(problem.message)),
    )
    return () => {
      live = false
    }
  }, [app.id, key])
  const spec = plan?.plan.spec
  const deploy = plan?.plan.steps.find((step) => step.id === 'deploy')
  const blocked = Boolean(!plan || plan.problems.length)
  return (
    <Panel
      title="Development from production"
      description={plan?.resuming ? 'An earlier start did not finish. This finishes it.' : `A fresh, empty development sized from ${production?.name ?? 'production'}.`}
      actions={
        <Button variant="primary" icon={<PlusIcon />} disabled={busy || blocked} title={busy ? 'Another job is running' : plan?.problems[0]} loading={pending === 'create'} onClick={() => act('create', () => call('POST', `/applications/${app.id}/development`, { code, ...(server ? { serverUuid: server } : {}) }), 'Creating development').then(reload)}>
          {plan?.resuming ? 'Finish development' : 'Create development'}
        </Button>
      }
    >
      {error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      {plan?.problems.length ? <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="Not ready" description={plan.problems.join('. ')} /> : null}
      {spec && (
        <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2 [&>*]:min-w-0">
          <Fact label="Address" value={spec.apiHost} mono />
          <Fact label="Size" value={sizeLine(spec.limits)} />
          <Fact label="Image tag" value={spec.tag} mono />
          <Fact label="Code" value={deploy?.skip ? deploy.skip : plan.commit ? `${short(plan.commit.sha)}, as production runs` : `Head of ${spec.branch}`} />
          <Fact label="Follows" value={app.repo ? `${spec.branch}${spec.autoDeploy ? ', auto-deploys' : ''}` : 'No repository'} />
        </dl>
      )}
      {app.repo && (
        <div className="grid gap-3 sm:flex sm:flex-wrap sm:items-end">
          <Select className="w-full sm:w-72" label="Deploy" hideLabel={false} value={code} onValueChange={(value) => setCode(value as 'production' | 'branch')} items={{ production: "Production's commit", branch: `Head of ${spec?.branch ?? 'the development branch'}` }} />
          {spec && <ServerPicker limits={spec.limits} value={server} onChange={setServer} />}
        </div>
      )}
      {plan && (
        <Fold label="What is not copied">
          <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">
            {plan.notInherited.map((line) => <li key={line}>{line}</li>)}
          </ul>
          {plan.variables?.length ? (
            <p className="text-sm text-kumo-subtle [overflow-wrap:anywhere]">
              Set these on development yourself if it needs them, with development values: <span className="font-mono text-[13px] text-kumo-default">{plan.variables.map((v) => v.name).join(', ')}</span>.
              {plan.variables.some((v) => v.secret) ? ' Use test credentials for the secret ones.' : ''}
            </p>
          ) : null}
        </Fold>
      )}
    </Panel>
  )
}

function RemoveApplication({ app, onRemoved }: { app: AppView; onRemoved: () => void }) {
  const { pending, act } = useAction()
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState('')
  if (!open)
    return (
      <Button variant="ghost" className="justify-self-start text-kumo-danger" icon={<TrashIcon />} onClick={() => setOpen(true)}>
        Remove application
      </Button>
    )
  return (
    <Panel tone="danger" title="Remove application" description="Removes the grouping only. Instances keep running. Remove previews first.">
      <Input className="w-full sm:w-72" label={`Type ${app.name} to confirm`} value={confirm} onChange={(event) => setConfirm(event.target.value)} />
      <div className="flex flex-wrap gap-3">
        <Button variant="secondary-destructive" disabled={confirm !== app.name} loading={pending === 'remove'} onClick={() => act('remove', () => call('DELETE', `/applications/${app.id}`, { confirm }), `${app.name} removed`).then((ok) => ok && onRemoved())}>
          Remove
        </Button>
        <Button variant="ghost" onClick={() => (setOpen(false), setConfirm(''))}>Cancel</Button>
      </div>
    </Panel>
  )
}

function Fact({ label, value, mono }: { label: string; value: ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="block text-xs text-kumo-subtle">{label}</dt>
      <dd className={cn('truncate', mono && 'font-mono text-[13px]')}>{value}</dd>
    </div>
  )
}

function DriftReview({ app, env, busy, reload }: { app: AppView; env: EnvView; busy: boolean; reload: () => void }) {
  const { pending, act } = useAction()
  const fixes = [...new Set(env.drift.map((drift) => drift.fix))]
  if (!env.drift.length && !env.templateChanges.length) return null
  const path = `/applications/${app.id}/environments/${env.uuid}`
  return (
    <div className="grid gap-4">
      {env.drift.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Changed since provisioning</h3>
          <DiffTable rows={env.drift.map((drift) => ({ key: drift.field, field: drift.field, left: drift.expected, right: drift.actual, note: drift.fix === 'manual' ? 'Change it on the instance page' : undefined }))} left="Provisioned" right="Now" />
          <div className="flex flex-wrap gap-2">
            {fixes.includes('limits') && <Button size="sm" disabled={busy} loading={pending === 'limits'} onClick={() => act('limits', () => call('POST', `${path}/reconcile`, { fix: 'limits' }), 'Restoring limits').then(reload)}>Restore limits</Button>}
            {fixes.includes('source') && <Button size="sm" loading={pending === 'source'} onClick={() => act('source', () => call('POST', `${path}/reconcile`, { fix: 'source' }), 'Repository relinked').then(reload)}>Relink repository</Button>}
            <Button size="sm" variant="ghost" loading={pending === 'observed'} onClick={() => act('observed', () => call('POST', `${path}/adopt`, { what: 'observed' }), 'Kept the current settings').then(reload)}>Keep current</Button>
          </div>
        </div>
      )}
      {env.templateChanges.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Template changed</h3>
          <DiffTable rows={env.templateChanges.map((change) => ({ key: change.field, field: change.field, left: change.provisioned, right: change.template }))} left="Provisioned" right="Template" />
          <Button size="sm" className="justify-self-start" loading={pending === 'template'} onClick={() => act('template', () => call('POST', `${path}/adopt`, { what: 'template' }), 'Template adopted. Review the drift, then restore.').then(reload)}>
            Adopt template
          </Button>
        </div>
      )}
    </div>
  )
}

function DiffTable({ rows, left, right }: { rows: { key: string; field: string; left: string; right: string; same?: boolean; note?: string }[]; left: string; right: string }) {
  return (
    <div className="overflow-x-auto rounded-lg border border-kumo-hairline">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-kumo-subtle">
          <tr>
            <th className="px-3 py-2 font-medium">Setting</th>
            <th className="px-3 py-2 font-medium">{left}</th>
            <th className="px-3 py-2 font-medium">{right}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-kumo-hairline">
          {rows.map((row) => (
            <tr key={row.key} className={row.same === false ? 'bg-kumo-warning/8' : undefined}>
              <td className="px-3 py-2">{row.field}{row.note && <span className="block text-xs text-kumo-subtle">{row.note}</span>}</td>
              <td className="px-3 py-2 font-mono text-[13px]">{row.left}</td>
              <td className="px-3 py-2 font-mono text-[13px]">{row.right}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const envItems = (app: AppView, filter: (env: EnvView) => boolean = () => true) => Object.fromEntries(sortEnvs(app.environments).filter(filter).map((env) => [env.uuid, `${env.name} (${env.stage === 'preview' ? `PR #${env.pr}` : env.stage})`]))
const pick = (app: AppView, stage: Stage) => app.environments.find((env) => env.stage === stage)?.uuid ?? ''

function FromTo({ app, from, to, setFrom, setTo, target }: { app: AppView; from: string; to: string; setFrom: (value: string) => void; setTo: (value: string) => void; target: (env: EnvView) => boolean }) {
  return (
    <div className="grid items-end gap-3 sm:grid-cols-[1fr_auto_1fr] [&>*]:min-w-0">
      <Select className="w-full" label="From" hideLabel={false} value={from} onValueChange={(value) => setFrom(String(value))} items={envItems(app)} />
      <ArrowRightIcon className="mb-2.5 hidden text-kumo-subtle sm:block" />
      <Select className="w-full" label="To" hideLabel={false} value={to} onValueChange={(value) => setTo(String(value))} items={envItems(app, target)} />
    </div>
  )
}

function CompareTab({ app }: { app: AppView }) {
  const [left, setLeft] = useState(pick(app, 'production') || app.environments[0]?.uuid || '')
  const [right, setRight] = useState(pick(app, 'development') || app.environments[1]?.uuid || '')
  const [withEnv, setWithEnv] = useState(false)
  const [result, setResult] = useState<Compare | null>(null)
  const { pending, act } = useAction()
  if (app.environments.length < 2) return <Empty title="Nothing to compare" description="Needs two environments." />
  const run = () => act('compare', async () => setResult(await call<Compare>('GET', `/applications/${app.id}/compare?left=${left}&right=${right}${withEnv ? '&env=1' : ''}`)))
  return (
    <Panel title="Compare">
      <div className="grid items-end gap-3 sm:grid-cols-2 [&>*]:min-w-0">
        <Select className="w-full" label="Left" hideLabel={false} value={left} onValueChange={(value) => setLeft(String(value))} items={envItems(app)} />
        <Select className="w-full" label="Right" hideLabel={false} value={right} onValueChange={(value) => setRight(String(value))} items={envItems(app)} />
      </div>
      <div className="grid gap-1">
        <Switch size="sm" label="Include variables" checked={withEnv} onCheckedChange={setWithEnv} />
        <p className="text-xs text-kumo-subtle">Values are compared on the server. Only names and whether they match are shown.</p>
      </div>
      <Button className="justify-self-start" variant="primary" disabled={!left || !right || left === right} loading={pending === 'compare'} onClick={run}>Compare</Button>
      {result && (
        <div className="grid gap-4">
          <DiffTable rows={result.rows.map((row) => ({ ...row, key: row.field }))} left={result.left} right={result.right} />
          {result.env && (
            <DiffTable
              rows={result.env.map((variable) => ({ key: variable.name, field: variable.name + (variable.secret ? ' (secret)' : ''), left: variable.state === 'only-right' ? 'missing' : 'set', right: variable.state === 'only-left' ? 'missing' : variable.state === 'different' ? 'different value' : variable.state === 'unknown' ? 'set, cannot be compared' : 'set', same: variable.state === 'same' }))}
              left={result.left}
              right={result.right}
            />
          )}
          {withEnv && !result.env && <p className="text-sm text-kumo-subtle">Variables not compared: one side is not answering.</p>}
        </div>
      )}
    </Panel>
  )
}

function PromoteTab({ app, busy, reload, git }: { app: AppView; busy: boolean; reload: () => void; git: boolean }) {
  const [from, setFrom] = useState(pick(app, 'development') || pick(app, 'preview'))
  const [to, setTo] = useState(pick(app, 'production'))
  const source = app.environments.find((env) => env.uuid === from)
  const target = app.environments.find((env) => env.uuid === to)
  const [backup, setBackup] = useState(true)
  const [allowDeletes, setAllowDeletes] = useState(false)
  const { pending, act } = useAction()
  useEffect(() => setBackup(target?.stage === 'production'), [target?.stage])
  const sha = source?.instance?.liveCommit
  const why = !git
    ? 'Needs ALLOW_GIT_DEPLOYS=true.'
    : !sha
      ? `${source?.name ?? 'The source'} has no successful deploy.`
      : sha === target?.instance?.liveCommit
        ? `${target?.name} already runs ${short(sha)}.`
        : target?.instance?.autoDeploy
          ? `${target!.name} auto-deploys its branch, which would undo this. Turn its auto-deploy off first.`
          : busy
            ? 'Another job is running.'
            : from === to
              ? 'Pick two environments.'
              : ''
  return (
    <Panel title="Promote a commit" description="Deploys the exact commit the source runs. Data and variables are not touched.">
      <FromTo app={app} from={from} to={to} setFrom={setFrom} setTo={setTo} target={(env) => env.stage !== 'preview'} />
      <dl className="grid grid-cols-3 gap-4 text-sm">
        <Fact label="Commit" value={short(sha)} mono />
        <Fact label="Target runs" value={short(target?.instance?.liveCommit)} mono />
        <Fact label="Target branch" value={target?.instance?.branch ?? 'not linked'} />
      </dl>
      <div className="grid gap-2">
        <Checkbox label={`Back up ${target?.name ?? 'the target'} first`} checked={backup} onCheckedChange={(value) => setBackup(value === true)} />
        <Checkbox label="Allow index deletions" checked={allowDeletes} onCheckedChange={(value) => setAllowDeletes(value === true)} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" disabled={Boolean(why)} title={why || undefined} loading={pending === 'promote'} onClick={() => act('promote', () => call('POST', `/applications/${app.id}/promote`, { from, to, sha, backup, allowIndexDeletes: allowDeletes }), `Promoting ${short(sha)} to ${target?.name}`).then(reload)}>
          Promote {short(sha)}
        </Button>
        {why && <span className="text-sm text-kumo-subtle">{why}</span>}
      </div>
    </Panel>
  )
}

function CopyTab({ app, busy, reload }: { app: AppView; busy: boolean; reload: () => void }) {
  const [from, setFrom] = useState(pick(app, 'production'))
  const [to, setTo] = useState(pick(app, 'development'))
  const [tables, setTables] = useState<string[] | null>(null)
  const [chosen, setChosen] = useState<Set<string>>(new Set())
  const [vars, setVars] = useState('')
  const [secrets, setSecrets] = useState(false)
  const { pending, act } = useAction()
  const source = app.environments.find((env) => env.uuid === from)
  useEffect(() => {
    setTables(null)
    setChosen(new Set())
  }, [from])
  const names = vars.split(/[\s,]+/).map((name) => name.trim()).filter(Boolean)
  const toggle = (table: string) => setChosen((current) => {
    const next = new Set(current)
    if (next.has(table)) next.delete(table)
    else next.add(table)
    return next
  })
  return (
    <Panel title="Copy into development" description="Only what you pick is copied. Never into production.">
      <FromTo app={app} from={from} to={to} setFrom={setFrom} setTo={setTo} target={(env) => env.stage !== 'production'} />
      {source?.stage === 'production' && <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="Copying from production" description="It may hold personal data. Copy only what development needs." />}
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-3">
          <h3 className="mr-auto text-sm font-medium">Tables</h3>
          <Button size="sm" disabled={!from} loading={pending === 'tables'} onClick={() => act('tables', async () => setTables((await call<{ tables: string[] }>('GET', `/applications/${app.id}/environments/${from}/tables`)).tables))}>
            {tables ? 'Reload' : 'List tables'}
          </Button>
        </div>
        <p className="text-xs text-kumo-subtle">Picked tables replace the same tables on the target. File storage and system tables stay behind.</p>
        {tables && (tables.length ? (
          <div className="flex flex-wrap gap-x-4 gap-y-2">
            {tables.map((table) => <Checkbox key={table} label={table} checked={chosen.has(table)} onCheckedChange={() => toggle(table)} />)}
          </div>
        ) : <p className="text-sm text-kumo-subtle">No tables found.</p>)}
      </div>
      <div className="grid gap-2">
        <Input className="w-full" label="Variables" placeholder="FEATURE_FLAGS, SUPPORT_EMAIL" value={vars} onChange={(event) => setVars(event.target.value)} />
        <Checkbox label="Include secrets (keys, tokens, passwords)" checked={secrets} onCheckedChange={(value) => setSecrets(value === true)} />
      </div>
      <Button className="justify-self-start" variant="primary" disabled={busy || !to || from === to || (!chosen.size && !names.length)} title={busy ? 'Another job is running' : undefined} loading={pending === 'copy'} onClick={() => act('copy', () => call('POST', `/applications/${app.id}/copy`, { from, to, tables: [...chosen], env: names, includeSecrets: secrets }), 'Copy started').then(reload)}>
        Copy {plural(chosen.size, 'table')}, {plural(names.length, 'variable')}
      </Button>
    </Panel>
  )
}

export function PreviewsTab({ app, busy, reload, git, githubWrite }: { app: AppView; busy: boolean; reload: () => void; git: boolean; githubWrite: boolean }) {
  const [settings, setSettings] = useState(app.previews)
  const [editing, setEditing] = useState(false)
  const { pending, act } = useAction()
  const previews = sortEnvs(app.environments.filter((env) => env.stage === 'preview'))
  const dirty = JSON.stringify(settings) !== JSON.stringify(app.previews)
  const summary = app.previews.enabled
    ? [
        app.previews.label ? `PRs labelled "${app.previews.label}"` : 'Every PR',
        `removed after ${app.previews.ttlHours}h idle`,
        `${app.previews.maxActive} at most`,
        app.previews.github.status && 'status checks',
        app.previews.github.comment && 'link comments',
      ].filter(Boolean).join(' · ')
    : 'Off'
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      {app.previewStatus?.error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="GitHub could not be read" description={app.previewStatus.error} />}
      {app.previewSuppressions?.length ? (
        <Panel title="Paused">
          <ul className="divide-y divide-kumo-hairline text-sm">
            {app.previewSuppressions.map(({ pr, reason, headSha }) => (
              <li key={pr} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="font-medium">PR #{pr}</span> <span className="font-mono text-[13px] text-kumo-subtle">{short(headSha)}</span>
                  <span className="block text-kumo-subtle">{reason}</span>
                </span>
                <Button size="sm" className="min-h-10" disabled={busy || !app.previews.enabled} loading={pending === `resume-${pr}`} onClick={() => act(`resume-${pr}`, () => call('POST', `/applications/${app.id}/previews/resume`, { pr }), 'Resumes at the next check').then(reload)}>Resume</Button>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      <Panel
        title="Previews"
        description={app.previewStatus ? `Checked ${ago(app.previewStatus.at)}` : undefined}
        actions={<Button disabled={!app.repo || !git} loading={pending === 'poll'} onClick={() => act('poll', () => call('POST', `/applications/${app.id}/previews/poll`), 'Checked pull requests').then(reload)}>Check now</Button>}
      >
        {previews.length === 0 ? (
          <Empty icon={<GitPullRequestIcon size={40} className="text-kumo-inactive" />} title="No previews running" description={!app.previews.enabled ? 'Turn previews on below.' : app.previews.label ? `Add the ${app.previews.label} label to a pull request.` : 'Open a pull request.'} />
        ) : (
          <ul className="divide-y divide-kumo-hairline">
            {previews.map((env) => <PreviewRow key={env.uuid} app={app} env={env} busy={busy} reload={reload} />)}
          </ul>
        )}
        {app.previewStatus?.notes.length ? <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">{app.previewStatus.notes.map((note) => <li key={note}>{note}</li>)}</ul> : null}
      </Panel>
      <Panel title="Settings" actions={!editing ? <Button icon={<PencilSimpleIcon />} onClick={() => setEditing(true)}>Edit</Button> : undefined}>
        {!app.repo && <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="No repository set" />}
        {!editing ? (
          <p className="text-sm">{summary}</p>
        ) : (
          <>
            <div className="grid gap-1">
              <Switch label="Create previews" checked={settings.enabled} disabled={!app.repo || !git} onCheckedChange={(enabled) => setSettings({ ...settings, enabled })} />
              <p className="text-xs text-kumo-subtle">Each matching pull request gets its own empty instance at its head commit. Forks never do.</p>
            </div>
            <div className="grid gap-4 sm:grid-cols-3 [&>*]:min-w-0">
              <Input className="w-full" label="Label" placeholder="Every pull request" value={settings.label} onChange={(event) => setSettings({ ...settings, label: event.target.value })} />
              <Input className="w-full" label="Remove after idle hours" type="number" value={String(settings.ttlHours)} onChange={(event) => setSettings({ ...settings, ttlHours: Number(event.target.value) })} />
              <Input className="w-full" label="Most at once" type="number" value={String(settings.maxActive)} onChange={(event) => setSettings({ ...settings, maxActive: Number(event.target.value) })} />
            </div>
            <p className="text-xs text-kumo-subtle">Also removed when the pull request closes or loses the label.</p>
            <div className="grid gap-2">
              <h3 className="text-sm font-medium">Post to pull requests</h3>
              <Switch label="Status check on each commit" checked={settings.github.status} disabled={!githubWrite && !settings.github.status} onCheckedChange={(status) => setSettings({ ...settings, github: { ...settings.github, status } })} />
              <Switch label="Comment with the preview's addresses" checked={settings.github.comment} disabled={!githubWrite && !settings.github.comment} onCheckedChange={(comment) => setSettings({ ...settings, github: { ...settings.github, comment } })} />
              <p className="text-xs text-kumo-subtle">
                {githubWrite
                  ? 'Off unless turned on. The check is camberdock/preview: pending while deploying, then success or failure. One comment per pull request is kept up to date with the addresses and the commit. Nothing else is posted, and a refusal from GitHub never stops a deploy.'
                  : 'Needs GITHUB_TOKEN with write access to commit statuses and pull requests on this repository.'}
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Button variant="primary" disabled={!dirty} loading={pending === 'save'} onClick={() => act('save', () => call('PATCH', `/applications/${app.id}`, { previews: settings }), 'Preview settings saved').then((ok) => (ok && setEditing(false), reload()))}>Save</Button>
              <Button variant="ghost" onClick={() => (setSettings(app.previews), setEditing(false))}>Cancel</Button>
            </div>
          </>
        )}
      </Panel>
    </div>
  )
}

function PreviewRow({ app, env, busy, reload }: { app: AppView; env: EnvView; busy: boolean; reload: () => void }) {
  const { pending, act } = useAction()
  const [removing, setRemoving] = useState(false)
  const [confirm, setConfirm] = useState('')
  const expiry = env.expiresAt ? (env.expiresAt > Date.now() ? `Removed in ${Math.round((env.expiresAt - Date.now()) / 3_600_000)}h if idle` : 'Removed at the next check') : null
  return (
    <EnvRow
      env={env}
      full
      extra={
        <>
          {expiry && <span>{expiry}</span>}
          {env.github?.problem && <span className="text-kumo-danger [overflow-wrap:anywhere]">GitHub: {env.github.problem}</span>}
        </>
      }
      actions={
        <>
          <Button size="sm" className="min-h-10" loading={pending === 'extend'} onClick={() => act('extend', () => call('POST', `/applications/${app.id}/previews/${env.uuid}/extend`, { hours: 24 }), 'Kept for another day').then(reload)}>
            Keep 24h
          </Button>
          <DropdownMenu>
            <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" className="size-10" icon={<DotsThreeIcon weight="bold" />} aria-label={`More for ${env.name}`} />} />
            <DropdownMenu.Content align="end">
              <DropdownMenu.Item icon={StackIcon} disabled={env.missing} onClick={() => openInstance(env)}>Open instance</DropdownMenu.Item>
              <DropdownMenu.Separator />
              <DropdownMenu.Item icon={TrashIcon} variant="danger" onClick={() => setRemoving(true)}>Remove now</DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu>
        </>
      }
    >
      {removing && (
        <div className="grid gap-3 rounded-lg p-3 ring-1 ring-kumo-danger/30">
          <Input className="w-full sm:w-72" label={`Type ${env.name} to remove`} value={confirm} onChange={(event) => setConfirm(event.target.value)} />
          <div className="flex flex-wrap gap-3">
            <Button variant="secondary-destructive" disabled={busy || confirm !== env.name} loading={pending === 'remove'} onClick={() => act('remove', () => call('DELETE', `/applications/${app.id}/previews/${env.uuid}`, { confirm: env.name }), 'Removing the preview').then(reload)}>
              Remove
            </Button>
            <Button variant="ghost" onClick={() => (setRemoving(false), setConfirm(''))}>Cancel</Button>
          </div>
        </div>
      )}
    </EnvRow>
  )
}

function HistoryTab({ app }: { app: AppView }) {
  const names = useMemo(() => new Map(app.environments.map((env) => [env.uuid, env.name])), [app.environments])
  const name = (uuid: string) => names.get(uuid) ?? 'a removed environment'
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      <Panel title="Promotions">
        {app.promotions.length ? (
          <ul className="divide-y divide-kumo-hairline text-sm">
            {app.promotions.map((promotion) => (
              <li key={promotion.at} className="flex items-start gap-3 py-2.5 first:pt-0 last:pb-0">
                {promotion.ok ? <CheckCircleIcon className="mt-0.5 shrink-0 text-kumo-success" weight="fill" aria-label="Done" /> : <XCircleIcon className="mt-0.5 shrink-0 text-kumo-danger" weight="fill" aria-label="Failed" />}
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                  <span className="font-mono text-[13px]">{short(promotion.sha)}</span> {name(promotion.from)} → {name(promotion.to)}
                  <span className="block text-xs text-kumo-subtle">{ago(promotion.at)}{promotion.by ? ` · ${promotion.by}` : ''}{promotion.note ? ` · ${promotion.note}` : ''}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-kumo-subtle">Nothing promoted yet.</p>}
      </Panel>
      {app.runs.length > 0 && (
        <Panel title="Runs">
          <ul className="divide-y divide-kumo-hairline">
            {app.runs.map((run) => {
              const { total, finished } = runState(run)
              return (
                <li key={run.id} className="py-1 first:pt-0 last:pb-0">
                  <Fold label={`${RUN_LABEL[run.kind]} ${run.ok ? 'finished' : run.finishedAt ? 'failed' : 'running'} · ${finished} of ${total} · ${ago(run.startedAt)}${run.by ? ` · ${run.by}` : ''}`}>
                    <div className="pb-2"><RunSteps run={run} /></div>
                  </Fold>
                </li>
              )
            })}
          </ul>
        </Panel>
      )}
    </div>
  )
}

// ---- Templates: every stage's sizes, addresses, branch, deploy and backup settings, plus shared plain variables.
const LIMIT_FIELDS: [keyof Limits, string][] = [['backendCpus', 'Backend CPU'], ['backendMemory', 'Backend RAM'], ['postgresCpus', 'Postgres CPU'], ['postgresMemory', 'Postgres RAM']]
const STAGES: Stage[] = ['production', 'development', 'preview']

function Templates({ templates, usedBy, onSaved }: { templates: Template[]; usedBy: AppView[]; onSaved: () => void }) {
  const [editing, setEditing] = useState<Template | null>(null)
  const { pending, act } = useAction()
  if (editing) return <TemplateEditor template={editing} onClose={() => setEditing(null)} onSaved={() => (onSaved(), setEditing(null))} />
  const duplicate = (template: Template) => setEditing({ ...template, id: '', name: `${template.name} copy`, builtIn: false })
  return (
    <div className="grid gap-4 [&>*]:min-w-0">
      {templates.length > 0 && (
        <Button className="justify-self-start" icon={<PlusIcon />} onClick={() => duplicate(templates[0])}>New template</Button>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-2 [&>*]:min-w-0">
        {templates.map((template) => {
          const users = usedBy.filter((app) => app.templateId === template.id)
          return (
            <Panel
              key={template.id}
              title={template.name}
              description={template.description || undefined}
              actions={
                <div className="flex items-center gap-1">
                  {template.builtIn && <Badge variant="outline">Built in</Badge>}
                  <Button onClick={() => setEditing(template)}>Edit</Button>
                  <DropdownMenu>
                    <DropdownMenu.Trigger render={<Button variant="ghost" shape="square" className="size-10" loading={pending === template.id} icon={<DotsThreeIcon weight="bold" />} aria-label={`More for ${template.name}`} />} />
                    <DropdownMenu.Content align="end">
                      <DropdownMenu.Item icon={CopySimpleIcon} onClick={() => duplicate(template)}>Duplicate</DropdownMenu.Item>
                      {!template.builtIn && (
                        <DropdownMenu.Item icon={TrashIcon} variant="danger" disabled={users.length > 0} onClick={() => act(template.id, () => call('DELETE', `/app-templates/${template.id}`), 'Template deleted').then(onSaved)}>
                          {users.length ? 'Delete (in use)' : 'Delete'}
                        </DropdownMenu.Item>
                      )}
                    </DropdownMenu.Content>
                  </DropdownMenu>
                </div>
              }
            >
              <ul className="divide-y divide-kumo-hairline text-sm">
                {STAGES.map((stage) => {
                  const spec = template.stages[stage]
                  return (
                    <li key={stage} className="grid gap-0.5 py-2 first:pt-0 last:pb-0">
                      <span className="font-medium">{STAGE_LABEL[stage]}</span>
                      <span className="truncate font-mono text-xs text-kumo-subtle">{spec.apiHost}</span>
                      <span className="text-kumo-subtle">{[`${spec.limits.backendCpus} CPU, ${memory(spec.limits.backendMemory)}`, stage !== 'preview' && spec.branch, stage !== 'preview' && spec.autoDeploy && 'auto-deploy', spec.backup && 'backup'].filter(Boolean).join(' · ')}</span>
                    </li>
                  )
                })}
              </ul>
              {users.length > 0 && <p className="text-sm text-kumo-subtle">Used by {users.map((app) => app.name).join(', ')}.</p>}
            </Panel>
          )
        })}
      </div>
    </div>
  )
}

export function TemplateEditor({ template, onClose, onSaved }: { template: Template; onClose: () => void; onSaved: () => void }) {
  const [draft, setDraft] = useState<Template>(() => JSON.parse(JSON.stringify(template)))
  const [envText, setEnvText] = useState(() => Object.entries(template.env).map(([key, value]) => `${key}=${value}`).join('\n'))
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const stage = (name: Stage, patch: Partial<StageSpec>) => setDraft((current) => ({ ...current, stages: { ...current.stages, [name]: { ...current.stages[name], ...patch } } }))
  async function save(event: FormEvent) {
    event.preventDefault()
    setPending(true)
    setError('')
    try {
      const env = Object.fromEntries(envText.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')).map((line) => {
        const at = line.indexOf('=')
        if (at < 1) throw new Error(`"${line}" is not KEY=value`)
        const value = line.slice(at + 1).trim()
        return [line.slice(0, at).trim(), value.match(/^(['"])(.*)\1$/)?.[2] ?? value]
      }))
      const body = { name: draft.name, description: draft.description, stages: draft.stages, env }
      await call(draft.id ? 'PUT' : 'POST', draft.id ? `/app-templates/${draft.id}` : '/app-templates', body)
      done('Template saved')
      onSaved()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  return (
    <form onSubmit={save} className="grid gap-6 [&>*]:min-w-0">
      <Panel title={draft.id ? `Edit ${template.name}` : 'New template'} description="Changes apply to environments added later.">
        <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
          <Input className="w-full" label="Name" required value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
          <Input className="w-full" label="Description" value={draft.description} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
        </div>
      </Panel>
      {STAGES.map((name) => {
        const spec = draft.stages[name]
        return (
          <Panel key={name} title={STAGE_LABEL[name]}>
            <Group title="Size">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 [&>*]:min-w-0">
                {LIMIT_FIELDS.map(([key, label]) => <Input key={key} className="w-full" label={label} value={spec.limits[key]} onChange={(event) => stage(name, { limits: { ...spec.limits, [key]: event.target.value } })} />)}
              </div>
            </Group>
            <Group title="Addresses" hint={`Use {app}, {domain}, {stage}${name === 'preview' ? ' and {pr}' : ''}.`}>
              <div className="grid gap-3 sm:grid-cols-2 [&>*]:min-w-0">
                <Input className="w-full" label="API" value={spec.apiHost} onChange={(event) => stage(name, { apiHost: event.target.value })} />
                <Input className="w-full" label="Site" value={spec.siteHost} onChange={(event) => stage(name, { siteHost: event.target.value })} />
              </div>
            </Group>
            <Group title="Deploys">
              <div className="grid gap-3 sm:grid-cols-2 [&>*]:min-w-0">
                <Input className="w-full" label="Image tag" value={spec.tag} onChange={(event) => stage(name, { tag: event.target.value })} />
                {name !== 'preview' && <Input className="w-full" label="Branch" value={spec.branch} onChange={(event) => stage(name, { branch: event.target.value })} />}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {name !== 'preview' && <Checkbox label="Auto-deploy new commits" checked={spec.autoDeploy} onCheckedChange={(value) => stage(name, { autoDeploy: value === true })} />}
                <Checkbox label="Back up after provisioning" checked={spec.backup} onCheckedChange={(value) => stage(name, { backup: value === true })} />
              </div>
            </Group>
          </Panel>
        )
      })}
      <Panel title="Variables">
        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">Set on every new environment</span>
          <textarea className="min-h-28 w-full rounded-lg border border-kumo-hairline bg-transparent p-3 font-mono text-[13px]" value={envText} onChange={(event) => setEnvText(event.target.value)} placeholder={'LOG_LEVEL=info\nSUPPORT_EMAIL=help@example.com'} />
          <span className="text-xs text-kumo-subtle">Stored as plain text, so secret-looking names are refused. Set secrets on each environment.</span>
        </label>
      </Panel>
      {error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className="flex flex-wrap gap-3">
        <Button type="submit" variant="primary" loading={pending}>Save template</Button>
        <Button onClick={onClose}>Cancel</Button>
      </div>
    </form>
  )
}

function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset className="grid gap-2">
      <legend className="mb-2 text-sm font-medium">
        {title}
        {hint && <span className="ml-2 font-normal text-kumo-subtle">{hint}</span>}
      </legend>
      {children}
    </fieldset>
  )
}

// ---- Sleeping idle development, and waking it on request.
function WakeButton({ app, env }: { app: AppView; env: EnvView }) {
  const { pending, act } = useAction()
  const waking = env.power?.state === 'waking'
  return (
    <Button size="sm" className="min-h-10" icon={<SunIcon />} disabled={waking} loading={pending === 'wake' || waking} onClick={() => act('wake', () => call('POST', `/applications/${app.id}/environments/${env.uuid}/wake`), `Waking ${env.name}`)}>
      {waking ? 'Waking' : 'Wake'}
    </Button>
  )
}

const hours = (value: number) => `${Math.round(value * 10) / 10} h`
const money = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function SavingsLine({ savings }: { savings: Savings }) {
  if (!savings.hoursAsleep) return <p className="text-sm text-kumo-subtle">Nothing saved in the last {savings.days} days yet.</p>
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
      <Fact label="Asleep" value={hours(savings.hoursAsleep)} />
      <Fact label="CPU hours freed" value={hours(savings.cpuHours).replace(' h', '')} />
      <Fact label="GB hours freed" value={hours(savings.gbHours).replace(' h', '')} />
      <Fact label="Estimated saving" value={savings.cost === null ? 'Set prices' : money(savings.cost)} />
    </dl>
  )
}

function WakeSettings({ app }: { app: AppView }) {
  type View = { available: boolean; candidates: string[]; settings: { enabled: boolean; hosts: string[] }; problem: string | null }
  const path = `/applications/${app.id}/auto-wake`
  const [view, setView] = useState<View>()
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    let active = true
    call<View>('GET', path).then(data => { if (active) setView(data) }, err => { if (active) setError(err.message) })
    return () => { active = false }
  }, [path])
  const enabled = view?.settings.enabled
  const toggle = async () => {
    setSaving(true)
    setError('')
    try {
      setView(await call<View>('PUT', path, { enabled: !enabled, hosts: view?.candidates }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return <Panel title="Wake on request" description="Requires the Cloudflare Worker on development domains. Incoming traffic can start development. Write requests are never replayed.">
    {error && <p role="alert">{error}</p>}
    {view && <div className="grid justify-items-start gap-3 text-sm">
      {view.problem && <p>{view.problem}</p>}
      <p className="break-all">{(enabled ? view.settings.hosts : view.candidates).join(', ') || 'No development domains configured.'}</p>
      <Button size="sm" disabled={!enabled && (!view.available || !view.candidates.length)} loading={saving} onClick={toggle}>
        {enabled ? 'Disable automatic wake' : 'Enable for these domains'}
      </Button>
    </div>}
  </Panel>
}

function SleepTab({ app, busy, reload }: { app: AppView; busy: boolean; reload: () => void }) {
  const [settings, setSettings] = useState(app.sleep)
  const [editing, setEditing] = useState(false)
  const [understood, setUnderstood] = useState(false)
  const { pending, act } = useAction()
  const dev = app.environments.find((env) => env.stage === 'development')
  const dirty = JSON.stringify(settings) !== JSON.stringify(app.sleep)
  const turningOn = settings.enabled && !app.sleep.enabled
  const number = (value: string) => (value.trim() === '' ? null : Number(value))
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      <Panel title="Development" description="Production never sleeps.">
        {!dev ? (
          <p className="text-sm text-kumo-subtle">No development environment.</p>
        ) : (
          <ul className="divide-y divide-kumo-hairline">
            <EnvRow
              env={dev}
              actions={
                dev.power ? (
                  <WakeButton app={app} env={dev} />
                ) : (
                  <Button size="sm" className="min-h-10" icon={<MoonIcon />} disabled={busy || dev.missing} title={busy ? 'Another job is running' : undefined} loading={pending === 'sleep'} onClick={() => act('sleep', () => call('POST', `/applications/${app.id}/environments/${dev.uuid}/sleep`), `Putting ${dev.name} to sleep`).then(reload)}>
                    Sleep now
                  </Button>
                )
              }
            >
              <p className="text-sm text-kumo-subtle [overflow-wrap:anywhere]">
                {dev.power
                  ? `${dev.power.state === 'waking' ? 'Waking' : 'Asleep'} since ${ago(dev.power.since)}: ${dev.power.reason}.`
                  : dev.sleepStatus
                    ? `${dev.sleepStatus.text}. Checked ${ago(dev.sleepStatus.at)}.`
                    : app.sleep.enabled
                      ? 'Not checked yet.'
                      : 'Automatic sleep is off.'}
              </p>
            </EnvRow>
          </ul>
        )}
      </Panel>
      <Panel title="Estimated savings" description={`Last ${app.savings.days} days, from the CPU and memory limits a sleeping environment no longer reserves.`}>
        <SavingsLine savings={app.savings} />
      </Panel>
      <Panel title="Automatic sleep" actions={!editing ? <Button icon={<PencilSimpleIcon />} onClick={() => setEditing(true)}>Edit</Button> : undefined}>
        {!editing ? (
          <p className="text-sm">{app.sleep.enabled ? `On · after ${app.sleep.idleHours}h with backend CPU at or below ${app.sleep.cpuPercent}% of a core. Light use can go unnoticed, and only an owner can wake it.` : 'Off'}</p>
        ) : (
          <>
            <div className="grid gap-1">
              <Switch label="Sleep development when idle" checked={settings.enabled} onCheckedChange={(enabled) => setSettings({ ...settings, enabled })} />
              <p className="text-xs text-kumo-subtle">
                It sleeps only when every metric sample in the window has a CPU reading under the threshold, nothing was deployed or woken in it, and Coolify confirms the panel created it as this development environment. Anything missing keeps it awake. Automatic restarts leave it alone while it sleeps.
              </p>
            </div>
            {settings.enabled && (
              <Banner
                variant="alert"
                icon={<WarningCircleIcon weight="fill" />}
                title="Idle is judged by backend CPU alone"
                description="Light use can stay under the threshold: a teammate clicking around, a webhook every few minutes, or a client holding an open connection. Development then stops while it is still in use, and those clients get errors. An owner can press Wake here. Automatic wake requires a separate Worker and domain setup."
              />
            )}
            {turningOn && <Checkbox label="I understand development can stop while lightly used, and may require a manual wake" checked={understood} onCheckedChange={(value) => setUnderstood(value === true)} />}
            <div className="grid gap-4 sm:grid-cols-2 [&>*]:min-w-0">
              <Input className="w-full" label="Idle hours" type="number" value={String(settings.idleHours)} onChange={(event) => setSettings({ ...settings, idleHours: Number(event.target.value) })} />
              <Input className="w-full" label="Idle below CPU (% of a core)" type="number" value={String(settings.cpuPercent)} onChange={(event) => setSettings({ ...settings, cpuPercent: Number(event.target.value) })} />
              <Input className="w-full" label="Price per CPU hour (optional)" type="number" value={settings.pricePerCpuHour === null ? '' : String(settings.pricePerCpuHour)} onChange={(event) => setSettings({ ...settings, pricePerCpuHour: number(event.target.value) })} />
              <Input className="w-full" label="Price per GB hour (optional)" type="number" value={settings.pricePerGbHour === null ? '' : String(settings.pricePerGbHour)} onChange={(event) => setSettings({ ...settings, pricePerGbHour: number(event.target.value) })} />
            </div>
            <div className="flex flex-wrap gap-3">
              <Button variant="primary" disabled={!dirty || (turningOn && !understood)} title={turningOn && !understood ? 'Confirm the warning above first' : undefined} loading={pending === 'save'} onClick={() => act('save', () => call('PATCH', `/applications/${app.id}`, { sleep: settings }), 'Sleep settings saved').then((ok) => (ok && (setEditing(false), setUnderstood(false)), reload()))}>Save</Button>
              <Button variant="ghost" onClick={() => (setSettings(app.sleep), setEditing(false), setUnderstood(false))}>Cancel</Button>
            </div>
          </>
        )}
      </Panel>
    </div>
  )
}

// ---- Scheduled refresh of development from production, keeping only named fields.
const tablesText = (tables: Record<string, string[]>) => Object.entries(tables).map(([table, fields]) => `${table}: ${fields.join(', ')}`).join('\n')
function parseTablesText(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf(':')
    if (at < 1) throw new Error(`"${line}" is not table: field, field`)
    out[line.slice(0, at).trim()] = line.slice(at + 1).split(',').map((field) => field.trim()).filter(Boolean)
  }
  return out
}

function RefreshTab({ app, busy, reload }: { app: AppView; busy: boolean; reload: () => void }) {
  const [enabled, setEnabled] = useState(app.refresh.enabled)
  const [everyHours, setEveryHours] = useState(app.refresh.everyHours)
  const [text, setText] = useState(() => tablesText(app.refresh.tables))
  const [allowPersonal, setAllowPersonal] = useState(app.refresh.allowPersonal)
  const [error, setError] = useState('')
  const [sync, setSync] = useState<SyncPlan | null>(null)
  const [personalOk, setPersonalOk] = useState(false)
  const { pending, act } = useAction()
  const production = app.environments.find((env) => env.stage === 'production')
  const dev = app.environments.find((env) => env.stage === 'development')
  const last = app.refresh.last
  useEffect(() => {
    let live = true
    call<SyncPlan>('GET', `/applications/${app.id}/refresh/plan`).then((next) => live && setSync(next), () => live && setSync(null))
    return () => {
      live = false
    }
  }, [app.id, app.refresh, busy])
  const askPersonal = Boolean(sync && !sync.confirmed && sync.personal.length)
  const runSync = () => {
    if (!sync?.pair) return
    const { production: p, development: d } = sync.pair
    const expectedPair = { production: { uuid: p.uuid, createdAt: p.createdAt }, development: { uuid: d.uuid, createdAt: d.createdAt } }
    act('run', () => call('POST', `/applications/${app.id}/refresh/sync`, { expectedPair, ...(askPersonal ? { allowPersonal: personalOk } : {}) }), 'Sync started').then(reload)
  }
  const save = () => {
    setError('')
    let tables: Record<string, string[]>
    try {
      tables = parseTablesText(text)
    } catch (problem) {
      setError((problem as Error).message)
      return
    }
    if (!production || !dev) return
    const expectedPair = {
      production: { uuid: production.uuid, createdAt: production.createdAt },
      development: { uuid: dev.uuid, createdAt: dev.createdAt },
    }
    act('save', () => call('PATCH', `/applications/${app.id}`, { expectedPair, refresh: { enabled, everyHours, tables, allowPersonal } }), 'Refresh settings saved').then(reload)
  }
  if (!production || !dev) return <Empty title="Nothing to refresh" description="Needs production and development." />
  return (
    <div className="grid gap-6 [&>*]:min-w-0">
      <Panel
        title={`${production.name} → ${dev.name}`}
        description={app.refresh.enabled && app.refresh.nextAt ? `Next ${new Date(app.refresh.nextAt).toLocaleString()}` : 'Scheduled refresh is off.'}
        actions={
          <Button
            variant={sync?.confirmed ? 'secondary' : 'primary'}
            icon={<ArrowsClockwiseIcon />}
            disabled={busy || !sync?.ready || (askPersonal && !personalOk)}
            title={busy ? 'Another job is running' : sync?.problems[0]}
            loading={pending === 'run'}
            onClick={runSync}
          >
            {sync && !sync.confirmed ? 'Confirm and sync' : 'Sync now'}
          </Button>
        }
      >
        {sync && !sync.ready && <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="Cannot sync yet" description={sync.problems.join('. ')} />}
        {sync?.ready && !sync.confirmed && (
          <div className="grid gap-2 text-sm">
            <p className="[overflow-wrap:anywhere]">
              Not confirmed for {production.name} → {dev.name} yet. Syncing confirms the saved lists below for this pair only: {Object.entries(sync.tables).map(([table, fields]) => `${table} (${fields.join(', ')})`).join('; ')}. The schedule is left as it is.
            </p>
            {askPersonal && <Checkbox label={`${dev.name} may hold personal data: ${sync.personal.join(', ')}`} checked={personalOk} onCheckedChange={(value) => setPersonalOk(value === true)} />}
          </div>
        )}
        {last ? (
          <div className={cn('flex items-start gap-2 text-sm', last.ok ? 'text-kumo-subtle' : 'text-kumo-default')}>
            {last.ok ? <CheckCircleIcon className="mt-0.5 shrink-0 text-kumo-success" weight="fill" aria-label="Done" /> : <XCircleIcon className="mt-0.5 shrink-0 text-kumo-danger" weight="fill" aria-label="Failed" />}
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {last.note}
              <span className="block text-xs text-kumo-subtle">{ago(last.at)}{last.safety ? ` · Safety backup ${last.safety}` : ''}</span>
            </span>
          </div>
        ) : (
          <p className="text-sm text-kumo-subtle">Never refreshed.</p>
        )}
      </Panel>
      <Panel title="Settings">
        <Banner variant="alert" icon={<WarningCircleIcon weight="fill" />} title="Only the fields you list leave production" description="Each listed table on development is replaced. Every other field, every other table, file storage and variables stay behind. A safety backup of development is taken and read back first." />
        <div className="grid gap-1">
          <Switch label="Refresh on a schedule" checked={enabled} onCheckedChange={setEnabled} />
        </div>
        <Input className="w-full sm:w-48" label="Every hours" type="number" value={String(everyHours)} onChange={(event) => setEveryHours(Number(event.target.value))} />
        <label className="grid gap-1.5 text-sm">
          <span className="font-medium">Tables and the fields kept</span>
          <textarea className="min-h-32 w-full rounded-lg border border-kumo-hairline bg-transparent p-3 font-mono text-[13px]" value={text} onChange={(event) => setText(event.target.value)} placeholder={'orders: total, status, items\nproducts: title, price'} />
          <span className="text-xs text-kumo-subtle">One table per line. Top-level fields only; _id and _creationTime are always kept. Credential-like names are refused. A kept field must hold text, a number, true/false or null: a refresh that finds an object or list in one stops before anything is replaced and names the field.</span>
        </label>
        <Checkbox label="Development may hold personal data (emails, names, addresses)" checked={allowPersonal} onCheckedChange={(value) => setAllowPersonal(value === true)} />
        {error && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
        <p className="text-xs text-kumo-subtle [overflow-wrap:anywhere]">
          Saving confirms these settings for {production.name} → {dev.name} only. Detaching or replacing either one turns the schedule off and clears the personal-data confirmation until you save again.
        </p>
        <Button className="justify-self-start" variant="primary" loading={pending === 'save'} onClick={save}>Save</Button>
      </Panel>
    </div>
  )
}

// ---- Resource presets: named sizes for production, or for development and previews.
function PresetPicker({ app, env, presets, busy, onClose, reload }: { app: AppView; env: EnvView; presets: Preset[]; busy: boolean; onClose: () => void; reload: () => void }) {
  const fitting = presets.filter((preset) => (env.stage === 'production' ? preset.stage === 'production' : preset.stage === 'development'))
  const [presetId, setPresetId] = useState(fitting[0]?.id ?? '')
  const [confirm, setConfirm] = useState('')
  const { pending, act } = useAction()
  const chosen = fitting.find((preset) => preset.id === presetId)
  const production = env.stage === 'production'
  return (
    <div className="grid gap-3 rounded-lg p-3 ring-1 ring-kumo-hairline">
      <Select className="w-full sm:w-72" label="Preset" hideLabel={false} value={presetId} onValueChange={(value) => setPresetId(String(value))} items={Object.fromEntries(fitting.map((preset) => [preset.id, preset.name]))} />
      {chosen && <p className="text-sm text-kumo-subtle">{sizeLine(chosen.limits)}. Applying it restarts the instance and becomes its baseline.</p>}
      {production && <Input className="w-full sm:w-72" label={`Type ${env.name} to restart production`} value={confirm} onChange={(event) => setConfirm(event.target.value)} />}
      <div className="flex flex-wrap gap-3">
        <Button variant="primary" disabled={busy || !chosen || (production && confirm !== env.name)} loading={pending === 'apply'} onClick={() => act('apply', () => call('POST', `/applications/${app.id}/environments/${env.uuid}/preset`, { presetId, confirm }), `Applying ${chosen?.name}`).then((ok) => (ok && onClose(), reload()))}>
          Apply
        </Button>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </div>
    </div>
  )
}

function Presets({ presets, onSaved }: { presets: Preset[]; onSaved: () => void }) {
  const blank: Preset = { id: '', name: '', stage: 'development', limits: { backendCpus: '0.5', backendMemory: '1G', postgresCpus: '0.5', postgresMemory: '512M' }, builtIn: false }
  const [draft, setDraft] = useState<Preset | null>(null)
  const { pending, act } = useAction()
  const save = () =>
    draft &&
    act('save', () => call(draft.id ? 'PUT' : 'POST', draft.id ? `/app-presets/${draft.id}` : '/app-presets', { name: draft.name, stage: draft.stage, limits: draft.limits }), 'Preset saved').then((ok) => ok && (setDraft(null), onSaved()))
  return (
    <Panel title="Resource presets" description="Apply one to an environment from its menu. Production presets fit production only." actions={!draft ? <Button icon={<PlusIcon />} onClick={() => setDraft(blank)}>New preset</Button> : undefined}>
      {draft && (
        <div className="grid gap-3 rounded-lg p-3 ring-1 ring-kumo-hairline">
          <div className="grid gap-3 sm:grid-cols-2 [&>*]:min-w-0">
            <Input className="w-full" label="Name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <Select className="w-full" label="For" hideLabel={false} value={draft.stage} onValueChange={(value) => setDraft({ ...draft, stage: value as Preset['stage'] })} items={{ development: 'Development and previews', production: 'Production' }} />
          </div>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 [&>*]:min-w-0">
            {LIMIT_FIELDS.map(([key, label]) => <Input key={key} className="w-full" label={label} value={draft.limits[key]} onChange={(event) => setDraft({ ...draft, limits: { ...draft.limits, [key]: event.target.value } })} />)}
          </div>
          <div className="flex flex-wrap gap-3">
            <Button variant="primary" loading={pending === 'save'} onClick={save}>Save preset</Button>
            <Button variant="ghost" onClick={() => setDraft(null)}>Cancel</Button>
          </div>
        </div>
      )}
      <ul className="divide-y divide-kumo-hairline text-sm">
        {presets.map((preset) => (
          <li key={preset.id} className="flex items-center gap-3 py-2 first:pt-0 last:pb-0">
            <span className="min-w-0 flex-1">
              <span className="font-medium">{preset.name}</span> <Badge variant={STAGE_TONE[preset.stage]} className={preset.stage === 'production' ? PRODUCTION : undefined}>{preset.stage === 'production' ? 'Production' : 'Development'}</Badge>
              <span className="block text-kumo-subtle">{sizeLine(preset.limits)}</span>
            </span>
            <Button size="sm" className="min-h-10" onClick={() => setDraft(preset)}>Edit</Button>
            {!preset.builtIn && <IconButton label={`Delete ${preset.name}`} icon={<TrashIcon />} disabled={pending === preset.id} onClick={() => act(preset.id, () => call('DELETE', `/app-presets/${preset.id}`), 'Preset deleted').then(onSaved)} />}
          </li>
        ))}
      </ul>
    </Panel>
  )
}
