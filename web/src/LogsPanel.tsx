import { useCallback, useEffect, useRef, useState } from 'react'
import { Switch, RefreshButton, InputGroup, Tabs, Banner, cn } from '@cloudflare/kumo'
import { MagnifyingGlassIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { call, type Instance } from './api'
import { CopyButton, Panel, Rows } from './components'
const LEVEL = { error: /\b(ERROR|FATAL|panic|Panicked)\b|\bfailed\b/i, warn: /\b(WARN|WARNING)\b/i }
const levelOf = (line: string) => (LEVEL.error.test(line) ? 'error' : LEVEL.warn.test(line) ? 'warn' : 'info')
// Coolify prefixes each line with an ISO timestamp.
const splitTime = (line: string) => {
  const match = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\S*\s+/)
  return match ? { time: new Date(match[1] + 'Z').toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }), text: line.slice(match[0].length) } : { time: '', text: line }
}

export function LogsPanel({ instance }: { instance: Instance }) {
  const [lines, setLines] = useState<string[] | null>(null)
  const [error, setError] = useState('')
  const [follow, setFollow] = useState(true)
  const [level, setLevel] = useState('all')
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const { logs } = await call<{ logs: string }>('GET', `/instances/${instance.uuid}/logs?lines=1000`)
      setLines(logs.split('\n').filter(Boolean))
      setError('')
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setLoading(false)
    }
  }, [instance.uuid])

  useEffect(() => void load(), [load])
  useEffect(() => {
    if (!follow) return
    const timer = setInterval(load, 5000)
    return () => clearInterval(timer)
  }, [follow, load])

  const shown = (lines ?? []).filter((line) => (level === 'all' || (level === 'error' ? levelOf(line) === 'error' : levelOf(line) !== 'info')) && line.toLowerCase().includes(query.trim().toLowerCase()))
  const counts = { error: (lines ?? []).filter((line) => levelOf(line) === 'error').length, warn: (lines ?? []).filter((line) => levelOf(line) === 'warn').length }

  // Stays at the newest line unless you scrolled up to read something.
  useEffect(() => {
    if (follow && pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight
  }, [shown.length, follow, lines])

  return (
    <Panel
      title="Backend logs"
      description={follow ? 'The newest 1,000 lines, refreshed every 5 seconds.' : 'The newest 1,000 lines. Paused.'}
      actions={
        <div className="flex items-center gap-2">
          <Switch size="sm" label="Follow" checked={follow} onCheckedChange={setFollow} />
          <RefreshButton aria-label="Load the newest lines" loading={loading} onClick={load} />
          <CopyButton size="sm" variant="ghost" disabled={!shown.length} copy={() => navigator.clipboard.writeText(shown.join('\n'))}>
            Copy
          </CopyButton>
        </div>
      }
    >
      <div className="flex flex-wrap items-center gap-3">
        <InputGroup className="w-full sm:w-72">
          <InputGroup.Addon>
            <MagnifyingGlassIcon size={14} />
          </InputGroup.Addon>
          <InputGroup.Input aria-label="Filter log lines" placeholder="Filter lines" value={query} onChange={(event) => setQuery(event.target.value)} />
        </InputGroup>
        <Tabs
          variant="segmented"
          value={level}
          onValueChange={setLevel}
          tabs={[
            { value: 'all', label: 'All' },
            { value: 'warn', label: `Problems${counts.error + counts.warn ? ` ${counts.error + counts.warn}` : ''}` },
            { value: 'error', label: `Errors${counts.error ? ` ${counts.error}` : ''}` },
          ]}
        />
      </div>
      {error ? (
        <Banner variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />
      ) : !lines ? (
        <Rows count={6} />
      ) : (
        <div
          ref={box}
          onScroll={(event) => {
            const el = event.currentTarget
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
          }}
          className="max-h-[65vh] min-h-48 overflow-auto rounded-lg bg-kumo-recessed py-2 font-mono text-[12.5px] leading-relaxed"
          role="log"
          aria-live="off"
        >
          {shown.length ? (
            shown.map((line, index) => {
              const { time, text } = splitTime(line)
              const tone = levelOf(line)
              return (
                <div key={index} className={cn('flex gap-3 px-3 hover:bg-kumo-tint/60', tone === 'error' && 'bg-kumo-danger/8 text-kumo-danger', tone === 'warn' && 'text-kumo-warning')}>
                  {time && <span className="shrink-0 select-none text-kumo-subtle tabular-nums">{time}</span>}
                  <span className="min-w-0 whitespace-pre-wrap break-words">{text}</span>
                </div>
              )
            })
          ) : (
            <p className="px-3 py-6 text-center font-sans text-sm text-kumo-subtle">{lines.length ? 'No line matches.' : 'No log lines yet.'}</p>
          )}
        </div>
      )}
    </Panel>
  )
}
