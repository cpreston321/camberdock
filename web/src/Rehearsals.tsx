import { Banner, Button, cn } from '@cloudflare/kumo'
import { CaretRightIcon, CheckCircleIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { Rehearsal, RehearsalKind } from '../../shared/rehearsal'
import { ago, call, type Instance, type Job, recall } from './api'
import { Panel, Reveal, Rows, toasts } from './components'

type View = { available: boolean; rehearsals: Rehearsal[] }
const KIND: Record<RehearsalKind, string> = { restore: 'Restore', deploy: 'Deploy', upgrade: 'Upgrade' }

export function Rehearsals({ instance, jobs, latest }: { instance: Instance; jobs: Job[]; latest: string | null }) {
  const path = `/instances/${instance.uuid}/rehearsals`
  const [view, setView] = useState<View | null>(() => recall<View>(path))
  const [error, setError] = useState('')
  const [starting, setStarting] = useState<RehearsalKind | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const mine = jobs.filter((job) => job.kind.startsWith('Rehearse'))
  const running = mine.some((job) => job.status === 'running')
  const key = mine.map((job) => `${job.id}:${job.status}`).join()
  useEffect(() => {
    call<View>('GET', path).then((next) => (setView(next), setError('')), (problem: Error) => setError(problem.message))
  }, [path, key])
  const start = async (kind: RehearsalKind) => {
    setStarting(kind)
    try {
      await call('POST', path, { kind })
      toasts.add({ title: `Rehearsing the ${kind}`, description: `${instance.name} keeps running and is not changed.` })
    } catch (problem) {
      toasts.add({ title: 'The rehearsal did not start', description: (problem as Error).message, variant: 'error' })
    }
    setStarting(null)
  }
  const button = (kind: RehearsalKind, label: string, why?: string) => (
    <Button size="sm" variant="secondary" loading={starting === kind} disabled={Boolean(why) || running || instance.stopped} title={why ?? (running ? 'A rehearsal is running' : instance.stopped ? 'Start the instance first' : undefined)} onClick={() => start(kind)}>
      {label}
    </Button>
  )
  return (
    <Panel title="Rehearsals" description="Tries it first on a throwaway copy of the newest backup, in a container without a network. Nothing here is changed, and the copy is deleted afterwards.">
      {error && <Banner size="sm" variant="error" title={error} />}
      {!view && !error && <Rows />}
      {view && !view.available && <p className="text-sm text-kumo-subtle">This panel has no sandbox container. See docs/rehearsals.md.</p>}
      {view?.available && (
        <div className="flex flex-wrap gap-2">
          {button('deploy', 'Rehearse a deploy', instance.code ? undefined : 'Link a repository first')}
          {button('upgrade', 'Rehearse the upgrade', instance.updateAvailable && latest ? undefined : 'There is no newer Convex to try')}
          {button('restore', 'Test a restore')}
        </div>
      )}
      {view && view.rehearsals.length > 0 && (
        <ul className="divide-y divide-kumo-hairline overflow-hidden rounded-lg border border-kumo-hairline text-sm">
          {view.rehearsals.slice(0, 8).map((entry) => (
            <Row key={entry.id} entry={entry} open={open === entry.id} onToggle={() => setOpen(open === entry.id ? null : entry.id)} />
          ))}
        </ul>
      )}
    </Panel>
  )
}

const LEVEL = {
  blocker: <WarningCircleIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />,
  warn: <WarningIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />,
  info: <CheckCircleIcon size={16} className="mt-0.5 shrink-0 text-kumo-subtle" />,
}
const Marked = ({ text }: { text: string }) => <>{text.split('`').map((part, index) => (index % 2 ? <code key={index} className="font-mono text-[0.92em] [overflow-wrap:anywhere]">{part}</code> : part))}</>

function Row({ entry, open, onToggle }: { entry: Rehearsal; open: boolean; onToggle: () => void }) {
  const warnings = entry.findings.filter((finding) => finding.level === 'warn').length
  const failed = entry.steps.find((step) => !step.ok)
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={onToggle} className="flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none transition-colors hover:bg-kumo-tint/60 focus-visible:bg-kumo-tint">
        {!entry.ok ? LEVEL.blocker : warnings ? LEVEL.warn : <CheckCircleIcon size={16} weight="fill" className="shrink-0 text-kumo-success" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">
            {KIND[entry.kind]} {!entry.ok ? 'would fail' : warnings ? `works, ${warnings} to look at first` : 'works'}
          </span>
          <span className="block truncate text-xs text-kumo-subtle">
            {ago(entry.at)} · {Math.max(1, Math.round(entry.ms / 1000))} s{entry.what ? ` · ${entry.kind === 'upgrade' ? `Convex ${entry.what.slice(0, 10)}` : entry.what}` : ''}
          </span>
        </span>
        <CaretRightIcon size={14} className={cn('shrink-0 text-kumo-subtle transition-transform', open && 'rotate-90')} />
      </button>
      {open && (
        <Reveal>
          <div className="grid gap-3 border-t border-kumo-hairline bg-kumo-recessed/40 p-3">
            {entry.findings.map((finding, index) => (
              <p key={index} className="flex gap-2">
                {LEVEL[finding.level]}
                <span className="min-w-0"><Marked text={finding.text} /></span>
              </p>
            ))}
            {entry.checks.map((check, index) => (
              <p key={`check-${index}`} className="flex gap-2">
                {check.ok ? LEVEL.info : LEVEL.blocker}
                <span className="min-w-0"><code className="font-mono text-[0.92em]">{check.name}</code>: {check.ok ? `${check.docs === null ? '' : `${check.docs.toLocaleString()} documents, `}${check.ms} ms` : check.text}</span>
              </p>
            ))}
            {failed && !entry.findings.some((finding) => finding.level === 'blocker') && <p className="text-kumo-danger">{failed.detail}</p>}
            <ol className="grid gap-1 text-xs text-kumo-subtle">
              {entry.steps.map((step, index) => (
                <li key={index} className="flex justify-between gap-3">
                  <span className={cn('min-w-0', !step.ok && 'text-kumo-danger')}>{step.label}</span>
                  <span className="shrink-0 tabular-nums">{step.ok ? `${(step.ms / 1000).toFixed(1)} s` : 'Failed'}</span>
                </li>
              ))}
            </ol>
          </div>
        </Reveal>
      )}
    </li>
  )
}
