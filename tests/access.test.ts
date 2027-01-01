import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allowed, parseTeamRoles, requiredRole, roleFor } from '../server/access/roles'
import { parseScopes, ROLE_SCOPES } from '../server/access/scopes'
import { parseExpiry, TokenStore } from '../server/access/tokens'
import { buildStatus, parseStatusConfig, renderStatus } from '../server/public/status'
import { v1Client } from '../shared/v1-client'
import { startServer } from './spawn'

const root = join(import.meta.dir, '..')
const PASSWORD = 'test-password-123456'
const SECRET = 'S'.repeat(64)
const COOLIFY_TOKEN = 'coolify-token-very-secret'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const dirs: string[] = []
const storesToFlush: TokenStore[] = []
function testStore(dir: string) {
  const store = new TokenStore(dir)
  storesToFlush.push(store)
  return store
}
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'access-test-'))
  dirs.push(dir)
  return dir
}
afterAll(async () => {
  await Promise.all(storesToFlush.map(store => store.flushUsage()))
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

// A Coolify with two Convex instances; "beta" is not on the status page allowlist.
function fakeCoolify() {
  const calls: string[] = []
  const compose = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n"
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (req.method !== 'GET') calls.push(`${req.method} ${path}`)
      if (path.startsWith('/inst/')) return new Response('1.2.3')
      const parts = path.replace('/api/v1', '').split('/')
      if (parts[1] === 'services' && !parts[2]) return Response.json(services)
      const service = services.find((entry) => entry.uuid === parts[2])
      if (!service) return new Response('not found', { status: 404 })
      if (parts[3] === 'envs') return Response.json(Object.entries(service.env).map(([key, value]) => ({ key, value, real_value: value })))
      if (parts[3] === 'logs') return Response.json({ logs: `boot ok\nadmin_key=${SECRET} leaked\nAuthorization: Bearer ${COOLIFY_TOKEN}` })
      return Response.json({})
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  const service = (uuid: string, name: string) => ({ uuid, name, docker_compose_raw: compose, env: { INSTANCE_SECRET: SECRET, CONVEX_CLOUD_ORIGIN: `${base}/inst/${uuid}`, CONVEX_SITE_ORIGIN: `${base}/inst/${uuid}/site` } })
  const services = [service('svc-alpha', 'alpha'), service('svc-beta', 'beta')]
  return { server, base, calls }
}

async function startPanel(coolifyUrl: string, env: Record<string, string> = {}) {
  const data = await tempDir()
  const { url, proc } = await startServer({
    DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: coolifyUrl, COOLIFY_TOKEN,
    DOCKER_SOCKET: '/nonexistent', CHECK_INTERVAL_SECONDS: '1', INSTANCE_STORAGE: 'local', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0',
    REGISTRY_URL: `${coolifyUrl}/registry`, GITHUB_API_URL: `${coolifyUrl}/github`, ...env,
  })
  const call = async (method: string, path: string, auth: string, body?: unknown) => {
    const res = await fetch(`${url}${path}`, { method, headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    let json: any = {}
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, body: json, text, headers: res.headers }
  }
  const until = async (check: (state: any) => boolean) => {
    for (let i = 0; i < 100; i++) {
      const { body } = await call('GET', '/api/state', PASSWORD)
      if (body.instances && check(body)) return body
      await sleep(150)
    }
    throw new Error('The panel never reached the expected state')
  }
  return { url, data, call, until, stop: () => (proc.kill(), proc.exited) }
}

const cli = async (args: string[], env: Record<string, string> = {}) => {
  const proc = Bun.spawn(['bun', 'scripts/camberdock.ts', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH!, ...env } })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { out, err, code }
}

describe('roles and scopes', () => {
  test('without TEAM_ROLES every signed-in identity is an owner, as before', () => {
    expect(roleFor(null, 'anyone@example.com')).toBe('owner')
    expect(roleFor(parseTeamRoles('a@x.io=owner'), '')).toBe('owner')
  })
  test('TEAM_ROLES maps identities case-insensitively, with an optional default, and rejects the unlisted', () => {
    const roles = parseTeamRoles('Owner@X.io=owner, ops@x.io=operator')
    expect(roleFor(roles, 'owner@x.io')).toBe('owner')
    expect(roleFor(roles, 'ops@x.io')).toBe('operator')
    expect(roleFor(roles, 'stranger@x.io')).toBeNull()
    expect(roleFor(parseTeamRoles('a@x.io=owner,*=viewer'), 'stranger@x.io')).toBe('viewer')
    expect(() => parseTeamRoles('a@x.io=admin')).toThrow()
    expect(() => parseTeamRoles('a@x.io=viewer')).toThrow('at least one owner')
  })
  test('OIDC subjects match exactly, unlike Access emails', () => {
    const roles = parseTeamRoles('AbC123=owner,abc123=viewer', 'subject')
    expect(roleFor(roles, 'AbC123')).toBe('owner')
    expect(roleFor(roles, 'abc123')).toBe('viewer')
    expect(roleFor(roles, 'ABC123')).toBeNull()
    expect(roleFor(parseTeamRoles('Sub-1=owner', 'subject'), 'sub-1')).toBeNull()
    expect(roleFor(parseTeamRoles('Boss@X.io=owner'), 'BOSS@x.io')).toBe('owner')
  })
  test('TEAM_ROLES refuses duplicate identities, an owner wildcard and wildcard patterns', () => {
    expect(() => parseTeamRoles('a@x.io=owner,A@X.io=viewer')).toThrow('more than once')
    expect(() => parseTeamRoles('a@x.io=owner,a@x.io=owner')).toThrow('more than once')
    expect(() => parseTeamRoles('sub=owner,sub=viewer', 'subject')).toThrow('more than once')
    expect(() => parseTeamRoles('*=owner')).toThrow('cannot make "*" an owner')
    expect(() => parseTeamRoles('a@x.io=owner,*=owner')).toThrow('cannot make "*" an owner')
    expect(() => parseTeamRoles('a@x.io=owner,*=viewer,*=operator')).toThrow('more than once')
    expect(() => parseTeamRoles('a@x.io=owner,*@x.io=operator')).toThrow('Patterns are not supported')
    expect(() => parseTeamRoles('*=viewer')).toThrow('at least one owner')
  })
  test('secret-bearing and destructive panel routes need an owner; unknown routes fail closed', () => {
    for (const [method, path] of [['GET', '/api/instances/u/admin-key'], ['GET', '/api/instances/u/env'], ['POST', '/api/instances/u/dashboard'], ['GET', '/api/instances/u/backups/x.zip/download'], ['POST', '/api/instances/u/backups/x.zip/restore'], ['DELETE', '/api/instances/u'], ['POST', '/api/policy'], ['POST', '/api/storage/delete'], ['POST', '/api/instances'], ['GET', '/api/something-new'], ['GET', '/api/audit']])
      expect(requiredRole(method, path)).toBe('owner')
    expect(requiredRole('GET', '/api/state')).toBe('viewer')
    expect(requiredRole('GET', '/api/instances/u/metrics')).toBe('viewer')
    expect(requiredRole('POST', '/api/instances/u/restart')).toBe('operator')
    expect(requiredRole('GET', '/api/instances/u/logs')).toBe('operator')
    expect(allowed('viewer', 'POST', '/api/instances/u/restart')).toBe(false)
    expect(allowed('operator', 'GET', '/api/instances/u/admin-key')).toBe(false)
  })
  test('scopes are an allowlist, and roles nest', () => {
    expect(() => parseScopes('fleet:read,admin')).toThrow('Unknown scope')
    expect(() => parseScopes('')).toThrow()
    expect(parseScopes('jobs:read fleet:read fleet:read')).toEqual(['fleet:read', 'jobs:read'])
    expect(ROLE_SCOPES.viewer.every((scope) => ROLE_SCOPES.operator.includes(scope))).toBe(true)
    expect(ROLE_SCOPES.operator).not.toContain('instances:upgrade')
  })
})

describe('token store', () => {
  test('stores only a hash, verifies in constant form, honours expiry and revocation', async () => {
    const dir = await tempDir()
    const store = testStore(dir)
    const { token, record } = await store.create({ name: 'ci', scopes: 'fleet:read', createdBy: 'test', ceiling: 'owner' })
    expect(token).toMatch(/^sbk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/)
    const file = await readFile(join(dir, 'api-tokens.json'), 'utf8')
    expect(file).not.toContain(token.split('_').slice(2).join('_'))
    expect((await stat(join(dir, 'api-tokens.json'))).mode & 0o077).toBe(0)
    expect(await store.verify(token)).toEqual({ id: record.id, name: 'ci', scopes: ['fleet:read'] })
    expect(await store.verify(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'))).toBeNull()
    expect(await store.verify('sbk_nope')).toBeNull()

    const saved = JSON.parse(file)
    saved[0].expiresAt = Date.now() - 1
    await writeFile(join(dir, 'api-tokens.json'), JSON.stringify(saved))
    expect(await testStore(dir).verify(token)).toBeNull()

    await expect(store.create({ name: 'ci', scopes: 'fleet:read', createdBy: 'x', ceiling: 'owner' })).rejects.toThrow('exists')
    await expect(store.create({ name: 'big', scopes: 'instances:upgrade', createdBy: 'x', ceiling: 'operator' })).rejects.toThrow('cannot grant')
    expect(await store.revoke('ci')).toMatchObject({ id: record.id, name: 'ci' })
    expect(await store.revoke('ci')).toBeNull()
    expect(await store.list()).toEqual([])
  })
  test('a token in constant use still has its last use saved', async () => {
    const dir = await tempDir()
    const store = testStore(dir)
    const { token, record } = await store.create({ name: 'poller', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    const start = Date.now()
    try {
      for (let call = 0; call <= 4; call++) {
        setSystemTime(new Date(start + call * 30_000))
        await store.verify(token)
        await store.flushUsage()
      }
    } finally {
      setSystemTime()
    }
    const saved = JSON.parse(await readFile(join(dir, 'api-tokens-usage.json'), 'utf8'))
    expect(saved[record.id]).toBeGreaterThanOrEqual(start + 90_000)
  })

  test('parallel creates and revokes from separate stores all land', async () => {
    const dir = await tempDir()
    const seed = testStore(dir)
    const doomed = await Promise.all(['old-0', 'old-1', 'old-2', 'old-3'].map((name) => seed.create({ name, scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })))
    const stores = Array.from({ length: 6 }, () => testStore(dir))
    await Promise.all(stores.map((store) => store.list()))
    const created = await Promise.all([
      ...Array.from({ length: 24 }, (_, i) => stores[i % stores.length].create({ name: `new-${i}`, scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })),
      ...doomed.map(({ record }, i) => stores[(i * 5) % stores.length].revoke(record.id, 'id')),
    ])
    expect(created.filter(Boolean)).toHaveLength(28)
    const names = (await testStore(dir).list()).map((token) => token.name).sort()
    expect(names).toEqual(Array.from({ length: 24 }, (_, i) => `new-${i}`).sort())
    for (const store of stores) expect((await store.list()).map((token) => token.name).sort()).toEqual(names)
    for (const { token } of doomed) expect(await stores[0].verify(token)).toBeNull()
    expect((await readdir(dir)).filter((file) => file.includes('.tmp') || file.endsWith('.lock'))).toEqual([])
    await expect(Promise.all([stores[1].create({ name: 'same', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' }), stores[2].create({ name: 'same', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })])).rejects.toThrow('exists')
    expect((await stores[3].list()).filter((token) => token.name === 'same')).toHaveLength(1)
  })
  test('parallel CLI processes and a panel store do not lose each other\'s changes', async () => {
    const dir = await tempDir()
    const panelStore = testStore(dir)
    const { record: victim, token: victimToken } = await panelStore.create({ name: 'victim', scopes: 'fleet:read', createdBy: 'panel', ceiling: 'owner' })
    const runs = await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => cli(['token', 'create', '--name', `cli-${i}`, '--scopes', 'fleet:read', '--data-dir', dir])),
      cli(['token', 'revoke', victim.id, '--by', 'id', '--data-dir', dir]),
      ...Array.from({ length: 4 }, (_, i) => panelStore.create({ name: `panel-${i}`, scopes: 'fleet:read', createdBy: 'panel', ceiling: 'owner' }).then(() => ({ code: 0, out: '', err: '' }))),
    ])
    for (const run of runs) expect(run.code, run.err).toBe(0)
    const names = (await panelStore.list()).map((token) => token.name).sort()
    expect(names).toEqual([...Array.from({ length: 6 }, (_, i) => `cli-${i}`), ...Array.from({ length: 4 }, (_, i) => `panel-${i}`)].sort())
    expect(await panelStore.verify(victimToken)).toBeNull()
  }, 30_000)
  test('a reader never serves a stale list after another store rewrites the file', async () => {
    const dir = await tempDir()
    const reader = testStore(dir)
    const writer = testStore(dir)
    const { token: first } = await writer.create({ name: 'aaaa', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    expect(await reader.verify(first)).not.toBeNull()
    for (let i = 0; i < 20; i++) {
      await writer.revoke(i % 2 ? 'bbbb' : 'aaaa', 'name')
      const { token } = await writer.create({ name: i % 2 ? 'aaaa' : 'bbbb', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
      expect(await reader.verify(token)).not.toBeNull()
      expect((await reader.list()).map((entry) => entry.name)).toEqual([i % 2 ? 'aaaa' : 'bbbb'])
    }
    expect(await reader.verify(first)).toBeNull()
  })
  test('a failed write changes nothing, on disk or in memory', async () => {
    if (process.getuid?.() === 0) return
    const dir = await tempDir()
    const store = testStore(dir)
    const { token } = await store.create({ name: 'keep', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    const before = await readFile(store.file, 'utf8')
    await chmod(dir, 0o500)
    try {
      await expect(store.create({ name: 'blocked', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })).rejects.toMatchObject({ status: 500 })
      await expect(store.revoke('keep')).rejects.toMatchObject({ status: 500 })
      expect((await store.list()).map((entry) => entry.name)).toEqual(['keep'])
      expect(await store.verify(token)).not.toBeNull()
    } finally {
      await chmod(dir, 0o700)
    }
    expect(await readFile(store.file, 'utf8')).toBe(before)
    expect(await readdir(dir)).toEqual(['api-tokens.json'])
    await store.create({ name: 'after', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    expect((await testStore(dir).list()).map((entry) => entry.name)).toEqual(['keep', 'after'])
  })
  test('a corrupt token file is never overwritten, and refuses every token', async () => {
    const dir = await tempDir()
    const store = testStore(dir)
    const { token } = await store.create({ name: 'one', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    await writeFile(store.file, '[{"id": "trunc')
    await expect(store.create({ name: 'two', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })).rejects.toThrow('not valid JSON')
    await expect(store.revoke('one')).rejects.toThrow('not valid JSON')
    expect(await readFile(store.file, 'utf8')).toBe('[{"id": "trunc')
    expect(await testStore(dir).verify(token)).toBeNull()
  })
  test('a lock left by a crashed process is broken once it is stale', async () => {
    const dir = await tempDir()
    const store = testStore(dir)
    await writeFile(`${store.file}.lock`, '999999:dead')
    const old = new Date(Date.now() - 60_000)
    await utimes(`${store.file}.lock`, old, old)
    await store.create({ name: 'after-crash', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    expect((await store.list()).map((entry) => entry.name)).toEqual(['after-crash'])
    expect(await readdir(dir)).toEqual(['api-tokens.json'])
  })
  test('revoke refuses a target that is one token\'s id and another\'s name, unless told which', async () => {
    const dir = await tempDir()
    const store = testStore(dir)
    await expect(store.create({ name: 'abcdef012345', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })).rejects.toThrow('token id')
    const record = (id: string, name: string) => ({ id, name, hash: '00'.repeat(32), scopes: ['fleet:read'], createdAt: 0, createdBy: 't', expiresAt: Date.now() + 86_400_000 })
    // Written by hand, as an older version that allowed id-like names could have.
    await writeFile(store.file, JSON.stringify([record('aaaaaaaaaaaa', 'deploy'), record('bbbbbbbbbbbb', 'aaaaaaaaaaaa'), record('cccccccccccc', 'ci')]))
    await expect(store.revoke('aaaaaaaaaaaa')).rejects.toMatchObject({ status: 409 })
    expect(await store.list()).toHaveLength(3)
    expect(await store.revoke('aaaaaaaaaaaa', 'name')).toMatchObject({ id: 'bbbbbbbbbbbb' })
    expect(await store.revoke('aaaaaaaaaaaa')).toMatchObject({ id: 'aaaaaaaaaaaa', name: 'deploy' })
    expect(await store.revoke('ci', 'id')).toBeNull()
    expect(await store.revoke('cccccccccccc', 'name')).toBeNull()
    expect(await store.revoke('cccccccccccc')).toMatchObject({ name: 'ci' })
    expect(await store.list()).toEqual([])
    const refused = await cli(['token', 'revoke', 'x', '--by', 'nope', '--data-dir', dir])
    expect(refused.code).not.toBe(0)
    expect(refused.err).toContain('--by must be id or name')
  })
  test('expiry is required to be between one day and a year', () => {
    expect(() => parseExpiry('0d')).toThrow()
    expect(() => parseExpiry('366d')).toThrow()
    expect(() => parseExpiry('never')).toThrow()
    expect(parseExpiry('30d', 0)).toBe(30 * 86_400_000)
  })
})

describe('clients of the API', () => {
  test('a Cloudflare Access service token is sent when both halves are set', async () => {
    const seen: (string | null)[][] = []
    const gate = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => (seen.push([req.headers.get('cf-access-client-id'), req.headers.get('cf-access-client-secret')]), Response.json({})) })
    try {
      const url = `http://127.0.0.1:${gate.port}`
      await v1Client(url, 'sbk_x', false, { id: 'client', secret: 'hush' })('GET', '/whoami')
      await v1Client(url, 'sbk_x', false, { id: 'client' })('GET', '/whoami')
      const cli = Bun.spawn(['bun', 'scripts/camberdock.ts', 'whoami'], { cwd: root, stdout: 'ignore', stderr: 'ignore', env: { PATH: process.env.PATH!, CAMBERDOCK_URL: url, CAMBERDOCK_TOKEN: 'sbk_x', CF_ACCESS_CLIENT_ID: 'cli', CF_ACCESS_CLIENT_SECRET: 'hush' } })
      await cli.exited
      expect(seen).toEqual([['client', 'hush'], [null, null], ['cli', 'hush']])
    } finally {
      gate.stop(true)
    }
  })

  test('the MCP server reports the project version and survives a line that is not a request', async () => {
    const proc = Bun.spawn(['bun', 'scripts/mcp.ts'], { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: { PATH: process.env.PATH! } })
    proc.stdin.write(`null\n${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    proc.stdin.end()
    const replies = (await new Response(proc.stdout).text()).trim().split('\n').map((line) => JSON.parse(line))
    expect(replies[0].error.code).toBe(-32600)
    expect(replies[1].result.serverInfo.version).toBe((await Bun.file(join(root, 'package.json')).json()).version)
  })
})

describe('Cloudflare Access signing keys', () => {
  test('requests that arrive while the keys load wait for them, and a failed load is soon tried again', async () => {
    const script = `
      const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
      const jwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' }
      let down = true
      globalThis.fetch = async () => (await Bun.sleep(50), down ? new Response('bad gateway', { status: 502 }) : Response.json({ keys: [jwk] }))
      const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
      const data = part({ alg: 'RS256', kid: 'k1' }) + '.' + part({ aud: 'aud-1', iss: 'https://team.cloudflareaccess.com', exp: 4e9, email: 'o@example.com' })
      const token = data + '.' + Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, Buffer.from(data))).toString('base64url')
      const { accessUser } = await import('./server/auth')
      const four = () => Promise.all(Array.from({ length: 4 }, () => accessUser(new Request('http://panel', { headers: { 'cf-access-jwt-assertion': token } }))))
      const refused = await four()
      down = false
      const later = Date.now() + 6000
      Date.now = () => later
      console.log(JSON.stringify([refused, await four()]))
    `
    const child = Bun.spawn([process.execPath, '-e', script], { cwd: root, stdout: 'pipe', stderr: 'inherit', env: { PATH: process.env.PATH!, COOLIFY_API_URL: 'http://coolify.test', COOLIFY_TOKEN: 't', CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'aud-1' } })
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual([Array(4).fill(null), Array(4).fill('o@example.com')])
  })
})

describe('status page rendering', () => {
  test('needs an explicit allowlist and validates labels', () => {
    expect(parseStatusConfig({}).enabled).toBe(false)
    expect(() => parseStatusConfig({ PUBLIC_STATUS: 'true' })).toThrow('PUBLIC_STATUS_INSTANCES')
    expect(() => parseStatusConfig({ PUBLIC_STATUS: 'true', PUBLIC_STATUS_INSTANCES: 'u1=<script>' })).toThrow()
  })
  test('shows coarse states only, and escapes what it prints', () => {
    const config = { enabled: true, title: 'Status', entries: [{ uuid: 'a', label: 'API' }, { uuid: 'b', label: 'Jobs' }, { uuid: 'gone', label: 'Old' }] }
    const status = buildStatus(config, [
      { uuid: 'a', health: { ok: true, checkedAt: 1 }, history: [10, 10, 10, 10, 10, 10] },
      { uuid: 'b', health: { ok: false, checkedAt: 1 }, history: [10, -1, -1, -1, -1, -1] },
    ])
    expect(status.components).toEqual([{ name: 'API', state: 'operational', uptime: 100 }, { name: 'Jobs', state: 'down', uptime: 16.7 }, { name: 'Old', state: 'unknown', uptime: null }])
    expect(status.overall).toBe('down')
    expect(renderStatus({ ...status, title: '<b>' })).not.toContain('<b>')
  })
})

describe('API tokens, CLI, MCP and public status against a running panel', () => {
  const world = fakeCoolify()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let readToken = ''
  beforeAll(async () => {
    panel = await startPanel(world.base, { API_TOKENS: 'true', PUBLIC_STATUS: 'true', PUBLIC_STATUS_INSTANCES: 'svc-alpha=Public API', PUBLIC_STATUS_TITLE: 'Acme status' })
    await panel.until((state) => state.instances.length === 2 && state.instances.every((inst: any) => inst.health.ok))
    const created = await cli(['token', 'create', '--name', 'reader', '--scopes', 'fleet:read,jobs:read,events:read', '--data-dir', panel.data])
    expect(created.code).toBe(0)
    readToken = created.out.trim()
  }, 30_000)
  afterAll(async () => void (await panel?.stop(), world.server.stop(true)))

  test('a read token sees a sanitized fleet and nothing secret', async () => {
    const who = await panel.call('GET', '/api/v1/whoami', readToken)
    expect(who.body).toMatchObject({ token: { name: 'reader' }, scopes: ['events:read', 'fleet:read', 'jobs:read'] })
    const { status, body, text } = await panel.call('GET', '/api/v1/instances', readToken)
    expect(status).toBe(200)
    expect(body.instances.map((inst: any) => inst.name)).toEqual(['alpha', 'beta'])
    expect(Object.keys(body.instances[0]).sort()).toEqual(['checkedAt', 'domains', 'healthy', 'held', 'issues', 'latencyMs', 'name', 'siteUrl', 'status', 'stopped', 'tag', 'updateAvailable', 'url', 'usage', 'uuid', 'version'])
    for (const secret of [SECRET, COOLIFY_TOKEN, PASSWORD, 'INSTANCE_SECRET', 'compose', 'env']) expect(text).not.toContain(secret)
  })

  test('a token is refused outside its scopes and outside /api/v1, without locking out the panel', async () => {
    expect((await panel.call('POST', '/api/v1/instances/svc-alpha/restart', readToken)).status).toBe(403)
    expect((await panel.call('GET', '/api/v1/instances/svc-alpha/logs', readToken)).status).toBe(403)
    expect((await panel.call('GET', '/api/v1/instances/svc-alpha/admin-key', readToken)).status).toBe(404)
    expect((await panel.call('DELETE', '/api/v1/instances/svc-alpha', readToken)).status).toBe(405)
    for (let i = 0; i < 12; i++) expect((await panel.call('GET', '/api/instances/svc-alpha/admin-key', readToken)).status).toBe(403)
    expect((await panel.call('GET', '/api/v1/instances', 'sbk_000000000000_' + 'A'.repeat(43))).status).toBe(401)
    expect((await panel.call('GET', '/api/v1/instances', PASSWORD)).status).toBe(401)
    expect(world.calls.filter((call) => call.includes('restart'))).toEqual([])
    expect((await panel.call('GET', '/api/state', PASSWORD)).status).toBe(200)
  })

  test('an owner mints a scoped token through the panel; it acts, is attributed, and can be revoked', async () => {
    expect((await panel.call('POST', '/api/tokens', PASSWORD, { name: 'ops', scopes: ['fleet:read', 'logs:read', 'instances:operate'], expires: '7d' })).status).toBe(201)
    const minted = await panel.call('POST', '/api/tokens', PASSWORD, { name: 'ops2', scopes: ['instances:operate', 'logs:read'], expires: '400d' })
    expect(minted.status).toBe(400)
    const { body } = await panel.call('POST', '/api/tokens', PASSWORD, { name: 'ops3', scopes: ['instances:operate', 'logs:read'] })
    const token = body.token as string
    expect((await panel.call('GET', '/api/tokens', PASSWORD)).text).not.toContain(token.slice(-43))

    expect((await panel.call('POST', '/api/v1/instances/svc-alpha/restart', token)).status).toBe(200)
    expect(world.calls).toContain('POST /api/v1/services/svc-alpha/restart')
    const state = await panel.until((s) => s.events.some((event: any) => event.text.includes('by token ops3')))
    expect(state.events[0].instance).toBe('alpha')

    const logs = await panel.call('GET', '/api/v1/instances/svc-alpha/logs?lines=5', token)
    expect(logs.body.logs).toContain('boot ok')
    expect(logs.text).not.toContain(SECRET)
    expect(logs.text).not.toContain(COOLIFY_TOKEN)

    expect((await panel.call('DELETE', '/api/tokens/ops3?by=nope', PASSWORD)).status).toBe(400)
    expect((await panel.call('DELETE', '/api/tokens/ops3?by=id', PASSWORD)).status).toBe(404)
    expect((await panel.call('DELETE', '/api/tokens/ops3?by=name', PASSWORD)).body).toMatchObject({ ok: true, revoked: { name: 'ops3' } })
    expect((await panel.call('POST', '/api/v1/instances/svc-alpha/restart', token)).status).toBe(401)
  })

  test('the CLI reads the fleet with a token and refuses plain http to a remote host', async () => {
    const env = { CAMBERDOCK_URL: panel.url, CAMBERDOCK_TOKEN: readToken }
    const list = await cli(['instances'], env)
    expect(list.code).toBe(0)
    expect(list.out).toContain('alpha')
    expect(list.out).toContain('healthy')
    const json = JSON.parse((await cli(['instance', 'svc-beta', '--json'], env)).out)
    expect(json.name).toBe('beta')
    const denied = await cli(['restart', 'svc-alpha'], env)
    expect(denied.code).toBe(1)
    expect(denied.err).toContain('instances:operate')
    expect((await cli(['instances'], { CAMBERDOCK_URL: 'http://panel.example.com', CAMBERDOCK_TOKEN: readToken })).err).toContain('https://')
    expect(() => v1Client('http://10.0.0.5', 'sbk_x')).toThrow()
    const listing = await cli(['token', 'list', '--data-dir', panel.data])
    expect(listing.out).toContain('reader')
    expect(listing.out).not.toContain(readToken)
  })

  test('the MCP server lists only tools the token allows, read-only by default, and answers calls', async () => {
    const proc = Bun.spawn(['bun', 'scripts/mcp.ts'], { cwd: root, stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', env: { PATH: process.env.PATH!, CAMBERDOCK_URL: panel.url, CAMBERDOCK_TOKEN: readToken } })
    const messages = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_instances', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'restart_instance', arguments: { uuid: 'svc-alpha' } } },
      { jsonrpc: '2.0', id: 5, method: 'nope' },
    ]
    proc.stdin.write(messages.map((m) => JSON.stringify(m)).join('\n') + '\n')
    proc.stdin.flush()
    const replies = new Map<number, any>()
    const reader = proc.stdout.getReader()
    let buffer = ''
    while (replies.size < 5) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += new TextDecoder().decode(value)
      for (const line of buffer.split('\n').slice(0, -1)) if (line) { const msg = JSON.parse(line); replies.set(msg.id, msg) }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1)
    }
    proc.stdin.end()
    proc.kill()
    expect(replies.get(1).result.protocolVersion).toBe('2025-06-18')
    expect(replies.get(2).result.tools.map((tool: any) => tool.name).sort()).toEqual(['get_instance', 'get_job', 'list_events', 'list_instances', 'list_jobs'])
    expect(replies.get(3).result.isError).toBe(false)
    expect(replies.get(3).result.structuredContent.instances).toHaveLength(2)
    expect(replies.get(4).result.isError).toBe(true)
    expect(replies.get(5).error.code).toBe(-32601)
    expect(world.calls.filter((call) => call === 'POST /api/v1/services/svc-alpha/restart')).toHaveLength(1)
  })

  test('the public status page shows only allowlisted labels and coarse state', async () => {
    const res = await fetch(`${panel.url}/status.json`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('public, max-age=30')
    const text = await res.text()
    const status = JSON.parse(text)
    expect(status.title).toBe('Acme status')
    expect(status.components).toHaveLength(1)
    expect(Object.keys(status.components[0]).sort()).toEqual(['name', 'state', 'uptime'])
    expect(status.components[0]).toMatchObject({ name: 'Public API', state: expect.stringMatching(/operational|degraded/) })
    for (const hidden of ['svc-alpha', 'svc-beta', 'alpha"', 'beta', '127.0.0.1', '1.2.3', SECRET]) expect(text).not.toContain(hidden)
    const html = await fetch(`${panel.url}/status`)
    expect(html.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(await html.text()).toContain('Public API')
    expect((await fetch(`${panel.url}/status`, { method: 'POST' })).status).toBe(405)
  })
})

describe('defaults: nothing new is exposed unless turned on', () => {
  const world = fakeCoolify()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => void (panel = await startPanel(world.base)), 30_000)
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('API tokens, token management and the status page are off', async () => {
    const dir = panel.data
    const { token } = await testStore(dir).create({ name: 'x', scopes: 'fleet:read', createdBy: 't', ceiling: 'owner' })
    expect((await panel.call('GET', '/api/v1/instances', token)).status).toBe(404)
    expect((await panel.call('GET', '/api/tokens', PASSWORD)).status).toBe(404)
    const status = await fetch(`${panel.url}/status.json`)
    expect(status.headers.get('content-type')).toContain('text/html')
    expect(await status.text()).not.toContain('"components"')
    expect((await panel.call('GET', '/api/me', PASSWORD)).body).toEqual({ user: null, role: 'owner', scopes: ROLE_SCOPES.owner, tokens: false, roles: false })
  })
})

describe('team roles behind Cloudflare Access', () => {
  const world = fakeCoolify()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let as: (email: string) => Promise<string>
  let stopCerts = () => {}
  afterAll(() => stopCerts())
  beforeAll(async () => {
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
    const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
    const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }
    const certs = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ keys: [jwk] }) })
    stopCerts = () => certs.stop(true)
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    as = async (email) => {
      const claims = { aud: ['aud-1'], iss: 'https://team.cloudflareaccess.com', exp: Math.floor(Date.now() / 1000) + 600, email }
      const signed = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`
      return `${signed}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, Buffer.from(signed))).toString('base64url')}`
    }
    panel = await startPanel(world.base, {
      CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'aud-1', CF_ACCESS_CERTS_URL: `http://127.0.0.1:${certs.port}`,
      TEAM_ROLES: 'boss@x.io=owner,ops@x.io=operator,see@x.io=viewer', API_TOKENS: 'true',
    })
  }, 30_000)
  afterAll(async () => void (await panel?.stop(), world.server.stop(true)))
  const req = async (email: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${panel.url}${path}`, { method, headers: { 'cf-access-jwt-assertion': await as(email), 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  test('each role gets what it should and no more', async () => {
    expect((await req('see@x.io', 'GET', '/api/me')).body).toMatchObject({ user: 'see@x.io', role: 'viewer' })
    const view = await req('see@x.io', 'GET', '/api/state')
    expect(view.status).toBe(200)
    expect(view.body.role).toBe('viewer')
    expect(view.body.instances[0]).not.toHaveProperty('url')
    expect(view.body.instances[0]).not.toHaveProperty('code')
    expect((await req('ops@x.io', 'GET', '/api/audit')).status).toBe(403)
    expect((await req('see@x.io', 'POST', '/api/instances/svc-alpha/restart')).status).toBe(403)
    expect((await req('see@x.io', 'GET', '/api/instances/svc-alpha/logs')).status).toBe(403)
    expect((await req('ops@x.io', 'GET', '/api/instances/svc-alpha/admin-key')).status).toBe(403)
    expect((await req('ops@x.io', 'GET', '/api/instances/svc-alpha/env')).status).toBe(403)
    expect((await req('ops@x.io', 'POST', '/api/tokens', { name: 'x', scopes: 'fleet:read' })).status).toBe(403)
    expect((await req('ops@x.io', 'POST', '/api/policy', {})).status).toBe(403)
    expect(world.calls).not.toContain('POST /api/v1/services/svc-alpha/restart')
    expect((await req('ops@x.io', 'POST', '/api/instances/svc-alpha/restart')).status).toBe(200)
    expect(world.calls).toContain('POST /api/v1/services/svc-alpha/restart')
    expect((await req('stranger@x.io', 'GET', '/api/state')).status).toBe(403)
    const minted = await req('boss@x.io', 'POST', '/api/tokens', { name: 'from-boss', scopes: 'fleet:read' })
    expect(minted.status).toBe(201)
    expect(minted.body.record.createdBy).toBe('boss@x.io')
    const requests = await req('boss@x.io', 'GET', '/api/audit')
    expect(requests.body).toContainEqual(expect.objectContaining({actor:'boss@x.io',action:'tokens',status:201}))
    expect(requests.body).toContainEqual(expect.objectContaining({actor:'see@x.io',action:'instances/restart',status:403}))
    expect(JSON.stringify(requests.body)).not.toContain(minted.body.token)
  })
})
