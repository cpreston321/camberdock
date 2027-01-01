import { expect } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './spawn'

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
export const PASSWORD = 'test-password-123456'
export const root = join(import.meta.dir, '..')
const tempDirs: string[] = []
export const removeTempDirs = () => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))

type Hooks = { extra?: (req: Request, url: URL) => Promise<Response | null> | Response | null; delay?: (uuid: string) => number; restarted?: (service: any) => void }
export function fakeCoolify(hooks: Hooks = {}) {
  const alerts: any[] = []
  const restarts: string[] = []
  const down = new Set<string>()
  const compose = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n"
  const services: any[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      const handled = await hooks.extra?.(req, url)
      if (handled) return handled
      const body = req.method === 'GET' ? null : await req.json().catch(() => null)
      if (path === '/alert') return alerts.push(body), new Response('ok')
      if (path.startsWith('/inst/')) {
        const delay = hooks.delay?.(path.split('/')[2]) ?? 0
        if (delay) await sleep(delay)
        return down.has(path.split('/')[2]) ? new Response('down', { status: 502 }) : new Response('1.0')
      }
      const parts = path.replace('/api/v1', '').split('/')
      if (parts[1] === 'team') return Response.json([])
      if (parts[1] === 'services' && !parts[2]) return Response.json(services)
      const service = services.find((entry) => entry.uuid === parts[2])
      if (!service) return new Response('not found', { status: 404 })
      if (parts[3] === 'envs' && req.method === 'GET') return Response.json(Object.entries(service.env).map(([key, value]) => ({ key, value, real_value: value })))
      if (parts[3] === 'envs') return body.data.forEach((entry: any) => (service.env[entry.key] = entry.value)), Response.json([])
      if (parts[3] === 'restart') return restarts.push(service.uuid), hooks.restarted?.(service), Response.json({})
      if (parts[3] === 'logs') return Response.json({ logs: '' })
      if (!parts[3]) return Response.json(service)
      return Response.json({})
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  const add = (uuid: string, name: string, extra: Record<string, unknown> = {}) =>
    services.push({ uuid, name, docker_compose_raw: compose, env: { INSTANCE_SECRET: 'a'.repeat(64), CONVEX_CLOUD_ORIGIN: `${base}/inst/${uuid}`, CONVEX_SITE_ORIGIN: `${base}/inst/${uuid}/site` }, ...extra })
  const remove = (uuid: string) => void services.splice(services.findIndex((entry) => entry.uuid === uuid), 1)
  return { server, base, services, alerts, restarts, down, add, remove }
}

export async function startPanel(world: ReturnType<typeof fakeCoolify>, env: Record<string, string> = {}) {
  const data = await mkdtemp(join(tmpdir(), 'fleet-auto-'))
  tempDirs.push(data)
  const { url, proc } = await startServer({
    DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: world.base, COOLIFY_TOKEN: 'tok', COOLIFY_REFRESH_SECONDS: '0', DOCKER_SOCKET: '/nonexistent',
    CHECK_INTERVAL_SECONDS: '1', RESTART_SETTLE_SECONDS: '0', UPGRADE_WAIT_SECONDS: '4', INSTANCE_STORAGE: 'local', AUTOFIX: 'true', FAILS_BEFORE_RESTART: '2', DASHBOARD_PORT: '0',
    ALERT_WEBHOOK_URL: `${world.base}/alert`, REGISTRY_URL: `${world.base}/registry`, GITHUB_API_URL: `${world.base}/github`, ...env,
  })
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }
  // The panel answers before its first look at the fleet. Tests start from a panel that has seen it.
  for (let i = 0; world.services.length && i < 40; i++) {
    const { status, body } = await api('GET', '/state')
    if (status !== 200 || (body.instances?.length && body.instances.every((inst: any) => inst.stopped || inst.health.checkedAt))) break
    await sleep(50)
  }
  const until = async <T>(read: () => Promise<T>, check: (value: T) => boolean, seconds = 15) => {
    for (let i = 0; i < seconds * 5; i++) {
      const value = await read()
      if (check(value)) return value
      await sleep(200)
    }
    throw new Error('The panel never reached the expected state')
  }
  return { api, until, stop: () => (proc.kill(), proc.exited) }
}

// ---- A rollout end to end: Docker, the registry and the Convex CLI are faked so images really change.
export const REPO = 'ghcr.io/convex/convex-backend'
export const id = (char: string) => 'sha256:' + char.repeat(64)
export const OLD = id('a')
export const NEW = id('b')
export const NEWER = id('c')
export const IMAGES: Record<string, { commit: string; created: string }> = {
  [OLD]: { commit: '1'.repeat(40), created: '2026-12-01T00:00:00Z' },
  [NEW]: { commit: '2'.repeat(40), created: '2026-12-10T00:00:00Z' },
  [NEWER]: { commit: '3'.repeat(40), created: '2026-12-15T00:00:00Z' },
}

// slowRead: how long reading which image a service runs takes, so a test can act while a job is checking.
export function rolloutWorld(slowOn: Record<string, string> = {}, slowRead: (uuid: string, image: string) => number = () => 0) {
  const tags: Record<string, string> = { [`${REPO}:latest`]: OLD }
  const running: Record<string, string> = {}
  const registry = { latest: NEW }
  const docker = async (req: Request, url: URL): Promise<Response | null> => {
    const path = url.pathname
    if (path === '/docker/_ping') return new Response('OK')
    if (path === '/docker/info') return Response.json({ NCPU: 8, MemTotal: 16 * 1024 ** 3 })
    const container = path.match(/^\/docker\/containers\/(?:backend|postgres)-([\w-]+)\/(json|stats)$/)
    if (container?.[2] === 'json') await sleep(slowRead(container[1], running[container[1]] ?? OLD))
    if (container?.[2] === 'json') return Response.json({ Image: running[container[1]] ?? OLD, State: { StartedAt: '2026-12-01T00:00:00Z', OOMKilled: false } })
    if (container) return new Response('{}', { status: 404 })
    if (path === '/docker/images/create') {
      const ref = url.searchParams.get('fromImage')!
      if (ref === `${REPO}:latest`) tags[ref] = registry.latest
      return new Response('{"status":"Downloaded"}\n')
    }
    const tag = path.match(/^\/docker\/images\/(sha256:\w+)\/tag$/)
    if (tag) return IMAGES[tag[1]] ? ((tags[`${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`] = tag[1]), new Response(null, { status: 201 })) : new Response('{}', { status: 404 })
    const image = path.match(/^\/docker\/images\/(.+)\/json$/)
    if (image) {
      const found = IMAGES[image[1]] ? image[1] : tags[image[1]]
      if (!found) return new Response('{}', { status: 404 })
      return Response.json({ Id: found, Created: IMAGES[found].created, Config: { Labels: { 'org.opencontainers.image.revision': IMAGES[found].commit } }, RepoDigests: [] })
    }
    if (path.startsWith('/docker/')) return Response.json([])
    if (path === '/registry/token') return Response.json({ token: 't' })
    if (path === '/registry/v2/convex/convex-backend/manifests/latest') return Response.json({ config: { digest: 'sha256:cfg' } })
    if (path === '/registry/v2/convex/convex-backend/blobs/sha256:cfg') return Response.json({ created: IMAGES[registry.latest].created, config: { Labels: { 'org.opencontainers.image.revision': IMAGES[registry.latest].commit } } })
    if (path.startsWith('/registry/')) return new Response('{}', { status: 404 })
    return null
  }
  const world = fakeCoolify({
    extra: docker,
    delay: (uuid) => (slowOn[uuid] && running[uuid] === slowOn[uuid] ? 400 : 0),
    // A restart moves the service to whatever its CONVEX_TAG names on this host.
    restarted: (service) => void (running[service.uuid] = tags[`${REPO}:${service.env.CONVEX_TAG ?? 'latest'}`] ?? running[service.uuid] ?? OLD),
  })
  world.add('svc1', 'alpha')
  world.add('svc2', 'beta')
  world.add('svc3', 'gamma')
  return { world, tags, running, registry }
}

export async function cliTools() {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-cli-'))
  tempDirs.push(dir)
  const { convexExport } = await import('./zip')
  await Bun.write(join(dir, 'export.zip'), convexExport())
  await Bun.write(join(dir, 'generate_key'), '#!/bin/sh\necho "$1|key-for-$2"\n')
  await Bun.write(join(dir, 'convex'), `#!/bin/sh\ncase "$1" in\n  --version) echo 1.0.0-fake ;;\n  export) while [ "$1" != "--path" ]; do shift; done; cp "${dir}/export.zip" "$2" ;;\nesac\n`)
  await Bun.spawn(['chmod', '755', join(dir, 'generate_key'), join(dir, 'convex')]).exited
  return { GENERATE_KEY_BIN: join(dir, 'generate_key'), CONVEX_CLI: join(dir, 'convex') }
}

export async function startRollout(slowOn: Record<string, string>, guard: Record<string, unknown>, options: { soakHours?: number; slowRead?: Parameters<typeof rolloutWorld>[1] } = {}) {
  const setup = rolloutWorld(slowOn, options.slowRead)
  const panel = await startPanel(setup.world, { ...(await cliTools()), AUTOFIX: 'false', BACKUP_HOUR: 'off', UPGRADE_WAIT_SECONDS: '6', DOCKER_HOST: `${setup.world.base}/docker` })
  await panel.until(() => panel.api('GET', '/state'), ({ body }) => body.instances?.length === 3 && body.instances.every((inst: any) => inst.health.ok && inst.updateAvailable), 30)
  expect((await panel.api('POST', '/automation/settings', { pacing: { batchSize: 1, batchPauseMinutes: 0, quietOnly: false }, guard: { minSamples: 3, watchMinutes: 5, maxLatencyFactor: 20, maxLatencyMs: 200, ...guard } })).status).toBe(200)
  const policy = (await panel.api('GET', '/policy')).body.policy
  expect((await panel.api('POST', '/policy', { ...policy, autoUpgrade: true, canary: 'svc1', soakHours: options.soakHours ?? 0, quietHour: new Date().getUTCHours(), sizing: 'off', fixes: false })).status).toBe(200)
  return { ...setup, panel }
}
