import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { convexExport } from './zip'
import { startServer } from './spawn'

export const r2 = { AWS_ACCESS_KEY_ID: 'k', AWS_SECRET_ACCESS_KEY: 's', S3_ENDPOINT_URL: 'https://acct.r2.cloudflarestorage.com', S3_STORAGE_EXPORTS_BUCKET: 'e', S3_STORAGE_SNAPSHOT_IMPORTS_BUCKET: 'i', S3_STORAGE_MODULES_BUCKET: 'm', S3_STORAGE_FILES_BUCKET: 'f', S3_STORAGE_SEARCH_BUCKET: 's' }
export const PASSWORD = 'test-password-123456'
export const root = join(import.meta.dir, '..')
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const tempDirs: string[] = []
export const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-test-'))
  tempDirs.push(dir)
  return dir
}
export const removeTempDirs = () => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))

// One fake of everything the panel talks to: Coolify, Cloudflare, the image registry, GitHub and the alert receivers.
export function fakeWorld() {
  const calls: string[] = []
  const logQueries: string[] = []
  const alerts: any[] = []
  let heartbeats = 0
  let listReads = 0
  const compose = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n"
  const docker = { memory: {} as Record<string, number>, cpu: 0, gone: new Set<string>(), containers: [] as any[] }
  const services: any[] = []
  const down = new Set<string>()
  // Instances that answer late, the most probes of one seen at once, and services Coolify fails to delete.
  const slow: Record<string, number> = {}
  const probes = { running: 0, most: 0 }
  const undeletable: Record<string, number> = {}
  const dns: any[] = []
  const team: Record<string, string> = {}
  const envWrites: { uuid: string; data: Record<string, string> }[] = []
  const zones: Record<string, string> = { 'example.com': 'z1', 'example.co.uk': 'z2' }
  let recordIds = 0
  const cf = (result: unknown) => Response.json({ success: true, errors: [], result })
  // A disposable backend for restore tests, under /verify. It accepts its own key and any listed in alsoAccepts.
  const verify = { key: 'verify-admin-key', alsoAccepts: [] as string[], otherKeys: 401 }

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      const body = req.method === 'GET' ? null : await req.json().catch(() => null)
      if (req.method !== 'GET') calls.push(`${req.method} ${path}${url.search}`)
      if (path.endsWith('/logs')) logQueries.push(url.search)

      if (path.startsWith('/docker/')) {
        const route = path.slice('/docker'.length)
        if (route === '/_ping') return new Response('OK')
        if (route === '/containers/json' && docker.containers.length) return Response.json(docker.containers)
        if (route === '/images/json' && docker.containers.length) return Response.json([])
        if (route === '/info') return Response.json({ NCPU: 16, MemTotal: 32 * 1024 ** 3 })
        const container = route.match(/^\/containers\/(backend|postgres)-([\w-]+)\/(json|stats)$/)
        if (container && docker.gone.has(container[2])) return new Response('{"message":"No such container"}', { status: 404 })
        if (container && container[3] === 'json') return Response.json({ Image: 'sha256:' + 'b'.repeat(64), State: { StartedAt: '2026-12-01T00:00:00Z', OOMKilled: false } })
        if (container) {
          const used = docker.memory[`${container[1]}-${container[2]}`] ?? 100 * 1024 ** 2
          docker.cpu += 1e8
          return Response.json({ memory_stats: { usage: used, limit: 32 * 1024 ** 3, stats: { anon: used, shmem: 0, inactive_file: 0 } }, cpu_stats: { cpu_usage: { total_usage: docker.cpu }, system_cpu_usage: Date.now() * 1e6, online_cpus: 16, throttling_data: { periods: 0, throttled_periods: 0 } } })
        }
        if (route.startsWith('/images/') && route.endsWith('/json')) return Response.json({ Id: 'sha256:' + 'b'.repeat(64), Created: '2026-12-01T00:00:00Z', Config: { Labels: { 'org.opencontainers.image.revision': 'c'.repeat(40) } }, RepoDigests: [] })
        if (route.startsWith('/images/')) return new Response(null, { status: 201 })
        return new Response('not found', { status: 404 })
      }
      if (path === '/alert') return alerts.push(body), new Response('ok')
      if (path === '/heartbeat') return heartbeats++, new Response('ok')
      if (path.endsWith('/api/check_admin_key') && (path.startsWith('/verify/') || world.strictKeys)) {
        const given = req.headers.get('authorization') ?? ''
        if (path.startsWith('/verify/')) return [verify.key, ...verify.alsoAccepts].some((key) => given === `Convex ${key}`) ? new Response('ok') : new Response('bad key', { status: verify.otherKeys })
        const service = services.find((entry) => entry.uuid === path.split('/')[2])
        if (!service || down.has(service.uuid)) return new Response('down', { status: 502 })
        return given === `Convex ${service.env.INSTANCE_NAME ?? 'convex-self-hosted'}|key-for-${service.env.INSTANCE_SECRET}` ? new Response('ok') : new Response('bad key', { status: 401 })
      }
      if (path.startsWith('/inst/') && path.endsWith('/app_metrics/stream_udf_execution'))
        return Response.json({ newCursor: 5, entries: url.searchParams.get('cursor') === '0' ? [{ kind: 'Completion', udfType: 'Mutation', componentPath: null, identifier: 'orders:place', timestamp: Date.now() / 1000, cachedResult: false, executionTime: 0.03, error: null, occInfo: null, usageStats: { databaseReadDocuments: 4, databaseReadBytes: 800 } }] : [] })
      if (slow[path.split('/')[2]] && path.startsWith('/inst/') && path.endsWith('/version')) {
        probes.most = Math.max(probes.most, ++probes.running)
        await sleep(slow[path.split('/')[2]])
        probes.running--
      }
      if (path.startsWith('/inst/')) return down.has(path.split('/')[2]) ? new Response('down', { status: 502 }) : new Response('unknown')

      if (path.startsWith('/cf/')) {
        world.dnsCalls++
        if (world.rateLimitDns) return new Response('Slow down', { status: 429, headers: { 'Retry-After': '2' } })
        const parts = path.split('/')
        if (parts[2] === 'zones' && !parts[3] && !url.searchParams.has('name')) return cf(Object.entries(zones).map(([name, id]) => ({ id, name, status: id.startsWith('pending') ? 'pending' : 'active' })))
        if (parts[2] === 'zones' && !parts[3]) return cf(zones[url.searchParams.get('name')!] ? [{ id: zones[url.searchParams.get('name')!] }] : [])
        if (req.method === 'GET') return cf(dns.filter((record) => record.zone === parts[3] && record.name === url.searchParams.get('name')))
        if (req.method === 'POST') return dns.push({ id: `n${++recordIds}`, zone: parts[3], ...body }), cf({})
        if (req.method === 'DELETE') return world.refuseDnsDelete ? new Response('{}', { status: 403 }) : (dns.splice(dns.findIndex((record) => record.id === parts[5]), 1), cf({}))
        return Object.assign(dns.find((record) => record.id === parts[5]), body), cf({})
      }

      if (path.startsWith('/registry/') && world.registryDown) return new Response('down', { status: 503 })
      // GitHub refuses Convex's old image name outright.
      if (path === '/registry/token') return url.searchParams.get('scope')!.includes('get-convex/') ? new Response('{}', { status: 403 }) : Response.json({ token: 't' })
      if (path === '/registry/v2/convex/convex-backend/manifests/latest') return Response.json({ manifests: [{ digest: 'sha256:amd', platform: { architecture: 'amd64' } }, { digest: 'sha256:arm', platform: { architecture: 'arm64' } }] })
      // Whether the registry has a build under its commit. Set per test.
      if (path.startsWith('/registry/v2/convex/convex-backend/manifests/c')) return new Response(null, { status: world.commitTag })
      if (path.startsWith('/registry/v2/convex/convex-backend/manifests/sha256:')) return Response.json({ config: { digest: 'sha256:cfg' } })
      if (path === '/registry/v2/convex/convex-backend/blobs/sha256:cfg') return Response.json({ created: '2026-12-17T00:00:00Z', config: { Labels: { 'org.opencontainers.image.revision': 'b'.repeat(40) } } })
      if (path === '/github/repos/acme/app') return Response.json({ full_name: 'acme/app' })
      if (path.startsWith('/github/repos/acme/app/commits/')) return Response.json({ sha: world.head, commit: { message: `Commit ${world.head.slice(0, 7)}\n\nbody` } })
      if (path.startsWith('/github/repos/acme/app/tarball/')) return new Response(world.tarball)
      if (path === '/github/repos/convex/convex-backend/releases/latest')
        return world.dashboard.tag ? Response.json({ tag_name: world.dashboard.tag, published_at: '2026-12-17T00:00:00Z', assets: [{ name: 'dashboard.zip', browser_download_url: `${base}/github/download/dashboard.zip` }] }) : new Response('{}', { status: 404 })
      if (path === '/github/download/dashboard.zip') return new Response(world.dashboard.zip)
      if (path.startsWith('/github/repos/') && !path.startsWith('/github/repos/convex/')) return new Response('{}', { status: 404 })
      if (path.startsWith('/github/repos/convex/convex-backend/compare/'))
        return (world.compareAuth = req.headers.get('authorization')), Response.json({
          status: 'ahead', total_commits: 3, html_url: 'https://github.com/convex/convex-backend/compare/x...y',
          commits: [
            { sha: '1'.repeat(40), commit: { message: 'dashboard: tweak a button', author: { date: '2026-12-15T00:00:00Z' } } },
            { sha: '2'.repeat(40), commit: { message: 'Fix a panic in the search index flusher\n\nlong body', author: { date: '2026-12-16T00:00:00Z' } } },
            { sha: '3'.repeat(40), commit: { message: 'dashboard: self-hosted login copy', author: { date: '2026-12-16T00:00:00Z' } } },
          ],
        })

      const parts = path.replace('/api/v1', '').split('/')
      if (parts[1] === 'team' && parts[2] === 'envs') return Response.json(Object.entries(team).map(([key, value]) => ({ key, value })))
      if (parts[1] === 'services' && !parts[2] && req.method === 'POST') {
        services.push({ uuid: 'new1', name: body.name, project_uuid: body.project_uuid, urls: body.urls, docker_compose_raw: Buffer.from(body.docker_compose_raw, 'base64').toString(), env: {}, server_uuid: body.server_uuid, destination_uuid: body.destination_uuid })
        world.fleet?.resources[body.server_uuid]?.push('new1')
        return Response.json({ uuid: 'new1' }, { status: 201 })
      }
      if (parts[1] === 'services' && !parts[2]) return listReads++, Response.json(services)
      if (parts[1] === 'servers' && world.fleet) {
        const fleet = world.fleet
        if (!parts[2]) return Response.json(fleet.servers)
        const found = fleet.servers.find((entry) => entry.uuid === parts[2])
        if (!found) return new Response('not found', { status: 404 })
        if (parts[3] === 'resources') return Response.json((fleet.resources[found.uuid] ?? []).map((uuid) => ({ uuid, type: 'service' })))
        if (parts[3] === 'destinations') return Response.json((fleet.destinations[found.uuid] ?? []).map((uuid) => ({ uuid })))
        return Response.json(found)
      }
      if (parts[1] === 'servers' && parts[3] === 'destinations') return Response.json([{ uuid: 'dest1' }])
      if (parts[1] === 'servers') return Response.json([{ uuid: 'srv1', ip: 'host.docker.internal' }])
      if (parts[1] === 'projects' && req.method === 'POST') return world.projects.push({ uuid: 'made', name: body.name }), Response.json({ uuid: 'made' }, { status: 201 })
      if (parts[1] === 'projects') return Response.json(world.projects)
      if (req.method === 'DELETE' && world.tokenCannotDelete) return Response.json({ message: 'Missing required permissions: delete' }, { status: 403 })
      const service = services.find((entry) => entry.uuid === parts[2])
      if (!service) return new Response('not found', { status: 404 })
      const resolve = (value: any) => (typeof value === 'string' ? value.replace(/^\{\{team\.(\w+)\}\}$/, (_, key) => team[key] ?? '') : value)
      if (parts[3] === 'envs' && req.method === 'GET') return Response.json(Object.entries(service.env).map(([key, value]) => (world.hideSensitive ? { key } : { key, value, real_value: resolve(value) })))
      if (parts[3] === 'envs') return envWrites.push({ uuid: service.uuid, data: Object.fromEntries(body.data.map((entry: any) => [entry.key, entry.value])) }), body.data.forEach((entry: any) => (service.env[entry.key] = entry.value)), Response.json([])
      if (parts[3] === 'clone') return world.clones.push(body.destination_uuid), services.push({ uuid: 'clone1', name: body.name, docker_compose_raw: service.docker_compose_raw, env: {} }), Response.json({ uuid: 'clone1' }, { status: 201 })
      if (parts[3] === 'restart') {
        if (world.slowRestart) setTimeout(() => down.add(service.uuid), 100), setTimeout(() => down.delete(service.uuid), world.slowRestart)
        else service.env.CONVEX_TAG === 'broken' ? down.add(service.uuid) : down.delete(service.uuid)
        return Response.json({})
      }
      if (parts[3] === 'stop') return down.add(service.uuid), (service.status = 'exited'), Response.json({})
      if (parts[3] === 'start') return down.delete(service.uuid), (service.status = 'running:healthy'), Response.json({})
      if (parts[3] === 'logs') return Response.json({ logs: service.logs ?? '' })
      if (!parts[3] && req.method === 'PATCH') return body.urls && world.routed.push(body.urls[0].url), body.docker_compose_raw && (service.docker_compose_raw = Buffer.from(body.docker_compose_raw, 'base64').toString()), Response.json({ uuid: service.uuid })
      if (!parts[3] && req.method === 'GET' && world.statusReads.length) return Response.json({ ...service, status: world.statusReads.shift() })
      if (!parts[3] && req.method === 'GET') return Response.json(world.hideSensitive ? { ...service, detailCompose: undefined } : { ...service, docker_compose_raw: service.docker_compose_raw ?? service.detailCompose })
      if (!parts[3] && req.method === 'DELETE' && undeletable[service.uuid]) return new Response('no', { status: undeletable[service.uuid] })
      if (!parts[3] && req.method === 'DELETE') return services.splice(services.indexOf(service), 1), Response.json({})
      return Response.json({})
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  const addService = (uuid: string, name: string, env: Record<string, string> = {}) =>
    services.push({ uuid, name, docker_compose_raw: compose, env: { INSTANCE_SECRET: 'a'.repeat(64), CONVEX_CLOUD_ORIGIN: `${base}/inst/${uuid}`, CONVEX_SITE_ORIGIN: `${base}/inst/${uuid}/site`, ...env } })
  const world = { server, base, verify, slow, probes, undeletable, commitTag: 404, registryDown: false, strictKeys: false, rateLimitDns: false, refuseDnsDelete: false, tokenCannotDelete: false, slowRestart: 0, statusReads: [] as string[], dnsCalls: 0, calls, logQueries, docker, alerts, services, dns, zones, team, envWrites, down, addService, projects: [{ uuid: 'p1', name: 'Project' }], heartbeats: () => heartbeats, listReads: () => listReads, hideSensitive: false, head: 'a'.repeat(40), compareAuth: null as string | null, tarball: new Uint8Array(), dashboard: { tag: '', zip: new Uint8Array() },
    // Several Coolify servers, when a test needs them. Otherwise one local server, as most installs have.
    fleet: null as { servers: any[]; resources: Record<string, string[]>; destinations: Record<string, string[]> } | null,
    clones: [] as string[], routed: [] as string[] }
  return world
}

// The build container's program, started again after each build as Docker does. Without root it cannot change user.
async function startBuilder(env: Record<string, string>) {
  const dir = await tempDir()
  let on = true
  let proc: ReturnType<typeof Bun.spawn>
  void (async () => {
    while (on) {
      proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'server/builder/supervisor.ts')], { stdout: 'ignore', stderr: 'inherit', env: { PATH: process.env.PATH!, BUILDER_SOCKETS: dir, BUILDER_WORK: join(dir, 'work'), BUILDER_USER: '', BUILDER_REST_SECONDS: '0', ...(env.CONVEX_CLI ? { CONVEX_CLI: env.CONVEX_CLI } : {}) } })
      await proc.exited
    }
  })()
  for (let i = 0; i < 100 && !(await Bun.file(join(dir, 'control.sock')).stat().catch(() => null)); i++) await sleep(50)
  return { dir, stop: () => ((on = false), proc.kill()) }
}

export async function startPanel(world: ReturnType<typeof fakeWorld>, env: Record<string, string> = {}, dataDir?: string) {
  const data = dataDir ?? (await tempDir())
  const sockets = env.ALLOW_GIT_DEPLOYS === 'true' ? await startBuilder(env) : null
  const { url, proc } = await startServer({
    BUILDER_SOCKETS: sockets?.dir ?? '/nonexistent', DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: world.base, COOLIFY_TOKEN: 'tok', COOLIFY_REFRESH_SECONDS: '0',
    DOCKER_SOCKET: '/nonexistent', CHECK_INTERVAL_SECONDS: '1', RESTART_SETTLE_SECONDS: '0', UPGRADE_WAIT_SECONDS: '6', CREATE_WAIT_SECONDS: '3', INSTANCE_STORAGE: 'r2', AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0',
    REGISTRY_URL: `${world.base}/registry`, GITHUB_API_URL: `${world.base}/github`, ...env,
  })
  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { authorization: `Bearer ${PASSWORD}` }) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }
  // The panel answers before its first look at the fleet. Tests start from a panel that has seen it.
  for (let i = 0; world.services.length && i < 40; i++) {
    const { status, body } = await api('GET', '/state')
    if (status !== 200 || (body.instances?.length && body.instances.every((inst: any) => inst.stopped || inst.health.checkedAt))) break
    await sleep(50)
  }
  const until = async (check: (state: any) => boolean, seconds = 15) => {
    let last: any
    for (let i = 0; i < seconds * 5; i++) {
      last = (await api('GET', '/state')).body
      if (last.instances && check(last)) return last
      await sleep(200)
    }
    const { error, instances = [], jobs = [], events = [] } = last
    throw new Error(`The panel never reached the expected state. It last showed: ${JSON.stringify({ error, instances: instances.map((inst: any) => [inst.name, inst.health]), jobs: jobs.map((job: any) => [job.kind, job.status, job.log?.at(-1)]), events: events.slice(0, 5).map((event: any) => event.text) })}`)
  }
  return { url, api, until, data, stop: () => (sockets?.stop(), proc.kill(), proc.exited) }
}

// Stand-ins for the two binaries the panel shells out to: the key generator and the Convex CLI.
export async function fakeTools() {
  const dir = await tempDir()
  const keygen = join(dir, 'generate_key')
  const convex = join(dir, 'convex')
  await writeFile(keygen, '#!/bin/sh\necho "$1|key-for-$2"\n')
  await writeFile(
    convex,
    `#!/bin/sh
echo "$@" >> "${dir}/calls"
case "$1 $2" in
  "--version "*) echo 1.0.0-fake ;;
  "export "*) [ -f "${dir}/export-fail" ] && { echo "export broke" >&2; exit 1; }
    url=""; while [ "$1" != "--path" ]; do [ "$1" = "--url" ] && url="$2"; shift; done
    while [ -f "${dir}/hold-$(basename "$url")" ]; do sleep 0.05; done
    if [ -f "${dir}/export-corrupt" ]; then echo not-a-zip > "$2"
    elif [ -f "${dir}/export-hang" ]; then echo partial > "$2"; while [ -f "${dir}/export-hang" ]; do sleep 0.05; done; exit 1
    elif [ -n "$url" ] && [ -f "${dir}/export-$(echo "$url" | tr -c 'a-zA-Z0-9\n' '_').zip" ]; then cp "${dir}/export-$(echo "$url" | tr -c 'a-zA-Z0-9\n' '_').zip" "$2"
    else cp "${dir}/export.zip" "$2"; fi ;;
  "env list") cat "${dir}/env" 2>/dev/null || true ;;
  "env set") echo "$3=$(cat "$5")" >> "${dir}/env" ;;
  "env remove") grep -v "^$3=" "${dir}/env" > "${dir}/env.next"; mv "${dir}/env.next" "${dir}/env" ;;
  "deploy --dry-run") env > "${dir}/deploy-env"; [ -f "${dir}/delete-flag" ] && printf '✔ Would delete table indexes:\\n  [-] things.by_name   name\\n'; echo "Would have deployed" ;;
  "deploy -y") echo "$(cat package.json | tr -d ' \\n')" >> "${dir}/deploys" ;;
esac
`,
  )
  await chmod(keygen, 0o755)
  await chmod(convex, 0o755)
  await writeFile(join(dir, 'export.zip'), convexExport())
  return { dir, env: { GENERATE_KEY_BIN: keygen, CONVEX_CLI: convex }, calls: () => readFile(join(dir, 'calls'), 'utf8').catch(() => '') }
}

export const jobById = (panel: Awaited<ReturnType<typeof startPanel>>, id: number, seconds = 30) =>
  panel.until((state) => state.jobs.some((job: any) => job.id === id && job.status !== 'running'), seconds).then((state) => state.jobs.find((job: any) => job.id === id))
export const touch = (path: string) => writeFile(path, '')
export const exportFor = (url: string) => `export-${url.replace(/[^a-zA-Z0-9]/g, '_')}.zip`
