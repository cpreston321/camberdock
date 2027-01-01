import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { asksToSignIn, cloudflareAccess, parseEmails } from '../server/access/cloudflare'
import { writeRoute } from '../server/access/sign-in'
import { fakeWorld, removeTempDirs, startPanel, tempDir } from './panel-harness'

const TOKEN = 'cf-one-time-token-abcdefghijklmnop'
const TEAM = 'acme.cloudflareaccess.com'
const AUD = 'a'.repeat(64)
const IP = '203.0.113.7'
afterAll(removeTempDirs)

function fakeCloudflare() {
  const state = { team: TEAM as string | null, records: [] as any[], apps: [] as any[], providers: [{ id: 'i1', type: 'cloudflare' }] as any[], writes: [] as string[], refuse: '' }
  let ids = 0
  const ok = (result: unknown) => Response.json({ success: true, errors: [], result })
  const no = (status: number, message: string) => Response.json({ success: false, errors: [{ message }], result: null }, { status })
  const answer = async (req: Request) => {
    const url = new URL(req.url)
    const path = url.pathname.replace('/client/v4', '')
    if (req.headers.get('authorization') !== `Bearer ${TOKEN}`) return no(401, 'Invalid API Token')
    if (req.method !== 'GET') {
      if (state.refuse && path.includes(state.refuse)) return no(403, 'Forbidden')
      state.writes.push(`${req.method} ${path}`)
    }
    const body: any = req.method === 'GET' || req.method === 'DELETE' ? null : await req.json()
    if (path === '/zones') {
      const zones = [{ id: 'z1', name: 'example.com', account: { id: 'acc1', name: 'Acme' } }, { id: 'z2', name: 'eu.example.com', account: { id: 'acc1', name: 'Acme' } }]
      return ok(url.searchParams.has('name') ? zones.filter((zone) => zone.name === url.searchParams.get('name')) : zones)
    }
    if (path.endsWith('/access/organizations')) return state.team ? ok({ auth_domain: state.team }) : no(404, 'access.api.error.not_enabled')
    if (path.endsWith('/access/identity_providers')) return req.method === 'POST' ? (state.providers.push({ id: `i${++ids}`, ...body }), ok({})) : ok(state.providers)
    const app = path.match(/\/access\/apps(?:\/(\w+))?$/)
    if (app && req.method === 'GET') return ok(state.apps)
    if (app && req.method === 'POST') return state.apps.push({ id: `a${++ids}`, aud: body.name === 'Camberdock panel' ? AUD : 'b'.repeat(64), ...body }), ok(state.apps.at(-1))
    if (app && req.method === 'DELETE') return state.apps.splice(state.apps.findIndex((entry) => entry.id === app[1]), 1), ok({ id: app[1] })
    if (app) return ok(Object.assign(state.apps.find((entry) => entry.id === app[1]), body))
    if (path.includes('/dns_records')) {
      if (req.method === 'GET') return ok(state.records.filter((record) => record.name === url.searchParams.get('name')))
      if (req.method === 'POST') return state.records.push({ id: `r${++ids}`, ...body }), ok({})
      if (req.method === 'DELETE') return state.records.splice(state.records.findIndex((record) => path.endsWith(record.id)), 1), ok({})
      return ok(Object.assign(state.records.find((record) => path.endsWith(record.id)), body))
    }
    return no(404, 'nope')
  }
  return { state, answer, fetcher: (url: string, init?: RequestInit) => answer(new Request(url, init)) }
}

describe('making the Access application', () => {
  const api = 'https://cf.test/client/v4'
  const input = { host: 'panel.example.com', emails: ['a@example.com', 'b@example.org'], ip: IP }

  test('lists domains, and says where Zero Trust is still off', async () => {
    const { fetcher, state } = fakeCloudflare()
    expect((await cloudflareAccess(TOKEN, { api, fetcher }).connect()).domains.map((domain) => domain.name)).toEqual(['example.com', 'eu.example.com'])
    state.team = null
    expect(await cloudflareAccess(TOKEN, { api, fetcher }).connect()).toEqual({ domains: [], needsZeroTrust: [{ account: 'Acme', url: 'https://one.dash.cloudflare.com/acc1' }] })
    await expect(cloudflareAccess('x'.repeat(40), { api, fetcher }).connect()).rejects.toThrow('refused the token')
    expect(() => cloudflareAccess('short', { api, fetcher })).toThrow('does not look like')
  })

  test('a failed read of the Zero Trust team is not taken for Zero Trust being off', async () => {
    const fake = fakeCloudflare()
    for (const status of [429, 500]) {
      const fetcher = async (url: string, init?: RequestInit) =>
        url.endsWith('/access/organizations') ? Response.json({ success: false, errors: [{ message: 'try later' }] }, { status }) : fake.fetcher(url, init)
      await expect(cloudflareAccess(TOKEN, { api, fetcher }).connect()).rejects.toThrow('could not read your Zero Trust team: try later')
      await expect(cloudflareAccess(TOKEN, { api, fetcher }).protect(input)).rejects.toThrow('could not read your Zero Trust team')
    }
    expect(fake.state.writes).toEqual([])
  })

  test('makes the application, the open certificate path, emailed codes and a proxied record', async () => {
    const { fetcher, state } = fakeCloudflare()
    expect(await cloudflareAccess(TOKEN, { api, fetcher }).protect(input)).toEqual({ team: TEAM, aud: AUD, host: input.host, emails: input.emails })
    expect(state.apps.map((app) => [app.domain, app.policies[0].decision])).toEqual([['panel.example.com', 'allow'], ['panel.example.com/.well-known/acme-challenge', 'bypass']])
    expect(state.apps[0].policies[0].include).toEqual([{ email: { email: 'a@example.com' } }, { email: { email: 'b@example.org' } }])
    expect(state.providers.map((provider) => provider.type)).toEqual(['cloudflare', 'onetimepin'])
    expect(state.records).toMatchObject([{ type: 'A', name: 'panel.example.com', content: IP, proxied: true }])
  })

  test('running it again changes the people and adds nothing', async () => {
    const { fetcher, state } = fakeCloudflare()
    await cloudflareAccess(TOKEN, { api, fetcher }).protect(input)
    await cloudflareAccess(TOKEN, { api, fetcher }).protect({ ...input, emails: ['c@example.com'] })
    expect([state.apps.length, state.records.length, state.providers.length]).toEqual([2, 1, 2])
    expect(state.apps[0].policies[0].include).toEqual([{ email: { email: 'c@example.com' } }])
  })

  test('touches nothing when the address or the application belongs to something else', async () => {
    const { fetcher, state } = fakeCloudflare()
    state.records.push({ id: 'r9', type: 'A', name: input.host, content: '198.51.100.9', proxied: true })
    await expect(cloudflareAccess(TOKEN, { api, fetcher }).protect(input)).rejects.toThrow('already points somewhere else')
    state.records.length = 0
    state.apps.push({ id: 'a9', name: 'Payroll', domain: input.host })
    await expect(cloudflareAccess(TOKEN, { api, fetcher }).protect(input)).rejects.toThrow('called Payroll')
    await expect(cloudflareAccess(TOKEN, { api, fetcher }).protect({ ...input, host: 'panel.other.net' })).rejects.toThrow('sees no domain')
    expect(state.writes).toEqual([])
  })

  test('removing takes back only what it made', async () => {
    const { fetcher, state } = fakeCloudflare()
    state.apps.push({ id: 'a9', name: 'Payroll', domain: 'pay.example.com' }, { id: 'a8', name: 'Camberdock panel', domain: 'other.example.com' })
    const cf = cloudflareAccess(TOKEN, { api, fetcher })
    await cf.protect(input)
    expect(await cf.remove(input.host)).toEqual(['Access application Camberdock panel', 'Access application Camberdock panel certificates', 'DNS record panel.example.com'])
    expect(state.apps.map((app) => app.id)).toEqual(['a9', 'a8'])
    expect(state.records).toEqual([])
    expect(await cf.remove(input.host)).toEqual([])
    // A record someone made themselves has no note from the panel, and stays.
    state.records.push({ id: 'r9', type: 'A', name: input.host, content: IP, proxied: true })
    await cf.protect(input)
    await cf.remove(input.host)
    expect(state.records.map((record) => record.id)).toEqual(['r9'])
  })

  test('names the missing permission', async () => {
    const { fetcher, state } = fakeCloudflare()
    state.refuse = '/dns_records'
    await expect(cloudflareAccess(TOKEN, { api, fetcher }).protect(input)).rejects.toThrow('may not add the DNS record')
  })

  test('reads addresses and refuses what is not one', () => {
    expect(parseEmails(' A@Example.com, b@example.org\na@example.com ')).toEqual(['a@example.com', 'b@example.org'])
    expect(() => parseEmails('')).toThrow('Enter the email')
    expect(() => parseEmails('a@example.com, nope')).toThrow('nope is not')
  })

  test('knows a sign-in page of this team from any other redirect', async () => {
    const to = (location: string) => async () => new Response(null, { status: 302, headers: { location } })
    expect(await asksToSignIn('panel.example.com', TEAM, to(`https://${TEAM}/cdn-cgi/access/login/panel.example.com`))).toBe(true)
    expect(await asksToSignIn('panel.example.com', TEAM, to(`https://evil.example/${TEAM}`))).toBe(false)
    expect(await asksToSignIn('panel.example.com', TEAM, async () => new Response('ok'))).toBe(false)
  })
})

describe('from the password to Access', () => {
  const world = fakeWorld()
  const cloudflare = fakeCloudflare()
  let keys: CryptoKeyPair
  let certs: ReturnType<typeof Bun.serve>
  let panel: Awaited<ReturnType<typeof startPanel>>
  let dataDir: string
  let route: string
  const b64 = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url')
  async function signed(email: string | null, aud = AUD) {
    const text = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64({ iss: `https://${TEAM}`, aud: [aud], exp: Date.now() / 1000 + 600, ...(email ? { email } : { common_name: 'robot' }) })}`
    return `${text}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keys.privateKey, Buffer.from(text))).toString('base64url')}`
  }
  const viaAccess = async (path: string, email: string | null, aud?: string) => {
    const res = await fetch(`${panel.url}/api${path}`, { headers: { 'cf-access-jwt-assertion': await signed(email, aud) } })
    return { status: res.status, body: (await res.json()) as any }
  }
  const env = () => ({ CLOUDFLARE_API_URL: `${certs.url}client/v4`, CF_ACCESS_CERTS_URL: `${certs.url}certs`, SERVER_IP: IP, PANEL_ROUTE_FILE: route, INSTANCE_STORAGE: 'local' })

  beforeAll(async () => {
    keys = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
    certs = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (new URL(req.url).pathname === '/certs' ? Response.json({ keys: [jwk] }) : cloudflare.answer(req)) })
    dataDir = await tempDir()
    route = join(dataDir, 'route.yaml')
    await writeFile(route, '# empty\n')
    panel = await startPanel(world, env(), dataDir)
  })
  afterAll(async () => {
    await panel.stop()
    world.server.stop(true)
    certs.stop(true)
  })

  test('an Access token means nothing before it is set up', async () => {
    expect((await viaAccess('/state', 'a@example.com')).status).toBe(401)
    expect((await panel.api('GET', '/access')).body).toMatchObject({ state: 'off', canMove: true })
  })

  test('sets it up, writes its route and keeps the password working', async () => {
    expect((await panel.api('POST', '/access/protect', { token: TOKEN, host: 'panel.example.com', emails: 'a@example.com' })).body).toEqual({ state: 'trial', host: 'panel.example.com' })
    expect(await readFile(route, 'utf8')).toContain('Host(`panel.example.com`)')
    expect((await panel.api('GET', '/state')).status).toBe(200)
    expect((await stat(join(dataDir, 'access.json'))).mode & 0o777).toBe(0o600)
    for (const file of ['access.json', 'audit.jsonl', 'events.jsonl']) expect(await readFile(join(dataDir, file), 'utf8').catch(() => '')).not.toContain(TOKEN)
  })

  test('another application or a service token does not end the password', async () => {
    expect((await viaAccess('/auth', 'a@example.com', 'c'.repeat(64))).body.mode).toBe('password')
    expect((await viaAccess('/auth', null)).body.mode).toBe('password')
    expect((await panel.api('GET', '/state')).status).toBe(200)
  })

  test('the first real sign-in ends it, also after a restart', async () => {
    expect((await viaAccess('/auth', 'a@example.com')).body).toEqual({ mode: 'access', address: 'https://panel.example.com' })
    expect((await viaAccess('/state', 'a@example.com')).body.user).toBe('a@example.com')
    expect((await panel.api('GET', '/state')).status).toBe(401)
    expect((await viaAccess('/access/protect', 'a@example.com')).status).toBe(409)
    await panel.stop()
    // As after installing again: the file for the proxy is empty.
    await writeFile(route, '# empty\n')
    panel = await startPanel(world, env(), dataDir)
    expect(await readFile(route, 'utf8')).toContain('Host(`panel.example.com`)')
    expect((await panel.api('GET', '/state')).status).toBe(401)
    expect((await viaAccess('/state', 'a@example.com')).status).toBe(200)
  }, 30_000)

  test('ends a live stream after a while, so someone removed at Cloudflare cannot keep watching', async () => {
    await panel.stop()
    panel = await startPanel(world, { ...env(), STREAM_MINUTES: '0.01' }, dataDir)
    const at = Date.now()
    const res = await fetch(`${panel.url}/api/stream`, { headers: { 'cf-access-jwt-assertion': await signed('a@example.com') }, signal: AbortSignal.timeout(8000) })
    expect(await res.text()).toContain('data: ')
    expect(Date.now() - at).toBeGreaterThan(500)
  }, 30_000)

  test('a damaged file stops the start instead of bringing the password back', async () => {
    await panel.stop()
    const good = await readFile(join(dataDir, 'access.json'), 'utf8')
    await writeFile(join(dataDir, 'access.json'), '{')
    const proc = Bun.spawn(['bun', '-e', "await import('./server/config.ts')"], { cwd: join(import.meta.dir, '..'), stdout: 'ignore', stderr: 'pipe', env: { PATH: process.env.PATH!, DATA_DIR: dataDir, COOLIFY_API_URL: 'http://c', COOLIFY_TOKEN: 't', PANEL_PASSWORD: 'p'.repeat(20) } })
    expect(await proc.exited).not.toBe(0)
    expect(await new Response(proc.stderr).text()).toContain('cannot be read')
    await writeFile(join(dataDir, 'access.json'), good)
    panel = await startPanel(world, env(), dataDir)
  }, 30_000)
})

test('the route file takes host names only', async () => {
  const file = join(await tempDir(), 'r.yaml')
  await writeFile(file, '')
  expect(() => writeRoute(file, 'a.com`) || Host(`b.com')).toThrow()
  writeRoute(file, null)
  expect(await readFile(file, 'utf8')).toStartWith('#')
})
