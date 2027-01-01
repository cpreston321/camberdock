import { Badge, Button, LayerCard, LinkButton, cn } from '@cloudflare/kumo'
import { WarningCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { useState } from 'react'
import { call } from './api'
import { Reveal, toasts } from './components'
import type { AttentionItem } from './fleetModel'

const SHOWN = 3
// Restarts and DNS fixes are not jobs, so they need not wait for one to finish.
const needsJob = (item: AttentionItem) => item.action?.kind !== 'restart' && item.action?.kind !== 'dns'

type Props = {
  items: AttentionItem[]
  busyOn: (uuid: string) => boolean
  onRestart: (uuid: string) => Promise<unknown> | void
  onResize: (uuid: string) => Promise<unknown> | void
  onDone: () => void
}

const POSTS = {
  dns: { path: 'dns', ok: 'DNS fixed', failed: 'DNS was not changed' },
  r2fix: { path: 'r2-fix', ok: 'Applying the R2 fix', failed: 'The fix did not start' },
  backup: { path: 'backups', ok: 'Backup started', failed: 'The backup did not start' },
} as const

/** Every problem across the fleet in one list, worst first, each with the action that fixes it. */
export function NeedsAttention({ items, busyOn, onRestart, onResize, onDone }: Props) {
  const [all, setAll] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  if (!items.length) return null

  const run = async (item: AttentionItem) => {
    const action = item.action
    if (!action || action.kind === 'link' || !item.uuid) return
    setPending(item.id)
    try {
      if (action.kind === 'restart') await onRestart(item.uuid)
      else if (action.kind === 'resize') await onResize(item.uuid)
      else {
        const post = POSTS[action.kind]
        try {
          const result = await call<{ lines?: string[] }>('POST', `/instances/${item.uuid}/${post.path}`)
          toasts.add({ title: post.ok, description: result?.lines?.join(' ') || 'Its progress shows at the top of the page.', variant: 'success' })
        } catch (error) {
          toasts.add({ title: post.failed, description: (error as Error).message, variant: 'error' })
        }
      }
    } finally {
      setPending(null)
      onDone()
    }
  }

  const waiting = (item: AttentionItem) => needsJob(item) && Boolean(item.uuid && busyOn(item.uuid))
  const errors = items.filter((item) => item.tone === 'error').length
  const row = (item: AttentionItem) => (
          <li key={item.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-3">
            <span className="flex min-w-0 flex-1 items-start gap-2.5">
              {item.tone === 'error' ? <WarningCircleIcon size={18} weight="fill" className="mt-0.5 shrink-0 text-kumo-danger" /> : <WarningIcon size={18} weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />}
              <span className="min-w-0">
                <span className="block break-words text-sm font-medium">{item.title}</span>
                {item.detail && <span className="mt-0.5 line-clamp-2 block break-words text-xs text-kumo-subtle">{item.detail}</span>}
              </span>
            </span>
            {item.action && (
              <span className="flex shrink-0 gap-2 pl-[28px] sm:pl-0">
                {item.action.kind === 'link' ? (
                  <LinkButton size="sm" variant="secondary" href={item.action.href}>
                    {item.action.label}
                  </LinkButton>
                ) : (
                  <>
                    <Button size="sm" variant={item.tone === 'error' ? 'primary' : 'secondary'} loading={pending === item.id} disabled={waiting(item) || (pending != null && pending !== item.id)} title={waiting(item) ? 'Wait for the running job to finish' : undefined} onClick={() => run(item)}>
                      {item.action.label}
                    </Button>
                    {item.uuid && (
                      <LinkButton size="sm" variant="ghost" href={`#/i/${item.uuid}`}>
                        Open
                      </LinkButton>
                    )}
                  </>
                )}
              </span>
            )}
          </li>
  )
  return (
    <LayerCard className={cn('grid gap-0 p-0', errors ? 'ring-1 ring-kumo-danger/30' : 'ring-1 ring-kumo-warning/25')}>
      <div className="flex flex-wrap items-center gap-2 border-b border-kumo-hairline px-4 py-3">
        <h2 className="text-sm font-semibold">Needs attention</h2>
        {errors > 0 && <Badge variant="error">{errors === 1 ? '1 urgent' : `${errors} urgent`}</Badge>}
        <span className="text-xs text-kumo-subtle">{items.length === 1 ? '1 item' : `${items.length} items`}</span>
      </div>
      <ul className="divide-y divide-kumo-hairline">{items.slice(0, SHOWN).map(row)}</ul>
      {all && (
        <Reveal>
          <ul className="divide-y divide-kumo-hairline border-t border-kumo-hairline">{items.slice(SHOWN).map(row)}</ul>
        </Reveal>
      )}
      {items.length > SHOWN && (
        <button type="button" className="border-t border-kumo-hairline px-4 py-2.5 text-left text-sm text-kumo-link hover:bg-kumo-tint/60" onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${items.length}`}
        </button>
      )}
    </LayerCard>
  )
}
