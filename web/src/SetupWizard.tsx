import { Banner, Button, Input, Loader, SensitiveInput, Switch, Tabs } from '@cloudflare/kumo'
import { ArrowLeftIcon, ArrowRightIcon, CheckCircleIcon, CheckIcon, CopyIcon, WarningCircleIcon, WarningIcon } from '@phosphor-icons/react'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { password } from './api'
import { type Layer, Stack } from './Berth'
import camberdockLogo from './camberdock.svg'

type Finding = { key: string; level: 'error' | 'warn'; message: string; fix?: string }
type Current = { values: Record<string, string>; secrets: Record<string, boolean>; locked: string[]; findings: Finding[]; savedFile: boolean }
type CoolifyProbe = { ok: boolean; version: string | null; servers: { uuid: string; name: string; ip: string | null }[]; services: number; convex: string[]; sensitive: boolean | null; problems: string[] }
type CloudflareProbe = { ok: boolean; zones: string[]; covers: boolean | null; problems: string[] }
type Step = 'code' | 'checking' | 'coolify' | 'signin' | 'dns' | 'storage' | 'review' | 'done'

const CODE_KEY = 'camberdock-setup-code'
// install.sh prints a link that carries the code after the #, which browsers never send to a server.
const savedCode = () => {
  const linked = location.hash.match(/^#setup=([\w-]{12,})$/)?.[1]?.toUpperCase()
  if (linked) history.replaceState(null, '', location.pathname)
  try {
    if (linked) sessionStorage.setItem(CODE_KEY, linked)
    return linked ?? sessionStorage.getItem(CODE_KEY) ?? ''
  } catch {
    return linked ?? ''
  }
}

async function setupCall<T>(method: string, path: string, code: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/setup/${path}`, {
    method,
    headers: { 'x-setup-code': code, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status, findings: data.findings as Finding[] | undefined })
  return data as T
}

function Shell({ step, layers, onDemo, children }: { step: string; layers: Layer[]; onDemo?: () => void; children: ReactNode }) {
  const now = layers.find((layer) => layer.state === 'active') ?? layers[2]
  const demo = onDemo && (
    <button type="button" onClick={onDemo} className="press -m-2 rounded-md p-2 text-sm text-white/70 outline-none transition-colors hover:text-white focus-visible:ring-2 focus-visible:ring-white/70">
      Look around a demo
    </button>
  )
  return (
    <div className="grid min-h-dvh grid-rows-[auto_1fr] lg:grid-cols-[minmax(0,11fr)_minmax(0,13fr)] lg:grid-rows-1">
      <aside className="flex flex-col bg-[#10282e] px-6 pt-[max(1.25rem,env(safe-area-inset-top))] pb-5 text-white lg:sticky lg:top-0 lg:h-dvh lg:p-10">
        <div className="flex items-center justify-between gap-4">
          <span className="flex items-center gap-2.5 font-semibold">
            <img src={camberdockLogo} alt="" className="size-7 rounded-[7px] ring-1 ring-white/15" />
            Camberdock
          </span>
          <span className="lg:hidden">{demo}</span>
        </div>
        <div className="flex items-center gap-5 pt-4 lg:hidden">
          <Stack layers={layers} className="h-28 w-auto shrink-0" />
          <div className="min-w-0 text-sm">
            <p className="font-semibold">{now.title}</p>
            <p className="text-white/70">{now.note}</p>
          </div>
        </div>
        <div className="hidden min-h-0 flex-1 place-items-center pb-[6vh] lg:grid">
          <Stack layers={layers} labels className="w-full max-w-[36rem]" />
        </div>
        <div className="hidden h-5 lg:block">{demo}</div>
      </aside>
      <main className="px-6 pt-10 pb-[max(2.5rem,env(safe-area-inset-bottom))] lg:px-12 lg:pt-[max(4rem,19vh)]">
        <div key={step} className="page-in relative mx-auto grid w-full max-w-md gap-7">
          {children}
        </div>
      </main>
    </div>
  )
}

function Heading({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="grid gap-2">
      <h1 className="text-[1.75rem] leading-tight font-semibold tracking-[-0.022em] text-balance">{title}</h1>
      {children && <p className="leading-relaxed text-pretty text-kumo-subtle">{children}</p>}
    </header>
  )
}

function Problems({ items }: { items: string[] }) {
  if (!items.length) return null
  return (
    <ul className="grid gap-1.5 text-sm text-kumo-danger">
      {items.map((item) => (
        <li key={item} className="flex gap-2">
          <WarningCircleIcon weight="fill" className="mt-0.5 shrink-0" />
          {item}
        </li>
      ))}
    </ul>
  )
}

function Good({ children }: { children: ReactNode }) {
  return (
    <p className="flex gap-2 text-sm">
      <CheckCircleIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-success" />
      <span>{children}</span>
    </p>
  )
}

function Fixed({ name }: { name: string }) {
  return <p className="text-xs text-kumo-subtle">{name} is set in the deployment's environment. Change it there.</p>
}

function Choice({ name, checked, onChoose, title, note, children }: { name: string; checked: boolean; onChoose: () => void; title: string; note: string; children?: ReactNode }) {
  return (
    <div className={`rounded-xl border transition-colors duration-150 ${checked ? 'border-kumo-brand bg-kumo-base' : 'border-kumo-line hover:bg-kumo-base'}`}>
      <label className="flex cursor-pointer gap-3 rounded-xl p-4 has-focus-visible:ring-2 has-focus-visible:ring-kumo-focus">
        <input type="radio" name={name} checked={checked} onChange={onChoose} className="peer sr-only" />
        <span className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors duration-150 ${checked ? 'border-kumo-brand bg-kumo-brand text-white' : 'border-kumo-line'}`}>
          <CheckIcon size={12} weight="bold" className={`transition-[opacity,scale] duration-150 ${checked ? '' : 'scale-75 opacity-0'}`} />
        </span>
        <span className="grid gap-0.5">
          <span className="font-medium">{title}</span>
          <span className="text-sm text-pretty text-kumo-subtle">{note}</span>
        </span>
      </label>
      {checked && children && <div className="reveal h-auto px-4 pb-4 pl-12">{children}</div>}
    </div>
  )
}

export function SetupWizard({ onDemo }: { onDemo: () => void }) {
  const [code, setCode] = useState(savedCode)
  const [step, setStep] = useState<Step>(code ? 'checking' : 'code')
  const [current, setCurrent] = useState<Current | null>(null)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [values, setValues] = useState<Record<string, string>>({})
  const [signin, setSignin] = useState<'password' | 'access'>('password')
  const [generate, setGenerate] = useState(true)
  // Access is set up from the panel itself, unless its values are already at hand.
  const [byHand, setByHand] = useState(false)
  const [coolify, setCoolify] = useState<CoolifyProbe | null>(null)
  const [cloudflare, setCloudflare] = useState<CloudflareProbe | null>(null)
  const [access, setAccess] = useState<{ ok: boolean; team: string; problems: string[] } | null>(null)
  const [hostname, setHostname] = useState('')
  const [findings, setFindings] = useState<Finding[]>([])
  const [created, setCreated] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const [copied, setCopied] = useState(false)

  const locked = (key: string) => Boolean(current?.locked.includes(key))
  const field = (key: string) => ({ value: values[key] ?? '', disabled: locked(key), onChange: (event: { target: { value: string } }) => setValues((v) => ({ ...v, [key]: event.target.value })) })
  const secretHint = (key: string) => (current?.secrets[key] ? 'Already set. Leave empty to keep it.' : undefined)

  const load = async (withCode: string) => {
    const data = await setupCall<Current>('GET', 'current', withCode)
    setCurrent(data)
    setValues((v) => ({ ...data.values, ...v }))
    if (data.values.CF_ACCESS_TEAM_DOMAIN) {
      setSignin('access')
      setByHand(true)
    }
    if (data.secrets.PANEL_PASSWORD) setGenerate(false)
    // Coolify already set by the installer or the deployment: check it here rather than ask for it.
    if (!data.values.COOLIFY_API_URL || !data.secrets.COOLIFY_TOKEN) return setStep('coolify')
    const probe = await setupCall<CoolifyProbe>('POST', 'coolify', withCode, {}).catch(() => null)
    setCoolify(probe)
    setStep(probe?.ok ? 'signin' : 'coolify')
  }

  useEffect(() => {
    if (!code) return
    load(code).catch((problem: Error & { status?: number }) => {
      if (problem.status === 401) {
        try {
          sessionStorage.removeItem(CODE_KEY)
        } catch {}
        setCode('')
        setStep('code')
      }
      setError(problem.message)
    })
    // Only on first render: later code changes go through unlock.
  }, [])

  const chooseSignin = (how: 'password' | 'access') => {
    setSignin(how)
    setFindings([])
    setError('')
  }

  const run = (work: () => Promise<void>) => async (event?: FormEvent) => {
    event?.preventDefault()
    setPending(true)
    setError('')
    setFindings((current) => current.filter((finding) => finding.level !== 'error'))
    try {
      await work()
    } catch (problem) {
      setError((problem as Error).message)
      const more = (problem as { findings?: Finding[] }).findings
      if (more) setFindings(more)
    } finally {
      setPending(false)
    }
  }

  const unlock = run(async () => {
    const clean = code.trim().toUpperCase()
    await setupCall('POST', 'unlock', clean)
    try {
      sessionStorage.setItem(CODE_KEY, clean)
    } catch {}
    setCode(clean)
    await load(clean)
  })

  // What will be submitted: the sign-in choice clears the other method's fields.
  const submission = () => {
    const out: Record<string, string> = { ...values }
    if (signin === 'password' || !byHand) {
      out.CF_ACCESS_TEAM_DOMAIN = ''
      out.CF_ACCESS_AUD = ''
      if (generate || signin === 'access') delete out.PANEL_PASSWORD
    } else delete out.PANEL_PASSWORD
    for (const key of current?.locked ?? []) delete out[key]
    return out
  }

  const testCoolify = run(async () => setCoolify(await setupCall<CoolifyProbe>('POST', 'coolify', code, { url: values.COOLIFY_API_URL, token: values.COOLIFY_TOKEN })))
  const testCloudflare = run(async () => setCloudflare(await setupCall<CloudflareProbe>('POST', 'cloudflare', code, { token: values.CLOUDFLARE_API_TOKEN, hostname })))
  const testAccess = run(async () => setAccess(await setupCall('POST', 'access', code, { team: values.CF_ACCESS_TEAM_DOMAIN })))
  const review = run(async () => {
    setFindings((await setupCall<{ findings: Finding[] }>('POST', 'validate', code, { values: submission() })).findings)
    setStep('review')
  })
  const save = run(async () => {
    const result = await setupCall<{ ok: true; password: string | null }>('POST', 'save', code, { values: submission(), generatePassword: signin === 'password' ? generate : !byHand })
    try {
      sessionStorage.removeItem(CODE_KEY)
    } catch {}
    if (result.password) password.set(result.password)
    else if (signin === 'password' && values.PANEL_PASSWORD) password.set(values.PANEL_PASSWORD)
    setCreated(result.password)
    setStep('done')
  })

  // The panel replaces the wizard on the same port once the settings are saved.
  useEffect(() => {
    if (step !== 'done') return
    let stop = false
    const poll = async () => {
      const mode = await fetch('/api/auth')
        .then((res) => res.json())
        .then((data: { mode: string }) => data.mode, () => null)
      if (stop) return
      if (mode && mode !== 'setup' && mode !== 'starting') setReady(true)
      else setTimeout(poll, 1500)
    }
    poll()
    return () => {
      stop = true
    }
  }, [step])

  const connected = Boolean(coolify?.version) && step !== 'code' && step !== 'coolify' && step !== 'checking'
  const found = coolify?.convex.length ?? 0
  const layers: Layer[] = [
    {
      title: connected ? `Coolify ${coolify!.version}` : 'Coolify',
      note: connected ? (found ? `Connected, ${found} Convex found` : 'Connected') : step === 'checking' ? 'Connecting' : step === 'code' ? 'Runs your backends' : 'Waiting for a token',
      state: connected ? 'done' : step === 'code' ? 'waiting' : 'active',
    },
    { title: 'Sign-in', note: step === 'done' ? 'Ready' : connected ? 'Your choice' : 'Who gets in', state: step === 'done' ? 'done' : connected ? 'active' : 'waiting' },
    { title: 'Your panel', note: ready ? 'Running' : step === 'done' ? 'Starting' : 'Starts last', state: ready ? 'done' : step === 'done' ? 'active' : 'waiting' },
  ]
  const shell = (children: ReactNode) => (
    <Shell step={step} layers={layers} onDemo={step === 'done' ? undefined : onDemo}>
      {children}
    </Shell>
  )
  const errorBanner = error ? <Banner size="sm" variant="error" icon={<WarningCircleIcon weight="fill" />} title={error} /> : null
  const errors = findings.filter((f) => f.level === 'error').map((f) => `${f.message} ${f.fix ?? ''}`)
  const wide = 'w-full justify-center'
  const back = (to: Step, label: string) => (
    <Button variant="ghost" className="-ml-3 w-fit lg:absolute lg:-top-14" icon={<ArrowLeftIcon />} onClick={() => setStep(to)}>
      {label}
    </Button>
  )

  if (step === 'code')
    return shell(
      <>
        <Heading title="Enter your setup code">It proves this server is yours. The installer prints a link that carries it. Otherwise it is in the panel's log, in Coolify under Logs.</Heading>
        <form onSubmit={unlock} className="grid gap-5">
          <Input className="w-full font-mono tracking-wide" size="lg" label="Setup code" placeholder="ABCD-EFGH-JKLM" autoComplete="off" autoFocus value={code} onChange={(event) => setCode(event.target.value)} />
          {errorBanner}
          <Button type="submit" size="lg" variant="primary" className={wide} loading={pending} disabled={!code.trim()}>
            Continue
          </Button>
        </form>
      </>,
    )

  if (!current || step === 'checking')
    return shell(
      errorBanner ?? (
        <p className="flex items-center gap-3 text-kumo-subtle">
          <Loader size={18} /> Connecting to Coolify
        </p>
      ),
    )

  if (step === 'coolify')
    return shell(
      <>
        <Heading title="Connect Coolify">
          In Coolify, open <strong className="font-medium text-kumo-default">Keys & Tokens</strong> and create an API token with <code>read</code>, <code>read:sensitive</code>, <code>write</code> and <code>deploy</code>. The API has to be on under Settings.
        </Heading>
        <form onSubmit={testCoolify} className="grid gap-5">
          <Input className="w-full" label="Address" placeholder="http://coolify:8080" description="On the Coolify server, use http://coolify:8080. From another machine, use its https address." {...field('COOLIFY_API_URL')} />
          {locked('COOLIFY_API_URL') && <Fixed name="COOLIFY_API_URL" />}
          <SensitiveInput label="API token" autoComplete="off" description={secretHint('COOLIFY_TOKEN')} {...field('COOLIFY_TOKEN')} />
          {locked('COOLIFY_TOKEN') && <Fixed name="COOLIFY_TOKEN" />}
          {errorBanner}
          {coolify && (
            <div className="grid gap-3">
              {coolify.version !== null && (
                <Good>
                  Connected to Coolify {coolify.version}. {found ? `Convex found: ${coolify.convex.slice(0, 5).join(', ')}${found > 5 ? ` and ${found - 5} more` : ''}.` : 'It runs no Convex yet.'}
                </Good>
              )}
              <Problems items={coolify.problems} />
              {coolify.servers.length > 1 && !locked('COOLIFY_SERVER_UUID') && (
                <div className="grid gap-2 text-sm">
                  <p className="text-kumo-subtle">Put new instances on</p>
                  <Tabs
                    variant="segmented"
                    className="w-fit max-w-full"
                    value={values.COOLIFY_SERVER_UUID || coolify.servers[0].uuid}
                    onValueChange={(uuid) => setValues((v) => ({ ...v, COOLIFY_SERVER_UUID: String(uuid) }))}
                    tabs={coolify.servers.map((server) => ({ value: server.uuid, label: server.name || server.uuid }))}
                  />
                </div>
              )}
            </div>
          )}
          {coolify?.version ? (
            <div className="grid gap-2">
              <Button size="lg" variant="primary" className={wide} onClick={() => setStep('signin')}>
                Continue
              </Button>
              <Button type="submit" variant="ghost" className={wide} loading={pending}>
                Test again
              </Button>
            </div>
          ) : (
            <Button type="submit" size="lg" variant="primary" className={wide} loading={pending}>
              Connect
            </Button>
          )}
        </form>
      </>,
    )

  if (step === 'signin')
    return shell(
      <>
        <Heading title="How will you sign in?">One last choice, then Camberdock starts.</Heading>
        <form
          onSubmit={(event) => {
            void save(event)
          }}
          className="grid gap-6"
        >
          <fieldset className="grid gap-3">
            <legend className="sr-only">Way to sign in</legend>
            <Choice name="signin" checked={signin === 'password'} onChoose={() => chooseSignin('password')} title="A password" note={generate ? 'We make a strong one and show it to you next.' : 'One password for everyone who uses the panel.'}>
              {locked('PANEL_PASSWORD') ? (
                <Fixed name="PANEL_PASSWORD" />
              ) : (
                <div className="grid gap-3">
                  {!generate && <SensitiveInput label="Your password" description={secretHint('PANEL_PASSWORD') ?? 'At least 16 characters.'} autoComplete="new-password" {...field('PANEL_PASSWORD')} />}
                  <button type="button" onClick={() => setGenerate(!generate)} className="press w-fit rounded text-sm text-kumo-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-kumo-focus">
                    {generate ? 'Use my own instead' : 'Make one for me'}
                  </button>
                </div>
              )}
            </Choice>
            <Choice name="signin" checked={signin === 'access'} onChoose={() => chooseSignin('access')} title="Cloudflare Access" note="Everyone signs in as themselves. You need a domain on Cloudflare.">
              <div className="grid gap-4">
                {!byHand && <p className="text-sm text-pretty">Camberdock starts with a password and takes you to Cloudflare next. It makes the rest for you.</p>}
                {byHand && (
                  <>
                <Input className="w-full" label="Team domain" placeholder="myteam.cloudflareaccess.com" {...field('CF_ACCESS_TEAM_DOMAIN')} />
                <Input className="w-full" label="Application audience tag" placeholder="64 characters" {...field('CF_ACCESS_AUD')} />
                <Button className="w-fit" loading={pending} disabled={!values.CF_ACCESS_TEAM_DOMAIN} onClick={() => testAccess()}>
                  Check team domain
                </Button>
                {access && (access.ok ? <Good>{access.team} is ready to sign people in.</Good> : <Problems items={access.problems} />)}
                  </>
                )}
                <button type="button" onClick={() => setByHand(!byHand)} className="press w-fit rounded text-sm text-kumo-link outline-none hover:underline focus-visible:ring-2 focus-visible:ring-kumo-focus">
                  {byHand ? 'Let Camberdock make it' : 'I already have an Access application'}
                </button>
              </div>
            </Choice>
          </fieldset>
          {errors.length ? <Problems items={errors} /> : errorBanner}
          <div className="grid gap-2">
            <Button type="submit" size="lg" variant="primary" className={wide} loading={pending}>
              Start Camberdock
            </Button>
            <Button variant="ghost" className={wide} onClick={() => setStep('dns')}>
              DNS and storage options
            </Button>
          </div>
        </form>
      </>,
    )

  if (step === 'dns')
    return shell(
      <>
        {back('signin', 'Sign-in')}
        <Heading title="Let it manage DNS">Optional. With a Cloudflare token, Camberdock points each new instance's address at your server. Without one, instances get free addresses.</Heading>
        <form onSubmit={testCloudflare} className="grid gap-5">
          <SensitiveInput label="Cloudflare API token" autoComplete="off" description={secretHint('CLOUDFLARE_API_TOKEN') ?? 'Make it from the Edit zone DNS template, for the zones you will use.'} {...field('CLOUDFLARE_API_TOKEN')} />
          {locked('CLOUDFLARE_API_TOKEN') && <Fixed name="CLOUDFLARE_API_TOKEN" />}
          <Input className="w-full" label="An address you will use" placeholder="api.example.com" description="Only to check that the token covers it." value={hostname} onChange={(event) => setHostname(event.target.value)} />
          <Input className="w-full" label="Server IP" placeholder="Found automatically" {...field('SERVER_IP')} />
          <Switch label="Send traffic through Cloudflare" checked={(values.CLOUDFLARE_PROXIED ?? 'true') !== 'false'} disabled={locked('CLOUDFLARE_PROXIED')} onCheckedChange={(on) => setValues((v) => ({ ...v, CLOUDFLARE_PROXIED: on ? 'true' : 'false' }))} />
          {cloudflare && (
            <div className="grid gap-2">
              {cloudflare.zones.length > 0 && (
                <Good>
                  The token covers {cloudflare.zones.slice(0, 6).join(', ')}
                  {cloudflare.zones.length > 6 ? ` and ${cloudflare.zones.length - 6} more` : ''}.
                </Good>
              )}
              <Problems items={cloudflare.problems} />
            </div>
          )}
          {errorBanner}
          <div className="grid grid-cols-2 gap-3">
            <Button type="submit" size="lg" className={wide} loading={pending} disabled={!values.CLOUDFLARE_API_TOKEN && !current.secrets.CLOUDFLARE_API_TOKEN}>
              Test token
            </Button>
            <Button size="lg" variant="primary" className={wide} onClick={() => setStep('storage')}>
              {values.CLOUDFLARE_API_TOKEN || current.secrets.CLOUDFLARE_API_TOKEN ? 'Continue' : 'Skip'}
            </Button>
          </div>
        </form>
      </>,
    )

  if (step === 'storage') {
    const kind = values.INSTANCE_STORAGE || 'local'
    const choose = (value: string) => !locked('INSTANCE_STORAGE') && setValues((v) => ({ ...v, INSTANCE_STORAGE: value }))
    return shell(
      <>
        {back('dns', 'DNS')}
        <Heading title="Where should files live?">This is for new instances. Existing ones keep the storage they have.</Heading>
        <fieldset className="grid gap-3" disabled={locked('INSTANCE_STORAGE')}>
          <legend className="sr-only">Storage for new instances</legend>
          <Choice name="storage" checked={kind === 'local'} onChoose={() => choose('local')} title="On this server" note="Simplest. Nothing else to set up." />
          <Choice name="storage" checked={kind === 'r2'} onChoose={() => choose('r2')} title="Cloudflare R2" note="Reads its keys from Coolify's team variables." />
          <Choice name="storage" checked={kind === 's3'} onChoose={() => choose('s3')} title="S3" note="Reads its keys from Coolify's team variables." />
        </fieldset>
        {locked('INSTANCE_STORAGE') && <Fixed name="INSTANCE_STORAGE" />}
        {errorBanner}
        <Button size="lg" variant="primary" className={wide} loading={pending} onClick={() => review()}>
          Review
        </Button>
      </>,
    )
  }

  if (step === 'review') {
    const warnings = findings.filter((f) => f.level === 'warn')
    return shell(
      <>
        {back('storage', 'Storage')}
        <Heading title={errors.length ? 'Almost there' : 'Ready to start'}>{errors.length ? 'These need fixing before Camberdock can start.' : 'Everything Camberdock needs is set.'}</Heading>
        <Problems items={errors} />
        {warnings.length > 0 && (
          <ul className="grid gap-3 text-sm text-kumo-subtle">
            {warnings.map((f) => (
              <li key={f.key + f.message} className="flex gap-2">
                <WarningIcon weight="fill" className="mt-0.5 shrink-0 text-kumo-warning" />
                <span>
                  {f.message} {f.fix}
                </span>
              </li>
            ))}
          </ul>
        )}
        {errorBanner}
        <Button size="lg" variant="primary" className={wide} loading={pending} disabled={errors.length > 0} onClick={() => save()}>
          Start Camberdock
        </Button>
      </>,
    )
  }

  const toCloudflare = signin === 'access' && !byHand
  return shell(
    <>
      <Heading title={created ? 'Save your password' : 'You are all set'}>{created ? (toCloudflare ? 'You need it until you have signed in through Cloudflare once. You will not see it again.' : 'This is the only time you will see it. Put it in your password manager.') : 'Camberdock starts with the settings you chose.'}</Heading>
      {created && (
        <div className="grid gap-3 rounded-xl border border-kumo-line bg-kumo-base p-4">
          <code className="text-[1.0625rem] leading-relaxed break-all select-all">{created}</code>
          <Button
            className={wide}
            icon={copied ? <CheckIcon weight="bold" /> : <CopyIcon />}
            onClick={() =>
              navigator.clipboard?.writeText(created).then(
                () => setCopied(true),
                () => {},
              )
            }
          >
            <span aria-live="polite">{copied ? 'Copied' : 'Copy password'}</span>
          </Button>
        </div>
      )}
      <Button size="lg" variant="primary" className={wide} disabled={!ready} loading={!ready} onClick={() => {
          if (toCloudflare) location.hash = '#/setup/sign-in'
          location.reload()
        }}
      >
        {ready ? (toCloudflare ? 'Set up Cloudflare' : 'Open Camberdock') : 'Starting'}
        {ready && <ArrowRightIcon />}
      </Button>
    </>,
  )
}
