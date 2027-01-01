import { ArrowRightIcon, CheckIcon, CircleNotchIcon, EyeIcon, EyeSlashIcon } from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { call, password, type State } from './api'
import { type Layer, Stack } from './Berth'
import { paintBars } from './theme'

const BUTTON = 'press rounded-xl bg-[#8ef5cb] font-medium text-[#0b2026] outline-none transition-colors hover:bg-[#a9f8d8] focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-[#10282e]'

/** The way in. The server answers, so the lowest layer is in place; the other two dock once someone is known. */
function Scene({ open, title, note, children }: { open?: boolean; title: string; note: ReactNode; children: ReactNode }) {
  useEffect(() => paintBars('#10282e'), [])
  const rest: Layer['state'] = open ? 'done' : 'waiting'
  const layers: Layer[] = [
    { title: '', note: '', state: 'done' },
    { title: '', note: '', state: open ? 'done' : 'active' },
    { title: '', note: '', state: rest },
  ]
  return (
    <main className="relative grid min-h-dvh place-items-center overflow-clip bg-[#10282e] px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-white">
      <div className="page-in grid w-full max-w-[22rem] justify-items-center">
        <div className="relative w-[clamp(11rem,30dvh,16.5rem)]">
          <svg viewBox="-500 -248 1000 496" className="pointer-events-none absolute top-[78%] left-1/2 w-[62rem] max-w-none -translate-x-1/2 -translate-y-1/2 [mask-image:radial-gradient(closest-side,#000,transparent)]" aria-hidden="true">
            {[1, 2, 3, 4, 5].map((ring) => (
              <path key={ring} d={`M0 ${-48 * ring - 40} ${96 * ring + 80} 0 0 ${48 * ring + 40} ${-96 * ring - 80} 0Z`} fill="none" stroke="#8ef5cb" strokeOpacity={0.2 - ring * 0.028} />
            ))}
          </svg>
          <Stack layers={layers} className="relative w-full" />
        </div>
        <h1 className="mt-7 text-center text-[1.875rem] leading-tight font-semibold tracking-[-0.025em] text-balance">{title}</h1>
        <p className="mt-1.5 max-w-full text-center text-sm text-pretty text-white/65 [overflow-wrap:anywhere]">{note}</p>
        <div className="mt-8 w-full">{children}</div>
      </div>
    </main>
  )
}

const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches

export function Unlock({ onDone }: { onDone: (state: State) => void }) {
  const [value, setValue] = useState('')
  const [shown, setShown] = useState(false)
  const [error, setError] = useState('')
  const [phase, setPhase] = useState<'idle' | 'checking' | 'open'>('idle')
  const field = useRef<HTMLInputElement>(null)
  const box = useRef<HTMLDivElement>(null)

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!value || phase !== 'idle') return
    setPhase('checking')
    setError('')
    try {
      const state = await call<State>('GET', '/state', undefined, value)
      password.set(value)
      setPhase('open')
      setTimeout(() => onDone(state), still() ? 0 : 820)
    } catch (problem) {
      setPhase('idle')
      setError((problem as Error).message)
      if (!still()) box.current?.animate({ translate: ['0', '-7px', '6px', '-4px', '2px', '0'] }, { duration: 320, easing: 'ease-out' })
      field.current?.select()
    }
  }

  return (
    <Scene open={phase === 'open'} title="Camberdock" note={location.host}>
      <form onSubmit={submit}>
        {/* Password managers file the password under a name. */}
        <input type="text" name="username" autoComplete="username" value="Camberdock" readOnly hidden />
        <label htmlFor="panel-password" className="mb-2 block text-sm text-white/80">
          Panel password
        </label>
        <div ref={box} className={`flex h-14 items-center rounded-2xl bg-white/[.07] p-1.5 pl-4 ring-1 transition-shadow duration-150 ring-inset has-[input:focus]:ring-2 ${error ? 'ring-[#ff9d8f]' : 'ring-white/15 has-[input:focus]:ring-[#8ef5cb]'}`}>
          <input
            ref={field}
            id="panel-password"
            name="password"
            type={shown ? 'text' : 'password'}
            autoComplete="current-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            autoFocus
            aria-invalid={Boolean(error)}
            aria-describedby="panel-password-error"
            value={value}
            onChange={(event) => {
              setValue(event.target.value)
              setError('')
            }}
            className="h-full min-w-0 flex-1 on-deep bg-transparent text-[1rem] text-white caret-[#8ef5cb] outline-none"
          />
          <button type="button" onClick={() => setShown(!shown)} aria-label={shown ? 'Hide password' : 'Show password'} className="press grid size-11 shrink-0 place-items-center rounded-xl text-white/60 outline-none transition-colors hover:text-white focus-visible:ring-2 focus-visible:ring-[#8ef5cb]">
            {shown ? <EyeSlashIcon size={20} /> : <EyeIcon size={20} />}
          </button>
          <button type="submit" aria-label="Unlock" className={`${BUTTON} grid size-11 shrink-0 place-items-center`}>
            {phase === 'idle' ? <ArrowRightIcon size={20} weight="bold" /> : phase === 'open' ? <CheckIcon size={20} weight="bold" className="page-in" /> : <CircleNotchIcon size={20} weight="bold" className="animate-spin" />}
          </button>
        </div>
        <p id="panel-password-error" role="alert" className="mt-2.5 min-h-5 text-sm text-[#ffb3a8]">
          {error}
        </p>
      </form>
    </Scene>
  )
}

export function AccessDenied({ address }: { address: string }) {
  const elsewhere = address && address !== location.origin ? address : ''
  const look = `${BUTTON} flex min-h-13 w-full items-center justify-center gap-2 px-5 text-center`
  return (
    <Scene title={elsewhere ? 'This panel moved' : 'Sign in to continue'} note={elsewhere ? 'People sign in through Cloudflare at another address now.' : 'Your session ended, or your account is not allowed in here.'}>
      {elsewhere ? (
        <a href={elsewhere} className={look}>
          <span className="min-w-0 [overflow-wrap:anywhere]">Go to {elsewhere.replace('https://', '')}</span>
          <ArrowRightIcon size={18} weight="bold" className="shrink-0" />
        </a>
      ) : (
        <button type="button" onClick={() => location.reload()} className={look}>
          Sign in again
        </button>
      )}
    </Scene>
  )
}
