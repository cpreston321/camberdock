import { Badge, Banner, Button, DropdownMenu, InputGroup, LayerCard, LinkButton, Select, Switch, Tabs, cn } from '@cloudflare/kumo'
import { ArrowCounterClockwiseIcon, CaretRightIcon, CheckCircleIcon, ClipboardTextIcon, GitBranchIcon, MagnifyingGlassIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import { type Cause, type Finding, FUNCTION_RANGES, type FunctionRange, type FunctionView, type FunctionsView, promptOf, READ_LIMIT_DOCS } from '../../shared/functions'
import { ago, call, recall } from './api'
import { CopyButton, Page, Reveal, Rows, toasts } from './components'

type Show = 'fix' | 'better' | 'all'
type Sort = 'attention' | 'time' | 'docs' | 'runs'
const SORTS: Record<Sort, string> = { attention: 'Worth fixing first', time: 'Time spent', docs: 'Documents read', runs: 'Calls' }
const KIND: Record<FunctionView['kind'], string> = { Query: 'Query', Mutation: 'Mutation', Action: 'Action', HttpAction: 'HTTP' }
const PAGE = 20

const keyOf = (fn: FunctionView) => `${fn.uuid}|${fn.kind}|${fn.component ?? ''}|${fn.name}`
const whole = (value: number) => Math.round(value).toLocaleString()
const short = (value: number) => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 10_000 ? `${Math.round(value / 1000)}k` : whole(value))
const ms = (value: number) => (value >= 60_000 ? `${(value / 60_000).toFixed(1)} min` : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : value >= 10 ? `${Math.round(value)} ms` : `${value.toFixed(1)} ms`)
const share = (part: number, total: number) => (total ? `${((part / total) * 100).toFixed(part / total < 0.1 && part ? 1 : 0)}%` : '0%')
const plural = (count: number, word: string) => `${whole(count)} ${word}${count === 1 ? '' : 's'}`
const weight = (fn: FunctionView) => (fn.findings.some((finding) => finding.level === 'error') ? 2 : fn.findings.length ? 1 : 0)

// The server marks names as code with backticks.
const Marked = ({ text }: { text: string }) => <>{text.split('`').map((part, index) => (index % 2 ? <code key={index} className="font-mono text-[0.92em]">{part}</code> : part))}</>
const placeOf = ({ file, line }: Pick<Cause, 'file' | 'line'>) => (file ? `${file}${line ? `:${line}` : ''}` : null)

const copyPrompt = async (functions: FunctionView[], range: FunctionRange) => {
  try {
    await navigator.clipboard.writeText(promptOf(functions, range))
    toasts.add({ title: functions.length === 1 ? 'Prompt copied' : `Prompt for ${functions.length} functions copied`, description: `Paste it into Claude Code or another agent, in the local copy of ${functions[0].instance}.`, variant: 'success' })
    return true
  } catch {
    toasts.add({ title: 'The browser did not allow copying', description: 'Open the function and select the prompt there.', variant: 'error' })
    return false
  }
}

/** One prompt per instance, because an agent works in the repository of one app. */
function CopyAll({ functions, range, loading }: { functions: FunctionView[]; range: FunctionRange; loading: boolean }) {
  const sorted = [...functions].sort((a, b) => weight(b) - weight(a) || b.totalMs - a.totalMs)
  const apps = [...new Set(sorted.map((fn) => fn.uuid))].map((uuid) => sorted.filter((fn) => fn.uuid === uuid))
  if (!loading && !apps.length) return null
  const face = { icon: <ClipboardTextIcon />, disabled: loading, 'aria-label': 'Copy a prompt that fixes them', title: 'A prompt for your coding agent, with everything worth fixing' }
  const label = <span className="hidden sm:inline">Copy prompt</span>
  if (apps.length < 2) return <CopyButton {...face} copy={() => copyPrompt(apps[0], range)}>{label}</CopyButton>
  return (
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button {...face}>{label}</Button>} />
      <DropdownMenu.Content align="end">
        {apps.map((own) => (
          <DropdownMenu.Item key={own[0].uuid} onClick={() => copyPrompt(own, range)}>
            {own[0].instance}
            <span className="ml-auto pl-6 text-kumo-subtle">{plural(own.length, 'function')}</span>
          </DropdownMenu.Item>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}

function useFunctions(uuid: string | undefined, range: FunctionRange) {
  const path = `${uuid ? `/instances/${uuid}` : ''}/functions?range=${range}`
  const [loaded, setLoaded] = useState(() => ({ path, view: recall<FunctionsView>(path) }))
  const view = loaded.path === path ? loaded.view : recall<FunctionsView>(path)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    setError('')
    const load = () =>
      call<FunctionsView>('GET', path).then(
        (next) => live && (setLoaded({ path, view: next }), setError('')),
        (problem: Error) => live && setError(problem.message),
      )
    load()
    const timer = setInterval(load, 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [path])
  return { view, error }
}

export default function Functions({ uuid }: { uuid?: string }) {
  const [range, setRange] = useState<FunctionRange>('24h')
  const { view, error } = useFunctions(uuid, range)
  const flagged = view?.functions.filter((fn) => fn.findings.length).length ?? 0
  const body = (
    <>
      {error && view && <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title="Function insights could not load" description={error} />}
      {view && !view.enabled ? (
        <LayerCard className="p-10 text-center text-sm text-kumo-subtle">Function insights are off. Remove FUNCTION_INSIGHTS=false on the panel to turn them on.</LayerCard>
      ) : (
        <Report view={view} error={error} single={Boolean(uuid)} range={range} onRange={setRange} />
      )}
    </>
  )
  if (uuid) return <div className="grid min-w-0 gap-6 [&>*]:min-w-0">{body}</div>
  return (
    <Page title="Functions" description={!view ? (error ? 'What each function costs.' : 'Reading what each function costs.') : flagged ? `${plural(flagged, 'function')} of ${whole(view.functions.length)} worth a look.` : `${plural(view.functions.length, 'function')}, none worth a look.`}>
      {body}
    </Page>
  )
}

const nothing: FunctionsView = { enabled: true, range: '24h', generatedAt: 0, sources: [], functions: [] }

// The controls and the table's head are drawn at once and stay put; only the rows wait for the data.
function Report({ view: loaded, error, single, range, onRange }: { view: FunctionsView | null; error: string; single: boolean; range: FunctionRange; onRange: (range: FunctionRange) => void }) {
  const view = loaded ?? nothing
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<Sort>('attention')
  const [picked, setPicked] = useState<Show | null>(null)
  const [components, setComponents] = useState(false)
  const [limit, setLimit] = useState(PAGE)
  const [open, setOpen] = useState<string | null>(null)

  const groups: Record<Show, FunctionView[]> = { fix: view.functions.filter((fn) => fn.findings.length), better: view.functions.filter((fn) => fn.change?.level === 'better'), all: view.functions }
  // Until someone picks, show what needs work, or everything when nothing does.
  const show: Show = picked && (picked === 'fix' || groups[picked].length) ? picked : !loaded || groups.fix.length ? 'fix' : 'all'
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const hidden = groups.all.some((fn) => fn.component && !fn.findings.length)
  // A search looks through everything: a function that is fine is still worth finding.
  const shown = (words.length ? groups.all : groups[show])
    .filter((fn) => (words.length || components || !fn.component || fn.findings.length > 0) && words.every((word) => `${fn.component ?? ''} ${fn.name} ${fn.instance} ${KIND[fn.kind]}`.toLowerCase().includes(word)))
    .sort((a, b) => (sort === 'attention' ? weight(b) - weight(a) : sort === 'docs' ? b.totalDocs - a.totalDocs : sort === 'runs' ? b.runs - a.runs : 0) || b.totalMs - a.totalMs)
  const busiest = Math.max(1, ...groups.all.map((fn) => fn.totalMs))
  const broken = view.sources.filter((source) => source.state === 'error')
  const partial = view.sources.filter((source) => source.partial)
  const count = (value: Show) => (loaded ? ` ${whole(groups[value].length)}` : '')

  return (
    <section className="grid min-w-0 gap-3" aria-label="Functions" aria-busy={!loaded && !error}>
      <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
        <Tabs
          className="justify-self-start"
          size="sm"
          variant="segmented"
          aria-label="Which functions"
          value={show}
          onValueChange={(value) => (setPicked(value as Show), setLimit(PAGE))}
          tabs={[{ value: 'fix', label: `Worth fixing${count('fix')}` }, ...(groups.better.length ? [{ value: 'better', label: `Improved${count('better')}` }] : []), { value: 'all', label: `All${count('all')}` }]}
        />
        <InputGroup className="w-full sm:w-60">
          <InputGroup.Addon>
            <MagnifyingGlassIcon size={14} />
          </InputGroup.Addon>
          <InputGroup.Input type="search" aria-label="Search all functions" placeholder={single ? 'Function' : 'Function or instance'} value={query} onChange={(event) => setQuery(event.target.value)} />
        </InputGroup>
        {show === 'all' && hidden && !words.length && <Switch label="Components" checked={components} onCheckedChange={setComponents} />}
        <div className="flex items-center gap-2 sm:ml-auto">
          <Tabs size="sm" variant="segmented" aria-label="Period" value={range} onValueChange={(value) => onRange(value as FunctionRange)} tabs={FUNCTION_RANGES.map((value) => ({ value, label: value }))} />
          <Select className="min-w-0 flex-1 sm:w-44" aria-label="Sort functions" value={sort} onValueChange={(value) => setSort(String(value) as Sort)} items={SORTS} />
          <CopyAll functions={groups.fix} range={range} loading={!loaded} />
        </div>
      </div>
      <LayerCard className="overflow-hidden p-0 text-sm">
        <div className={cn(GRID, 'hidden border-b border-kumo-hairline px-4 py-2 text-xs text-kumo-subtle')} aria-hidden>
          <span>Function</span>
          <span className="text-right">Calls</span>
          <span className="text-right">Average</span>
          <span className="text-right">Slowest 5%</span>
          <span className="text-right">Docs per run</span>
          <span className="text-right">Failed</span>
          <span>Time spent</span>
          <span />
          <span />
        </div>
        {!loaded && error ? (
          // In the card, not above it, so the period tabs stay where they were.
          <p role="alert" className="p-10 text-center text-kumo-danger">Function insights could not load. {error}</p>
        ) : !loaded ? (
          <div className="p-4">
            <Rows count={8} />
          </div>
        ) : shown.length ? (
          <ul className="divide-y divide-kumo-hairline">
            {shown.slice(0, limit).map((fn) => (
              <FunctionRow key={keyOf(fn)} fn={fn} single={single} range={range} busiest={busiest} open={open === keyOf(fn)} onToggle={() => setOpen(open === keyOf(fn) ? null : keyOf(fn))} />
            ))}
          </ul>
        ) : (
          <p className="flex items-center justify-center gap-2 p-10 text-kumo-subtle">
            {!words.length && show === 'fix' && groups.all.length > 0 && <CheckCircleIcon size={18} weight="fill" className="text-kumo-success" />}
            {words.length ? 'No function matches that.' : show === 'fix' && groups.all.length ? 'Nothing is slow, failing, reading too much or running for nothing.' : view.sources.some((source) => source.state === 'waiting') ? 'Reading the first runs. This takes about a minute.' : 'No function has run in this period.'}
          </p>
        )}
        {shown.length > limit && (
          <button type="button" className="w-full border-t border-kumo-hairline px-4 py-2.5 text-left text-kumo-link outline-none hover:bg-kumo-tint/60 focus-visible:bg-kumo-tint" onClick={() => setLimit(limit + PAGE)}>
            Show {Math.min(PAGE, shown.length - limit)} more
          </button>
        )}
      </LayerCard>
      {loaded && (
        <p className="text-xs text-kumo-subtle">
          Averages leave out cached queries, which cost nothing. A function that calls others includes their time.
          {partial.length > 0 && ` ${partial.map((source) => source.name).join(', ')} ran more than the panel could read at once, so counts there are low.`}
          {broken.length > 0 && <span className="text-kumo-warning"> Not read: {broken.map((source) => `${source.name} (${source.detail})`).join(', ')}.</span>}
        </p>
      )}
    </section>
  )
}

const ICON = { error: <WarningCircleIcon size={18} weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" />, warn: <WarningIcon size={18} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" /> }

const GRID = 'lg:grid lg:grid-cols-[minmax(0,1fr)_4.5rem_5rem_5.5rem_6rem_4rem_7rem_1.5rem_1rem] lg:items-center lg:gap-x-4'
// The one line that says why it is listed: the cause when the code gave one, or else what was measured.
const summaryOf = (fn: FunctionView) => fn.findings.find((finding) => finding.kind === 'worse')?.text ?? fn.diagnosis?.causes[0]?.what ?? fn.findings[0]?.text ?? (fn.change?.level === 'better' ? `Better since the last deploy. ${fn.change.text}` : null)

const toneOf = (fn: FunctionView, ...kinds: Finding['kind'][]) => {
  const found = fn.findings.find((finding) => kinds.includes(finding.kind))
  return found ? (found.level === 'error' ? 'font-medium text-kumo-danger' : 'font-medium text-kumo-warning') : ''
}

function FunctionRow({ fn, single, range, busiest, open, onToggle }: { fn: FunctionView; single: boolean; range: FunctionRange; busiest: number; open: boolean; onToggle: () => void }) {
  const cell = 'flex gap-1 tabular-nums lg:block lg:text-right'
  const label = 'text-kumo-subtle lg:sr-only'
  const fixable = fn.findings.length > 0
  return (
    <li>
      <div className="relative">
      <button type="button" aria-expanded={open} onClick={onToggle} className={cn(GRID, 'grid w-full gap-1.5 px-4 py-2.5 pr-12 text-left outline-none transition-colors hover:bg-kumo-tint/60 focus-visible:bg-kumo-tint lg:pr-4')}>
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5">
            {fn.findings.length > 0 && (weight(fn) === 2 ? <WarningCircleIcon size={14} weight="fill" className="shrink-0 text-kumo-danger" /> : <WarningIcon size={14} weight="fill" className="shrink-0 text-kumo-warning" />)}
            <span className="truncate font-mono text-[13px] font-medium">{fn.name}</span>
            <span className="shrink-0 text-xs text-kumo-subtle">{single ? KIND[fn.kind] : fn.instance}</span>
            {fn.component && <Badge variant="outline">{fn.component}</Badge>}
          </span>
          {summaryOf(fn) && (
            <span className="mt-0.5 block truncate text-xs text-kumo-subtle" title={summaryOf(fn)!.replaceAll('`', '')}>
              <Marked text={summaryOf(fn)!} />
            </span>
          )}
        </span>
        <span className="flex flex-wrap gap-x-4 gap-y-0.5 text-xs lg:contents lg:text-sm">
          <span className={cn(cell, toneOf(fn, 'often'))}><span className={label}>Calls</span>{short(fn.runs)}</span>
          <span className={cell}><span className={label}>Average</span>{ms(fn.avgMs)}</span>
          <span className={cn(cell, toneOf(fn, 'slow'))}><span className={label}>Slowest 5%</span>{ms(fn.p95Ms)}</span>
          <span className={cn(cell, toneOf(fn, 'reads', 'limit'))}><span className={label}>Docs</span>{short(fn.docsPerRun)}</span>
          <span className={cn(cell, toneOf(fn, 'errors') || (!fn.errors && 'text-kumo-subtle'))}><span className={label}>Failed</span>{share(fn.errors, fn.runs - fn.cached)}</span>
        </span>
        <span className="hidden h-1.5 overflow-hidden bg-kumo-fill lg:block" title={`${ms(fn.totalMs)} in total`}>
          <span className="level block h-full bg-kumo-brand" style={{ width: `${(fn.totalMs / busiest) * 100}%` }} />
        </span>
        <span className="hidden lg:block" />
        <CaretRightIcon size={14} className={cn('absolute right-4 top-4 text-kumo-subtle transition-transform lg:static', open && 'rotate-90')} />
      </button>
      {fixable && (
        <CopyButton size="sm" variant="ghost" shape="square" className="absolute right-1.5 bottom-1.5 size-9 lg:top-1/2 lg:right-10 lg:bottom-auto lg:size-8 lg:-translate-y-1/2" icon={<ClipboardTextIcon size={16} />} aria-label={`Copy a prompt that fixes ${fn.name}`} title="Copy prompt" copy={() => copyPrompt([fn], range)} />
      )}
      </div>
      {open && (
        <Reveal>
          <div className="grid gap-4 border-t border-kumo-hairline bg-kumo-recessed/40 p-4">
            {fn.findings.map((finding) => (
              <div key={finding.kind} className="flex items-start gap-2.5">
                {ICON[finding.level]}
                <div className="min-w-0">
                  <p className="font-medium">{finding.text}</p>
                  {(!fn.diagnosis?.causes.length || finding.kind === 'often') && <p className="text-kumo-subtle">{finding.fix}</p>}
                </div>
              </div>
            ))}
            {fn.diagnosis && fn.diagnosis.causes.length > 0 && (
              <section className="grid gap-3" aria-label="Cause">
                <h3 className="flex flex-wrap items-center gap-2 font-medium">
                  Cause, from the deployed code
                  {fn.diagnosis.confirmed && <Badge variant="success">Adds up to what was measured</Badge>}
                </h3>
                <ol className="grid gap-3">
                  {fn.diagnosis.causes.map((cause, index) => (
                    <li key={index} className="grid gap-0.5 border-l-2 border-kumo-line pl-3">
                      <span><Marked text={cause.what} /></span>
                      <span className="text-kumo-subtle"><Marked text={cause.fix} /></span>
                      {placeOf(cause) && <span className="font-mono text-xs text-kumo-subtle [overflow-wrap:anywhere]">{placeOf(cause)}</span>}
                    </li>
                  ))}
                </ol>
              </section>
            )}
            {fn.change && (
              <p className="flex items-center gap-2 text-kumo-subtle">
                <GitBranchIcon className="shrink-0" /> New code {ago(fn.change.at)}: {fn.change.text}
              </p>
            )}
            {fn.lastError && (
              <div className="grid gap-1">
                <span className="text-xs text-kumo-subtle">Latest error, {ago(fn.lastError.at)}</span>
                <code className="block rounded-md bg-kumo-recessed px-3 py-2 font-mono text-xs [overflow-wrap:anywhere]">{fn.lastError.text}</code>
              </div>
            )}
            <dl className="flex flex-wrap gap-x-8 gap-y-3">
              {[
                ['Calls', whole(fn.runs)],
                ['From cache', share(fn.cached, fn.runs)],
                ['Failed', whole(fn.errors)],
                ['Write conflicts', whole(fn.conflicts)],
                ['Time in total', ms(fn.totalMs)],
                ['Documents in total', short(fn.totalDocs)],
                ['Most documents in one run', fn.kind === 'Query' || fn.kind === 'Mutation' ? `${whole(fn.maxDocs)} of ${whole(READ_LIMIT_DOCS)}` : whole(fn.maxDocs)],
                ['Data per run', fn.bytesPerRun >= 1024 * 1024 ? `${(fn.bytesPerRun / 1024 / 1024).toFixed(1)} MB` : `${Math.round(fn.bytesPerRun / 1024)} KB`],
              ].map(([name, value]) => (
                <div key={name}>
                  <dt className="text-xs text-kumo-subtle">{name}</dt>
                  <dd className="font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="flex flex-wrap gap-2">
              {fixable && (
                <Button size="sm" variant="primary" icon={<ClipboardTextIcon />} onClick={() => copyPrompt([fn], range)}>
                  Copy prompt
                </Button>
              )}
              <LinkButton size="sm" variant="secondary" href={`#/i/${fn.uuid}/logs`}>
                Logs
              </LinkButton>
              {fn.change?.level === 'worse' && (
                <LinkButton size="sm" variant="secondary" icon={<ArrowCounterClockwiseIcon />} href={`#/i/${fn.uuid}/code`}>
                  Undo that deploy
                </LinkButton>
              )}
              {!single && (
                <LinkButton size="sm" variant="ghost" href={`#/i/${fn.uuid}/functions`}>
                  All functions in {fn.instance}
                </LinkButton>
              )}
            </div>
            {fixable && (
              <details className="group">
                <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 text-kumo-subtle hover:text-kumo-default [&::-webkit-details-marker]:hidden">
                  <CaretRightIcon size={12} className="transition-transform group-open:rotate-90" /> Read the prompt first
                </summary>
                <pre tabIndex={0} className="mt-3 max-h-80 overflow-auto rounded-lg border border-kumo-hairline bg-kumo-base p-3 font-mono text-xs whitespace-pre-wrap select-text [overflow-wrap:anywhere]">{promptOf([fn], range)}</pre>
              </details>
            )}
          </div>
        </Reveal>
      )}
    </li>
  )
}
