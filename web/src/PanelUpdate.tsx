import { Banner, Button, cn, Dialog, Switch, Tooltip } from '@cloudflare/kumo'
import { WarningCircleIcon, XIcon } from '@phosphor-icons/react'
import { useEffect, useRef, useState } from 'react'
import type { PanelUpdate as Update, UpdateNote } from '../../shared/panel-update'
import { ago, call } from './api'
import { ARCH, block } from './block'
import { toasts } from './components'

const FACES = [
  ['#dbe7e3', '#b4c9c2', '#9db6ae'],
  ['#31caa7', '#23a88a', '#1a8f76'],
  ['#8ef5cb', '#62dbb1', '#47c49b'],
]

/** The logo's layers. The top one is missing until the update is in. */
function Layers({ docked, moving }: { docked: number; moving?: boolean }) {
  return (
    <svg viewBox="22 74 216 246" className="size-8 shrink-0" aria-hidden="true">
      {FACES.map(([top, left, right], i) => {
        const shape = block(100, 16, i === 2 ? ARCH : 0)
        return (
          <g key={top} className="berth-layer" style={{ translate: `0 ${252 - i * 44 - (i < docked ? 0 : 26)}px`, opacity: i < docked ? 1 : 0.42 }}>
            <g className={moving && i >= docked ? 'berth-hover' : undefined} transform="translate(130)">
              <path d={shape.left} fill={left} />
              <path d={shape.right} fill={right} />
              <path d={shape.top} fill={top} />
            </g>
          </g>
        )
      })}
    </svg>
  )
}

const clock = (utcHour: number) => {
  const at = new Date()
  at.setUTCHours(utcHour, 0, 0, 0)
  return at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
}

const SCROLL = 'camberdock-update-scroll'

/**
 * Loads the new page once another version answers. The address already says which page and tab were open; the scroll
 * position is carried over. Nothing half-written is lost: with a dialog open or something typed, it waits.
 */
export function useNewVersion(current: string | undefined) {
  const first = useRef(current)
  first.current ??= current
  const changed = Boolean(current && first.current && current !== first.current)
  const typed = useRef(false)
  const [waiting, setWaiting] = useState(false)
  useEffect(() => {
    const at = Number(sessionStorage.getItem(SCROLL))
    if (!at) return
    sessionStorage.removeItem(SCROLL)
    const timer = setTimeout(() => window.scrollTo({ top: at }), 250)
    return () => clearTimeout(timer)
  }, [])
  useEffect(() => {
    const type = () => (typed.current = true)
    const clean = () => (typed.current = false)
    document.addEventListener('input', type)
    window.addEventListener('hashchange', clean)
    return () => {
      document.removeEventListener('input', type)
      window.removeEventListener('hashchange', clean)
    }
  }, [])
  useEffect(() => {
    if (!changed) return
    const attempt = () => {
      if (typed.current || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return setWaiting(true)
      reload()
    }
    attempt()
    const timer = setInterval(attempt, 1500)
    return () => clearInterval(timer)
  }, [changed])
  return waiting && changed
}

function reload() {
  try {
    if (window.scrollY) sessionStorage.setItem(SCROLL, String(window.scrollY))
  } catch {}
  location.reload()
}

export function UpdateCard({ update, waiting, onChanged }: { update: Update | undefined; waiting: boolean; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  if (!update) return null
  const { next, phase, arrived } = update
  if (!next && !arrived && phase !== 'switching' && !waiting) return null

  const alone = Boolean(next) && update.auto && update.helper && !next!.before.length && phase !== 'failed'
  const look = waiting
    ? { docked: 3, title: 'New version is ready', note: 'Reload when you are done here' }
    : phase === 'switching'
      ? { docked: 1, title: `Updating${next ? ` to ${next.version}` : ''}`, note: 'Your apps keep running' }
      : phase === 'failed'
        ? { docked: 2, title: `${next!.version} did not start`, note: `Back on ${update.current}, all fine` }
        : next
          ? { docked: 2, title: `Update to ${next.version}`, note: alone ? `By itself at ${clock(update.quietHour)}` : 'See what is new' }
          : { docked: 3, title: `You are on ${update.current}`, note: 'See what is new' }

  const seen = () => call('POST', '/panel-update/seen').then(onChanged, () => {})
  const press = waiting ? reload : () => setOpen(true)
  const label = `${look.title}. ${look.note}.`
  return (
    <div className="relative shrink-0 px-3.5 pb-2 group-data-[state=collapsed]/sidebar:px-2">
      <Tooltip
        content={label}
        render={
          <button
            type="button"
            aria-label={label}
            disabled={phase === 'switching'}
            onClick={press}
            className="press page-in flex w-full min-w-0 items-center gap-2.5 rounded-xl bg-kumo-base py-2 pr-2 pl-2.5 text-left text-sm outline-none ring-1 ring-inset ring-kumo-line transition-colors not-disabled:hover:bg-kumo-tint focus-visible:ring-2 focus-visible:ring-kumo-brand group-data-[state=collapsed]/sidebar:justify-center group-data-[state=collapsed]/sidebar:bg-transparent group-data-[state=collapsed]/sidebar:px-0 group-data-[state=collapsed]/sidebar:ring-0"
          >
            <Layers docked={look.docked} moving={phase === 'switching'} />
            <span className={cn('grid min-w-0 flex-1 group-data-[state=collapsed]/sidebar:hidden', !next && arrived && !waiting && phase !== 'switching' && 'pr-6')} role="status">
              <span className="truncate font-medium">{look.title}</span>
              <span className="truncate text-xs text-kumo-subtle">{look.note}</span>
            </span>
          </button>
        }
      />
      {!next && arrived && !waiting && phase !== 'switching' && (
        <Button variant="ghost" size="sm" shape="square" icon={<XIcon />} aria-label="Dismiss" onClick={seen} className="absolute top-1/2 right-5 -mt-1 -translate-y-1/2 group-data-[state=collapsed]/sidebar:hidden" />
      )}
      {open && <UpdateDialog update={update} onClose={() => { setOpen(false); if (!next && arrived) void seen() }} onChanged={onChanged} />}
    </div>
  )
}

const FIRST = 4

function Notes({ notes }: { notes: UpdateNote[] }) {
  const [all, setAll] = useState(false)
  if (!notes.length) return <p className="text-sm text-kumo-subtle">This release came without notes.</p>
  return (
    <div className="grid gap-3">
      <ul className="grid max-h-[40vh] gap-3 overflow-y-auto text-sm">
        {(all ? notes : notes.slice(0, FIRST)).map((note) => (
          <li key={note.title} className="grid gap-0.5">
            <span className="font-medium text-pretty">{note.title}</span>
            {note.text && <span className={cn('text-pretty text-kumo-subtle', !all && 'line-clamp-2')}>{note.text}</span>}
          </li>
        ))}
      </ul>
      {!all && (notes.length > FIRST || notes.some((note) => note.text.length > 130)) && (
        <button type="button" onClick={() => setAll(true)} className="press w-fit rounded text-sm text-kumo-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-kumo-focus">
          {notes.length > FIRST ? `Read all ${notes.length}` : 'Read in full'}
        </button>
      )}
    </div>
  )
}

export function UpdateDialog({ update, onClose, onChanged }: { update: Update; onClose: () => void; onChanged: () => void }) {
  const { next, arrived, phase } = update
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [auto, setAuto] = useState(update.auto)
  const act = async (action: string, body?: unknown, then?: () => void) => {
    setPending(action)
    setError('')
    try {
      await call('POST', `/panel-update/${action}`, body)
      onChanged()
      then?.()
    } catch (problem) {
      setError((problem as Error).message)
      if (action === 'auto') setAuto(update.auto)
    } finally {
      setPending('')
    }
  }
  const failed = phase === 'failed'
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog className="grid max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <Dialog.Title className="text-[1.375rem] leading-tight font-semibold tracking-tight">Camberdock {next?.version ?? update.current}</Dialog.Title>
            <p className="mt-1 text-sm text-kumo-subtle">
              {next ? `You have ${update.current}.${next.builtAt ? ` Released ${ago(Date.parse(next.builtAt))}.` : ''}` : arrived ? `Updated from ${arrived.from}, ${ago(arrived.at)}.` : ''}
            </p>
          </div>
          <Dialog.Close render={(props) => <Button {...props} variant="ghost" shape="square" icon={<XIcon />} aria-label="Close" />} />
        </div>
        {next?.before.length ? (
          <div className="grid gap-1.5 rounded-xl bg-kumo-warning-tint p-4 text-sm">
            <h3 className="font-medium">Before you update</h3>
            {next.before.map((line) => <p key={line}>{line}</p>)}
          </div>
        ) : null}
        <Notes notes={next?.notes ?? arrived?.notes ?? []} />
        {next && (
          <>
            {failed && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={update.problem ?? 'It did not start.'} />}
            {update.helper ? (
              <div className="grid gap-3 border-t border-kumo-hairline pt-4">
                <Switch
                  label="Update by itself"
                  checked={auto}
                  disabled={pending === 'auto'}
                  onCheckedChange={(on) => {
                    setAuto(on)
                    void act('auto', { on })
                  }}
                />
                <p className="text-sm text-pretty text-kumo-subtle">
                  {!auto ? 'Only when you press the button.' : next.before.length || failed ? 'This one does not install by itself. Press the button when you are ready.' : `At ${clock(update.quietHour)}, when nothing is running.`} Your Convex instances keep running, and the version you have comes back if the new one does not start.
                </p>
              </div>
            ) : (
              <p className="border-t border-kumo-hairline pt-4 text-sm">
                Update it on the server: <code className="select-all">sudo camberdock update</code>
              </p>
            )}
            {update.waitingFor && update.helper && <p className="text-sm">{update.waitingFor} The update can start when it is done.</p>}
            {error && <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} />}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" loading={pending === 'skip'} onClick={() => act('skip', undefined, onClose)}>
                Skip this version
              </Button>
              {update.helper && (
                <Button
                  variant="primary"
                  loading={pending === 'start'}
                  disabled={Boolean(update.waitingFor)}
                  onClick={() => act('start', undefined, () => {
                    onClose()
                    toasts.add({ title: `Updating to ${next.version}`, description: 'You can stay on this page. It comes back by itself.' })
                  })}
                >
                  {failed ? 'Try again' : 'Update now'}
                </Button>
              )}
            </div>
          </>
        )}
      </Dialog>
    </Dialog.Root>
  )
}
