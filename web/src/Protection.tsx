import { Badge, Banner, Button, Checkbox, Input, LayerCard, Select, Text, cn } from '@cloudflare/kumo'
import { ArchiveIcon, ArrowCounterClockwiseIcon, CaretRightIcon, CheckCircleIcon, CheckIcon, CloudArrowDownIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { type CSSProperties, type FormEvent, type ReactNode, useCallback, useEffect, useState } from 'react'
import type { OffsiteFolder, ProtectionInstance, ProtectionView, RecoveryPlan } from '../../shared/contracts'
import { ago, cadence, call, recall, clock, size } from './api'
import { Facts, Page, Panel, Reveal, Rows, toasts } from './components'

const when = (time: number) => new Date(time).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
const utc = (time: number) => `${new Date(time).toISOString().slice(11, 16)} UTC`
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
const minutesText = (minutes: number) => (minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60}h` : `${+minutes.toFixed(2)}m`)
const totals = (tables: Record<string, number>) => {
  const user = Object.entries(tables).filter(([name]) => !name.split('/').pop()!.startsWith('_'))
  return { tables: user.length, documents: user.reduce((sum, [, count]) => sum + count, 0) }
}

export default function Protection({ loading }: { loading: ReactNode }) {
  const [view, setView] = useState<ProtectionView | null>(() => recall<ProtectionView>('/protection'))
  const [plans, setPlans] = useState<RecoveryPlan[]>([])
  const [error, setError] = useState('')
  const load = useCallback(async () => {
    try {
      const next = await call<ProtectionView>('GET', '/protection')
      setView(next)
      setPlans(next.settings.offsite ? await call<RecoveryPlan[]>('GET', '/protection/recovery') : [])
      setError('')
    } catch (problem) {
      setError((problem as Error).message)
    }
  }, [])
  const active = Boolean(view?.busy) || plans.some((plan) => plan.status === 'preparing' || plan.status === 'running')
  useEffect(() => {
    void load()
    const timer = setInterval(load, active ? 3000 : 15000)
    return () => clearInterval(timer)
  }, [load, active])

  if (error && !view) return <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
  if (!view) return loading
  const { settings } = view
  return (
    <Page title="Protection" description={<Status view={view} />}>
      {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      {!settings.offsite && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title="Backups stay on this server only" description="Set BACKUP_S3_BUCKET and BACKUP_S3_* to copy them off-site." />}
      <InstancesPanel view={view} onChanged={load} />
      <Rules view={view} />
      <RecoveryWizard view={view} plans={plans} onChanged={load} />
    </Page>
  )
}

const needsAttention = (instance: ProtectionInstance) => instance.age.level !== 'ok' || Boolean(instance.retry) || Boolean(instance.upload) || instance.lastRestoreTest?.ok === false
const rank = (instance: ProtectionInstance) => (needsAttention(instance) ? 0 : instance.lastGood ? 2 : 1)

function Status({ view }: { view: ProtectionView }) {
  const running = view.instances.filter((instance) => !instance.stopped)
  const attention = view.instances.filter(needsAttention).length
  const unprotected = running.filter((instance) => !instance.lastGood && !needsAttention(instance)).length
  const status =
    attention > 0
      ? { tone: 'text-kumo-danger', icon: <WarningCircleIcon weight="fill" />, text: `${plural(attention, 'instance')} need${attention === 1 ? 's' : ''} attention` }
      : unprotected > 0
        ? { tone: 'text-kumo-warning', icon: <WarningIcon weight="fill" />, text: unprotected === running.length ? 'No backups yet' : `${unprotected} of ${running.length} not backed up yet` }
        : { tone: 'text-kumo-success', icon: <CheckCircleIcon weight="fill" />, text: running.length ? 'All protected' : 'Nothing to back up' }
  return (
    <span className={cn('flex items-center gap-1.5 font-medium', status.tone)}>
      {status.icon}
      {status.text}
    </span>
  )
}

function Rules({ view: { settings, instances } }: { view: ProtectionView }) {
  const frequent = instances.filter((instance) => !instance.stopped && instance.schedule.every).length
  return (
    <Panel title="How backups run" description={`Each backup is read back in full before it counts.${settings.verifyTarget ? '' : ' Set BACKUP_VERIFY_URL for full restore tests.'}`}>
      <Facts
        items={[
          { label: 'Nightly', value: settings.nightlyHour < 0 ? 'Off' : `${String(settings.nightlyHour).padStart(2, '0')}:00 UTC` },
          { label: 'More often', value: frequent ? plural(frequent, 'instance') : 'None' },
          { label: 'Retries', value: settings.retryMinutes.length ? settings.retryMinutes.map(minutesText).join(', ') : 'None' },
          { label: 'Alert after', value: `${settings.maxAgeHours}h` },
          { label: 'Kept here', value: `${settings.keep} newest` },
          { label: 'Off-site', value: settings.offsite ? `${settings.retentionDays} days` : 'Off' },
          { label: 'Restore tests', value: settings.verifyTarget ? (settings.verifyEveryDays ? `Every ${plural(settings.verifyEveryDays, 'day')}` : 'On request') : 'Archive check only' },
        ]}
      />
    </Panel>
  )
}

function InstancesPanel({ view, onChanged }: { view: ProtectionView; onChanged: () => void }) {
  const [error, setError] = useState('')
  const start = async (path: string, what: string) => {
    setError('')
    try {
      await call('POST', path)
      toasts.add({ title: what, variant: 'success' })
      onChanged()
    } catch (problem) {
      setError((problem as Error).message)
    }
  }
  // A column that would read the same on every row is left out; the rules below say it once.
  const columns = ['Local', ...(view.settings.offsite ? ['Off-site'] : []), ...(view.settings.verifyTarget || view.instances.some((instance) => instance.lastRestoreTest) ? ['Restore test'] : [])]
  const row = (instance: ProtectionInstance) => (
    <InstanceRow
      key={instance.uuid}
      instance={instance}
      settings={view.settings}
      columns={columns}
      busy={instance.busy}
      onBackup={() => start(`/instances/${instance.uuid}/backups`, `Backing up ${instance.name}`)}
      onCheck={instance.lastGood ? () => start(`/instances/${instance.uuid}/backups/${instance.lastGood!.name}/verify`, `Checking ${instance.name}`) : undefined}
    />
  )
  const running = view.instances.filter((instance) => !instance.stopped).sort((a, b) => rank(a) - rank(b))
  const stopped = view.instances.filter((instance) => instance.stopped)
  return (
    <LayerCard className="overflow-hidden p-0 text-sm">
      {!view.instances.length && <p className="p-10 text-center text-kumo-subtle">No instances yet.</p>}
      {running.length > 0 && (
        <>
          <div className={cn(GRID, 'hidden border-b border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle')} style={gridColumns(columns.length)} aria-hidden>
            <span className="pl-5">Instance</span>
            {columns.map((column) => (
              <span key={column}>{column}</span>
            ))}
            <span>Next backup</span>
            <span />
          </div>
          <ul className="divide-y divide-kumo-hairline">{running.map(row)}</ul>
        </>
      )}
      {stopped.length > 0 && (
        <details className="group border-t border-kumo-hairline" open={stopped.some(needsAttention)}>
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 text-kumo-subtle hover:bg-kumo-tint/60 [&::-webkit-details-marker]:hidden">
            <CaretRightIcon className="transition-transform group-open:rotate-90" aria-hidden />
            {stopped.length} stopped
            <span className="text-xs">· not backed up</span>
          </summary>
          <ul className="divide-y divide-kumo-hairline border-t border-kumo-hairline">{stopped.map(row)}</ul>
        </details>
      )}
      {error && <Banner className="m-3" size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
    </LayerCard>
  )
}

function statusLine(instance: ProtectionInstance): { text: string; tone: Tone } | null {
  const { retry, age } = instance
  if (retry) return { text: retry.gaveUp ? `Gave up after ${retry.attempts} ${retry.attempts === 1 ? 'retry' : 'retries'}` : `Failed, retry ${retry.attempts + 1} at ${utc(retry.nextAt!)}`, tone: retry.gaveUp ? 'danger' : 'warning' }
  if (instance.stopped || age.level === 'ok') return null
  return { text: age.text, tone: age.level === 'error' ? 'danger' : 'warning' }
}

type Tone = 'danger' | 'warning' | 'success' | 'subtle'
type Indicator = { label: string; value: string; tone: Tone; title?: string }
const TONE_TEXT: Record<Tone, string> = { danger: 'text-kumo-danger', warning: 'text-kumo-warning', success: 'text-kumo-default', subtle: 'text-kumo-subtle' }
const TONE_DOT: Record<Tone, string> = { danger: 'bg-kumo-danger', warning: 'bg-kumo-warning', success: 'bg-kumo-success', subtle: 'bg-kumo-inactive' }

// Three facts kept apart, because each fails on its own: the copy here, the checked copy in the bucket, and a real restore.
function indicators(instance: ProtectionInstance, settings: ProtectionView['settings'], now = Date.now()): Indicator[] {
  const { lastGood, lastOffsite, upload, lastRestoreTest, age } = instance
  const stale = (time: number) => now - time > age.limitHours * 3_600_000
  const local: Indicator = !lastGood
    ? { label: 'Local', value: 'None', tone: age.level === 'error' ? 'danger' : 'warning' }
    : { label: 'Local', value: `${ago(lastGood.time)}${lastGood.verified ? '' : ', not checked'}`, tone: stale(lastGood.time) ? 'danger' : lastGood.verified ? 'success' : 'warning', title: when(lastGood.time) }
  const remote: Indicator = !settings.offsite
    ? { label: 'Off-site', value: 'Off', tone: 'subtle' }
    : upload
      ? { label: 'Off-site', value: `Upload failed, retry ${utc(upload.nextAt)}`, tone: 'warning', title: `${upload.name}: ${upload.lastError}. ${plural(upload.attempts, 'attempt')} since ${when(upload.since)}.` }
      : lastOffsite
        ? { label: 'Off-site', value: `Verified ${ago(lastOffsite)}`, tone: stale(lastOffsite) ? 'warning' : 'success', title: `Downloaded again and matched its checksum. ${when(lastOffsite)}` }
        : { label: 'Off-site', value: lastGood ? 'Not verified' : 'None', tone: lastGood ? 'warning' : 'subtle' }
  const restore: Indicator = lastRestoreTest
    ? { label: 'Restore test', value: `${lastRestoreTest.ok ? 'Passed' : 'Failed'} ${ago(lastRestoreTest.at)}`, tone: lastRestoreTest.ok ? 'success' : 'danger', title: lastRestoreTest.detail }
    : { label: 'Restore test', value: settings.verifyTarget ? 'Never' : 'No test backend', tone: 'subtle' }
  return [local, remote, restore]
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1)
const next = ({ every, nightlyHour, nextAt }: ProtectionInstance['schedule']) => (!nextAt ? cadence(every, nightlyHour) : every ? `${cadence(every, nightlyHour)}, ${clock(nextAt)}` : capital(clock(nextAt)))

const GRID = '[--acts:5.25rem] xl:[--acts:14.5rem] lg:grid lg:grid-cols-(--row) lg:items-center lg:gap-x-4'
const gridColumns = (count: number) => ({ '--row': `minmax(0, 1.2fr) repeat(${count}, minmax(0, 1fr)) minmax(8.25rem, 1fr) var(--acts)` }) as CSSProperties

function InstanceRow({ instance, settings, columns, busy, onBackup, onCheck }: { instance: ProtectionInstance; settings: ProtectionView['settings']; columns: string[]; busy: string | null; onBackup: () => void; onCheck?: () => void }) {
  const { retry, lastRestoreTest } = instance
  const status = statusLine(instance)
  const facts = indicators(instance, settings)
  const why = busy ? `Wait for the running ${busy.toLowerCase()} to finish` : undefined
  const checkTitle = why ?? 'Read the newest backup back in full, and restore-test it if a test backend is set up'
  const worst = status?.tone ?? (facts.some((fact) => fact.tone === 'danger') ? 'danger' : facts.some((fact) => fact.tone === 'warning') ? 'warning' : 'success')
  const problem = status || retry || (lastRestoreTest && !lastRestoreTest.ok)
  if (instance.stopped && !needsAttention(instance)) return <li className="flex min-h-11 items-center px-4 pl-9 text-kumo-subtle">{instance.name}</li>
  if (instance.stopped)
    return (
      <li className="grid gap-0.5 px-4 py-2.5 pl-9 text-xs">
        <a href={`#/i/${instance.uuid}/backups`} className="truncate text-sm font-medium hover:underline">{instance.name}</a>
        {status && <span className={TONE_TEXT[status.tone]}>{status.text}</span>}
        {retry && <span className="text-kumo-subtle">Failing since {when(retry.since)}: {retry.lastError}</span>}
        {instance.upload && <span className="text-kumo-warning">Off-site upload failed: {instance.upload.lastError}</span>}
        {lastRestoreTest && !lastRestoreTest.ok && <span className="text-kumo-danger">Restore test failed: {lastRestoreTest.detail}</span>}
      </li>
    )
  return (
    <li className="relative grid gap-1 px-4 py-2.5 pr-28 lg:pr-4">
      <div className={cn('grid gap-1', GRID)} style={gridColumns(columns.length)}>
        <span className="flex min-w-0 items-center gap-3">
          <span className={cn('size-2 shrink-0 rounded-full transition-colors', TONE_DOT[worst])} aria-hidden />
          <a href={`#/i/${instance.uuid}/backups`} className="truncate font-medium hover:underline">{instance.name}</a>
        </span>
        {facts
          .filter((fact) => columns.includes(fact.label))
          .map((fact) => (
            <span key={fact.label} className="flex min-w-0 gap-1.5 pl-5 text-xs lg:pl-0 lg:text-sm" title={fact.title}>
              <span className="text-kumo-subtle lg:sr-only">{fact.label}</span>
              <span className={cn('truncate tabular-nums', TONE_TEXT[fact.tone])}>{fact.value}</span>
            </span>
          ))}
        <span className="min-w-0 truncate pl-5 text-xs text-kumo-subtle lg:pl-0">
          <span className="lg:hidden">Next backup </span>
          {next(instance.schedule)}
        </span>
        <span className="absolute right-4 top-1/2 flex -translate-y-1/2 justify-end gap-1 lg:static lg:translate-y-0">
          {onCheck && (
            <>
              <Button className="size-10 xl:hidden" variant="ghost" shape="square" icon={<CheckCircleIcon />} aria-label={`Check ${instance.name}'s newest backup`} disabled={Boolean(busy)} title={checkTitle} onClick={onCheck} />
              <Button className="hidden xl:inline-flex" size="sm" variant="ghost" icon={<CheckCircleIcon />} disabled={Boolean(busy)} title={checkTitle} onClick={onCheck}>
                Check newest
              </Button>
            </>
          )}
          <Button className="size-10 xl:hidden" shape="square" icon={<ArchiveIcon />} aria-label={`Back up ${instance.name} now`} disabled={Boolean(busy)} title={why} onClick={onBackup} />
          <Button className="hidden xl:inline-flex" size="sm" icon={<ArchiveIcon />} disabled={Boolean(busy)} title={why} onClick={onBackup}>
            Back up now
          </Button>
        </span>
      </div>
      {problem && (
        <div className="grid gap-0.5 pl-5 text-xs">
          {status && <span className={TONE_TEXT[status.tone]}>{status.text}</span>}
          {retry && (
            <span className="text-kumo-subtle">
              Failing since {when(retry.since)}: {retry.lastError}
            </span>
          )}
          {lastRestoreTest && !lastRestoreTest.ok && <span className="text-kumo-danger">{lastRestoreTest.detail}</span>}
        </div>
      )}
    </li>
  )
}

const PLAN_BADGE: Record<RecoveryPlan['status'], ['success' | 'error' | 'warning' | 'info' | 'neutral', string]> = {
  preparing: ['info', 'Checking'],
  ready: ['warning', 'Needs approval'],
  running: ['info', 'Restoring'],
  done: ['success', 'Restored'],
  failed: ['error', 'Failed'],
  cancelled: ['neutral', 'Cancelled'],
  expired: ['neutral', 'Expired'],
}

function RecoveryWizard({ view, plans, onChanged }: { view: ProtectionView; plans: RecoveryPlan[]; onChanged: () => void }) {
  const [folders, setFolders] = useState<OffsiteFolder[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [source, setSource] = useState('')
  const [backup, setBackup] = useState('')
  const [target, setTarget] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const offsite = view.settings.offsite
  const loadFolders = useCallback(() => {
    setLoadError('')
    call<OffsiteFolder[]>('GET', '/protection/offsite').then(setFolders, (problem: Error) => setLoadError(problem.message))
  }, [])
  useEffect(() => {
    if (offsite) loadFolders()
  }, [offsite, loadFolders])

  // The banner at the top of the page already says how to turn off-site copies on.
  if (!offsite) return null

  const folder = folders?.find((entry) => entry.uuid === source) ?? null
  const chosen = folder?.backups.find((entry) => entry.name === backup) ?? null
  const targets = view.instances.filter((instance) => !instance.stopped)
  const targetName = targets.find((instance) => instance.uuid === target)?.name
  const open = plans.filter((plan) => plan.status === 'ready' || plan.status === 'preparing' || plan.status === 'running')
  const history = plans.filter((plan) => !open.includes(plan)).slice(0, 5)

  async function prepare(event: FormEvent) {
    event.preventDefault()
    setError('')
    setPending(true)
    try {
      await call('POST', '/protection/recovery', { source, name: backup, target })
      toasts.add({ title: 'Checking the backup', variant: 'success' })
      setBackup('')
      onChanged()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }

  return (
    <Panel
      title="Off-site recovery"
      description="Rebuild an instance from the bucket. Nothing changes until you approve."
      actions={
        <Button size="sm" variant="ghost" icon={<ArrowCounterClockwiseIcon />} onClick={loadFolders}>
          Refresh
        </Button>
      }
    >
      {open.map((plan) => (
        <PlanCard key={plan.id} plan={plan} busy={view.busy} onChanged={onChanged} />
      ))}
      {loadError ? (
        <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={loadError} />
      ) : !folders ? (
        <Rows />
      ) : !folders.length ? (
        <Text variant="secondary">No backups in the bucket yet.</Text>
      ) : (
        <form onSubmit={prepare} className="grid gap-5">
          <Step number={1} title="Pick a backup" done={Boolean(chosen)}>
            <Select
              className="w-full sm:w-96"
              label="Instance"
              hideLabel={false}
              placeholder="Choose an instance"
              value={source}
              onValueChange={(value) => (setSource(String(value ?? '')), setBackup(''))}
              items={Object.fromEntries(folders.map((entry) => [entry.uuid, `${entry.instance}${entry.inFleet ? '' : ' (removed)'} · ${plural(entry.backups.length, 'backup')}`]))}
            />
            {folder && (
              <div className="grid max-h-72 gap-2 overflow-y-auto" role="radiogroup" aria-label="Backup to recover">
                {folder.backups.map((entry) => (
                  <button
                    key={entry.name}
                    type="button"
                    role="radio"
                    aria-checked={entry.name === backup}
                    onClick={() => setBackup(entry.name)}
                    className={cn('flex items-center gap-3 rounded-lg border px-3 py-2 text-left text-sm transition-colors', entry.name === backup ? 'border-kumo-brand bg-kumo-tint' : 'border-kumo-hairline hover:bg-kumo-tint')}
                  >
                    <span className={cn('grid size-4 shrink-0 place-items-center rounded-full border', entry.name === backup ? 'border-kumo-brand' : 'border-kumo-line')}>{entry.name === backup && <span className="size-2 rounded-full bg-kumo-brand" />}</span>
                    <span className="min-w-0 flex-1">
                      {when(entry.time)}
                      <span className="block text-xs text-kumo-subtle">
                        {size(entry.size)}
                        {entry.documents !== null && ` · ${plural(entry.tables ?? 0, 'table')}, ${plural(entry.documents, 'document')}`}
                      </span>
                    </span>
                    {entry.checksum ? <Badge variant="success">Checksum</Badge> : <Badge variant="outline">No checksum</Badge>}
                  </button>
                ))}
              </div>
            )}
          </Step>
          <Step number={2} title="Pick where to restore" waiting={!chosen} done={Boolean(chosen && target)}>
            <Select className="w-full sm:w-96" label="Replace all data in" hideLabel={false} placeholder="Choose an instance" value={target} onValueChange={(value) => setTarget(String(value ?? ''))} items={Object.fromEntries(targets.map((instance) => [instance.uuid, instance.name]))} />
            {folder && target && target !== folder.uuid && (
              <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={`Puts ${folder.instance}'s data into ${targetName}`} description="Functions and environment variables are not copied." />
            )}
          </Step>
          <Step number={3} title="Download and check" waiting={!chosen || !target}>
            <Text variant="secondary" size="sm">
              Downloads and checks the backup. Nothing on {targetName ?? 'the instance'} changes yet.
            </Text>
            <div>
              <Button type="submit" variant="primary" icon={<CloudArrowDownIcon />} loading={pending} disabled={!chosen || !target || Boolean(view.busy)} title={view.busy ? `Wait for the running ${view.busy.toLowerCase()} to finish` : undefined}>
                Download and check
              </Button>
            </div>
          </Step>
          {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
        </form>
      )}
      {history.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium">Past plans</h3>
          <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
            {history.map((plan) => (
              <li key={plan.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
                <span className="min-w-0 flex-1">
                  {plan.sourceInstance} from {plan.name.slice(0, 10)} into {plan.targetName}
                  <span className="block text-xs text-kumo-subtle">
                    {when(plan.createdAt)}
                    {plan.approvedBy && `, approved by ${plan.approvedBy}`}
                    {plan.problem && `. ${plan.problem}`}
                  </span>
                </span>
                <Badge variant={PLAN_BADGE[plan.status][0]}>{PLAN_BADGE[plan.status][1]}</Badge>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  )
}

/** One step at a time: a step that waits for the one before it shows its title only. */
function Step({ number, title, done, waiting, children }: { number: number; title: string; done?: boolean; waiting?: boolean; children: ReactNode }) {
  return (
    <section>
      <h3 className={cn('flex items-center gap-3 text-sm font-medium', waiting && 'text-kumo-subtle')}>
        <span className={cn('grid size-6 shrink-0 place-items-center rounded-full text-xs tabular-nums transition-colors', done ? 'bg-kumo-brand text-white' : waiting ? 'border border-kumo-line' : 'border border-kumo-brand text-kumo-brand')}>{done ? <CheckIcon weight="bold" /> : number}</span>
        {title}
      </h3>
      {!waiting && <Reveal className="grid gap-3 -mr-1 pt-3 pr-1 pb-1 pl-9">{children}</Reveal>}
    </section>
  )
}

function PlanCard({ plan, busy, onChanged }: { plan: RecoveryPlan; busy: string | null; onChanged: () => void }) {
  const [understood, setUnderstood] = useState(false)
  const [acceptMissing, setAcceptMissing] = useState(false)
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const { tables, documents } = totals(plan.tables)
  const ready = plan.status === 'ready'
  const canApprove = ready && understood && confirm === plan.targetName && (plan.checksum !== 'missing' || acceptMissing) && !busy

  async function run(work: () => Promise<unknown>, done: string) {
    setError('')
    setPending(true)
    try {
      await work()
      toasts.add({ title: done, variant: 'success' })
      onChanged()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }

  return (
    <section className="grid gap-4 rounded-lg border border-kumo-brand/40 bg-kumo-tint/40 p-4" aria-label="Recovery plan">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">Step 4 · Approve restore into {plan.targetName}</h3>
          <p className="mt-1 text-sm text-kumo-subtle">
            {plan.sourceInstance}, {plan.name.slice(0, 10)}. Prepared {ago(plan.createdAt)}
            {plan.by && ` by ${plan.by}`}.{ready && ` Expires ${new Date(plan.expiresAt).toLocaleTimeString([], { timeStyle: 'short' })}.`}
          </p>
        </div>
        <Badge variant={PLAN_BADGE[plan.status][0]}>{PLAN_BADGE[plan.status][1]}</Badge>
      </div>
      {ready && (
        <>
          <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-kumo-subtle">Checksum</dt>
              <dd>{plan.checksum === 'match' ? 'Matches' : 'None recorded'}</dd>
            </div>
            <div>
              <dt className="text-xs text-kumo-subtle">Contents</dt>
              <dd>
                {plural(tables, 'table')}, {plural(documents, 'document')}, {plural(plan.storageFiles, 'file')}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-kumo-subtle">Size</dt>
              <dd>{size(plan.bytes)}</dd>
            </div>
          </dl>
          <ul className="grid list-disc gap-1 pl-5 text-sm text-kumo-subtle">
            <li>A checked safety backup of {plan.targetName} comes first. If it fails, nothing changes.</li>
            <li>Then all its data is replaced and every table compared.</li>
            <li>Functions and environment variables are not restored.</li>
          </ul>
          <div className="grid gap-3">
            {plan.checksum === 'missing' && <Checkbox label="Go on without a recorded checksum. It was still read back in full." checked={acceptMissing} onCheckedChange={setAcceptMissing} />}
            <Checkbox label={`I understand all data in ${plan.targetName} is replaced`} checked={understood} onCheckedChange={setUnderstood} />
            <Input className="w-full sm:w-96" label={`Type "${plan.targetName}" to approve`} value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="off" />
          </div>
        </>
      )}
      {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
      <div className="flex flex-wrap justify-end gap-2">
        {ready && (
          <Button variant="ghost" disabled={pending} onClick={() => run(() => call('DELETE', `/protection/recovery/${plan.id}`), 'Plan cancelled')}>
            Cancel plan
          </Button>
        )}
        {ready && (
          <Button variant="destructive" loading={pending} disabled={!canApprove} title={busy ? `Wait for the running ${busy.toLowerCase()} to finish` : undefined} onClick={() => run(() => call('POST', `/protection/recovery/${plan.id}/approve`, { approve: true, confirm, acceptMissingChecksum: acceptMissing }), 'Restore started')}>
            Approve and replace
          </Button>
        )}
      </div>
    </section>
  )
}
