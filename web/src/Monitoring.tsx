import { Badge, Banner, Button, Checkbox, Empty, Input, LayerCard, Select, Switch, Text, cn } from '@cloudflare/kumo'
import {
  ArrowsClockwiseIcon,
  BellIcon,
  CaretDownIcon,
  CaretRightIcon,
  CheckCircleIcon,
  CircleDashedIcon,
  DownloadSimpleIcon,
  FolderIcon,
  PaperPlaneTiltIcon,
  PencilSimpleIcon,
  PlusIcon,
  TrashIcon,
  WarningCircleIcon,
  WarningIcon,
  XCircleIcon,
} from '@phosphor-icons/react'
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelKind, ChannelTest, CheckKind, CheckResult, CheckStatus, HttpCheck, InstanceChecks, MonitoringConfigView, MonitoringView, StorageListing, StoragePoint } from '../../shared/monitoring'
import { DEFAULT_WEBSOCKET_PATH } from '../../shared/monitoring'
import { ago, call, recall, size, type Instance, type State } from './api'
import { Page, Panel, Reveal, Rows, Sections, toasts, EmptyBerth, History } from './components'
import { go } from './routes'

type DraftChannel = { id?: string; kind: ChannelKind; name: string; url: string; to: string; enabled: boolean; urlHint?: string }
type Draft = Omit<MonitoringConfigView, 'channels'> & { channels: DraftChannel[] }
type Section = 'checks' | 'settings' | 'notifications' | 'storage'

const KIND_NAME: Record<ChannelKind, string> = { slack: 'Slack', discord: 'Discord', email: 'Email relay' }
const CHECK_NAME: Record<Exclude<CheckKind, 'disk' | 'http'>, string> = { tls: 'Certificate', websocket: 'WebSocket', database: 'Database', storage: 'Storage', restarts: 'Restarts' }
const STATUS: Record<CheckStatus, { label: string; rank: number; text: string; icon: ReactNode }> = {
  fail: { label: 'Failing', rank: 0, text: 'text-kumo-danger', icon: <XCircleIcon weight="fill" /> },
  warn: { label: 'Warning', rank: 1, text: 'text-kumo-warning', icon: <WarningIcon weight="fill" /> },
  unknown: { label: 'Not checked yet', rank: 2, text: 'text-kumo-subtle', icon: <CircleDashedIcon /> },
  ok: { label: 'OK', rank: 3, text: 'text-kumo-success', icon: <CheckCircleIcon weight="fill" /> },
}
const emptyChecks = (): InstanceChecks => ({ tls: false, http: [], websocket: false, websocketPath: DEFAULT_WEBSOCKET_PATH, database: false, storage: false, restarts: false })
const toDraft = (config: MonitoringConfigView): Draft => ({ ...config, channels: config.channels.map((channel) => ({ ...channel, url: '', to: channel.to ?? '' })) })
const pct = (value: number) => `${value >= 99.995 ? '100' : value.toFixed(2)}%`
const hourLabel = (hour: number) => `${String(hour).padStart(2, '0')}:00 UTC`
const worst = (statuses: CheckStatus[]): CheckStatus | null => (statuses.length ? statuses.reduce((a, b) => (STATUS[b].rank < STATUS[a].rank ? b : a)) : null)
const enabledKinds = (checks: InstanceChecks | undefined) => (checks ? (Object.keys(CHECK_NAME) as (keyof typeof CHECK_NAME)[]).filter((kind) => checks[kind]) : [])
const checkSummary = (checks: InstanceChecks | undefined) => {
  const parts: string[] = enabledKinds(checks).map((kind) => CHECK_NAME[kind])
  if (checks?.http.length) parts.push(checks.http.length === 1 ? '1 HTTP action' : `${checks.http.length} HTTP actions`)
  return parts.length ? parts.join(', ') : 'Health check only'
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
// Three-way: what the person changed stays theirs, everything else follows the server.
function merge(base: unknown, mine: unknown, theirs: unknown): any {
  if (same(mine, base)) return theirs
  if (same(theirs, base) || !isRecord(mine) || !isRecord(theirs)) return mine
  const was = isRecord(base) ? base : {}
  return Object.fromEntries([...new Set([...Object.keys(theirs), ...Object.keys(mine)])].map((key) => [key, merge(was[key], mine[key], theirs[key])]).filter(([, value]) => value !== undefined))
}
function rebase(base: Draft, mine: Draft, theirs: Draft): Draft {
  if (same(mine, base)) return theirs
  const byId = (draft: Draft, id?: string) => (id ? draft.channels.find((channel) => channel.id === id) : undefined)
  const uuids = [...new Set([...Object.keys(theirs.instances), ...Object.keys(mine.instances)])]
  const instances = uuids.flatMap((uuid) => {
    const [own, server] = [mine.instances[uuid], theirs.instances[uuid]]
    const merged = merge(base.instances[uuid] ?? (own && server ? emptyChecks() : undefined), own, server)
    return merged ? [[uuid, merged]] : []
  })
  // Own order first, so a row being typed in keeps its place.
  const channels = same(mine.channels, base.channels)
    ? theirs.channels
    : [
        ...mine.channels.flatMap((channel) => (channel.id ? (merge(byId(base, channel.id), channel, byId(theirs, channel.id)) ?? []) : channel)),
        ...theirs.channels.filter((channel) => !byId(base, channel.id) && !byId(mine, channel.id)),
      ]
  const { instances: _a, channels: _b, ...rest } = base
  const { instances: _c, channels: _d, ...own } = mine
  const { instances: _e, channels: _f, ...server } = theirs
  return { ...merge(rest, own, server), instances: Object.fromEntries(instances), channels }
}

async function attempt<T>(work: () => Promise<T>, success?: string): Promise<T | undefined> {
  try {
    const result = await work()
    if (success) toasts.add({ title: success })
    return result
  } catch (error) {
    toasts.add({ title: (error as Error).message, variant: 'error' })
    return undefined
  }
}

const SECTIONS: Section[] = ['checks', 'settings', 'notifications', 'storage']

export default function Monitoring({ state, section: asked, loading }: { state: State; section?: string; loading: ReactNode }) {
  const [{ view, draft }, setData] = useState(() => {
    const kept = recall<MonitoringView>('/monitoring')
    return { view: kept, draft: kept ? toDraft(kept.config) : null }
  })
  const setDraft = (next: Draft) => setData((data) => ({ ...data, draft: next }))
  const saving = useRef(false)
  const [error, setError] = useState('')
  const section = SECTIONS.find((entry) => entry === asked) ?? 'checks'
  const setSection = (next: Section) => go(next === 'checks' ? '/monitoring' : `/monitoring/${next}`)
  const [running, setRunning] = useState(false)

  const accept = (next: MonitoringView) => setData({ view: next, draft: toDraft(next.config) })
  const refresh = useCallback((next: MonitoringView) => {
    setData((data) => ({ view: next, draft: data.view && data.draft ? rebase(toDraft(data.view.config), data.draft, toDraft(next.config)) : toDraft(next.config) }))
  }, [])
  useEffect(() => {
    call<MonitoringView>('GET', '/monitoring').then(refresh, (problem: Error) => setError(problem.message))
  }, [refresh])
  // Readings refresh with the live fleet state, without touching unsaved settings.
  useEffect(() => {
    if (!view) return
    const timer = setTimeout(() => call<MonitoringView>('GET', '/monitoring').then(refresh, () => {}), 500)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.instances])

  if (error) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
  if (!view || !draft) return loading

  const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(view.config))
  const save = async () => {
    if (saving.current) return
    saving.current = true
    const next = await attempt(async () => {
      // Another tab or a move may have changed the settings since the last refresh.
      const latest = await call<MonitoringView>('GET', '/monitoring')
      const merged = rebase(toDraft(view.config), draft, toDraft(latest.config))
      return call<MonitoringView>('POST', '/monitoring/config', {
        ...merged,
        channels: merged.channels.map(({ urlHint: _hint, url, ...channel }) => ({ ...channel, ...(url ? { url } : {}) })),
      })
    }, 'Settings saved')
    saving.current = false
    if (next) accept(next)
  }
  const runNow = async () => {
    setRunning(true)
    const next = await attempt(() => call<MonitoringView>('POST', '/monitoring/run'))
    setRunning(false)
    if (next) refresh(next)
  }
  const failing = view.results.filter((result) => result.status === 'fail').length + state.instances.filter((inst) => !inst.stopped && !inst.health.ok).length
  const warnings = view.results.filter((result) => result.status === 'warn').length
  const open = failing + warnings

  return (
    <Page
      title="Monitoring"
      description={
        open ? (
          <span className={cn('flex items-center gap-1.5 font-medium', failing ? 'text-kumo-danger' : 'text-kumo-warning')}>
            {failing ? <XCircleIcon weight="fill" /> : <WarningIcon weight="fill" />}
            {[failing ? `${failing} failing` : null, warnings ? `${warnings} ${warnings === 1 ? 'warning' : 'warnings'}` : null].filter(Boolean).join(', ')}
          </span>
        ) : (
          <span className="flex items-center gap-1.5">
            <CheckCircleIcon weight="fill" className="text-kumo-success" />
            Every check passes
          </span>
        )
      }
      actions={
        <Button icon={<ArrowsClockwiseIcon />} loading={running} onClick={runNow}>
          Check now
        </Button>
      }
    >
      <Sections
        label="Monitoring"
        value={section}
        onChange={(value) => setSection(value as Section)}
        tabs={[
          { value: 'checks', label: <TabLabel count={open} tone={failing ? 'danger' : 'warning'} label="open">Checks</TabLabel> },
          { value: 'settings', label: 'Setup' },
          { value: 'notifications', label: <TabLabel count={view.deliveries.length} tone="danger" label="failed">Alerts</TabLabel> },
          { value: 'storage', label: 'Storage' },
        ]}
      />
      {section === 'checks' && <ChecksSection state={state} view={view} onSettings={() => setSection('settings')} />}
      {section === 'settings' && <SettingsSection state={state} view={view} draft={draft} setDraft={setDraft} />}
      {section === 'notifications' && <NotificationsSection view={view} draft={draft} setDraft={setDraft} dirty={dirty} />}
      {section === 'storage' && <StorageSection buckets={view.capabilities.buckets} />}
      {dirty && (
        <div className="sticky bottom-[calc(env(safe-area-inset-bottom,0px)+0.75rem)] z-10 flex items-center gap-2 rounded-xl bg-kumo-base p-3 pl-4 shadow-lg ring-1 ring-kumo-line">
          <span className="min-w-0 flex-1 text-sm font-medium">Unsaved changes</span>
          <Button variant="ghost" onClick={() => setDraft(toDraft(view.config))}>
            Discard
          </Button>
          <Button variant="primary" onClick={save}>
            Save
          </Button>
        </div>
      )}
    </Page>
  )
}

function TabLabel({ count, tone, label, children }: { count: number; tone: 'danger' | 'warning'; label: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {children}
      {count > 0 && (
        <span className={cn('min-w-4 rounded-full px-1 text-[11px] font-semibold leading-4 text-white', tone === 'danger' ? 'bg-kumo-danger' : 'bg-kumo-warning')} aria-label={`${count} ${label}`}>
          {count}
        </span>
      )}
    </span>
  )
}

function ChecksSection({ state, view, onSettings }: { state: State; view: MonitoringView; onSettings: () => void }) {
  const [showStopped, setShowStopped] = useState(false)
  const byInstance = new Map<string | null, CheckResult[]>()
  for (const result of view.results) byInstance.set(result.uuid, [...(byInstance.get(result.uuid) ?? []), result])
  const server = byInstance.get(null) ?? []
  const forecast = view.disk.forecast
  const anyExtra = view.config.disk || Object.values(view.config.instances).some((checks) => enabledKinds(checks).length > 0 || checks.http.length > 0)
  const statusOf = (inst: Instance) => worst([...(byInstance.get(inst.uuid) ?? []).map((result) => result.status), ...(inst.health.ok ? [] : (['fail'] as const))])
  const live = state.instances
    .filter((inst) => !inst.stopped)
    .map((inst) => ({ inst, status: statusOf(inst) }))
    .sort((a, b) => STATUS[a.status ?? 'ok'].rank - STATUS[b.status ?? 'ok'].rank || a.inst.name.localeCompare(b.inst.name))
  const stopped = state.instances.filter((inst) => inst.stopped)

  if (!state.instances.length && !server.length && !forecast)
    return (
      <Empty
        icon={<EmptyBerth />}
        title="Nothing to check yet"
        description="Add an instance, then choose its checks."
        contents={<Button onClick={onSettings}>Choose checks</Button>}
      />
    )
  return (
    <div className="grid gap-3">
      {!anyExtra && (
        <div className="flex items-center gap-3 rounded-lg bg-kumo-recessed py-2 pl-4 pr-2 text-sm">
          <span className="min-w-0 flex-1 text-kumo-subtle">Only the regular health check is on.</span>
          <Button variant="ghost" className="shrink-0" onClick={onSettings}>
            Add checks
          </Button>
        </div>
      )}
      <LayerCard className="divide-y divide-kumo-hairline overflow-hidden p-0">
        {(server.length > 0 || forecast) && (
          <StatusRow
            title="Server"
            status={worst(server.map((result) => result.status))}
            results={server}
            summary={
              forecast ? (
                <div className="grid gap-1.5">
                  <Meter value={forecast.usedPct} warn={forecast.usedPct >= 90 || (forecast.daysLeft != null && forecast.daysLeft <= view.config.thresholds.diskDays)} />
                  <span className="text-xs text-kumo-subtle">
                    Disk {forecast.usedPct.toFixed(0)}% of {size(forecast.total)}
                    {forecast.daysLeft != null ? `, full in about ${Math.round(forecast.daysLeft)} days` : ''}
                  </span>
                </div>
              ) : null
            }
          >
            {view.disk.samples.length > 1 && <Spark points={view.disk.samples.map(([time, used, total]) => [time, (used / total) * 100])} max={100} label="Disk use, last 30 days" format={(value) => `${value.toFixed(0)}%`} />}
          </StatusRow>
        )}
        {live.map(({ inst, status }) => {
          const up = view.uptime[inst.uuid]
          const db = view.database[inst.uuid]
          const results = byInstance.get(inst.uuid) ?? []
          const checked = new Set(results.map((result) => result.kind))
          const waiting = enabledKinds(view.config.instances[inst.uuid]).filter((kind) => !checked.has(kind))
          const httpWaiting = !checked.has('http') ? (view.config.instances[inst.uuid]?.http.length ?? 0) : 0
          return (
            <StatusRow
              key={inst.uuid}
              title={inst.name}
              status={status}
              results={results}
              trace={<History samples={inst.history} checkedAt={inst.health.checkedAt} className="hidden h-6 w-2/5 shrink-0 sm:flex" />}
              badge={view.maintenance.includes(inst.uuid) ? <Badge variant="info">Maintenance</Badge> : undefined}
              figures={up?.day != null ? <Uptime day={up.day} week={up.week} /> : <span className="text-xs text-kumo-subtle">No uptime yet</span>}
              summary={
                <>
                  {!inst.health.ok && <Chip status="fail" label="Health check" />}
                  {waiting.map((kind) => (
                    <Chip key={kind} status="unknown" label={CHECK_NAME[kind]} />
                  ))}
                  {httpWaiting > 0 && <Chip status="unknown" label={httpWaiting === 1 ? 'HTTP action' : `${httpWaiting} HTTP actions`} />}
                  {db?.bytes != null && (
                    <span className="basis-full text-xs text-kumo-subtle">
                      Database {size(db.bytes)}
                      {db.perDay != null ? `, ${db.perDay >= 0 ? '+' : '-'}${size(Math.abs(db.perDay))} a day` : ''}
                    </span>
                  )}
                </>
              }
            />
          )
        })}
        {stopped.length > 0 && (
          <div>
            <button type="button" className="flex min-h-11 w-full items-center gap-2 px-4 text-left text-sm text-kumo-subtle hover:bg-kumo-tint" aria-expanded={showStopped} onClick={() => setShowStopped(!showStopped)}>
              {showStopped ? <CaretDownIcon /> : <CaretRightIcon />}
              {stopped.length} stopped
            </button>
            {showStopped && (
              <ul className="grid gap-1 px-4 pb-3 pl-10 text-sm text-kumo-subtle">
                {stopped.map((inst) => (
                  <li key={inst.uuid} className="flex justify-between gap-3">
                    <span className="min-w-0 truncate">{inst.name}</span>
                    <span className="shrink-0 text-xs">Stopped</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </LayerCard>
    </div>
  )
}

function StatusRow({ title, status, results, trace, badge, figures, summary, children }: { title: string; status: CheckStatus | null; results: CheckResult[]; trace?: ReactNode; badge?: ReactNode; figures?: ReactNode; summary?: ReactNode; children?: ReactNode }) {
  const problem = status === 'fail' || status === 'warn'
  const [open, setOpen] = useState(false)
  const shown = open || problem
  const expandable = results.length > 0 || Boolean(children)
  return (
    <div className={cn('grid gap-2 px-4 py-3', status === 'fail' && 'bg-kumo-danger/5', status === 'warn' && 'bg-kumo-warning/5')}>
      <div className="flex items-center gap-3">
        <span className={cn('shrink-0 text-lg', STATUS[status ?? 'ok'].text)} aria-label={STATUS[status ?? 'ok'].label} role="img">
          {STATUS[status ?? 'ok'].icon}
        </span>
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 text-base font-medium [overflow-wrap:anywhere]">{title}</span>
            {badge}
          </div>
          {(summary || (results.length > 0 && !shown)) && (
            <div className="flex flex-wrap items-center gap-1.5 empty:hidden">
              {!shown && results.map((result) => <Chip key={result.key} status={result.status} label={result.label} />)}
              {summary}
            </div>
          )}
        </div>
        {trace}
        {figures}
      </div>
      {expandable && !problem && (
        <button type="button" className="-my-1 ml-7 flex min-h-8 items-center gap-1 justify-self-start text-xs text-kumo-subtle hover:text-kumo-default" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <CaretDownIcon /> : <CaretRightIcon />}
          {open ? 'Hide details' : 'Details'}
        </button>
      )}
      {shown && (results.length > 0 || children) && (
        <Reveal className="grid gap-3 sm:ml-7">
          {children}
          {results.length > 0 && <ResultList results={[...results].sort((a, b) => STATUS[a.status].rank - STATUS[b.status].rank)} />}
        </Reveal>
      )}
    </div>
  )
}

function Chip({ status, label }: { status: CheckStatus; label: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1 rounded-full bg-kumo-recessed px-2 py-0.5 text-xs', status === 'fail' ? 'font-medium text-kumo-danger' : status === 'warn' ? 'font-medium text-kumo-warning' : 'text-kumo-default')}>
      <span className={STATUS[status].text} aria-hidden>
        {STATUS[status].icon}
      </span>
      {label}
      <span className="sr-only">: {STATUS[status].label}</span>
    </span>
  )
}

function Uptime({ day, week }: { day: number; week: number | null }) {
  const figure = (value: number | null, label: string) => (
    <span className="grid w-14 justify-items-end">
      <span className={cn('text-sm font-semibold tabular-nums', value != null && value < 99 && 'text-kumo-warning')}>{value == null ? 'n/a' : pct(value)}</span>
      <span className="text-[11px] text-kumo-subtle">{label}</span>
    </span>
  )
  return (
    <span className="flex shrink-0 gap-1" aria-label={`Up ${pct(day)} in 24 hours${week != null ? `, ${pct(week)} in 7 days` : ''}`}>
      {figure(day, '24h')}
      {figure(week, '7d')}
    </span>
  )
}

function Meter({ value, warn }: { value: number; warn: boolean }) {
  return (
    <div className="h-1.5 w-full max-w-64 overflow-hidden rounded-full bg-kumo-recessed" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-label="Disk used">
      <div className={cn('h-full rounded-full', warn ? 'bg-kumo-warning' : 'bg-kumo-brand')} style={{ width: `${Math.min(100, value)}%` }} />
    </div>
  )
}

function ResultList({ results }: { results: CheckResult[] }) {
  return (
    <div className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
      {results.map((result) => (
        <div key={result.key} className="grid gap-0.5 px-3 py-2.5 text-sm">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className={cn('flex items-center gap-1.5 font-medium', result.status !== 'ok' && result.status !== 'unknown' && STATUS[result.status].text)}>
              <span className={STATUS[result.status].text} aria-hidden>
                {STATUS[result.status].icon}
              </span>
              {result.label}
            </span>
            <span className="text-xs text-kumo-subtle">{STATUS[result.status].label}</span>
            {result.muted && <Badge variant="outline">Muted</Badge>}
            {result.notified && <Badge variant="outline">Alert sent</Badge>}
            <span className="ml-auto text-xs text-kumo-subtle tabular-nums">{ago(result.at)}</span>
          </div>
          <span className="text-kumo-subtle [overflow-wrap:anywhere]">{result.detail}</span>
          {result.skipped && <span className="text-xs text-kumo-subtle">Last try did not run: {result.skipped}</span>}
        </div>
      ))}
    </div>
  )
}

function SettingsSection({ state, view, draft, setDraft }: { state: State; view: MonitoringView; draft: Draft; setDraft: (draft: Draft) => void }) {
  const [editing, setEditing] = useState<string | null>(null)
  const [thresholds, setThresholds] = useState(false)
  const [showStopped, setShowStopped] = useState(false)
  const caps = view.capabilities
  const update = (uuid: string, change: Partial<InstanceChecks>) => setDraft({ ...draft, instances: { ...draft.instances, [uuid]: { ...emptyChecks(), ...draft.instances[uuid], ...change } } })
  const threshold = (key: keyof Draft['thresholds']) => ({
    value: String(draft.thresholds[key]),
    onChange: (event: { target: { value: string } }) => setDraft({ ...draft, thresholds: { ...draft.thresholds, [key]: Number(event.target.value) } }),
    type: 'number',
  })
  const t = draft.thresholds
  const live = state.instances.filter((inst) => !inst.stopped)
  const stopped = state.instances.filter((inst) => inst.stopped)
  const row = (inst: Instance) => {
    const chosen = { ...emptyChecks(), ...draft.instances[inst.uuid] }
    const open = editing === inst.uuid
    return (
      <div key={inst.uuid} className="grid gap-4 py-3">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className={cn('font-medium [overflow-wrap:anywhere]', inst.stopped && 'text-kumo-subtle')}>{inst.name}</div>
            <div className="text-xs text-kumo-subtle">{checkSummary(draft.instances[inst.uuid])}</div>
          </div>
          <Button variant="ghost" className="shrink-0" icon={open ? <CaretDownIcon /> : <PencilSimpleIcon />} aria-expanded={open} onClick={() => setEditing(open ? null : inst.uuid)}>
            {open ? 'Close' : 'Edit'}
          </Button>
        </div>
        {open && (
          <div className="grid gap-4 rounded-lg bg-kumo-recessed p-4">
            {inst.stopped && <Text variant="secondary" size="sm">Stopped. Checks pause until it starts.</Text>}
            <div className="grid gap-4 sm:grid-cols-2">
              <Toggle label="Certificate expiry" hint="Every 6 hours" checked={chosen.tls} onChange={(tls) => update(inst.uuid, { tls })} />
              <Toggle label="WebSocket sync" hint="Every 5 minutes" checked={chosen.websocket} onChange={(websocket) => update(inst.uuid, { websocket })} />
              <Toggle label="Database size and connections" hint={caps.database ? 'Every 15 minutes' : 'Needs DATABASE_QUERIES=true'} checked={chosen.database} onChange={(database) => update(inst.uuid, { database })} />
              <Toggle label="Bucket storage" hint="R2 or S3 only, every 10 minutes" checked={chosen.storage} onChange={(storage) => update(inst.uuid, { storage })} />
              <Toggle label="Restart loops" hint={caps.docker ? 'Restarts and out-of-memory kills' : 'Needs Docker access through the proxy'} checked={chosen.restarts} onChange={(restarts) => update(inst.uuid, { restarts })} />
            </div>
            {chosen.websocket && <Input className="w-full sm:w-96" label="WebSocket path" value={chosen.websocketPath} onChange={(event) => update(inst.uuid, { websocketPath: event.target.value })} />}
            <HttpChecks checks={chosen.http} siteUrl={inst.siteUrl} onChange={(http) => update(inst.uuid, { http })} />
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start">
      <Panel title="Instances" description="Every instance gets a health check every few seconds. Add more here.">
        <div className="-my-3 divide-y divide-kumo-hairline">
          {live.map(row)}
          {stopped.length > 0 && (
            <div className="py-1">
              <button type="button" className="flex min-h-11 w-full items-center gap-2 text-left text-sm text-kumo-subtle" aria-expanded={showStopped} onClick={() => setShowStopped(!showStopped)}>
                {showStopped ? <CaretDownIcon /> : <CaretRightIcon />}
                {stopped.length} stopped
              </button>
              {showStopped && <div className="divide-y divide-kumo-hairline">{stopped.map(row)}</div>}
            </div>
          )}
        </div>
      </Panel>
      <div className="grid gap-4">
        <Panel title="Server">
          <Toggle label="Disk forecast" hint={`Warns ${t.diskDays} days before the disk fills, or past 90%`} checked={draft.disk} onChange={(disk) => setDraft({ ...draft, disk })} />
        </Panel>
        <Panel
          title="Warn when"
          actions={
            <Button variant="ghost" icon={thresholds ? <CaretDownIcon /> : <PencilSimpleIcon />} aria-expanded={thresholds} onClick={() => setThresholds(!thresholds)}>
              {thresholds ? 'Close' : 'Edit'}
            </Button>
          }
        >
          {thresholds ? (
            <div className="grid gap-3 sm:grid-cols-2">
              <Input label="Certificate days left" min={1} max={90} {...threshold('tlsDays')} />
              <Input label="Connections in use (%)" min={10} max={100} {...threshold('connectionsPct')} />
              <Input label="Database growth (MB a day)" min={1} {...threshold('growthMbPerDay')} />
              <Input label="Disk full within (days)" min={1} max={365} {...threshold('diskDays')} />
              <Input label="Restarts" min={2} max={50} {...threshold('restartCount')} />
              <Input label="Within (minutes)" min={5} max={1440} {...threshold('restartMinutes')} />
            </div>
          ) : (
            <ul className="grid gap-1 text-sm text-kumo-subtle">
              <li>Certificate expires within {t.tlsDays} days</li>
              <li>Database connections above {t.connectionsPct}%</li>
              <li>Database grows over {t.growthMbPerDay} MB a day</li>
              <li>
                {t.restartCount} restarts within {t.restartMinutes} minutes
              </li>
              <li>Disk full within {t.diskDays} days</li>
            </ul>
          )}
        </Panel>
      </div>
    </div>
  )
}

function Toggle({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (value: boolean) => void }) {
  return (
    <div className="grid gap-1">
      <Switch label={label} checked={checked} onCheckedChange={onChange} />
      <Text variant="secondary" size="xs">
        {hint}
      </Text>
    </div>
  )
}

function HttpChecks({ checks, siteUrl, onChange }: { checks: HttpCheck[]; siteUrl: string | null; onChange: (checks: HttpCheck[]) => void }) {
  const edit = (index: number, change: Partial<HttpCheck>) => onChange(checks.map((check, at) => (at === index ? { ...check, ...change } : check)))
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <Text size="sm" bold>
            HTTP actions
          </Text>
          <Text variant="secondary" size="xs">
            {siteUrl ? 'Requested every minute' : 'Set CONVEX_SITE_ORIGIN first'}
          </Text>
        </div>
        <Button className="shrink-0" variant="ghost" icon={<PlusIcon />} disabled={!siteUrl || checks.length >= 10} onClick={() => onChange([...checks, { id: '', path: '/', method: 'GET', expectStatus: 200 }])}>
          Add
        </Button>
      </div>
      {checks.map((check, index) => (
        <div key={check.id || index} className="grid grid-cols-[minmax(0,1fr)_6rem] items-end gap-2 border-t border-kumo-hairline pt-3 sm:grid-cols-[minmax(0,1fr)_7rem_6rem_minmax(0,1fr)_auto]">
          <Input className="col-span-2 sm:col-span-1" label="Path" value={check.path} placeholder="/health" onChange={(event) => edit(index, { path: event.target.value })} />
          <Select label="Method" hideLabel={false} value={check.method} onValueChange={(method) => edit(index, { method: method as HttpCheck['method'] })} items={{ GET: 'GET', HEAD: 'HEAD', POST: 'POST' }} />
          <Input label="Status" type="number" value={String(check.expectStatus)} onChange={(event) => edit(index, { expectStatus: Number(event.target.value) })} />
          <Input label="Body contains" value={check.method === 'HEAD' ? '' : (check.contains ?? '')} placeholder={check.method === 'HEAD' ? 'HEAD has no body' : 'Optional'} disabled={check.method === 'HEAD'} onChange={(event) => edit(index, { contains: event.target.value })} />
          <Button variant="secondary-destructive" icon={<TrashIcon />} aria-label={`Remove ${check.path}`} onClick={() => onChange(checks.filter((_, at) => at !== index))} />
        </div>
      ))}
    </div>
  )
}

function NotificationsSection({ view, draft, setDraft, dirty }: { view: MonitoringView; draft: Draft; setDraft: (draft: Draft) => void; dirty: boolean }) {
  const [results, setResults] = useState<ChannelTest[] | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<number | null>(null)
  const edit = (index: number, change: Partial<DraftChannel>) => setDraft({ ...draft, channels: draft.channels.map((channel, at) => (at === index ? { ...channel, ...change } : channel)) })
  const add = (kind: ChannelKind) => {
    setDraft({ ...draft, channels: [...draft.channels, { kind, name: KIND_NAME[kind], url: '', to: '', enabled: true }] })
    setEditing(draft.channels.length)
    setAdding(false)
  }
  const test = async (channel?: string) => {
    const outcome = await attempt(() => call<{ results: ChannelTest[] }>('POST', '/monitoring/test', channel ? { channel } : {}))
    if (outcome) setResults(outcome.results)
  }
  const sendDigest = async () => {
    const outcome = await attempt(() => call<{ results: ChannelTest[] }>('POST', '/monitoring/digest'))
    if (outcome) setResults(outcome.results)
  }
  const showPreview = async () => {
    const outcome = await attempt(() => call<{ message: { title: string; lines: string[] } }>('GET', '/monitoring/digest'))
    if (outcome) setPreview([outcome.message.title, '', ...outcome.message.lines].join('\n'))
  }
  const full = draft.channels.length >= 10
  return (
    <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
      {view.deliveries.length > 0 && (
        <div className="lg:col-span-2">
        <Panel title="Failed deliveries" tone="danger">
          <div className="-my-2 divide-y divide-kumo-hairline">
            {view.deliveries.map((delivery, index) => (
              <div key={index} className="grid gap-0.5 py-2 text-sm [overflow-wrap:anywhere]">
                <strong>
                  {delivery.channel}: {delivery.about}
                </strong>
                <span>{delivery.error || 'Delivery failed'}</span>
                <span className="text-xs text-kumo-subtle">
                  {delivery.attempts} {delivery.attempts === 1 ? 'try' : 'tries'}, {delivery.gaveUp ? 'gave up' : delivery.retryAt ? `next try ${new Date(delivery.retryAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : 'retrying soon'}
                </span>
              </div>
            ))}
          </div>
        </Panel>
        </div>
      )}
      <Panel
        title="Channels"
        description="Problems are sent once, as reminders, and on recovery. Held during maintenance."
        actions={
          !adding && draft.channels.length > 0 ? (
            <Button icon={<PlusIcon />} disabled={full} onClick={() => setAdding(true)}>
              Add
            </Button>
          ) : undefined
        }
      >
        {(adding || !draft.channels.length) && (
          <div className="grid gap-2">
            {!draft.channels.length && <Text variant="secondary" size="sm">No channels yet. Add one:</Text>}
            <div className="flex flex-wrap gap-2">
              {(['slack', 'discord', 'email'] as ChannelKind[]).map((kind) => (
                <Button key={kind} icon={<PlusIcon />} disabled={full} onClick={() => add(kind)}>
                  {KIND_NAME[kind]}
                </Button>
              ))}
              {adding && (
                <Button variant="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </Button>
              )}
            </div>
          </div>
        )}
        {draft.channels.length > 0 && (
          <div className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
            {draft.channels.map((channel, index) => {
              const open = editing === index || !channel.id
              return (
                <div key={channel.id ?? `new-${index}`} className="grid gap-3 p-3">
                  <div className="flex items-center gap-2">
                    <Switch aria-label={`${channel.name} on`} checked={channel.enabled} onCheckedChange={(enabled) => edit(index, { enabled })} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{channel.name || KIND_NAME[channel.kind]}</div>
                      <div className="text-xs text-kumo-subtle">
                        {KIND_NAME[channel.kind]}
                        {channel.id ? (channel.enabled ? '' : ', off') : ', not saved'}
                      </div>
                    </div>
                    {channel.id && (
                      <Button variant="ghost" icon={<PaperPlaneTiltIcon />} aria-label={`Send a test to ${channel.name}`} disabled={dirty} title={dirty ? 'Save changes first' : 'Send test'} onClick={() => test(channel.id)} />
                    )}
                    {channel.id && <Button variant="ghost" icon={open ? <CaretDownIcon /> : <PencilSimpleIcon />} aria-label={`${open ? 'Close' : 'Edit'} ${channel.name}`} aria-expanded={open} onClick={() => setEditing(open ? null : index)} />}
                    <Button variant="secondary-destructive" icon={<TrashIcon />} aria-label={`Remove ${channel.name}`} onClick={() => setDraft({ ...draft, channels: draft.channels.filter((_, at) => at !== index) })} />
                  </div>
                  {open && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Input label="Name" value={channel.name} onChange={(event) => edit(index, { name: event.target.value })} />
                      <Input
                        label={channel.kind === 'email' ? 'Relay webhook' : 'Webhook'}
                        type="password"
                        autoComplete="off"
                        value={channel.url}
                        placeholder={channel.urlHint ? `Saved: ${channel.urlHint}. Empty keeps it.` : 'https://'}
                        onChange={(event) => edit(index, { url: event.target.value })}
                      />
                      {channel.kind === 'email' && <Input className="sm:col-span-2" label="Send to" value={channel.to} placeholder="ops@example.com, oncall@example.com" onChange={(event) => edit(index, { to: event.target.value })} />}
                      {channel.kind === 'email' && (
                        <p className="text-xs text-kumo-subtle sm:col-span-2">Gets a JSON POST with to, subject, text and level. Point it at something that sends the email.</p>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
        {results && (
          <div className="grid gap-1">
            {results.map((entry) => (
              <Text key={entry.id} size="sm" variant={entry.ok ? 'secondary' : 'error'}>
                {entry.name}: {entry.ok ? 'delivered' : entry.error}
              </Text>
            ))}
          </div>
        )}
      </Panel>
      <Panel
        title="Daily digest"
        description={`Uptime, problems, certificates, growth, disk and storage.${view.lastDigest ? ` Last sent ${view.lastDigest}.` : ''}`}
        actions={
          <div className="flex gap-2">
            <Button variant="ghost" onClick={showPreview}>
              Preview
            </Button>
            <Button icon={<BellIcon />} disabled={dirty || !view.config.channels.length} title={dirty ? 'Save changes first' : undefined} onClick={sendDigest}>
              Send now
            </Button>
          </div>
        }
      >
        <div className="grid gap-4">
          <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
            <Switch label="Send every day" checked={draft.digest.enabled} onCheckedChange={(enabled) => setDraft({ ...draft, digest: { ...draft.digest, enabled } })} />
            <Select className="w-40" label="At" hideLabel={false} value={String(draft.digest.hour)} onValueChange={(hour) => setDraft({ ...draft, digest: { ...draft.digest, hour: Number(hour) } })} items={Object.fromEntries(Array.from({ length: 24 }, (_, hour) => [String(hour), hourLabel(hour)]))} />
          </div>
          <Checkbox label="Scan buckets an hour before" checked={draft.storageScanDaily} onCheckedChange={(storageScanDaily) => setDraft({ ...draft, storageScanDaily: storageScanDaily === true })} />
        </div>
        {preview && <pre className="overflow-auto whitespace-pre-wrap rounded-lg bg-kumo-recessed p-3 font-mono text-[13px]">{preview}</pre>}
      </Panel>
      <Panel title="Options">
        <Checkbox label="Also send panel events: errors, auto restarts, recoveries" checked={draft.forwardEvents} onCheckedChange={(forwardEvents) => setDraft({ ...draft, forwardEvents: forwardEvents === true })} />
        <div className="grid gap-1">
          <Input className="w-full sm:w-48" label="Remind every (hours)" type="number" min={0} max={168} value={String(draft.repeatHours)} onChange={(event) => setDraft({ ...draft, repeatHours: Number(event.target.value) })} />
          <Text variant="secondary" size="xs">
            0 turns reminders off.
          </Text>
        </div>
      </Panel>
    </div>
  )
}

export function StorageSection({ buckets }: { buckets: boolean }) {
  const [points, setPoints] = useState<StoragePoint[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    call<{ points: StoragePoint[] }>('GET', '/monitoring/storage/history').then((data) => setPoints(data.points), (problem: Error) => setError(problem.message))
  }, [])
  return (
    <div className="grid gap-4 lg:grid-cols-2 lg:items-start">
      <Panel title="Bucket usage">{error ? <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} /> : points == null ? <Rows count={2} /> : <StorageHistory points={points} />}</Panel>
      <Panel title="Browse buckets" description="Read-only. Download links last 5 minutes.">
        {buckets ? <Browser /> : <Text variant="secondary" size="sm">No instance stores files in R2 or S3.</Text>}
      </Panel>
    </div>
  )
}

export function StorageHistory({ points }: { points: StoragePoint[] }) {
  const latest = points.at(-1)
  const monthAgo = useMemo(() => (latest ? ([...points].reverse().find((point) => point.at <= latest.at - 28 * 86_400_000) ?? points[0]) : null), [points, latest])
  if (!latest) return <Text variant="secondary" size="sm">No scans yet. Scan from the Storage page, or turn on the daily scan under Alerts.</Text>
  const owners = Object.entries(latest.owners).sort((a, b) => b[1] - a[1])
  const largest = owners[0]?.[1] || 1
  return (
    <div className="grid gap-4">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-2xl font-semibold tabular-nums">{size(latest.total)}</span>
        <span className="text-xs text-kumo-subtle">Scanned {ago(latest.at)}</span>
      </div>
      {points.length > 1 && <Spark points={points.map((point) => [point.at, point.total])} label="Total across buckets" format={size} />}
      <div className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
        {owners.map(([owner, bytes]) => {
          const before = monthAgo && monthAgo !== latest ? monthAgo.owners[owner] : undefined
          const change = before == null ? null : bytes - before
          return (
            <div key={owner} className="grid gap-1.5 px-3 py-2.5 text-sm">
              <div className="flex items-baseline gap-3">
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{owner}</span>
                <span className="shrink-0 font-medium tabular-nums">{size(bytes)}</span>
              </div>
              <div className="flex items-center gap-3">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-kumo-recessed text-kumo-subtle" aria-hidden>
                  <div className="h-full rounded-full bg-current opacity-60" style={{ width: `${Math.max(1, (bytes / largest) * 100)}%` }} />
                </div>
                {change != null && (
                  <span className={cn('shrink-0 text-xs tabular-nums', change > 0 ? 'text-kumo-warning' : 'text-kumo-subtle')}>
                    {`${change === 0 ? 'No change' : `${change > 0 ? '+' : '-'}${size(Math.abs(change))}`} since ${new Date(monthAgo!.at).toLocaleDateString([], { day: 'numeric', month: 'short' })}`}
                  </span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function Browser() {
  const [listing, setListing] = useState<StorageListing | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const latest = useRef(0)
  const load = useCallback(async (bucket: string | null, prefix: string, cursor?: string) => {
    const id = ++latest.current
    setLoading(true)
    setError('')
    const params = new URLSearchParams({ prefix, ...(bucket ? { bucket } : {}), ...(cursor ? { cursor } : {}) })
    try {
      const page = await call<StorageListing>('GET', `/monitoring/storage/browse?${params}`)
      if (id !== latest.current) return
      setListing((current) => (cursor && current ? { ...page, prefixes: [...current.prefixes, ...page.prefixes], objects: [...current.objects, ...page.objects] } : page))
    } catch (problem) {
      if (id === latest.current) setError((problem as Error).message)
    } finally {
      if (id === latest.current) setLoading(false)
    }
  }, [])
  useEffect(() => void load(null, ''), [load])
  const download = (key: string) => attempt(async () => window.open((await call<{ url: string }>('GET', `/monitoring/storage/link?${new URLSearchParams({ bucket: listing!.bucket, key })}`)).url, '_blank', 'noopener'))

  if (error && !listing) return <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
  if (!listing) return <Rows count={4} />
  const crumbs = listing.prefix.split('/').filter(Boolean)
  return (
    <div className="grid gap-3">
      <Select className="w-full sm:w-72" label="Bucket" hideLabel={false} value={listing.bucket} onValueChange={(bucket) => load(String(bucket), '')} items={Object.fromEntries(listing.buckets.map((bucket) => [bucket, bucket]))} />
      {crumbs.length > 0 && (
        <nav className="flex min-w-0 flex-wrap items-center gap-1 font-mono text-xs" aria-label="Folder">
          <Crumb onClick={() => load(listing.bucket, '')}>{listing.bucket}</Crumb>
          {crumbs.map((part, index) => (
            <span key={index} className="flex min-w-0 items-center gap-1">
              <CaretRightIcon size={12} className="shrink-0 text-kumo-subtle" />
              <Crumb onClick={() => load(listing.bucket, crumbs.slice(0, index + 1).join('/') + '/')}>{part}</Crumb>
            </span>
          ))}
        </nav>
      )}
      {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className="divide-y divide-kumo-hairline rounded-lg ring-1 ring-kumo-hairline">
        {!listing.prefixes.length && !listing.objects.length && <div className="px-3 py-3 text-sm text-kumo-subtle">{loading ? 'Loading...' : 'Empty'}</div>}
        {listing.prefixes.map((prefix) => (
          <button key={prefix} type="button" className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left hover:bg-kumo-tint" onClick={() => load(listing.bucket, prefix)}>
            <FolderIcon className="shrink-0 text-kumo-subtle" />
            <span className="min-w-0 flex-1 font-mono text-xs [overflow-wrap:anywhere]">{prefix.slice(listing.prefix.length)}</span>
            <CaretRightIcon size={12} className="shrink-0 text-kumo-subtle" />
          </button>
        ))}
        {listing.objects.map((object) => (
          <div key={object.key} className="flex items-center gap-2 py-1.5 pl-3 pr-1.5">
            <div className="min-w-0 flex-1">
              <div className="font-mono text-xs [overflow-wrap:anywhere]">{object.key.slice(listing.prefix.length)}</div>
              <div className="text-xs text-kumo-subtle tabular-nums">
                {size(object.size)}, {ago(object.modified)}
              </div>
            </div>
            <Button variant="ghost" icon={<DownloadSimpleIcon />} aria-label={`Download ${object.key}`} onClick={() => download(object.key)} />
          </div>
        ))}
      </div>
      {listing.next && (
        <Button className="justify-self-start" loading={loading} onClick={() => load(listing.bucket, listing.prefix, listing.next!)}>
          Load more
        </Button>
      )}
    </div>
  )
}

function Crumb({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="min-h-8 rounded px-1 py-0.5 [overflow-wrap:anywhere] hover:bg-kumo-tint" onClick={onClick}>
      {children}
    </button>
  )
}

const SPARK_WIDTH = 600
const SPARK_HEIGHT = 64
function Spark({ points, max, label, format }: { points: [number, number][]; max?: number; label: string; format: (value: number) => string }) {
  const start = points[0][0]
  const end = points.at(-1)![0]
  const top = max ?? (Math.max(...points.map(([, value]) => value)) * 1.1 || 1)
  const x = (time: number) => (end === start ? SPARK_WIDTH / 2 : ((time - start) / (end - start)) * SPARK_WIDTH)
  const y = (value: number) => 4 + (1 - value / top) * (SPARK_HEIGHT - 8)
  const line = points.map(([time, value], index) => `${index ? 'L' : 'M'}${x(time).toFixed(1)},${y(value).toFixed(1)}`).join('')
  const latest = points.at(-1)![1]
  return (
    <figure className="grid gap-1">
      <figcaption className="flex justify-between text-xs text-kumo-subtle">
        <span>{label}</span>
        <span className="tabular-nums">{format(latest)}</span>
      </figcaption>
      <svg viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`} preserveAspectRatio="none" className="h-16 w-full" role="img" aria-label={`${label}: ${format(latest)} now`}>
        <path d={`${line}L${x(end)},${SPARK_HEIGHT}L${x(start)},${SPARK_HEIGHT}Z`} className="fill-kumo-brand/10" />
        <path d={line} className="fill-none stroke-kumo-brand" strokeWidth={2} vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-xs text-kumo-subtle">
        <span>{new Date(start).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
        <span>{new Date(end).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
      </div>
    </figure>
  )
}

