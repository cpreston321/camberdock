import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './spawn'

const PASSWORD = 'test-password-123456'
const compose = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n"

// The smallest Coolify the panel accepts: one local-storage instance whose HTTP action can be switched off.
function fakeWorld() {
  const posts: { path: string; body: any }[] = []
  const world = { actionUp: true }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path.startsWith('/hook/')) return posts.push({ path, body: await req.json() }), new Response('ok')
      if (path === '/inst/svc1/version') return new Response('1.0.0')
      if (path === '/inst/svc1/site/ping') return world.actionUp ? new Response('pong') : new Response('down', { status: 500 })
      if (path === '/api/v1/services') return Response.json([{ uuid: 'svc1', name: 'Alpha', status: 'running:healthy', docker_compose_raw: compose }])
      if (path === '/api/v1/services/svc1/envs')
        return Response.json(Object.entries({ INSTANCE_SECRET: 'a'.repeat(64), CONVEX_CLOUD_ORIGIN: `${base}/inst/svc1`, CONVEX_SITE_ORIGIN: `${base}/inst/svc1/site` }).map(([key, value]) => ({ key, value })))
      if (path.startsWith('/api/v1/')) return Response.json([])
      return new Response('{}', { status: 404 })
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  return { base, posts, world, server }
}

describe('monitoring through the panel API', () => {
  const world = fakeWorld()
  let data = ''
  let proc: Bun.Subprocess
  let url = ''
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  beforeAll(async () => {
    data = await mkdtemp(join(tmpdir(), 'monitoring-panel-'))
    ;({ url, proc } = await startServer({ DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: world.base, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent', CHECK_INTERVAL_SECONDS: '1', INSTANCE_STORAGE: 'local', AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', REGISTRY_URL: `${world.base}/registry`, GITHUB_API_URL: `${world.base}/github` }))
    for (let i = 0; i < 50; i++) if ((await api('GET', '/state')).body.instances?.[0]?.health.checkedAt) break; else await Bun.sleep(50)
  })
  afterAll(async () => {
    proc.kill()
    await proc.exited
    world.server.stop(true)
    await rm(data, { recursive: true, force: true })
  })

  test('requires sign-in and starts with nothing turned on', async () => {
    expect((await fetch(`${url}/api/monitoring`)).status).toBe(401)
    const { status, body } = await api('GET', '/monitoring')
    expect(status).toBe(200)
    expect(body.config.channels).toEqual([])
    expect(body.config.disk).toBe(false)
    expect(body.capabilities).toEqual({ database: false, docker: false, buckets: false })
  })

  test('sends a test, alerts on a failing HTTP action once and announces the recovery', async () => {
    const saved = await api('POST', '/monitoring/config', { channels: [{ kind: 'discord', name: 'Ops', url: `${world.base}/hook/discord` }], instances: { svc1: { http: [{ path: '/ping', contains: 'pong' }], restarts: true } } })
    expect(saved.status).toBe(200)
    expect(JSON.stringify(saved.body)).not.toContain('/hook/discord')
    expect((await api('POST', '/monitoring/test')).body.results).toEqual([expect.objectContaining({ name: 'Ops', ok: true })])

    let view = (await api('POST', '/monitoring/run')).body
    expect(view.results.find((result: any) => result.kind === 'http')).toMatchObject({ status: 'ok', label: 'Alpha HTTP action /ping' })
    expect(view.results.find((result: any) => result.kind === 'restarts').detail).toContain('Docker access')

    world.world.actionUp = false
    await api('POST', '/monitoring/run')
    view = (await api('POST', '/monitoring/run')).body
    expect(view.results.find((result: any) => result.kind === 'http')).toMatchObject({ status: 'fail', notified: true })
    await api('POST', '/monitoring/run')
    world.world.actionUp = true
    await api('POST', '/monitoring/run')
    await Bun.sleep(100)
    expect(world.posts.map((post) => post.body.content.split('\n')[0])).toEqual(['🔵 **Test notification**', '🔴 **Problem: Alpha HTTP action /ping**', '🟢 **Recovered: Alpha HTTP action /ping**'])
  })

  test('rejects bad settings and previews the digest', async () => {
    expect((await api('POST', '/monitoring/config', { channels: [{ kind: 'slack', url: 'http://hooks.example.com/x' }] })).status).toBe(400)
    const digest = (await api('GET', '/monitoring/digest')).body.message
    expect(digest.lines.join('\n')).toContain('Alpha')
    expect((await api('GET', '/monitoring/storage/browse')).status).toBe(400)
  })
})
