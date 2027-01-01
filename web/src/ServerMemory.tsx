import { Badge, Banner, Button, Dialog, Input, Meter, Switch, Text, cn } from '@cloudflare/kumo'
import { CalculatorIcon, GearIcon, TrendUpIcon, WarningIcon, XIcon } from '@phosphor-icons/react'
import { type FormEvent, useCallback, useEffect, useState } from 'react'
import type { CapacityResult, Forecast, InstanceMemoryView, MemoryAlertView, MemorySettings, MemoryView, PartRightSize, ServerMemoryView } from '../../shared/memory'
import { DEFAULT_PROFILES } from '../../shared/memory'
import { ago, call, recall, mem, type Limits } from './api'
import { Hold, Panel, toasts } from './components'

const WARN_BAR = 'from-kumo-warning via-kumo-warning to-kumo-warning'
const DANGER_BAR = 'from-kumo-danger via-kumo-danger to-kumo-danger'
const fail = (error: unknown) => toasts.add({ title: (error as Error).message, variant: 'error' })

export function useMemory(reloadKey: string) {
  const [memory, setMemory] = useState<MemoryView | null>(() => recall<MemoryView>('/memory'))
  const [error, setError] = useState('')
  const load = useCallback(
    () =>
      call<MemoryView>('GET', '/memory').then(
        (next) => (setMemory(next), setError('')),
        (problem: Error) => setError(problem.message),
      ),
    [],
  )
  useEffect(() => {
    load()
    const timer = setInterval(load, 60_000)
    return () => clearInterval(timer)
  }, [load, reloadKey])
  return { memory, error, reload: load, replace: setMemory }
}

const days = (value: number) => (value < 1 ? 'within a day' : `in about ${Math.round(value)} day${Math.round(value) === 1 ? '' : 's'}`)
const day = (at: number) => new Date(at).toLocaleDateString([], { month: 'short', day: 'numeric' })

export function forecastText(forecast: Forecast) {
  if (forecast.daysToFull === 0) return 'At its limit now.'
  const low = Math.max(1, Math.round(forecast.earliest ?? 0))
  const range =
    forecast.earliest != null && forecast.latest != null && Math.round(forecast.latest) > low
      ? ` (${low} to ${Math.round(forecast.latest)} days)`
      : forecast.latest == null
        ? ' (or later, if growth slows)'
        : ''
  return `Full ${days(forecast.daysToFull ?? 0)}${forecast.at ? `, around ${day(forecast.at)}` : ''}${range}. Grows ${mem(forecast.perDay)} a day, ${forecast.confidence} confidence.`
}

const LEVEL_TONE = { 95: 'error', 90: 'warning', 80: 'outline' } as const

export function MemoryAlerts({ memory }: { memory: MemoryView }) {
  const open = memory.alerts.filter((alert) => alert.level != null || alert.delivery)
  if (!memory.settings.alerts || !open.length) return null
  return (
    <Panel title="Memory alerts" description={`An alert opens after ${memory.settings.sustainMinutes} minutes above 80, 90 or 95% and recovers after as long ${memory.settings.hysteresis} points under its level.`}>
      <ul className="grid gap-2">
        {open.map((alert) => (
          <AlertRow key={alert.key} alert={alert} />
        ))}
      </ul>
    </Panel>
  )
}

function AlertRow({ alert }: { alert: MemoryAlertView }) {
  const href = alert.scope === 'instance' ? `#/i/${alert.uuid}` : undefined
  return (
    <li className="grid gap-1 rounded-lg border border-kumo-line p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {alert.level != null ? <Badge variant={LEVEL_TONE[alert.level]}>{alert.level}%</Badge> : <Badge variant="success">Recovered</Badge>}
        {href ? (
          <a href={href} className="font-medium hover:underline">
            {alert.label}
          </a>
        ) : (
          <span className="font-medium">{alert.label}</span>
        )}
        <span className="text-kumo-subtle">
          {alert.scope === 'server' ? 'all instances' : 'memory'}
          {alert.pct != null && `, ${Math.round(alert.pct)}% now`} · since {ago(alert.since)}
        </span>
      </div>
      {alert.held && <span className="text-kumo-subtle">{alert.held === 'maintenance' ? 'Held during maintenance or a move. Nothing is sent until it ends.' : 'Held: readings are missing, so the level is not changed.'}</span>}
      {alert.delivery && (
        <span className="flex items-center gap-1 text-kumo-subtle">
          <WarningIcon weight="fill" className="shrink-0 text-kumo-warning" />
          {alert.delivery.gaveUp ? `Notice not delivered after ${alert.delivery.attempts} tries` : `Notice failed ${alert.delivery.attempts} time${alert.delivery.attempts === 1 ? '' : 's'}, retrying`}
          {alert.delivery.error ? `: ${alert.delivery.error}` : ''}
        </span>
      )}
    </li>
  )
}

export function ServerMemorySummary({ view }: { view: ServerMemoryView | undefined }) {
  if (!view) return null
  if (!view.measured)
    return (
      <Text variant="secondary" size="sm">
        Memory in use is not measured here. {view.reason}
      </Text>
    )
  const pct = view.pct
  return (
    <div className="grid gap-2 border-t border-kumo-line pt-4">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="text-xs text-kumo-subtle">Memory in use</div>
          <div className="text-lg font-semibold tabular-nums">
            {view.usage == null ? 'No current reading' : mem(view.usage)}
            {view.usage != null && view.available != null && <span className="text-sm font-normal text-kumo-subtle"> of {mem(view.available)}</span>}
          </div>
        </div>
        {pct != null && <span className="shrink-0 pb-1 text-sm tabular-nums text-kumo-subtle">{Math.round(pct)}%</span>}
      </div>
      {view.usage != null && view.available != null && (
        <Meter label="Memory in use" className="[&>div:first-child]:sr-only" value={Math.min(view.usage, view.available)} max={view.available || 1} indicatorClassName={pct != null && pct >= 95 ? DANGER_BAR : pct != null && pct >= 80 ? WARN_BAR : undefined} />
      )}
      {view.reason && (
        <Text variant="secondary" size="sm">
          {view.reason}
        </Text>
      )}
      {view.forecast ? (
        <span className="flex gap-1.5 text-sm">
          <TrendUpIcon className="mt-0.5 shrink-0 text-kumo-warning" />
          <span>{forecastText(view.forecast)}</span>
        </span>
      ) : (
        view.growth && (
          <Text variant="secondary" size="sm">
            {view.growth.growing ? view.growth.detail : `No sustained growth. ${view.growth.detail}`}
          </Text>
        )
      )}
      {(view.savings > 0 || view.needs > 0) && (
        <Text variant="secondary" size="sm">
          {[view.savings > 0 ? `Right-sizing would free ${mem(view.savings)}` : null, view.needs > 0 ? `${view.savings > 0 ? 'and' : 'Right-sizing'} asks ${mem(view.needs)} more for instances near their limits` : null].filter(Boolean).join(' ')}.
        </Text>
      )}
    </div>
  )
}

const VERDICT_CLASS: Record<PartRightSize['verdict'], string> = { shrink: 'text-kumo-success', grow: 'text-kumo-warning', ok: 'text-kumo-default', insufficient: 'text-kumo-subtle', unmeasured: 'text-kumo-subtle' }

function PartCell({ entry, forecast }: { entry: PartRightSize; forecast: Forecast | null }) {
  const limit = entry.limit == null ? 'no limit' : mem(entry.limit)
  return (
    <td className="px-3 py-2 align-top" title={entry.detail}>
      <div className={cn('whitespace-nowrap tabular-nums', VERDICT_CLASS[entry.verdict])}>
        {entry.verdict === 'shrink' || entry.verdict === 'grow' ? `${limit} → ${mem(entry.recommended!)}` : entry.verdict === 'ok' ? `${limit}, fits` : limit}
      </div>
      <div className="text-xs text-kumo-subtle">{entry.peak != null ? `peak ${mem(entry.peak)}` : entry.verdict === 'insufficient' ? 'too little data' : ''}</div>
      {forecast && <div className="text-xs text-kumo-warning">full {days(forecast.daysToFull ?? 0)}</div>}
    </td>
  )
}

export function RightSizing({ memory, onSettings }: { memory: MemoryView; onSettings: () => void }) {
  const measured = memory.instances.filter((inst) => inst.measured)
  const unmeasured = memory.instances.filter((inst) => !inst.measured)
  const rows = [...measured].sort((a, b) => b.needs - a.needs || b.savings - a.savings || a.name.localeCompare(b.name))
  const savings = measured.reduce((sum, inst) => sum + inst.savings, 0)
  const needs = measured.reduce((sum, inst) => sum + inst.needs, 0)
  const settings = (
    <Button size="sm" icon={<GearIcon />} onClick={onSettings}>
      Alerts and history
    </Button>
  )
  return (
    <Panel title="Right-sizing" description={`From up to ${memory.settings.lookbackDays} days of daily peaks, readings during maintenance left out. Advice only: change limits under an instance’s Settings tab.`} actions={settings}>
      {rows.length === 0 ? (
        <Text variant="secondary" size="sm">
          No instance has memory readings yet. They are taken every {Math.round(memory.intervalSeconds / 60)} minutes from Docker on the panel’s own server.
        </Text>
      ) : (
        <>
          <div className="text-sm">
            {savings > 0 ? (
              <span>
                Following every recommendation frees <span className="font-semibold tabular-nums">{mem(savings)}</span> of memory limits
              </span>
            ) : (
              <span>No limit is clearly too high</span>
            )}
            {needs > 0 && <span> and gives {mem(needs)} to instances near their limits</span>}.
          </div>
          <div className="-mx-1 overflow-x-auto">
            <table className="w-full min-w-[36rem] text-left text-sm">
              <thead className="text-xs text-kumo-subtle">
                <tr>
                  <th className="px-3 py-2 font-medium">Instance</th>
                  <th className="px-3 py-2 font-medium">Backend</th>
                  <th className="px-3 py-2 font-medium">Postgres</th>
                  <th className="px-3 py-2 text-right font-medium">Frees</th>
                  <th className="px-3 py-2 text-right font-medium">Data</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-kumo-line">
                {rows.map((inst) => (
                  <InstanceRow key={inst.uuid} inst={inst} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {unmeasured.length > 0 && (
        <Text variant="secondary" size="sm">
          Not measured, on another server: {unmeasured.map((inst) => `${inst.name}${inst.serverName ? ` (${inst.serverName})` : ''}`).join(', ')}. Memory is read through Docker on the panel’s own server only.
        </Text>
      )}
    </Panel>
  )
}

function InstanceRow({ inst }: { inst: InstanceMemoryView }) {
  const [backend, postgres] = inst.rightSize
  return (
    <tr>
      <td className="px-3 py-2 align-top">
        <a href={`#/i/${inst.uuid}`} className="font-medium hover:underline">
          {inst.name}
        </a>
        <div className="text-xs text-kumo-subtle">{[inst.serverName, inst.stopped ? 'stopped' : null].filter(Boolean).join(' · ')}</div>
      </td>
      <PartCell entry={backend} forecast={inst.forecast.backend} />
      <PartCell entry={postgres} forecast={inst.forecast.postgres} />
      <td className="px-3 py-2 text-right align-top tabular-nums">{inst.savings > 0 ? mem(inst.savings) : inst.needs > 0 ? <span className="text-kumo-warning">needs {mem(inst.needs)}</span> : '-'}</td>
      <td className="px-3 py-2 text-right align-top text-kumo-subtle tabular-nums" title={inst.coverage.maintenance ? `${inst.coverage.maintenance} readings during maintenance left out` : undefined}>
        {inst.coverage.complete} d
      </td>
    </tr>
  )
}

type Profile = 'dev' | 'prod'
const PROFILE_LABEL: Record<Profile, string> = { dev: 'Development', prod: 'Production' }

export function CapacityCalculator({ memory }: { memory: MemoryView | null }) {
  const [profiles, setProfiles] = useState<Record<Profile, Limits>>({ dev: { ...DEFAULT_PROFILES.dev }, prod: { ...DEFAULT_PROFILES.prod } })
  const [counts, setCounts] = useState({ devCount: '2', prodCount: '1' })
  const [rightSized, setRightSized] = useState(false)
  const [result, setResult] = useState<CapacityResult | null>(null)
  const [pending, setPending] = useState(false)
  const run = useCallback(async () => {
    setPending(true)
    await call<CapacityResult>('POST', '/memory/capacity', { ...profiles, ...counts, rightSized }).then(setResult, fail)
    setPending(false)
  }, [profiles, counts, rightSized])
  useEffect(() => {
    run()
    // Recalculated when the switch flips; edits to the fields wait for Calculate.
  }, [rightSized])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    run()
  }
  const field = (profile: Profile, key: keyof Limits) => ({
    value: profiles[profile][key],
    onChange: (event: { target: { value: string } }) => setProfiles((current) => ({ ...current, [profile]: { ...current[profile], [key]: event.target.value } })),
  })
  const savings = memory?.servers.reduce((sum, server) => sum + server.savings, 0) ?? 0
  return (
    <Panel title="Capacity calculator" description="How many more instances fit, by the same rules new instances are placed with.">
      <form onSubmit={submit} className="grid gap-4">
        {(['prod', 'dev'] as Profile[]).map((profile) => (
          <fieldset key={profile} className="grid grid-cols-2 gap-3 sm:grid-cols-5 [&>*]:min-w-0">
            <legend className="mb-2 text-sm font-medium">{PROFILE_LABEL[profile]}</legend>
            <Input className="w-full" label="Add" inputMode="numeric" value={profile === 'dev' ? counts.devCount : counts.prodCount} onChange={(event) => setCounts((current) => ({ ...current, [profile === 'dev' ? 'devCount' : 'prodCount']: event.target.value }))} />
            <Input className="w-full" label="Backend RAM" {...field(profile, 'backendMemory')} />
            <Input className="w-full" label="Postgres RAM" {...field(profile, 'postgresMemory')} />
            <Input className="w-full" label="Backend CPU" {...field(profile, 'backendCpus')} />
            <Input className="w-full" label="Postgres CPU" {...field(profile, 'postgresCpus')} />
          </fieldset>
        ))}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Switch label={savings > 0 ? `Assume right-sizing is applied (frees ${mem(savings)})` : 'Assume right-sizing is applied'} checked={rightSized} onCheckedChange={setRightSized} />
          <Button type="submit" variant="primary" icon={<CalculatorIcon />} loading={pending}>
            Calculate
          </Button>
        </div>
      </form>
      <Hold id="capacity" ready={Boolean(result)} min={[308, 232]}>{result && <CapacityResultView result={result} />}</Hold>
    </Panel>
  )
}

function CapacityResultView({ result }: { result: CapacityResult }) {
  const asked = { dev: result.placed.dev + result.unplaced.dev, prod: result.placed.prod + result.unplaced.prod }
  const allPlaced = !result.unplaced.dev && !result.unplaced.prod
  return (
    <div className="grid gap-3">
      <div className="grid gap-1 text-sm">
        <div>
          Room for <span className="font-semibold tabular-nums">{result.totals.prod}</span> more production <span className="text-kumo-subtle">or</span> <span className="font-semibold tabular-nums">{result.totals.dev}</span> more development instances, each counted alone.
        </div>
        {(asked.dev > 0 || asked.prod > 0) && (
          <div className={cn('flex gap-1.5', !allPlaced && 'font-medium')}>
            {!allPlaced && <WarningIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />}
            <span>
              {allPlaced ? 'All fit together: ' : 'Not all fit together: '}
              {result.placed.prod} of {asked.prod} production and {result.placed.dev} of {asked.dev} development placed.
              {result.unplaced.why && <span className="font-normal text-kumo-subtle"> {result.unplaced.why}</span>}
            </span>
          </div>
        )}
      </div>
      <div className="-mx-1 overflow-x-auto">
        <table className="w-full min-w-[34rem] text-left text-sm">
          <thead className="text-xs text-kumo-subtle">
            <tr>
              <th className="px-3 py-2 font-medium">Server</th>
              <th className="px-3 py-2 text-right font-medium">Limits free</th>
              <th className="px-3 py-2 text-right font-medium">Prod alone</th>
              <th className="px-3 py-2 text-right font-medium">Dev alone</th>
              <th className="px-3 py-2 text-right font-medium">Placed</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-kumo-line">
            {result.servers.map((server) => (
              <tr key={server.uuid}>
                <td className="px-3 py-2 align-top">
                  <div className="font-medium">{server.name}</div>
                  {[...server.reasons, ...server.warnings].map((line) => (
                    <div key={line} className="max-w-md text-xs text-kumo-subtle">
                      {line}
                    </div>
                  ))}
                </td>
                <td className="px-3 py-2 text-right align-top tabular-nums">{server.available == null ? '?' : mem(Math.max(0, server.available - server.committed))}</td>
                <td className="px-3 py-2 text-right align-top tabular-nums">{server.fitsProd}</td>
                <td className="px-3 py-2 text-right align-top tabular-nums">{server.fitsDev}</td>
                <td className="px-3 py-2 text-right align-top tabular-nums text-kumo-subtle">{server.placedProd || server.placedDev ? `${server.placedProd} prod, ${server.placedDev} dev` : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {result.notes.map((note) => (
        <Text key={note} variant="secondary" size="sm">
          {note}
        </Text>
      ))}
    </div>
  )
}

export function MemorySettingsDialog({ settings, onClose, onSaved }: { settings: MemorySettings; onClose: () => void; onSaved: (view: MemoryView) => void }) {
  const [form, setForm] = useState({ sustainMinutes: String(settings.sustainMinutes), hysteresis: String(settings.hysteresis), lookbackDays: String(settings.lookbackDays) })
  const [alerts, setAlerts] = useState(settings.alerts)
  const [notify, setNotify] = useState(settings.notify)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const field = (key: keyof typeof form) => ({ value: form[key], inputMode: 'numeric' as const, onChange: (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value })) })
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setPending(true)
    setError('')
    await call<MemoryView>('POST', '/memory/settings', { ...form, alerts, notify }).then(onSaved, (problem: Error) => setError(problem.message))
    setPending(false)
  }
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog size="lg" className="p-6">
        <div className="mb-4 flex items-start justify-between gap-4">
          <Dialog.Title className="text-xl font-semibold">Memory alerts and history</Dialog.Title>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" icon={<XIcon />} aria-label="Close" />} />
        </div>
        <form onSubmit={submit} className="grid gap-4">
          <Switch label="Alert at 80, 90 and 95% of a limit or a server" checked={alerts} onCheckedChange={setAlerts} />
          <Switch label="Send alerts and recoveries to the Monitoring channels" checked={notify} disabled={!alerts} onCheckedChange={setNotify} />
          <div className="grid gap-4 sm:grid-cols-3 [&>*]:min-w-0">
            <Input className="w-full" label="Sustained for (minutes)" {...field('sustainMinutes')} />
            <Input className="w-full" label="Recovery margin (points)" {...field('hysteresis')} />
            <Input className="w-full" label="Look back (days)" {...field('lookbackDays')} />
          </div>
          <Text variant="secondary" size="sm">
            An alert opens when every reading for that long is above a level and recovers when every reading is that many points under it. Missing readings and maintenance windows hold an alert where it is.
          </Text>
          {error && <Banner size="sm" variant="error" icon={<WarningIcon weight="fill" />} title={error} />}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={pending}>
              Save
            </Button>
          </div>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
