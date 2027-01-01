import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { probeAccess, probeCloudflare, probeCoolify } from '../server/setup/probes'
import { applySaved, parseEnvFile, readSaved, serializeEnvFile, setupFile, writeSaved } from '../server/setup/store'
import { hasErrors, validateEnv } from '../server/setup/validate'
import { createWizard } from '../server/setup/wizard'
import { startServer } from './spawn'

const root = join(import.meta.dir, '..')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const dirs: string[] = []
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'camberdock-setup-'))
  dirs.push(dir)
  return dir
}
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const GOOD = { COOLIFY_API_URL: 'http://coolify:8080', COOLIFY_TOKEN: 'tok', PANEL_PASSWORD: 'a'.repeat(16) }
const TOKEN = 'coolify-secret-token-value'
const CF_TOKEN = 'cloudflare-secret-token-value'

describe('validateEnv', () => {
  test('accepts a minimal password setup and flags missing pieces', () => {
    expect(hasErrors(validateEnv(GOOD))).toBe(false)
    expect(validateEnv({}).filter((f) => f.level === 'error').map((f) => f.key)).toEqual(['COOLIFY_API_URL', 'COOLIFY_TOKEN', 'PANEL_PASSWORD'])
    expect(validateEnv({ ...GOOD, PANEL_PASSWORD: 'short' }).some((f) => f.key === 'PANEL_PASSWORD' && f.level === 'error')).toBe(true)
  })

  test('never quotes a value in a finding', () => {
    const env = { COOLIFY_API_URL: 'ftp://user:hunter2-secret@x', COOLIFY_TOKEN: TOKEN, PANEL_PASSWORD: 'hunter2-secret', CF_ACCESS_AUD: 'hunter2-secret-aud' }
    const text = JSON.stringify(validateEnv(env))
    for (const value of Object.values(env)) expect(text).not.toContain(value)
  })

  // The wizard must never accept settings the panel then refuses at start, or a saved setup would crash-loop.
  const cases: Record<string, Record<string, string>> = {
    good: GOOD,
    empty: {},
    'no token': { ...GOOD, COOLIFY_TOKEN: '' },
    'short password': { ...GOOD, PANEL_PASSWORD: 'x'.repeat(15) },
    'access without password': { COOLIFY_API_URL: 'http://c', COOLIFY_TOKEN: 't', CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'a'.repeat(64) },
    'half access': { ...GOOD, CF_ACCESS_TEAM_DOMAIN: 'team' },
    'access and oidc': { ...GOOD, CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'x', OIDC_ISSUER: 'https://i' },
    'partial oidc': { ...GOOD, OIDC_ISSUER: 'https://i' },
    'oidc over http': { COOLIFY_API_URL: 'http://c', COOLIFY_TOKEN: 't', OIDC_ISSUER: 'http://i', OIDC_AUDIENCE: 'a', OIDC_JWKS_URL: 'https://j', OIDC_SUBJECTS: 's' },
    'bad storage': { ...GOOD, INSTANCE_STORAGE: 'nfs' },
    'bad concurrency': { ...GOOD, CHECK_CONCURRENCY: '0' },
    'bad interval': { ...GOOD, CHECK_INTERVAL_SECONDS: 'soon' },
    'bad refresh': { ...GOOD, COOLIFY_REFRESH_SECONDS: '-1' },
  }
  for (const [name, env] of Object.entries(cases))
    test(`agrees with server/config.ts: ${name}`, async () => {
      const proc = Bun.spawn(['bun', '-e', "await import('./server/config.ts')"], { cwd: root, stdout: 'ignore', stderr: 'ignore', env: { PATH: process.env.PATH!, DATA_DIR: join(tmpdir(), 'none'), ...env } })
      const failed = (await proc.exited) !== 0
      expect(hasErrors(validateEnv(env))).toBe(failed)
    })
})

// install.sh and Compose only hand the panel what these lists name.
test('the Compose files pass the tuning settings on to the panel', async () => {
  for (const file of ['docker-compose.yaml', 'compose.coolify-database.yaml', 'compose.standalone.yml']) {
    const { services } = Bun.YAML.parse(await Bun.file(join(root, file)).text()) as any
    for (const key of ['LOG_CHECK_SECONDS', 'GIT_POLL_SECONDS', 'METRIC_EVERY_SECONDS', 'UPDATE_CHECK_HOURS', 'STORAGE_QUIET_DAYS', 'BACKEND_CONTAINER_TEMPLATE'])
      expect(services.panel.environment).toContain(`${key}=\${${key}:-}`)
  }
})

describe('saved setup file', () => {
  test('round-trips, ignores unknown keys and is private', async () => {
    const dir = await tempDir()
    writeSaved(dir, { COOLIFY_TOKEN: 'a b"c', PANEL_PASSWORD: 'p'.repeat(20), INSTANCE_STORAGE: 'local' })
    expect(readSaved(dir)).toEqual({ COOLIFY_TOKEN: 'a b"c', PANEL_PASSWORD: 'p'.repeat(20), INSTANCE_STORAGE: 'local' })
    expect((await stat(setupFile(dir))).mode & 0o777).toBe(0o600)
    expect(parseEnvFile('PATH=/evil\nDATA_DIR=/x\nCOOLIFY_TOKEN=t\n')).toEqual({ COOLIFY_TOKEN: 't' })
    expect(() => serializeEnvFile({ COOLIFY_TOKEN: 'a\nPATH=/evil' })).toThrow()
  })

  test('never overrides the environment', () => {
    const env: Record<string, string | undefined> = { COOLIFY_TOKEN: 'from-env', PANEL_PASSWORD: '' }
    expect(applySaved(env, { COOLIFY_TOKEN: 'saved', PANEL_PASSWORD: 'saved-password-123' })).toEqual(['PANEL_PASSWORD'])
    expect(env.COOLIFY_TOKEN).toBe('from-env')
  })
})

type Seen = { url: string; init?: RequestInit }
function fakeFetch(routes: Record<string, (init?: RequestInit) => Response>) {
  const seen: Seen[] = []
  const fetcher = async (url: string, init?: RequestInit) => {
    seen.push({ url, init })
    const path = new URL(url).pathname + new URL(url).search
    const route = Object.entries(routes).find(([prefix]) => path.startsWith(prefix))
    if (!route) return new Response('nope', { status: 404 })
    return route[1](init)
  }
  return { fetcher, seen }
}
const authed = (token: string, body: unknown) => (init?: RequestInit) =>
  new Headers(init?.headers).get('authorization') === `Bearer ${token}` ? Response.json(body) : new Response('{"message":"Unauthenticated."}', { status: 401 })

const coolifyRoutes = (sensitive = true) => ({
  '/api/v1/version': authed(TOKEN, '4.0.0-beta.400'),
  '/api/v1/servers': authed(TOKEN, [{ uuid: 'srv1', name: 'main', ip: '10.0.0.2' }, { uuid: 'srv2', name: 'spare', ip: '10.0.0.3' }]),
  '/api/v1/services/svc1/envs': authed(TOKEN, sensitive ? [{ key: 'INSTANCE_SECRET', value: 'zzz' }] : [{ key: 'INSTANCE_SECRET' }]),
  '/api/v1/services': authed(TOKEN, [{ uuid: 'svc1', name: 'Atlas', applications: [{ image: 'ghcr.io/get-convex/convex-backend:latest' }] }, { uuid: 'svc2', name: 'Blog', applications: [{ image: 'ghost' }] }]),
})

describe('probes', () => {
  test('Coolify: reports version, servers and Convex services, without following redirects', async () => {
    const { fetcher, seen } = fakeFetch(coolifyRoutes())
    const result = await probeCoolify('http://coolify:8080/api/v1/', TOKEN, fetcher)
    expect(result).toMatchObject({ ok: true, version: '4.0.0-beta.400', services: 2, convex: ['Atlas'], sensitive: true })
    expect(result.servers.map((s) => s.uuid)).toEqual(['srv1', 'srv2'])
    expect(seen.every((call) => call.init?.redirect === 'manual')).toBe(true)
    expect(JSON.stringify(result)).not.toContain(TOKEN)
  })

  test('Coolify: explains a refused token, a redirect and hidden secrets', async () => {
    expect((await probeCoolify('http://c', 'wrong', fakeFetch(coolifyRoutes()).fetcher)).problems[0]).toContain('refused the token')
    const redirect = fakeFetch({ '/api/v1/version': () => new Response(null, { status: 301, headers: { location: 'https://evil.example' } }) })
    expect((await probeCoolify('http://c', TOKEN, redirect.fetcher)).problems[0]).toContain('redirects')
    expect(redirect.seen).toHaveLength(1)
    const hidden = await probeCoolify('http://c', TOKEN, fakeFetch(coolifyRoutes(false)).fetcher)
    expect(hidden.sensitive).toBe(false)
    expect(hidden.problems.join()).toContain('read:sensitive')
    expect((await probeCoolify('http://user:pw@c', TOKEN, fakeFetch({}).fetcher)).problems[0]).toContain('without a user name')
  })

  test('Cloudflare: lists zones and checks a hostname is covered', async () => {
    const { fetcher } = fakeFetch({ '/client/v4/zones': authed(CF_TOKEN, { success: true, result: [{ name: 'example.com' }] }) })
    expect(await probeCloudflare(CF_TOKEN, 'api.example.com', 'https://cf.test/client/v4', fetcher)).toEqual({ ok: true, zones: ['example.com'], covers: true, problems: [] })
    const other = await probeCloudflare(CF_TOKEN, 'api.other.org', 'https://cf.test/client/v4', fetcher)
    expect(other.covers).toBe(false)
    expect((await probeCloudflare('bad', '', 'https://cf.test/client/v4', fetcher)).problems[0]).toContain('refused')
  })

  test('Access: normalizes the team and checks for signing keys', async () => {
    const { fetcher, seen } = fakeFetch({ '/cdn-cgi/access/certs': () => Response.json({ keys: [{ kid: '1' }] }) })
    expect(await probeAccess('MyTeam', fetcher)).toEqual({ ok: true, team: 'myteam.cloudflareaccess.com', problems: [] })
    expect(seen[0].url).toBe('https://myteam.cloudflareaccess.com/cdn-cgi/access/certs')
    expect((await probeAccess('not a domain!', fetcher)).ok).toBe(false)
  })
})

describe('wizard API', () => {
  const CODE = 'ABCD-EFGH-JKLM'
  async function wizard(env: Record<string, string | undefined> = {}, locked: string[] = []) {
    const dataDir = await tempDir()
    let saved = 0
    const w = createWizard({ env, dataDir, code: CODE, publicDir: join(dataDir, 'public'), locked: new Set(locked), onSaved: () => saved++, fetcher: fakeFetch(coolifyRoutes()).fetcher, demoStepMs: 1 })
    const call = async (method: string, path: string, body?: unknown, code = CODE) => {
      const res = await w.fetch(new Request(`http://panel${path}`, { method, headers: { 'x-setup-code': code, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
      return { status: res.status, body: (await res.json().catch(() => null)) as any }
    }
    return { w, call, dataDir, env, saved: () => saved }
  }

  test('answers health and auth in setup mode, and needs the setup code for everything else', async () => {
    const { call } = await wizard()
    expect((await call('GET', '/health')).body).toEqual({ ok: true, setup: true })
    expect((await call('GET', '/api/auth')).body).toEqual({ mode: 'setup' })
    expect((await call('GET', '/api/setup/status', undefined, '')).status).toBe(200)
    expect((await call('GET', '/api/setup/current', undefined, 'WRONG')).status).toBe(401)
    expect((await call('POST', '/api/setup/coolify', { url: 'http://c', token: TOKEN }, '')).status).toBe(401)
    expect((await call('GET', '/api/setup/current', undefined, CODE.toLowerCase())).status).toBe(200)
  })

  test('locks out after ten wrong codes', async () => {
    const { call } = await wizard()
    for (let i = 0; i < 10; i++) expect((await call('POST', '/api/setup/unlock', {}, `bad-${i}`)).status).toBe(401)
    expect((await call('POST', '/api/setup/unlock', {})).status).toBe(429)
  })

  test('refuses cross-site writes', async () => {
    const { w } = await wizard()
    const res = await w.fetch(new Request('http://panel/api/setup/save', { method: 'POST', headers: { 'x-setup-code': CODE, 'sec-fetch-site': 'cross-site' }, body: '{}' }))
    expect(res.status).toBe(403)
  })

  test('shows which secrets are set without their values', async () => {
    const { call } = await wizard({ COOLIFY_API_URL: 'http://coolify:8080', COOLIFY_TOKEN: TOKEN, CLOUDFLARE_API_TOKEN: CF_TOKEN }, ['COOLIFY_API_URL', 'COOLIFY_TOKEN'])
    const { body } = await call('GET', '/api/setup/current')
    expect(body.values).toEqual({ COOLIFY_API_URL: 'http://coolify:8080' })
    expect(body.secrets).toEqual({ COOLIFY_TOKEN: true, PANEL_PASSWORD: false, CLOUDFLARE_API_TOKEN: true })
    expect(body.locked).toEqual(['COOLIFY_API_URL', 'COOLIFY_TOKEN'])
    expect(JSON.stringify(body)).not.toContain(TOKEN)
    expect(JSON.stringify(body)).not.toContain(CF_TOKEN)
  })

  test('tests Coolify with the token already set, but only at its own address', async () => {
    const { call } = await wizard({ COOLIFY_API_URL: 'http://coolify:8080', COOLIFY_TOKEN: TOKEN })
    expect((await call('POST', '/api/setup/coolify', { url: 'http://coolify:8080/' })).body.ok).toBe(true)
    expect((await call('POST', '/api/setup/coolify', { url: 'https://elsewhere.example' })).status).toBe(400)
    expect((await call('POST', '/api/setup/coolify', { url: 'https://elsewhere.example', token: 'typed' })).status).toBe(200)
  })

  test('saving a changed address cannot redirect a stored Coolify token', async () => {
    for (const locked of [[], ['COOLIFY_TOKEN']]) {
      const { call, saved } = await wizard({ COOLIFY_API_URL: 'http://coolify:8080', COOLIFY_TOKEN: TOKEN }, locked)
      const values = { COOLIFY_API_URL: 'https://elsewhere.example', COOLIFY_TOKEN: locked.length ? 'ignored' : '' }
      expect((await call('POST', '/api/setup/save', { values, generatePassword: true })).status).toBe(400)
      expect(saved()).toBe(0)
    }
  })

  test('refuses to save an incomplete setup', async () => {
    const { call, dataDir, saved } = await wizard()
    const res = await call('POST', '/api/setup/save', { values: { COOLIFY_API_URL: 'http://coolify:8080' } })
    expect(res.status).toBe(400)
    expect(res.body.findings.map((f: any) => f.key)).toContain('COOLIFY_TOKEN')
    expect(await Bun.file(setupFile(dataDir)).exists()).toBe(false)
    expect(saved()).toBe(0)
  })

  test('saves privately, generates a password once, and keeps locked keys', async () => {
    const { call, dataDir, env, saved } = await wizard({ COOLIFY_API_URL: 'http://coolify:8080' }, ['COOLIFY_API_URL'])
    const res = await call('POST', '/api/setup/save', { values: { COOLIFY_API_URL: 'http://attacker.example', COOLIFY_TOKEN: TOKEN, INSTANCE_STORAGE: 'local', NODE_OPTIONS: '--evil' }, generatePassword: true })
    expect(res.status).toBe(200)
    expect(res.body.password).toHaveLength(32)
    expect(saved()).toBe(1)
    const file = await readFile(setupFile(dataDir), 'utf8')
    expect(file).toContain(`COOLIFY_TOKEN=${TOKEN}`)
    expect(file).toContain(`PANEL_PASSWORD=${res.body.password}`)
    expect(file).not.toContain('attacker')
    expect(file).not.toContain('NODE_OPTIONS')
    expect((await stat(setupFile(dataDir))).mode & 0o777).toBe(0o600)
    expect(env.COOLIFY_API_URL).toBe('http://coolify:8080')
    expect(env.PANEL_PASSWORD).toBe(res.body.password)
    expect((await call('POST', '/api/setup/save', { values: {} })).status).toBe(409)
    expect((await call('GET', '/api/auth')).body).toEqual({ mode: 'starting' })
  })

  test('serves the simulated fleet before setup, so the panel can be explored', async () => {
    const { call, w } = await wizard()
    const state = (await call('GET', '/api/state')).body
    expect(state.demo).toBe(true)
    expect(state.instances.length).toBeGreaterThan(0)
    w.stop()
  })
})

describe('first run of the panel process', () => {
  // A fake Coolify that the panel can start against after setup.
  const coolify = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return new Response('{}', { status: 401 })
      const path = new URL(req.url).pathname
      if (path === '/api/v1/version') return Response.json('4.0.0')
      return Response.json([])
    },
  })
  afterAll(() => coolify.stop(true))

  test('serves the wizard instead of crashing, then starts the panel on the same port', async () => {
    const data = await tempDir()
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    const port = probe.port
    probe.stop(true)
    const proc = Bun.spawn(['bun', 'server.ts'], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
      env: { PATH: process.env.PATH!, PORT: String(port), DATA_DIR: data, SETUP_CODE: 'TEST-CODE-1234', DOCKER_SOCKET: '/nonexistent', DASHBOARD_PORT: '0', BACKUP_HOUR: 'off', CHECK_INTERVAL_SECONDS: '60' },
    })
    const output = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const url = `http://127.0.0.1:${port}`
    try {
      for (let i = 0; i < 100; i++) if (await fetch(`${url}/health`).then((r) => r.ok, () => false)) break; else await sleep(100)
      expect(await (await fetch(`${url}/api/auth`)).json()).toEqual({ mode: 'setup' })
      const headers = { 'x-setup-code': 'TEST-CODE-1234', 'content-type': 'application/json' }
      const save = await fetch(`${url}/api/setup/save`, { method: 'POST', headers, body: JSON.stringify({ values: { COOLIFY_API_URL: `http://127.0.0.1:${coolify.port}`, COOLIFY_TOKEN: TOKEN }, generatePassword: true }) })
      expect(save.status).toBe(200)
      const { password } = (await save.json()) as { password: string }
      let mode = ''
      for (let i = 0; i < 100 && mode !== 'password'; i++) {
        await sleep(100)
        mode = await fetch(`${url}/api/auth`).then((r) => r.json()).then((b: any) => b.mode, () => '')
      }
      expect(mode).toBe('password')
      expect((await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${password}` } })).status).toBe(200)
      expect((await fetch(`${url}/api/state`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401)
    } finally {
      proc.kill()
      await proc.exited
    }
    const [out, err] = await output
    expect(out + err).not.toContain(TOKEN)
    expect(out).not.toContain('TEST-CODE-1234')
  }, 30_000)

  test('a configured install never sees the wizard, and its environment beats the saved file', async () => {
    const data = await tempDir()
    await writeFile(join(data, 'setup.env'), `PANEL_PASSWORD=${'f'.repeat(20)}\n`)
    const { url, proc } = await startServer({
      DATA_DIR: data, COOLIFY_API_URL: `http://127.0.0.1:${coolify.port}`, COOLIFY_TOKEN: TOKEN, PANEL_PASSWORD: 'e'.repeat(20), DOCKER_SOCKET: '/nonexistent', DASHBOARD_PORT: '0', BACKUP_HOUR: 'off',
    }, 'ignore')
    try {
      expect(await (await fetch(`${url}/api/auth`)).json()).toEqual({ mode: 'password' })
      expect((await fetch(`${url}/api/setup/status`)).status).not.toBe(200)
      expect((await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${'e'.repeat(20)}` } })).status).toBe(200)
      expect((await fetch(`${url}/api/state`, { headers: { authorization: `Bearer ${'f'.repeat(20)}` } })).status).toBe(401)
    } finally {
      proc.kill()
      await proc.exited
    }
  }, 30_000)
})
