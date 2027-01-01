import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defaultCostSettings, estimateCosts, parseCostSettings } from '../server/provisioning/costs'
import { hetzner } from '../server/provisioning/hetzner'
import { hostinger, priceOf } from '../server/provisioning/hostinger'
import { createProvisioning, type ProvisioningDeps } from '../server/provisioning/service'
import type { ManagedServer } from '../server/fleet/servers'

const GiB = 1024 ** 3
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly coolify'

// Hostinger's public API, as far as ordering a VPS needs it. `boots` is how many reads a new machine takes to run.
function fakeHostinger(options: { charge?: number; boots?: number; orderFails?: 'network' | 422 | 'network-after-create'; pending?: boolean } = {}) {
  const vms: any[] = []
  const orders: any[] = []
  const reads = new Map<number, number>()
  const fetcher = async (input: string, init: RequestInit = {}) => {
    const url = new URL(input)
    const method = init.method ?? 'GET'
    const path = url.pathname
    if (path === '/api/billing/v1/catalog')
      return Response.json([
        {
          id: 'hostingercom-vps-kvm2',
          name: 'KVM 2',
          category: 'VPS',
          metadata: null,
          prices: [
            { id: 'hostingercom-vps-kvm2-usd-1m', name: 'KVM 2 (billed every month)', currency: 'USD', price: 1799, first_period_price: options.charge ?? 899, period: 1, period_unit: 'month' },
            { id: 'hostingercom-vps-kvm2-usd-1y', name: 'KVM 2 (billed every year)', currency: 'USD', price: 14388, first_period_price: 8388, period: 1, period_unit: 'year' },
          ],
        },
      ])
    if (path === '/api/vps/v1/data-centers') return Response.json([{ id: 19, name: 'bnk', location: 'lt', city: 'Vilnius', continent: 'Europe' }])
    if (path === '/api/vps/v1/templates') return Response.json([{ id: 1130, name: 'Ubuntu 24.04 LTS' }, { id: 1131, name: 'Ubuntu 24.04 with Coolify' }])
    if (path === '/api/vps/v1/virtual-machines' && method === 'GET') return Response.json(vms)
    if (path === '/api/vps/v1/virtual-machines' && method === 'POST') {
      const body = JSON.parse(String(init.body))
      orders.push(body)
      if (options.orderFails === 'network') throw new Error('socket hang up')
      if (options.orderFails === 422) return Response.json({ message: 'The payment method was declined' }, { status: 422 })
      if (options.pending) return Response.json({ order: { id: 77 }, virtual_machine: null }, { status: 202 })
      const vm = { id: 1000 + vms.length + 1, hostname: body.setup.hostname, state: 'creating', cpus: 2, memory: 8192, ipv4: [] as any[] }
      vms.push(vm)
      if (options.orderFails === 'network-after-create') throw new Error('connection reset')
      return Response.json({ order: { id: 55 }, virtual_machine: vm })
    }
    const one = path.match(/^\/api\/vps\/v1\/virtual-machines\/(\d+)$/)
    if (one && method === 'GET') {
      const vm = vms.find((entry) => entry.id === Number(one[1]))
      if (!vm) return Response.json({ message: 'not found' }, { status: 404 })
      const count = (reads.get(vm.id) ?? 0) + 1
      reads.set(vm.id, count)
      if (count >= (options.boots ?? 2) && vm.state === 'creating') Object.assign(vm, { state: 'running', ipv4: [{ id: 1, address: `198.51.100.${vm.id - 990}` }] })
      return Response.json(vm)
    }
    return Response.json({ message: `no fake for ${method} ${path}` }, { status: 404 })
  }
  return { fetcher, vms, orders }
}

// Coolify's server API and the panel's view of it. A registered server turns reachable once validated.
function fakeFleet() {
  const servers: { uuid: string; name: string; ip: string; validated: boolean }[] = [{ uuid: 'main', name: 'main', ip: 'host.docker.internal', validated: true }]
  const settings: Record<string, any> = {}
  const calls: string[] = []
  const coolify = async (method: string, path: string, body?: any): Promise<any> => {
    calls.push(`${method} ${path}`)
    if (path === '/security/keys/key-1') return { uuid: 'key-1', public_key: KEY }
    if (path === '/servers' && method === 'GET') return servers.map(({ uuid, name, ip }) => ({ uuid, name, ip }))
    if (path === '/servers' && method === 'POST') {
      const uuid = `srv-${servers.length}`
      servers.push({ uuid, name: body.name, ip: body.ip, validated: false })
      return { uuid }
    }
    const validate = path.match(/^\/servers\/([\w-]+)\/validate$/)
    if (validate) {
      const server = servers.find((entry) => entry.uuid === validate[1])
      if (server) server.validated = true
      return { message: 'Validation started.' }
    }
    throw new Error(`no fake for ${method} ${path}`)
  }
  const managed = (server: (typeof servers)[number]): ManagedServer => ({
    uuid: server.uuid,
    name: server.name,
    ip: server.ip,
    local: server.uuid === 'main',
    reachable: server.validated,
    usable: server.validated,
    destination: `dest-${server.uuid}`,
    destinationProblem: null,
    services: [],
    settings: settings[server.uuid] ?? {},
    capacity: { cpus: settings[server.uuid]?.cpus ?? null, memory: settings[server.uuid]?.memory ? 8 * GiB : null, reserved: 1.5 * GiB, source: settings[server.uuid] ? 'declared' : 'unknown' },
  })
  const inventory = {
    refresh: async () => {},
    list: () => servers.map(managed),
    get: (uuid: string) => {
      const server = servers.find((entry) => entry.uuid === uuid)
      return server ? managed(server) : null
    },
    update: async (uuid: string, next: any) => void (settings[uuid] = next),
    status: () => ({ error: null }),
  }
  return { coolify, inventory, servers, settings, calls }
}

describe('ordering a server', () => {
  let data: string
  const events: string[] = []
  beforeEach(async () => {
    data = await mkdtemp(join(tmpdir(), 'provisioning-'))
    events.length = 0
  })
  afterEach(() => rm(data, { recursive: true, force: true }))

  const make = (fleet: ReturnType<typeof fakeFleet>, cloud: ReturnType<typeof fakeHostinger>, env: Record<string, string> = {}, extra: Partial<ProvisioningDeps> = {}) =>
    createProvisioning({
      dataDir: data,
      env: { PROVISION_PAID: 'true', PROVISION_COOLIFY_KEY_UUID: 'key-1', PROVISION_POLL_SECONDS: '0.001', HOSTINGER_API_TOKEN: 'fake', ...env },
      coolify: fleet.coolify,
      inventory: fleet.inventory,
      record: async (level, instance, text) => void events.push(`${level} ${instance}: ${text}`),
      actor: () => 'owner@example.com',
      instances: () => [],
      samples: () => [],
      sampleSeconds: 300,
      providers: [hostinger({ token: 'fake', fetch: cloud.fetcher })],
      sleep: async () => {},
      ...extra,
    })
  const input = { provider: 'hostinger', plan: 'hostingercom-vps-kvm2-usd-1m', region: '19', image: '1130', hostname: 'convex-2.example.com' }

  test('quotes the plan with its price and checks, then orders once, boots, registers in Coolify and validates', async () => {
    const fleet = fakeFleet()
    const cloud = fakeHostinger()
    const service = make(fleet, cloud)
    await service.init()

    const plan = await service.plan(input)
    expect(plan.ok).toBe(true)
    expect(plan.quote).toMatchObject({ planName: 'KVM 2 · billed monthly', regionName: 'Vilnius, LT', imageName: 'Ubuntu 24.04 LTS', cpus: 2, memoryBytes: 8 * GiB })
    expect(plan.quote!.price).toEqual({ currency: 'USD', firstChargeCents: 899, monthlyCents: 1799, term: 'Billed monthly: 8.99 USD now, then 17.99 USD' })
    expect(cloud.orders).toEqual([])

    await expect(service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-1', confirm: 'wrong', acknowledgeCents: 899 })).rejects.toThrow('Type convex-2.example.com to confirm')
    await expect(service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-1', confirm: 'convex-2.example.com', acknowledgeCents: 1799 })).rejects.toThrow('Confirm the charge of 8.99 USD')
    expect(cloud.orders).toEqual([])

    const { request, replayed } = await service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-1', confirm: 'Convex-2.example.com', acknowledgeCents: 899 })
    expect(replayed).toBe(false)
    await service.idle()

    expect(cloud.orders).toHaveLength(1)
    expect(cloud.orders[0]).toEqual({ item_id: 'hostingercom-vps-kvm2-usd-1m', setup: { template_id: 1130, data_center_id: 19, hostname: 'convex-2.example.com', ssh_keys: [KEY], enable_backups: false, install_monarx: false } })
    const done = service.status().requests.find((entry) => entry.id === request.id)!
    expect(done).toMatchObject({ state: 'ready', machineId: '1001', ip: '198.51.100.11', coolifyUuid: 'srv-1', orderSent: true, by: 'owner@example.com' })
    expect(fleet.calls).toContain('POST /servers')
    expect(fleet.servers[1]).toMatchObject({ name: 'convex-2.example.com', ip: '198.51.100.11', validated: true })
    expect(fleet.settings['srv-1']).toMatchObject({ cpus: 2, memory: '8192M', publicIp: '198.51.100.11', note: 'Hostinger KVM 2 · billed monthly, Vilnius, LT' })
    expect(events.some((line) => line.includes('Server ordered from Hostinger by owner@example.com'))).toBe(true)

    // The same key returns the same order and buys nothing more, even after the quote is gone.
    const again = await service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-1', confirm: 'convex-2.example.com', acknowledgeCents: 899 })
    expect(again.replayed).toBe(true)
    expect(again.request.id).toBe(request.id)
    expect(cloud.orders).toHaveLength(1)

    // The name is now taken in Coolify and at Hostinger.
    const second = await service.plan(input)
    expect(second.ok).toBe(false)
    expect(second.checks.find((check) => check.name === 'Name')?.state).toBe('fail')
  })

  test('confirmations sent at the same time order once', async () => {
    const cloud = fakeHostinger()
    const service = make(fakeFleet(), cloud)
    const confirm = (quote: string, idempotencyKey: string, hostname = input.hostname) => service.order({ quote, idempotencyKey, confirm: hostname, acknowledgeCents: 899 }).then(
      (result) => (result.replayed ? 'replayed' : 'placed'),
      (error: Error & { status?: number }) => error.status,
    )
    const first = (await service.plan(input)).quote!.id
    expect(await Promise.all([confirm(first, 'same-key-1'), confirm(first, 'same-key-1')])).toEqual(['placed', 'replayed'])
    await service.idle()
    await service.dismiss(service.status().requests[0].id)

    const [a, b] = [(await service.plan({ ...input, hostname: 'race.example.com' })).quote!.id, (await service.plan({ ...input, hostname: 'race.example.com' })).quote!.id]
    expect((await Promise.all([confirm(a, 'race-key-a', 'race.example.com'), confirm(a, 'race-key-b', 'race.example.com'), confirm(b, 'race-key-c', 'race.example.com')])).sort()).toEqual([409, 409, 'placed'].sort() as any)
    await service.idle()
    expect(cloud.orders.map((order) => order.setup.hostname)).toEqual([input.hostname, 'race.example.com'])
  })

  const orderOf = async (service: ReturnType<typeof make>, key: string, hostname = input.hostname) => {
    const { quote } = await service.plan({ ...input, hostname })
    return service.order({ quote: quote!.id, idempotencyKey: key, confirm: hostname, acknowledgeCents: 899 })
  }

  test('a failed ledger write buys nothing, ends nothing and does not stop later writes', async () => {
    const cloud = fakeHostinger()
    const service = make(fakeFleet(), cloud)
    await mkdir(join(data, 'provisioning.json.tmp'))
    await expect(orderOf(service, 'order-key-d1')).rejects.toThrow('EISDIR')
    expect(service.status().requests).toEqual([])
    await rm(join(data, 'provisioning.json.tmp'), { recursive: true })
    await orderOf(service, 'order-key-d2')
    await service.idle()
    expect(cloud.orders).toHaveLength(1)
    expect(JSON.parse(await readFile(join(data, 'provisioning.json'), 'utf8')).requests).toHaveLength(1)
  })

  test('a ledger that fails while an order runs is reported, and written again once the disk recovers', async () => {
    const cloud = fakeHostinger()
    let broken = false
    const fleet = fakeFleet()
    const service = make(fleet, cloud, {}, {
      sleep: async () => {
        if (broken) return
        broken = true
        await mkdir(join(data, 'provisioning.json.tmp'))
      },
    })
    await orderOf(service, 'order-key-e1')
    await service.idle()
    expect(service.status().requests[0].error).toContain('could not be saved')
    await rm(join(data, 'provisioning.json.tmp'), { recursive: true })
    await service.dismiss(service.status().requests[0].id)
    expect(JSON.parse(await readFile(join(data, 'provisioning.json'), 'utf8')).requests[0]).toMatchObject({ state: 'dismissed', machineId: '1001' })
  })

  test('a ledger or cost file that cannot be read stops the start instead of loading as empty', async () => {
    for (const name of ['provisioning.json', 'costs.json']) {
      await mkdir(join(data, name))
      await expect(make(fakeFleet(), fakeHostinger()).init()).rejects.toThrow('EISDIR')
      await rm(join(data, name), { recursive: true })
    }
  })

  test('cost saves made at the same time all land in a readable file', async () => {
    const fleet = fakeFleet()
    const service = make(fleet, fakeHostinger())
    await Promise.all([1, 22222, 3, 44444, 5].map((monthly) => service.setServerBill('main', { monthly })))
    expect(JSON.parse(await readFile(join(data, 'costs.json'), 'utf8')).servers.main.monthlyCents).toBe(500)
  })

  test('an old failed order is not retried while a newer one holds the name', async () => {
    const cloud = fakeHostinger({ orderFails: 422 })
    const service = make(fakeFleet(), cloud)
    const first = (await orderOf(service, 'order-key-f1')).request
    await service.idle()
    // The newer order goes through, on a panel that loaded the failed one from disk.
    const ok = fakeHostinger()
    const later = make(fakeFleet(), ok)
    await later.init()
    await orderOf(later, 'order-key-f2')
    await later.idle()
    await expect(later.retry(first.id, { confirm: input.hostname, acknowledgeCents: 899 })).rejects.toThrow('Another order')
    expect(ok.orders).toHaveLength(1)
  })

  test('without PROVISION_PAID it quotes but refuses to order', async () => {
    const cloud = fakeHostinger()
    const service = make(fakeFleet(), cloud, { PROVISION_PAID: 'false' })
    const plan = await service.plan(input)
    expect(plan.ok).toBe(false)
    expect(plan.checks.find((check) => check.name === 'Paid actions')?.state).toBe('fail')
    await expect(service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-2', confirm: input.hostname, acknowledgeCents: 899 })).rejects.toThrow('PROVISION_PAID=true')
    expect(cloud.orders).toEqual([])
  })

  test('refuses a first charge above the spending cap', async () => {
    const service = make(fakeFleet(), fakeHostinger(), { PROVISION_MAX_CHARGE: '50' })
    const plan = await service.plan({ ...input, plan: 'hostingercom-vps-kvm2-usd-1y' })
    expect(plan.quote!.price.firstChargeCents).toBe(8388)
    expect(plan.checks.find((check) => check.name === 'Spending cap')).toMatchObject({ state: 'fail' })
    await expect(service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-3', confirm: input.hostname, acknowledgeCents: 8388 })).rejects.toThrow('Spending cap')
  })

  test('a provider price change after confirmation stops the purchase', async () => {
    const options = { charge: 899 }
    const cloud = fakeHostinger(options)
    const service = make(fakeFleet(), cloud)
    const plan = await service.plan(input)
    options.charge = 999
    await service.order({ quote: plan.quote!.id, idempotencyKey: 'price-change-1', confirm: input.hostname, acknowledgeCents: 899 })
    await service.idle()
    expect(cloud.orders).toEqual([])
    expect(service.status().requests[0].error).toContain('price changed')
  })

  test('a declined order fails without buying, and a retry needs the charge confirmed again', async () => {
    const cloud = fakeHostinger({ orderFails: 422 })
    const service = make(fakeFleet(), cloud)
    const plan = await service.plan(input)
    const { request } = await service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-4', confirm: input.hostname, acknowledgeCents: 899 })
    await service.idle()
    expect(service.status().requests[0]).toMatchObject({ id: request.id, state: 'failed', orderSent: false, machineId: null })
    expect(service.status().requests[0].error).toContain('declined')
    await expect(service.retry(request.id, { confirm: input.hostname })).rejects.toThrow('Confirm the charge')
  })

  test('when it is unknown whether an order went through, a retry finds the machine instead of buying another', async () => {
    const cloud = fakeHostinger({ orderFails: 'network-after-create' })
    const service = make(fakeFleet(), cloud)
    const plan = await service.plan(input)
    const { request } = await service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-5', confirm: input.hostname, acknowledgeCents: 899 })
    await service.idle()
    expect(service.status().requests[0]).toMatchObject({ state: 'attention', orderSent: true })
    expect(service.status().requests[0].attention).toContain('not known whether Hostinger took the order')
    await service.retry(request.id, { confirm: input.hostname, acknowledgeCents: 899 })
    await service.idle()
    expect(cloud.orders).toHaveLength(1)
    expect(service.status().requests[0]).toMatchObject({ state: 'ready', machineId: '1001' })
  })

  test('an order a restart cut off continues from disk and adopts the machine it already bought', async () => {
    const cloud = fakeHostinger()
    cloud.vms.push({ id: 1001, hostname: 'convex-2.example.com', state: 'running', cpus: 2, memory: 8192, ipv4: [{ address: '198.51.100.11' }] })
    const stored = {
      requests: [
        {
          id: 'prv-restart', idempotencyKey: 'order-key-6', provider: 'hostinger', plan: input.plan, region: '19', image: '1130', hostname: input.hostname,
          planName: 'KVM 2', regionName: 'Vilnius', imageName: 'Ubuntu', price: { currency: 'USD', firstChargeCents: 899, monthlyCents: 1799, term: 'x' },
          cpus: 2, memoryBytes: 8 * GiB, state: 'ordering', step: null, machineId: null, ip: null, coolifyUuid: null, orderSent: true, reorderConfirmed: false,
          createdAt: 1, updatedAt: 1, stepStartedAt: Date.now(), by: null, attention: null, error: null, log: [],
        },
      ],
    }
    await writeFile(join(data, 'provisioning.json'), JSON.stringify(stored))
    const service = make(fakeFleet(), cloud)
    await service.init()
    await service.idle()
    expect(cloud.orders).toEqual([])
    expect(service.status().requests[0]).toMatchObject({ state: 'ready', machineId: '1001', coolifyUuid: 'srv-1' })
    expect(JSON.parse(await readFile(join(data, 'provisioning.json'), 'utf8')).requests[0].state).toBe('ready')
  })

  test('a sent order with no machine listed after a restart waits for a person instead of ordering again', async () => {
    const cloud = fakeHostinger()
    const service = make(fakeFleet(), cloud)
    await writeFile(
      join(data, 'provisioning.json'),
      JSON.stringify({ requests: [{ id: 'prv-lost', idempotencyKey: 'order-key-7', provider: 'hostinger', plan: input.plan, region: '19', image: '1130', hostname: input.hostname, planName: 'KVM 2', regionName: 'Vilnius', imageName: 'Ubuntu', price: { currency: 'USD', firstChargeCents: 899, monthlyCents: 1799, term: 'x' }, cpus: 2, memoryBytes: null, state: 'ordering', step: null, machineId: null, ip: null, coolifyUuid: null, orderSent: true, reorderConfirmed: false, createdAt: 1, updatedAt: 1, stepStartedAt: Date.now(), by: null, attention: null, error: null, log: [] }] }),
    )
    await service.init()
    await service.idle()
    expect(cloud.orders).toEqual([])
    expect(service.status().requests[0].state).toBe('attention')
    expect(service.status().requests[0].attention).toContain('Adopt the server by its ID')
  })

  test('a payment Hostinger is still processing stops for a person, who adopts the machine by its ID', async () => {
    const cloud = fakeHostinger({ pending: true })
    const service = make(fakeFleet(), cloud)
    const plan = await service.plan(input)
    const { request } = await service.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-8', confirm: input.hostname, acknowledgeCents: 899 })
    await service.idle()
    expect(service.status().requests[0].state).toBe('attention')
    expect(service.status().requests[0].attention).toContain('hPanel')
    cloud.vms.push({ id: 2001, hostname: input.hostname, state: 'running', cpus: 2, memory: 8192, ipv4: [{ address: '198.51.100.30' }] })
    await expect(service.adopt(request.id, { confirm: input.hostname, machineId: 'x y' })).rejects.toThrow('server ID')
    await service.adopt(request.id, { confirm: input.hostname, machineId: '2001' })
    await service.idle()
    expect(cloud.orders).toHaveLength(1)
    expect(service.status().requests[0]).toMatchObject({ state: 'ready', ip: '198.51.100.30' })
  })

  test('reuses a Coolify server that already has the address, and gives up waiting with a clear next step', async () => {
    const fleet = fakeFleet()
    fleet.servers.push({ uuid: 'already', name: 'old-name', ip: '198.51.100.11', validated: false })
    let clock = 1_000_000
    const cloud = fakeHostinger({ boots: 1 })
    const original = fleet.coolify
    // Validation never succeeds here, so the order stops once the wait runs out.
    fleet.coolify = async (method, path, body) => (path.endsWith('/validate') ? { message: 'started' } : original(method, path, body))
    const rebuilt = make(fleet, cloud, { PROVISION_WAIT_MINUTES: '1' }, { now: () => clock, sleep: async () => void (clock += 30_000) })
    const plan = await rebuilt.plan(input)
    await rebuilt.order({ quote: plan.quote!.id, idempotencyKey: 'order-key-9', confirm: input.hostname, acknowledgeCents: 899 })
    await rebuilt.idle()
    const stopped = rebuilt.status().requests[0]
    expect(stopped).toMatchObject({ state: 'attention', coolifyUuid: 'already' })
    expect(stopped.attention).toContain('Coolify has not validated')
    expect(fleet.calls.filter((call) => call === 'POST /servers')).toEqual([])
    await expect(rebuilt.dismiss(stopped.id)).resolves.toMatchObject({ state: 'dismissed' })
    expect(rebuilt.status().requests).toEqual([])
  })
})

describe('provider adapters', () => {
  test('Hostinger prices a yearly term as its monthly equivalent and the full first charge', () => {
    expect(priceOf({ currency: 'usd', price: 14388, first_period_price: 8388, period: 1, period_unit: 'year' })).toEqual({ currency: 'USD', firstChargeCents: 8388, monthlyCents: 1199, term: 'Billed every 12 months: 83.88 USD now, then 143.88 USD per term' })
    expect(priceOf({ price: 100, period: 7, period_unit: 'day' })).toBeNull()
  })

  test('Hetzner lists prices per location, labels the order and finds it again by label', async () => {
    const sent: { method: string; path: string; body?: any }[] = []
    const fetcher = async (input: string, init: RequestInit = {}) => {
      const url = new URL(input)
      const method = init.method ?? 'GET'
      sent.push({ method, path: url.pathname + url.search, body: init.body ? JSON.parse(String(init.body)) : undefined })
      if (url.pathname === '/v1/server_types')
        return Response.json({ server_types: [{ name: 'cx22', cores: 2, memory: 4, disk: 40, architecture: 'x86', deprecation: null, prices: [{ location: 'fsn1', price_monthly: { net: '3.7900', gross: '4.5101' } }] }, { name: 'cx11', cores: 1, memory: 2, disk: 20, deprecation: { announced: 'x' }, prices: [] }] })
      if (url.pathname === '/v1/locations') return Response.json({ locations: [{ name: 'fsn1', city: 'Falkenstein', country: 'DE' }] })
      if (url.pathname === '/v1/images') return Response.json({ images: [{ name: 'ubuntu-24.04', description: 'Ubuntu 24.04' }] })
      if (url.pathname === '/v1/ssh_keys' && method === 'GET')
        return url.searchParams.get('page') === '2'
          ? Response.json({ ssh_keys: [{ id: 9, public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKeyOnly' }], meta: { pagination: { next_page: null } } })
          : Response.json({ ssh_keys: [{ id: 1, public_key: 'ssh-ed25519 AAAAother' }], meta: { pagination: { next_page: 2 } } })
      if (url.pathname === '/v1/servers' && method === 'POST') return Response.json({ server: { id: 42, name: 'edge-3', status: 'initializing', public_net: { ipv4: { ip: '203.0.113.9' } }, server_type: { cores: 2, memory: 4 } }, action: { id: 7 } }, { status: 201 })
      if (url.pathname === '/v1/servers' && url.searchParams.get('label_selector') === 'camberdock-request=prv-1') return Response.json({ servers: [{ id: 42, name: 'edge-3', status: 'running', public_net: { ipv4: { ip: '203.0.113.9' } } }] })
      if (url.pathname === '/v1/servers') return Response.json({ servers: [] })
      return Response.json({ error: { message: 'nope' } }, { status: 404 })
    }
    const provider = hetzner({ token: 't', fetch: fetcher })
    const catalog = await provider.catalog()
    expect(catalog.plans.map((plan) => plan.id)).toEqual(['cx22'])
    expect(provider.priceOf(catalog, 'cx22', 'fsn1')).toMatchObject({ currency: 'EUR', firstChargeCents: 451, monthlyCents: 451 })
    expect(provider.priceOf(catalog, 'cx22', 'nbg1')).toBeNull()
    expect(catalog.images[0]).toMatchObject({ id: 'ubuntu-24.04', recommended: true })
    const result = await provider.order({ requestId: 'prv-1', plan: 'cx22', region: 'fsn1', image: 'ubuntu-24.04', hostname: 'edge-3', publicKey: KEY })
    expect(result.machine).toMatchObject({ id: '42', state: 'pending', ipv4: '203.0.113.9', memoryBytes: 4 * GiB })
    expect(sent.find((entry) => entry.method === 'POST')!.body).toMatchObject({ server_type: 'cx22', location: 'fsn1', ssh_keys: [9], labels: { 'camberdock-request': 'prv-1' } })
    expect(await provider.findExisting({ requestId: 'prv-1', hostname: 'edge-3' })).toMatchObject({ id: '42', state: 'running' })
    expect(await provider.findExisting({ requestId: 'prv-2', hostname: 'other' })).toBeNull()
  })
})

describe('instance costs', () => {
  const settings = { currency: 'USD', cpuCoreMonthCents: 200, memoryGbMonthCents: 100, windowDays: 1, minCoverage: 0.5 }
  const now = 10 * 86_400_000
  // One sample every 5 minutes for the last `hours`.
  const samples = (hours: number, cpu: number, memory: number) => Array.from({ length: hours * 12 }, (_, i) => ({ at: now - i * 300_000, cpu, memory }))

  test('prices measured use at the rates and splits a known bill by what each instance used', () => {
    const report = estimateCosts({
      settings,
      sampleSeconds: 300,
      now,
      servers: [
        { uuid: 'a', name: 'a', cpus: 4, memoryBytes: 16 * GiB, bill: { monthlyCents: 2400, currency: 'USD', source: 'entered' } },
        { uuid: 'b', name: 'b', cpus: 2, memoryBytes: 4 * GiB, bill: { monthlyCents: 451, currency: 'EUR', source: 'provisioned' } },
      ],
      instances: [
        { uuid: 'i1', name: 'busy', server: 'a', stopped: false, samples: samples(24, 100, 4 * GiB) },
        { uuid: 'i2', name: 'new', server: 'a', stopped: false, samples: samples(6, 50, 2 * GiB) },
        { uuid: 'i3', name: 'idle', server: 'b', stopped: true, samples: [] },
      ],
    })
    const busy = report.instances.find((inst) => inst.uuid === 'i1')!
    expect(busy).toMatchObject({ cpuCores: 1, memoryBytes: 4 * GiB, samples: 288, coverage: 1, confident: true, rateCents: 600 })
    // Server a: CPU is worth 4 × 2.00, memory 16 × 1.00, so weights are 1/3 and 2/3.
    expect(busy.shareCents).toBe(Math.round(2400 * ((1 / 3) * (1 / 4) + (2 / 3) * (4 / 16))))
    const fresh = report.instances.find((inst) => inst.uuid === 'i2')!
    expect(fresh).toMatchObject({ coverage: 0.25, confident: false, rateCents: 300 })
    const serverA = report.servers.find((server) => server.uuid === 'a')!
    expect(serverA.allocatedCents! + serverA.idleCents!).toBe(2400)
    expect(report.servers.find((server) => server.uuid === 'b')!.note).toContain('Billed in EUR')
    expect(report.instances.find((inst) => inst.uuid === 'i3')).toMatchObject({ samples: 0, rateCents: null, confident: false })
    expect(report.totals).toMatchObject({ rateCents: 900, serversCents: 2400, lowCoverage: 1 })
  })

  test('reads defaults from the environment and validates changes', () => {
    expect(defaultCostSettings({ COST_CPU_CORE_MONTH: '3.5', COST_MEMORY_GB_MONTH: '0.75', COST_CURRENCY: 'eur', COST_WINDOW_DAYS: '30', COST_MIN_COVERAGE: '0.8' })).toEqual({ currency: 'EUR', cpuCoreMonthCents: 350, memoryGbMonthCents: 75, windowDays: 7, minCoverage: 0.8 })
    expect(parseCostSettings({ cpuCoreMonth: 4, minCoverage: 0.3 }, settings)).toMatchObject({ cpuCoreMonthCents: 400, memoryGbMonthCents: 100, minCoverage: 0.3 })
    expect(() => parseCostSettings({ windowDays: 30 }, settings)).toThrow('1 to 7 days')
    expect(() => parseCostSettings({ minCoverage: 2 }, settings)).toThrow('fraction')
    expect(() => parseCostSettings({ currency: 'dollars' }, settings)).toThrow('three-letter')
  })
})
