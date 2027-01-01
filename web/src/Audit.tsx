import { Button, Input, LayerCard } from '@cloudflare/kumo'
import { ArrowsClockwiseIcon } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import type { AuditEntry } from '../../shared/audit'
import { call, type State } from './api'
import { Rows } from './components'

export function Audit({ state }: { state: State }) {
  const [query, setQuery] = useState('')
  const [version, refresh] = useState(0)
  const [rows, setRows] = useState<AuditEntry[] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    const timer = setTimeout(() => {
      call<AuditEntry[]>('GET', '/audit?q=' + encodeURIComponent(query)).then(
        (data) => current && (setRows(data), setError('')),
        (problem: Error) => current && setError(problem.message),
      )
    }, 250)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [query, version])
  return (
    <div className="grid gap-3">
      <div className="flex items-center gap-2">
        <Input className="min-w-0 flex-1 sm:max-w-md" type="search" aria-label="Search requests" placeholder="Person, action, instance ID or HTTP status" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button icon={<ArrowsClockwiseIcon />} onClick={() => refresh((value) => value + 1)}>
          Refresh
        </Button>
      </div>
      <p className="text-xs text-kumo-subtle">The latest 250 matches. An accepted job may still be running: Jobs shows how it ended.</p>
      {error ? (
        <p role="alert" className="text-sm text-kumo-danger">{error}</p>
      ) : !rows ? (
        <Rows count={5} />
      ) : !rows.length ? (
        <LayerCard className="p-10 text-center text-sm text-kumo-subtle">No matching requests.</LayerCard>
      ) : (
        <LayerCard className="divide-y divide-kumo-hairline p-0">
          {rows.map((entry, index) => (
            <div key={`${entry.at}-${index}`} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-0.5 px-4 py-2.5 text-sm sm:grid-cols-[11rem_minmax(0,1fr)_minmax(0,1fr)_3rem]">
              <span className="truncate font-medium">{entry.actor}</span>
              <span className="order-3 truncate font-mono text-xs leading-5 sm:order-none">
                <span className="text-kumo-subtle">{entry.method}</span> {entry.action}
              </span>
              <span className="order-4 truncate text-right text-kumo-subtle sm:order-none sm:text-left">{state.instances.find((instance) => instance.uuid === entry.target)?.name ?? entry.target}</span>
              <span className={entry.status >= 400 ? 'text-right tabular-nums text-kumo-danger' : 'text-right tabular-nums text-kumo-subtle'} title={`HTTP ${entry.status}`}>
                {entry.status}
              </span>
              <time className="order-5 col-span-2 text-xs text-kumo-subtle sm:order-none sm:col-span-4">{new Date(entry.at).toLocaleString()}</time>
            </div>
          ))}
        </LayerCard>
      )}
    </div>
  )
}
