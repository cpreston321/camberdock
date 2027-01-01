import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './spawn'

const PASSWORD = 'test-password-123456'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Coolify and Hostinger on one fake host: Coolify under /api/v1, Hostinger under /api/vps and /api/billing.
function fakeApis() {
  const servers: any[] = [{ uuid: 'main', name: 'main', ip: 'host.docker.internal', settings: { is_reachable: true, is_usable: true } }]
  const vms: any[] = []
  const orders: any[] = []
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const path = url.pathname
      const body = req.method === 'GET' ? null : await req.json().catch(() => null)
      if (path === '/api/billing/v1/catalog') return Response.json([{ id: 'hostingercom-vps-kvm2', name: 'KVM 2', prices: [{ id: 'kvm2-1m', currency: 'USD', price: 1799, first_period_price: 899, period: 1, period_unit: 'month' }] }])
      if (path === '/api/vps/v1/data-centers') return Response.json([{ id: 19, city: 'Vilnius', location: 'lt' }])
      if (path === '/api/vps/v1/templates') return Response.json([{ id: 1130, name: 'Ubuntu 24.04 LTS' }])
      if (path === '/api/vps/v1/virtual-machines' && req.method === 'GET') return Response.json(vms)
      if (path === '/api/vps/v1/virtual-machines' && req.method === 'POST') {
        orders.push(body)
        const vm = { id: 501, hostname: body.setup.hostname, state: 'running', cpus: 2, memory: 8192, ipv4: [{ address: '198.51.100.77' }] }
        vms.push(vm)
        return Response.json({ order: { id: 1 }, virtual_machine: vm })
      }
      if (path.startsWith('/api/vps/v1/virtual-machines/')) return Response.json(vms.find((vm) => String(vm.id) === path.split('/').pop()))

      const parts = path.replace('/api/v1', '').split('/')
      if (parts[1] === 'security') return Response.json({ public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHttpTest coolify' })
      if (parts[1] === 'servers' && !parts[2] && req.method === 'POST') {
        servers.push({ uuid: 'fresh', name: body.name, ip: body.ip, settings: { is_reachable: false, is_usable: false }, key: body.private_key_uuid })
        return Response.json({ uuid: 'fresh' }, { status: 201 })
      }
      if (parts[1] === 'servers' && !parts[2]) return Response.json(servers)
      if (parts[1] === 'servers' && parts[3] === 'validate') {
        const found = servers.find((entry) => entry.uuid === parts[2])
        if (found) found.settings = { is_reachable: true, is_usable: true }
        return Response.json({ message: 'Validation started.' })
      }
      if (parts[1] === 'servers' && parts[3] === 'resources') return Response.json([])
      if (parts[1] === 'servers' && parts[3] === 'destinations') return Response.json([{ uuid: `dest-${parts[2]}` }])
      if (parts[1] === 'servers') return Response.json(servers.find((entry) => entry.uuid === parts[2]) ?? {})
      if (parts[1] === 'services') return Response.json([])
      return new Response('not found', { status: 404 })
    },
  })
  return { server, base: `http://127.0.0.1:${server.port}`, servers, orders }
}

describe('server ordering over HTTP', () => {
  const fake = fakeApis()
  let data: string
  let proc: Bun.Subprocess
  let url: string
  const api = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
  }

  beforeAll(async () => {
    data = await mkdtemp(join(tmpdir(), 'provisioning-http-'))
    ;({ url, proc } = await startServer({
      DATA_DIR: data, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: fake.base, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent',
      CHECK_INTERVAL_SECONDS: '1', AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', INSTANCE_STORAGE: 'local', SERVER_IP: '203.0.113.7',
      REGISTRY_URL: `${fake.base}/registry`, GITHUB_API_URL: `${fake.base}/github`,
      HOSTINGER_API_TOKEN: 'fake-token', HOSTINGER_API_URL: fake.base, PROVISION_PAID: 'true', PROVISION_COOLIFY_KEY_UUID: 'key-1', PROVISION_POLL_SECONDS: '0.05',
      COST_CPU_CORE_MONTH: '2', COST_MEMORY_GB_MONTH: '1',
    }))
  })
  afterAll(async () => {
    proc.kill()
    await proc.exited
    fake.server.stop(true)
    await rm(data, { recursive: true, force: true })
  })

  test('quotes, orders once with the typed name and charge, and registers the server in Coolify', async () => {
    const status = await api('GET', '/provisioning')
    expect(status.status).toBe(200)
    expect(status.body).toMatchObject({ paidActions: true, coolifyKey: true, providers: [{ id: 'hostinger', configured: true }, { id: 'hetzner', configured: false }] })

    const catalog = await api('GET', '/provisioning/catalog/hostinger')
    expect(catalog.body.plans.map((plan: any) => plan.id)).toEqual(['kvm2-1m'])

    const plan = await api('POST', '/provisioning/plan', { provider: 'hostinger', plan: 'kvm2-1m', region: '19', image: '1130', hostname: 'convex-9.example.com' })
    expect(plan.body.ok).toBe(true)
    const order = { quote: plan.body.quote.id, idempotencyKey: 'http-order-1', confirm: 'convex-9.example.com', acknowledgeCents: 899 }
    expect((await api('POST', '/provisioning', { ...order, acknowledgeCents: 0 })).status).toBe(400)
    expect(fake.orders).toEqual([])

    const placed = await api('POST', '/provisioning', order)
    expect(placed.status).toBe(202)
    let request: any
    for (let i = 0; i < 100; i++) {
      request = (await api('GET', `/provisioning/${placed.body.request.id}`)).body
      if (request.state === 'ready' || request.state === 'attention') break
      await sleep(50)
    }
    expect(request).toMatchObject({ state: 'ready', machineId: '501', coolifyUuid: 'fresh', ip: '198.51.100.77' })
    expect(fake.servers.find((entry) => entry.uuid === 'fresh')).toMatchObject({ name: 'convex-9.example.com', key: 'key-1' })

    const replay = await api('POST', '/provisioning', order)
    expect(replay.status).toBe(200)
    expect(replay.body.replayed).toBe(true)
    expect(fake.orders).toHaveLength(1)

    const servers = (await api('GET', '/servers')).body.servers
    expect(servers.find((entry: any) => entry.uuid === 'fresh').settings).toMatchObject({ cpus: 2, memory: '8192M', publicIp: '198.51.100.77' })
  })

  test('reports costs with the configured rates and takes a server bill', async () => {
    const costs = await api('GET', '/costs')
    expect(costs.status).toBe(200)
    expect(costs.body.settings).toMatchObject({ currency: 'USD', cpuCoreMonthCents: 200, memoryGbMonthCents: 100 })
    expect(costs.body.servers.find((entry: any) => entry.uuid === 'fresh')).toMatchObject({ monthlyCents: 1799, source: 'provisioned' })
    expect((await api('PATCH', '/costs/servers/main', { monthly: 'a lot' })).status).toBe(400)
    const entered = await api('PATCH', '/costs/servers/main', { monthly: 12.5 })
    expect(entered.body.servers.find((entry: any) => entry.uuid === 'main')).toMatchObject({ monthlyCents: 1250, source: 'entered' })
    expect((await api('PATCH', '/costs/settings', { windowDays: 3, minCoverage: 0.4 })).body.settings).toMatchObject({ windowDays: 3, minCoverage: 0.4 })
  })
})
