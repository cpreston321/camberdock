import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { Server } from 'bun'
import { callerOf, createGuesses, fromOwnPage } from '../auth/guard'
import { createDemo, type Demo } from '../demo/fleet'
import { normalizeTeam, probeAccess, probeCloudflare, probeCoolify } from './probes'
import { serveStatic } from './static'
import { readSaved, setupFile, writeSaved } from './store'
import { hasErrors, normalizeCoolifyUrl, SECRET_KEYS, SETUP_KEYS, validateEnv, type Env } from './validate'

type Fetch = (input: string, init?: RequestInit) => Promise<Response>
export type WizardOptions = {
  env: Env
  dataDir: string
  code: string
  publicDir: string
  // Keys the deployment's own environment sets. The wizard shows them as fixed and never overwrites them.
  locked: ReadonlySet<string>
  onSaved: () => void
  fetcher?: Fetch
  cloudflareApi?: string
  demoStepMs?: number
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const digest = (value: string) => createHash('sha256').update(value).digest()

export function newSetupCode() {
  const raw = randomBytes(9).toString('base64url').toUpperCase().replace(/[^A-Z0-9]/g, 'X')
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`
}

export function createWizard(options: WizardOptions) {
  const { env, dataDir, locked } = options
  const fetcher = options.fetcher ?? fetch
  const wanted = digest(options.code)
  const guesses = createGuesses()
  let demo: Demo | null = null
  let saved = false

  const codeOk = (req: Request) => {
    const given = req.headers.get('x-setup-code') ?? ''
    return given.length > 0 && timingSafeEqual(digest(given.trim().toUpperCase()), wanted)
  }

  const current = () => {
    const values: Record<string, string> = {}
    const secrets: Record<string, boolean> = {}
    for (const key of SETUP_KEYS) {
      if (SECRET_KEYS.has(key)) secrets[key] = Boolean(env[key])
      else if (env[key]) values[key] = env[key]!
    }
    return { values, secrets, locked: SETUP_KEYS.filter((key) => locked.has(key)), findings: validateEnv(env), savedFile: existsSync(setupFile(dataDir)) }
  }

  // Submitted values on top of what is in effect now. An empty secret keeps the one already set.
  const merge = (submitted: Record<string, unknown>) => {
    const changes: Record<string, string> = {}
    for (const key of SETUP_KEYS) {
      if (!(key in submitted) || locked.has(key)) continue
      const value = String(submitted[key] ?? '').trim()
      if (SECRET_KEYS.has(key) && !value) continue
      changes[key] = key === 'COOLIFY_API_URL' ? normalizeCoolifyUrl(value) : key === 'CF_ACCESS_TEAM_DOMAIN' && value ? normalizeTeam(value) : value
    }
    return { changes, merged: { ...env, ...changes } as Env }
  }

  async function setupApi(req: Request, path: string, caller: string): Promise<Response> {
    if (path === 'status' && req.method === 'GET') return json({ setup: true, saved })
    if (guesses.blocked(caller)) return json({ error: 'Too many wrong setup codes. Wait a minute.' }, 429)
    if (!codeOk(req)) {
      if (req.headers.get('x-setup-code')) guesses.miss(caller)
      return json({ error: 'Wrong setup code. It is printed in the panel log when setup starts.' }, 401)
    }
    if (saved) return json({ error: 'Setup is already saved. The panel is starting.' }, 409)
    const body: any = req.method === 'POST' ? await req.json().catch(() => ({})) : {}
    if (saved) return json({ error: 'Setup is already saved.' }, 409)
    if (!body || typeof body !== 'object' || (body.values != null && typeof body.values !== 'object')) return json({ error: 'Invalid setup form.' }, 400)
    if (path === 'unlock' && req.method === 'POST') return json({ ok: true })
    if (path === 'current' && req.method === 'GET') return json(current())
    if (path === 'coolify' && req.method === 'POST') {
      const url = locked.has('COOLIFY_API_URL') || !body.url ? (env.COOLIFY_API_URL ?? '') : String(body.url)
      const stored = locked.has('COOLIFY_TOKEN') || !body.token
      // A token already set only goes to the address it was set for, never to one typed here.
      if (stored && env.COOLIFY_TOKEN && normalizeCoolifyUrl(url) !== normalizeCoolifyUrl(env.COOLIFY_API_URL ?? ''))
        return json({ error: 'Enter the token again to test a different address.' }, 400)
      return json(await probeCoolify(url, stored ? (env.COOLIFY_TOKEN ?? '') : String(body.token), fetcher))
    }
    if (path === 'cloudflare' && req.method === 'POST') {
      const token = locked.has('CLOUDFLARE_API_TOKEN') || !body.token ? (env.CLOUDFLARE_API_TOKEN ?? '') : String(body.token)
      return json(await probeCloudflare(token, String(body.hostname ?? ''), options.cloudflareApi, fetcher))
    }
    if (path === 'access' && req.method === 'POST') return json(await probeAccess(String(body.team ?? ''), fetcher))
    if (path === 'validate' && req.method === 'POST') return json({ findings: validateEnv(merge(body.values ?? {}).merged) })
    if (path === 'save' && req.method === 'POST') {
      const { changes, merged } = merge(body.values ?? {})
      if (env.COOLIFY_TOKEN && !changes.COOLIFY_TOKEN && normalizeCoolifyUrl(merged.COOLIFY_API_URL ?? '') !== normalizeCoolifyUrl(env.COOLIFY_API_URL ?? ''))
        return json({ error: 'Changing the Coolify address requires a new token. If the token is locked, set the address in the deployment too.' }, 400)
      const accessOn = Boolean(merged.CF_ACCESS_TEAM_DOMAIN || merged.CF_ACCESS_AUD || merged.OIDC_ISSUER)
      let generated: string | null = null
      if (body.generatePassword === true && !accessOn && !locked.has('PANEL_PASSWORD')) {
        generated = randomBytes(24).toString('base64url')
        changes.PANEL_PASSWORD = merged.PANEL_PASSWORD = generated
      }
      const findings = validateEnv(merged)
      if (hasErrors(findings)) return json({ error: 'Some settings still need attention.', findings }, 400)
      try {
        writeSaved(dataDir, { ...readSaved(dataDir), ...changes })
      } catch (error) {
        return json({ error: `Could not save the settings in the data volume: ${(error as NodeJS.ErrnoException).code ?? 'write failed'}` }, 500)
      }
      Object.assign(env, changes)
      saved = true
      options.onSaved()
      // The generated password is returned once, here, and never again.
      return json({ ok: true, password: generated, findings })
    }
    return json({ error: 'Not found' }, 404)
  }

  async function fetchHandler(req: Request, server?: Server<unknown>): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === '/health') return json({ ok: true, setup: true })
    if (url.pathname.startsWith('/.well-known/')) return new Response('Not found', { status: 404 })
    if (!url.pathname.startsWith('/api/')) return serveStatic(options.publicDir, url.pathname, req.headers.get('accept-encoding'))
    if (!fromOwnPage(req)) return json({ error: 'Cross-site request refused' }, 403)
    if (url.pathname === '/api/auth') return json({ mode: saved ? 'starting' : 'setup' })
    if (url.pathname.startsWith('/api/setup/')) return setupApi(req, url.pathname.slice('/api/setup/'.length), callerOf(req, server))
    // Before setup the rest of the API is the simulated fleet, so the panel can be explored first.
    demo ??= createDemo({ stepMs: options.demoStepMs })
    return demo.handle(req)
  }

  return {
    fetch: fetchHandler,
    stop: () => demo?.stop(),
  }
}
