import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './spawn'

const PASSWORD = 'test-password-123456'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Coolify with two servers: the panel's own host and a remote one, and one instance on each.
function fakeCoolify() {
  const writes: string[] = []
  const compose = (memory: string) => `services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:\${CONVEX_TAG:-latest}'\n    cpus: 2\n    mem_limit: ${memory}\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 2G\n`
  const services: any[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const parts = url.pathname.replace('/api/v1', '').split('/')
      if (req.method !== 'GET') writes.push(`${req.method} ${url.pathname}`)
      if (url.pathname.startsWith('/inst/')) return new Response('1.0.0')
      if (parts[1] === 'servers' && !parts[2])
        return Response.json([
          { uuid: 'main', name: 'main', ip: 'host.docker.internal', settings: { is_reachable: true, is_usable: true } },
          { uuid: 'edge', name: 'edge', ip: '198.51.100.20', settings: { is_reachable: true, is_usable: true } },
        ])
      if (parts[1] === 'servers' && parts[3] === 'resources') return Response.json(parts[2] === 'main' ? [{ uuid: 'svc1', type: 'service' }] : [{ uuid: 'svc2', type: 'service' }])
      if (parts[1] === 'servers' && parts[3] === 'destinations') return Response.json([{ uuid: `dest-${parts[2]}` }])
      if (parts[1] === 'servers' && parts[3] === 'validate') return Response.json({ message: 'Validation started.' })
      if (parts[1] === 'servers') return Response.json({ uuid: parts[2] })
      if (parts[1] === 'services' && !parts[2]) return Response.json(services)
      const service = services.find((entry) => entry.uuid === parts[2])
      if (!service) return new Response('not found', { status: 404 })
      if (parts[3] === 'envs') return Response.json(Object.entries(service.env).map(([key, value]) => ({ key, value, real_value: value })))
      return Response.json(service)
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  for (const [uuid, name, memory] of [['svc1', 'alpha', '4G'], ['svc2', 'beta', '8G']])
    services.push({ uuid, name, docker_compose_raw: compose(memory), env: { INSTANCE_SECRET: 'a'.repeat(64), CONVEX_CLOUD_ORIGIN: `${base}/inst/${uuid}`, CONVEX_SITE_ORIGIN: `${base}/inst/${uuid}/site` } })
  return { server, base, writes }
}

describe('managed servers over HTTP', () => {
  const coolify = fakeCoolify()
  let data: string
  let proc: Bun.Subprocess
  let url: string
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  beforeAll(async () => {
    data = await mkdtemp(join(tmpdir(), 'fleet-servers-'))
    ;({ url, proc } = await startServer({
      DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: coolify.base, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent',
      CHECK_INTERVAL_SECONDS: '1', AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', INSTANCE_STORAGE: 'local', SERVER_IP: '203.0.113.7',
      REGISTRY_URL: `${coolify.base}/registry`, GITHUB_API_URL: `${coolify.base}/github`,
    }))
    for (let i = 0; i < 50; i++) if ((await api('GET', '/state')).body.instances?.length === 2) break; else await sleep(200)
  })
  afterAll(async () => {
    proc.kill()
    await proc.exited
    coolify.server.stop(true)
    await rm(data, { recursive: true, force: true })
  })

  test('lists each server with the instances Coolify runs on it and what their limits promise', async () => {
    const { status, body } = await api('GET', '/servers')
    expect(status).toBe(200)
    expect(body.servers.map((server: any) => [server.uuid, server.local, server.destination, server.instances.map((inst: any) => inst.name)])).toEqual([
      ['main', true, 'dest-main', ['alpha']],
      ['edge', false, 'dest-edge', ['beta']],
    ])
    expect(body.servers[1].load).toMatchObject({ memory: 10 * 1024 ** 3, cpus: 3, instances: 1 })
    expect(body.migrations).toEqual([])
  })

  test('takes declared capacity, refuses nonsense, and places by what is left', async () => {
    expect((await api('PATCH', '/servers/edge', { memory: 'big' })).status).toBe(400)
    expect((await api('PATCH', '/servers/nowhere', { memory: '8G' })).status).toBe(404)
    expect((await api('PATCH', '/servers/edge', { cpus: 8, memory: '32G' })).status).toBe(200)
    expect((await api('PATCH', '/servers/main', { cpus: 4, memory: '16G', cordoned: true })).status).toBe(200)
    expect(JSON.parse(await readFile(join(data, 'servers.json'), 'utf8')).edge).toMatchObject({ cpus: 8, memory: '32G' })
    const { body } = await api('POST', '/servers/placement', { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' })
    expect(body.candidates.map((candidate: any) => [candidate.uuid, candidate.fits, candidate.recommended])).toEqual([['edge', true, true], ['main', false, false]])
    expect(body.candidates[1].reasons).toContain('It is cordoned and takes no new instances.')
    expect((await api('POST', '/servers/placement', { backendCpus: 'x' })).status).toBe(400)
  })

  test('plans a move without touching Coolify, and refuses to start one whose plan fails', async () => {
    coolify.writes.length = 0
    const plan = await api('POST', '/migrations/plan', { instance: 'svc1', server: 'edge', apiHost: 'cloud-move.example.com', siteHost: 'site-move.example.com' })
    expect(plan.status).toBe(200)
    expect(plan.body.ok).toBe(false)
    const byName = Object.fromEntries(plan.body.checks.map((check: any) => [check.name, check.state]))
    expect(byName).toMatchObject({ Addresses: 'fail', Capacity: 'ok', 'Temporary addresses': 'ok', DNS: 'warn' })
    expect((await api('POST', '/migrations', { instance: 'svc1', server: 'edge', apiHost: 'cloud-move.example.com', siteHost: 'site-move.example.com' })).status).toBe(400)
    expect((await api('POST', '/migrations/nope/cutover', { confirm: 'x' })).status).toBe(404)
    expect((await api('GET', '/migrations')).body).toEqual([])
    expect(coolify.writes).toEqual([])
  })

  test('asks Coolify to check a server connection', async () => {
    expect((await api('POST', '/servers/edge/validate')).status).toBe(200)
  })
})
