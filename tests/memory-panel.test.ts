import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './spawn'

const PASSWORD = 'test-password-123456'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Coolify with the panel's own host and a remote server, one instance on each.
function fakeCoolify() {
  const compose = `services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:\${CONVEX_TAG:-latest}'\n    cpus: 2\n    mem_limit: 4G\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 2G\n`
  const services: any[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const url = new URL(req.url)
      const parts = url.pathname.replace('/api/v1', '').split('/')
      if (url.pathname.startsWith('/inst/')) return new Response('1.0.0')
      if (parts[1] === 'servers' && !parts[2])
        return Response.json([
          { uuid: 'main', name: 'main', ip: 'host.docker.internal', settings: { is_reachable: true, is_usable: true } },
          { uuid: 'edge', name: 'edge', ip: '198.51.100.20', settings: { is_reachable: true, is_usable: true } },
        ])
      if (parts[1] === 'servers' && parts[3] === 'resources') return Response.json(parts[2] === 'main' ? [{ uuid: 'svc1', type: 'service' }] : [{ uuid: 'svc2', type: 'service' }])
      if (parts[1] === 'servers' && parts[3] === 'destinations') return Response.json([{ uuid: `dest-${parts[2]}` }])
      if (parts[1] === 'servers') return Response.json({ uuid: parts[2] })
      if (parts[1] === 'services' && !parts[2]) return Response.json(services)
      const service = services.find((entry) => entry.uuid === parts[2])
      if (!service) return new Response('not found', { status: 404 })
      if (parts[3] === 'envs') return Response.json(Object.entries(service.env).map(([key, value]) => ({ key, value, real_value: value })))
      return Response.json(service)
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  for (const [uuid, name] of [['svc1', 'alpha'], ['svc2', 'beta']])
    services.push({ uuid, name, docker_compose_raw: compose, env: { INSTANCE_SECRET: 'a'.repeat(64), CONVEX_CLOUD_ORIGIN: `${base}/inst/${uuid}`, CONVEX_SITE_ORIGIN: `${base}/inst/${uuid}/site` } })
  return { server, base }
}

describe('memory planning over HTTP', () => {
  const coolify = fakeCoolify()
  let data: string
  let proc: Bun.Subprocess
  let url: string
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  beforeAll(async () => {
    data = await mkdtemp(join(tmpdir(), 'memory-panel-'))
    ;({ url, proc } = await startServer({
      DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: coolify.base, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent',
      CHECK_INTERVAL_SECONDS: '1', METRIC_EVERY_SECONDS: '1', AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', INSTANCE_STORAGE: 'local', SERVER_IP: '203.0.113.7',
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

  test('reports the remote server and its instance as unmeasured, never estimated from this host', async () => {
    let body: any
    for (let i = 0; i < 50; i++) {
      body = (await api('GET', '/memory')).body
      if (body.instances?.length === 2) break
      await sleep(200)
    }
    expect(body.servers.map((server: any) => [server.uuid, server.measured])).toEqual([
      ['main', true],
      ['edge', false],
    ])
    const beta = body.instances.find((inst: any) => inst.name === 'beta')
    expect(beta.measured).toBe(false)
    expect(beta.reason).toContain('edge')
    const alpha = body.instances.find((inst: any) => inst.name === 'alpha')
    expect(alpha.rightSize.map((entry: any) => entry.verdict)).toEqual(['insufficient', 'insufficient'])
    expect(body.settings).toMatchObject({ alerts: true, sustainMinutes: 15 })
  })

  test('runs a pass with every metric sample and keeps its files', async () => {
    let saved: any = null
    for (let i = 0; i < 50 && !saved; i++) {
      saved = await readFile(join(data, 'memory-history.json'), 'utf8').then(JSON.parse, () => null)
      if (!saved) await sleep(200)
    }
    expect(saved?.version).toBe(1)
  })

  test('saves settings and calculates capacity for more instances', async () => {
    expect((await api('POST', '/memory/settings', { sustainMinutes: 1 })).status).toBe(400)
    expect((await api('POST', '/memory/settings', { sustainMinutes: 30 })).body.settings.sustainMinutes).toBe(30)
    expect(JSON.parse(await readFile(join(data, 'memory.json'), 'utf8')).settings.sustainMinutes).toBe(30)
    expect((await api('PATCH', '/servers/edge', { cpus: 8, memory: '32G' })).status).toBe(200)
    const { status, body } = await api('POST', '/memory/capacity', { devCount: 2, prodCount: 1 })
    expect(status).toBe(200)
    const edge = body.servers.find((server: any) => server.uuid === 'edge')
    // 32 GB less 1.5 GB kept free, less beta's 6 GB of limits: 24.5 GB, four 6 GB production instances.
    expect(edge.fitsProd).toBe(4)
    expect(body.placed).toEqual({ dev: 2, prod: 1 })
    expect((await api('POST', '/memory/capacity', { prodCount: 'many' })).status).toBe(400)
  })

  test('serves memory history per instance for each range', async () => {
    for (const range of ['1h', '24h', '7d', '30d']) {
      const { status, body } = await api('GET', `/memory/history/${range}`)
      expect(status).toBe(200)
      expect(body.range).toBe(range)
      expect(body.instances.map((inst: any) => [inst.name, inst.measured])).toEqual([
        ['alpha', true],
        ['beta', false],
      ])
    }
    const alpha = (await api('GET', '/state')).body.instances.find((inst: any) => inst.name === 'alpha')
    expect((await api('GET', `/memory/history/1h/${alpha.uuid}`)).body.instances).toHaveLength(1)
    expect((await api('GET', '/memory/history/90d')).status).toBe(400)
  })
})
