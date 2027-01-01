import { Badge, Banner, Button } from '@cloudflare/kumo'
import { ArrowCounterClockwiseIcon, CheckCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { CodePreview, CodeVersion, CodeView } from '../../shared/code'
import { ago, call, clock, type Instance, type Job, recall } from './api'
import { Hold, Panel, Reveal, Rows, toasts } from './components'

const plural = (count: number, word: string) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`
const several = (names: string[], most = 6) => `${names.slice(0, most).join(', ')}${names.length > most ? ` and ${names.length - most} more` : ''}`
const ROOM: [number, number] = [260, 210]

/** Why the instance cannot take other code right now, or nothing. */
const blocked = (instance: Instance, busy: boolean) => (instance.stopped ? 'Start the instance first' : !instance.health.ok ? 'The instance is not answering' : busy ? 'Wait for the running job' : undefined)

export function CodeVersions({ instance, jobs, busy }: { instance: Instance; jobs: Job[]; busy: boolean }) {
  const path = `/instances/${instance.uuid}/code`
  const [view, setView] = useState<CodeView | null>(() => recall<CodeView>(path))
  const [error, setError] = useState('')
  const [open, setOpen] = useState<string | null>(null)
  const key = jobs.filter((job) => ['Undo deploy', 'Deploy functions', 'Deploy from CI'].includes(job.kind)).map((job) => `${job.id}:${job.status}`).join()
  useEffect(() => {
    let live = true
    const load = () => call<CodeView>('GET', path).then((next) => live && (setView(next), setError('')), (problem: Error) => live && setError(problem.message))
    load()
    const timer = setInterval(load, 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [path, key])
  const [current, ...older] = view?.versions ?? []
  const worse = view?.worse ?? []
  const why = blocked(instance, busy)
  return (
    <Panel title="Undo a deploy" description="The last versions of your functions, however they were deployed. Going back takes seconds. Your data stays as it is.">
      <Hold id="versions" ready={Boolean(view) || Boolean(error)} min={ROOM} className="grid gap-3">
        {error && <Banner size="sm" variant="error" title={error} />}
        {!view && !error && <Rows />}
        {view && !view.enabled && <p className="text-sm text-kumo-subtle">Keeping deployed code is off. Remove CODE_HISTORY=false on the panel to turn it on.</p>}
        {view?.enabled && view.problem && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title="The newest code could not be read" description={view.problem} />}
        {worse.length > 0 && older.length > 0 && <Banner size="sm" variant="alert" icon={<WarningIcon weight="fill" />} title={`${plural(worse.length, 'function')} got worse with the last deploy`} description={several(worse, 4)} />}
        {view?.enabled && !current && <p className="text-sm text-kumo-subtle">Nothing kept yet. The first version shows up here once the instance has code and answers.</p>}
        {current && (
          <ul className="divide-y divide-kumo-hairline overflow-hidden rounded-lg border border-kumo-hairline text-sm">
            <li className="flex items-center gap-3 px-3 py-2.5">
              <CheckCircleIcon size={16} weight="fill" className="shrink-0 text-kumo-success" />
              <About version={current} />
              <Badge variant="success">Running</Badge>
            </li>
            {older.map((version, index) => (
              <li key={version.id}>
                <div className="flex items-center gap-3 px-3 py-2.5">
                  <ArrowCounterClockwiseIcon size={16} className="shrink-0 text-kumo-subtle" />
                  <About version={version} />
                  {!version.problem && (
                    <Button size="sm" variant={index === 0 && worse.length ? 'primary' : 'secondary'} aria-expanded={open === version.id} disabled={Boolean(why)} title={why} onClick={() => setOpen(open === version.id ? null : version.id)}>
                      {open === version.id ? 'Close' : index === 0 && !current.from ? 'Undo last deploy' : 'Go back'}
                    </Button>
                  )}
                </div>
                {open === version.id && (
                  <Reveal>
                    <Preview path={path} version={version} current={current.id} blocked={why} onDone={() => setOpen(null)} />
                  </Reveal>
                )}
              </li>
            ))}
          </ul>
        )}
        {current && !older.length && <p className="text-xs text-kumo-subtle">This is the first version kept. After your next deploy you can come back to it here.</p>}
      </Hold>
    </Panel>
  )
}

const About = ({ version }: { version: CodeVersion }) => (
  <span className="min-w-0 flex-1">
    <span className="block font-medium">{version.from ? 'Put back' : 'Deployed'} {ago(version.pushedAt)}</span>
    <span className="block text-xs text-kumo-subtle">
      {clock(version.pushedAt)} · {plural(version.functions, 'function')}
      {version.by ? ` · ${version.message ? `${version.message}, ` : ''}by ${version.by}` : ''}
      {version.from ? ` · Code from ${clock(version.from)}` : ''}
      {version.problem ? <span className="text-kumo-warning"> · Cannot be put back. {version.problem}</span> : ''}
    </span>
  </span>
)

function factsOf(preview: CodePreview): { level: 'info' | 'warn'; text: string; names?: string[] }[] {
  const { files, shared, gone, back, components, schema, indexesAdded, indexesDeleted, settings } = preview
  return [
    ...(gone.length ? [{ level: 'warn' as const, text: `${plural(gone.length, 'public function')} would be gone, so apps that call ${gone.length === 1 ? 'it' : 'them'} would fail:`, names: gone }] : []),
    ...(settings.length ? [{ level: 'warn' as const, text: 'That code reads settings that are no longer set:', names: settings }] : []),
    ...(indexesDeleted.length ? [{ level: 'warn' as const, text: 'Indexes that version did not have would be deleted:', names: indexesDeleted }] : []),
    ...(files.length ? [{ level: 'info' as const, text: `${plural(files.length, 'file')} would change:`, names: files.map((file) => file.replace(/\.js$/, '')) }] : shared ? [{ level: 'info' as const, text: 'Only code that several files share would change.' }] : []),
    ...(back.length ? [{ level: 'info' as const, text: `${plural(back.length, 'public function')} would come back:`, names: back }] : []),
    ...(components.length ? [{ level: 'info' as const, text: 'Components go back to the version they had then:', names: components }] : []),
    ...(indexesAdded.length ? [{ level: 'info' as const, text: 'Indexes would be built again first, which can take a while on a large table:', names: indexesAdded }] : []),
    ...(schema === 'kept' ? [{ level: 'info' as const, text: 'The schema stays as it is now, because it also fits that code.' }] : []),
    ...(schema === 'restored' ? [{ level: 'info' as const, text: 'The schema of that version comes back too. Convex checks all data against it first. If anything does not fit, nothing is changed.' }] : []),
  ]
}

function Preview({ path, version, current, blocked: why, onDone }: { path: string; version: CodeVersion; current: string; blocked?: string; onDone: () => void }) {
  const [preview, setPreview] = useState<CodePreview | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  useEffect(() => {
    let live = true
    setPreview(null)
    setError('')
    call<CodePreview>('GET', `${path}/${version.id}`).then((next) => live && setPreview(next), (problem: Error) => live && setError(problem.message))
    return () => void (live = false)
  }, [path, version.id, current])
  const start = async () => {
    setPending(true)
    try {
      await call('POST', `${path}/${version.id}`, { from: preview!.from })
      toasts.add({ title: 'Putting the code back', description: 'The backend checks it first and then switches in one step.' })
      onDone()
    } catch (problem) {
      setError((problem as Error).message)
      setPending(false)
    }
  }
  return (
    <div className="grid gap-3 border-t border-kumo-hairline bg-kumo-recessed/40 p-3">
      {error && <Banner size="sm" variant="error" title={error} />}
      {!preview && !error && <Rows count={2} />}
      {preview && (
        <>
          <ul className="grid gap-2">
            {factsOf(preview).map((fact) => (
              <li key={fact.text} className="flex gap-2">
                {fact.level === 'warn' ? <WarningIcon size={16} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" /> : <CheckCircleIcon size={16} className="mt-0.5 shrink-0 text-kumo-subtle" />}
                <span className="min-w-0 [overflow-wrap:anywhere]">
                  {fact.text} {fact.names && <span className="font-mono text-[0.92em]">{several(fact.names, 8)}</span>}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-kumo-subtle">Changes the newer code made to your data are not undone. Your repository still holds the newer code, so fix it there before the next deploy.</p>
          <div className="flex justify-end">
            <Button size="sm" variant="primary" loading={pending} disabled={Boolean(why)} title={why} icon={<ArrowCounterClockwiseIcon />} onClick={start}>
              Put this code back
            </Button>
          </div>
        </>
      )}
    </div>
  )
}
