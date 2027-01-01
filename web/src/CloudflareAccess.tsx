import { Banner, Button, Input, LayerCard, LinkButton, Loader, Select, SensitiveInput } from '@cloudflare/kumo'
import { ArrowSquareOutIcon, CheckCircleIcon, CheckIcon, WarningCircleIcon } from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { CardLoading } from './components'
import type { AccessConnected, AccessStatus } from '../../shared/access'
import { call } from './api'
import { go } from './routes'

const PERMISSIONS = [{ key: 'access', type: 'edit' }, { key: 'access_acct', type: 'edit' }, { key: 'dns', type: 'edit' }, { key: 'zone', type: 'read' }]
const TOKEN_LINK = `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(PERMISSIONS))}&accountId=*&zoneId=all&name=${encodeURIComponent('Camberdock sign-in, delete after use')}`

function Stage({ number, title, state, children }: { number: number; title: string; state: 'waiting' | 'active' | 'done'; children?: ReactNode }) {
  return (
    <li className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 px-5 py-5" aria-current={state === 'active' ? 'step' : undefined}>
      <span className={`grid size-7 place-items-center rounded-full text-sm font-medium tabular-nums transition-colors duration-200 ${state === 'active' ? 'bg-kumo-brand text-white' : 'bg-kumo-tint text-kumo-subtle'}`}>
        {state === 'done' ? <CheckIcon weight="bold" className="text-kumo-success" aria-label="Done" /> : number}
      </span>
      <div className="grid min-w-0 content-start gap-4">
        <h2 className={`pt-0.5 font-medium ${state === 'waiting' ? 'text-kumo-subtle' : ''}`}>{title}</h2>
        {state === 'active' && <div className="page-in grid max-w-lg gap-4">{children}</div>}
      </div>
    </li>
  )
}

/** Puts Cloudflare Access in front of the panel. The password keeps working until someone has come in through it. */
export function CloudflareAccess() {
  const [status, setStatus] = useState<AccessStatus | null>(null)
  const [failed, setFailed] = useState('')
  const [token, setToken] = useState('')
  const [connected, setConnected] = useState<AccessConnected | null>(null)
  const [domain, setDomain] = useState('')
  const [name, setName] = useState('panel')
  const [emails, setEmails] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  const load = () => call<AccessStatus>('GET', '/access').then(setStatus)
  useEffect(() => void load().catch((problem: Error) => setFailed(problem.message)), [])

  // Cloudflare needs a moment before it answers at a new address.
  const trial = status?.state === 'trial'
  const ready = Boolean(status?.ready)
  useEffect(() => {
    if (!trial || ready) return
    const timer = setInterval(() => void load().catch(() => {}), 4000)
    return () => clearInterval(timer)
  }, [trial, ready])
  // Signing in happens in another tab. The answer needs no sign-in, because this tab's password stops counting then.
  const [moved, setMoved] = useState('')
  useEffect(() => {
    if (!trial || moved) return
    const timer = setInterval(async () => {
      const auth = await fetch('/api/auth').then((res) => res.json(), () => null)
      if (auth?.mode === 'access') setMoved(auth.address ?? '')
    }, 3000)
    return () => clearInterval(timer)
  }, [trial, moved])

  const run = (work: () => Promise<void>) => async (event?: FormEvent) => {
    event?.preventDefault()
    setPending(true)
    setError('')
    try {
      await work()
    } catch (problem) {
      setError((problem as Error).message)
    } finally {
      setPending(false)
    }
  }
  const connect = run(async () => {
    const found = await call<AccessConnected>('POST', '/access/connect', { token: token.trim() })
    setConnected(found)
    const here = found.domains.find((entry) => location.hostname.endsWith(`.${entry.name}`))
    setDomain(here?.name ?? found.domains[0]?.name ?? '')
    if (here) setName(location.hostname.slice(0, -here.name.length - 1))
  })
  const protect = run(async () => {
    await call('POST', '/access/protect', { token: token.trim(), host, emails })
    setToken('')
    await load()
  })
  const undo = run(async () => {
    await call('DELETE', '/access')
    setConnected(null)
    await load()
  })
  const host = `${name.trim().toLowerCase()}.${domain}`

  if (failed) return <Banner variant="error" title={failed} />
  if (!status) return <CardLoading className="min-h-48" />
  const problem = error ? <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} /> : null

  if (status.state === 'on' || moved)
    return (
      <LayerCard className="grid justify-items-start gap-4 p-6">
        <p className="flex gap-2">
          <CheckCircleIcon size={20} weight="fill" className="mt-0.5 shrink-0 text-kumo-success" />
          <span>Everyone signs in as themselves now. The panel password no longer works.</span>
        </p>
        {moved && !moved.endsWith(`//${location.hostname}`) ? (
          <LinkButton variant="primary" href={moved}>Continue at {moved.replace('https://', '')}</LinkButton>
        ) : (
          <Button onClick={() => go('/setup')}>Back to Setup</Button>
        )}
      </LayerCard>
    )

  const at = status.state === 'trial' ? 3 : connected?.domains.length ? 2 : 1
  const stage = (number: number) => (number < at ? 'done' : number === at ? 'active' : 'waiting')
  return (
    <LayerCard className="overflow-hidden p-0">
      <ol className="divide-y divide-kumo-hairline">
        <Stage number={1} title="Connect Cloudflare" state={stage(1)}>
          <p className="text-sm text-pretty text-kumo-subtle">
            You need a domain whose DNS is on Cloudflare. The link opens Cloudflare with the right permissions already chosen: select <strong className="font-medium text-kumo-default">Continue to summary</strong>, then <strong className="font-medium text-kumo-default">Create Token</strong>, and copy it.
          </p>
          <LinkButton variant="secondary" className="w-fit" external href={TOKEN_LINK} icon={<ArrowSquareOutIcon />}>
            Make the token
          </LinkButton>
          <form onSubmit={connect} className="grid gap-4">
            <SensitiveInput label="Paste it here" autoComplete="off" description="Used now and not saved. Delete it in Cloudflare when you are done." value={token} onChange={(event) => setToken(event.target.value)} />
            {connected?.needsZeroTrust.map((entry) => (
              <p key={entry.url} className="text-sm">
                Zero Trust is not turned on for {entry.account || 'your account'} yet. It has a free plan.{' '}
                <a href={entry.url} target="_blank" rel="noopener" className="text-kumo-link hover:underline">Turn it on</a>, then connect again.
              </p>
            ))}
            {problem}
            <Button type="submit" variant="primary" className="w-fit" loading={pending} disabled={!token.trim()}>
              Connect
            </Button>
          </form>
        </Stage>
        <Stage number={2} title="Choose the address and the people" state={stage(2)}>
          <form onSubmit={protect} className="grid gap-4">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1.4fr)] items-end gap-2">
              <Input className="w-full" label="Address" autoCapitalize="none" autoComplete="off" spellCheck={false} required value={name} onChange={(event) => setName(event.target.value)} />
              <span className="pb-2 text-kumo-subtle">.</span>
              <Select className="w-full" label="Domain" hideLabel={false} value={domain} onValueChange={(value) => setDomain(String(value))} items={Object.fromEntries((connected?.domains ?? []).map((entry) => [entry.name, entry.name]))} />
            </div>
            <Input className="w-full" label="Who may sign in" type="text" inputMode="email" autoCapitalize="none" placeholder="you@example.com, teammate@example.com" description="They get a code by email, or use a sign-in you already set up in Cloudflare. Start with yourself." required value={emails} onChange={(event) => setEmails(event.target.value)} />
            {host !== location.hostname && !status.canMove && (
              <p className="text-sm text-kumo-subtle">
                This panel cannot add an address to itself. In Coolify, add https://{host} to it, open the panel there and start again. Or run the installer once more, which allows it.
              </p>
            )}
            {problem}
            <Button type="submit" variant="primary" className="w-fit" loading={pending}>
              {pending ? 'Setting it up' : `Protect ${host}`}
            </Button>
          </form>
        </Stage>
        <Stage number={3} title="Sign in once" state={stage(3)}>
          <p className="text-sm text-pretty text-kumo-subtle">Your password keeps working until someone has signed in this way, so nothing can lock you out.</p>
          <div className="flex flex-wrap items-center gap-2">
            {ready ? (
              <LinkButton variant="primary" external href={`https://${status.host}/#/setup/sign-in`} icon={<ArrowSquareOutIcon />}>
                Sign in at {status.host}
              </LinkButton>
            ) : (
              <p className="flex min-h-9 items-center gap-2 text-sm" role="status">
                <Loader size={14} /> Cloudflare is getting {status.host} ready. This can take a minute.
              </p>
            )}
            <Button variant="ghost" loading={pending} onClick={() => undo()}>
              Start over
            </Button>
          </div>
          {problem}
        </Stage>
      </ol>
    </LayerCard>
  )
}
