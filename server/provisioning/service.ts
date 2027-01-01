// Orders a server from a provider, waits for it to boot, registers it in Coolify and has Coolify validate it.
// Every order is quoted first and placed only after the person repeats the server name and the amount charged.
// The request is written to disk before the provider is called, so a crash or a retry finds the machine an
// earlier attempt made instead of buying a second one.
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Catalog, CostReport, CostSettings, PlanCheck, Price, ProviderId, ProvisioningStatus, ProvisionState, ProvisionView, Quote } from '../../shared/provisioning'
import { isPublicV4, validateSettings, type ManagedServer } from '../fleet/servers'
import { defaultCostSettings, estimateCosts, parseCostSettings, type UsageSample } from './costs'
import { hetzner } from './hetzner'
import { hostinger } from './hostinger'
import { GiB, MiB, ProviderError, type Fetch, type Machine, type Provider } from './provider'

type Coolify = <T = any>(method: string, path: string, body?: unknown) => Promise<T>
type InventoryPort = {
  refresh(): Promise<void>
  list(): ManagedServer[]
  get(uuid: string): ManagedServer | null
  update(uuid: string, settings: ReturnType<typeof validateSettings>): Promise<void>
  status(): { error: string | null }
}

export type ProvisioningDeps = {
  dataDir: string
  env: Record<string, string | undefined>
  coolify: Coolify
  inventory: InventoryPort
  record: (level: 'info' | 'warn' | 'error', instance: string, text: string) => Promise<void>
  actor: () => string | null
  instances: () => { uuid: string; name: string; stopped: boolean; server: string | null }[]
  samples: (uuid: string) => UsageSample[]
  sampleSeconds: number
  providers?: Provider[]
  fetch?: Fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

type ProvisionRecord = Omit<ProvisionView, 'log'> & {
  idempotencyKey: string
  plan: string
  region: string
  image: string
  stepStartedAt: number
  // A retry the person confirmed with the charge again, which lets an order be placed even though an earlier one was sent.
  reorderConfirmed: boolean
  log: string[]
}

const ACTIVE: ProvisionState[] = ['ordering', 'booting', 'registering', 'validating']
const QUOTE_MS = 15 * 60_000
const CATALOG_MS = 10 * 60_000
const HOSTNAME = /^(?=.{1,63}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/
const status = (message: string, code: number) => Object.assign(new Error(message), { status: code })

export function provisioningConfig(env: Record<string, string | undefined>) {
  const minutes = Number(env.PROVISION_WAIT_MINUTES ?? 20)
  const poll = Number(env.PROVISION_POLL_SECONDS ?? 15)
  const cap = env.PROVISION_MAX_CHARGE === undefined || env.PROVISION_MAX_CHARGE === '' ? 100 : Number(env.PROVISION_MAX_CHARGE)
  return {
    paid: env.PROVISION_PAID === 'true',
    coolifyKeyUuid: env.PROVISION_COOLIFY_KEY_UUID ?? '',
    publicKey: (env.PROVISION_SSH_PUBLIC_KEY ?? '').trim(),
    // In the provider's currency, major units. 0 turns the cap off.
    maxChargeCents: cap === 0 && env.PROVISION_MAX_CHARGE?.trim() === '0' ? null : Number.isFinite(cap) && cap > 0 ? Math.round(cap * 100) : 0,
    waitMs: (Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000,
    pollMs: (Number.isFinite(poll) && poll > 0 ? poll : 15) * 1000,
  }
}

export function createProvisioning(deps: ProvisioningDeps) {
  const config = provisioningConfig(deps.env)
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const providers: Provider[] = deps.providers ?? [
    hostinger({ token: deps.env.HOSTINGER_API_TOKEN ?? '', baseUrl: deps.env.HOSTINGER_API_URL, paymentMethodId: Number(deps.env.HOSTINGER_PAYMENT_METHOD_ID) || null, fetch: deps.fetch }),
    hetzner({ token: deps.env.HETZNER_API_TOKEN ?? '', baseUrl: deps.env.HETZNER_API_URL, fetch: deps.fetch }),
  ]
  const file = join(deps.dataDir, 'provisioning.json')
  const costFile = join(deps.dataDir, 'costs.json')
  let requests: ProvisionRecord[] = []
  let costSettings: CostSettings = defaultCostSettings(deps.env)
  let serverBills: Record<string, { monthlyCents: number; currency: string }> = {}
  const quotes = new Map<string, Quote>()
  const catalogs = new Map<ProviderId, Catalog>()
  const running = new Set<string>()
  const placing = new Map<string, Promise<ProvisionView>>()
  let publicKey: string | null = config.publicKey || null
  let saving = Promise.resolve()
  let savingCosts = Promise.resolve()

  const providerOf = (id: string) => {
    const found = providers.find((provider) => provider.id === id)
    if (!found) throw status(`Unknown provider ${id}. Known: ${providers.map((provider) => provider.id).join(', ')}`, 400)
    return found
  }

  // Written to a side file and renamed into place, so a crash mid-write never leaves half a ledger of paid orders.
  async function atomicWrite(path: string, data: unknown) {
    await writeFile(`${path}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 })
    await rename(`${path}.tmp`, path)
  }
  // A failed write rejects its caller and must not stop the writes after it.
  const save = () => (saving = saving.catch(() => {}).then(() => atomicWrite(file, { requests })))
  const saveCosts = () => (savingCosts = savingCosts.catch(() => {}).then(() => atomicWrite(costFile, { settings: costSettings, servers: serverBills })))

  async function catalog(id: ProviderId, fresh = false): Promise<Catalog> {
    const provider = providerOf(id)
    if (!provider.configured) throw status(`${provider.label} is not set up. Set ${id === 'hostinger' ? 'HOSTINGER_API_TOKEN' : 'HETZNER_API_TOKEN'} on the panel.`, 400)
    const cached = catalogs.get(id)
    if (cached && !fresh && now() - cached.fetchedAt < CATALOG_MS) return cached
    const next = await provider.catalog()
    catalogs.set(id, next)
    return next
  }

  async function sshPublicKey(): Promise<string> {
    if (publicKey) return publicKey
    if (!config.coolifyKeyUuid) throw new Error('Set PROVISION_COOLIFY_KEY_UUID to the Coolify private key new servers should trust')
    const key = await deps.coolify<any>('GET', `/security/keys/${config.coolifyKeyUuid}`)
    const value = String(key?.public_key ?? '').trim()
    if (!/^(ssh-(ed25519|rsa)|ecdsa-sha2-\S+) \S+/.test(value)) throw new Error('Coolify did not return a public key for PROVISION_COOLIFY_KEY_UUID. Set PROVISION_SSH_PUBLIC_KEY to its public half.')
    return (publicKey = value)
  }

  const view = (record: ProvisionRecord): ProvisionView => {
    const { idempotencyKey: _key, plan: _plan, region: _region, image: _image, stepStartedAt: _started, reorderConfirmed: _reorder, ...rest } = record
    return { ...rest, log: record.log.slice(-30) }
  }

  function log(record: ProvisionRecord, line: string) {
    record.log.push(`${new Date(now()).toISOString().slice(11, 19)}  ${line}`)
    if (record.log.length > 80) record.log.splice(0, record.log.length - 80)
    record.updatedAt = now()
  }

  function move(record: ProvisionRecord, state: ProvisionState, step: string | null) {
    record.state = state
    record.step = step
    record.stepStartedAt = now()
    record.updatedAt = now()
  }

  async function checksFor(input: { provider: string; plan: string; region: string; image: string; hostname: string }, exceptRequest?: string) {
    const checks: PlanCheck[] = []
    const add = (name: string, state: PlanCheck['state'], detail: string) => checks.push({ name, state, detail })
    const provider = providerOf(input.provider)
    add('Paid actions', config.paid ? 'ok' : 'fail', config.paid ? 'PROVISION_PAID is on. Ordering still needs your confirmation.' : 'Ordering is off. Set PROVISION_PAID=true on the panel to allow orders that cost money.')
    if (!provider.configured) {
      add('Provider', 'fail', `${provider.label} is not set up.`)
      return { checks, quote: null }
    }
    const listing = await catalog(provider.id)
    const plan = listing.plans.find((option) => option.id === input.plan)
    const region = listing.regions.find((option) => option.id === input.region)
    const image = listing.images.find((option) => option.id === input.image)
    const price: Price | null = plan && region ? provider.priceOf(listing, plan.id, region.id) : null
    if (!plan) add('Plan', 'fail', `${provider.label} does not sell ${input.plan || 'that plan'}.`)
    else if (!region) add('Region', 'fail', `${provider.label} lists no region ${input.region || '(none chosen)'}.`)
    else if (!price || (plan.regions && !plan.regions.includes(region.id))) add('Plan', 'fail', `${plan.name} is not sold in ${region.name}.`)
    else add('Plan', plan.specsFrom === 'unknown' ? 'warn' : 'ok', plan.specsFrom === 'unknown' ? `${plan.name}: the provider does not say its size. Set cores and memory on the server afterwards.` : `${plan.name}: ${plan.cpus} cores, ${Math.round((plan.memoryBytes ?? 0) / GiB)} GB memory${plan.specsFrom === 'known plan' ? ' (published size, not reported by the catalog)' : ''}.`)
    if (!image) add('Image', 'fail', 'Choose an operating system image.')
    else add('Image', image.recommended ? 'ok' : 'warn', image.recommended ? `${image.name}.` : `${image.name}. Coolify supports Ubuntu LTS best; it installs Docker on first validation.`)

    const hostname = input.hostname.trim().toLowerCase()
    const coolifyNames = deps.inventory.list().map((server) => server.name.toLowerCase())
    const clash = requests.find((entry) => entry.id !== exceptRequest && entry.hostname === hostname && entry.state !== 'dismissed' && entry.state !== 'failed')
    if (!HOSTNAME.test(hostname)) add('Name', 'fail', 'Use lower-case letters, digits, hyphens and dots, up to 63 characters, like convex-2.example.com.')
    else if (clash) add('Name', 'fail', `${hostname} is already being ordered or was ordered on ${new Date(clash.createdAt).toISOString().slice(0, 10)}.`)
    else if (coolifyNames.includes(hostname)) add('Name', 'fail', `Coolify already has a server called ${hostname}.`)
    else {
      const existing = await provider.findExisting({ requestId: exceptRequest ?? '-', hostname }).catch((error: Error) => (add('Name', 'warn', `Could not check ${provider.label} for a server with this name: ${error.message}`), undefined))
      if (existing) add('Name', 'fail', `${provider.label} already has a server called ${hostname} (ID ${existing.id}). Pick another name.`)
      else if (existing === null) add('Name', 'ok', `No server at ${provider.label} or in Coolify is called ${hostname}.`)
    }
    await sshPublicKey().then(
      () => add('SSH key', 'ok', 'New servers trust the Coolify key, so Coolify can connect as root.'),
      (error: Error) => add('SSH key', 'fail', error.message),
    )
    if (price) {
      const over = config.maxChargeCents !== null && price.firstChargeCents > config.maxChargeCents
      add('Spending cap', over ? 'fail' : 'ok', over ? `The first charge, ${(price.firstChargeCents / 100).toFixed(2)} ${price.currency}, is above PROVISION_MAX_CHARGE (${(config.maxChargeCents! / 100).toFixed(2)}).` : config.maxChargeCents === null ? 'No cap is set.' : `Within PROVISION_MAX_CHARGE (${(config.maxChargeCents / 100).toFixed(2)}).`)
    }
    const coolifyError = deps.inventory.status().error
    add('Coolify', coolifyError ? 'fail' : 'ok', coolifyError ? `Coolify's server list could not be read: ${coolifyError}` : 'The new server is registered and validated through the Coolify API.')

    const quote: Quote | null =
      plan && region && image && price
        ? { id: `q-${randomUUID()}`, provider: provider.id, plan: plan.id, planName: plan.name, region: region.id, regionName: region.name, image: image.id, imageName: image.name, hostname, cpus: plan.cpus, memoryBytes: plan.memoryBytes, diskBytes: plan.diskBytes, price, expiresAt: now() + QUOTE_MS }
        : null
    return { checks, quote }
  }

  // ---- The steps. Each picks up from what the record says is already done, so running it twice is safe.

  async function ordering(record: ProvisionRecord, provider: Provider) {
    const existing = await provider.findExisting({ requestId: record.id, hostname: record.hostname })
    if (existing) {
      adoptMachine(record, existing)
      log(record, `Found ${provider.label} server ${existing.id} from an earlier attempt. Not ordering again.`)
      return
    }
    if (record.orderSent && !record.reorderConfirmed) {
      move(record, 'attention', null)
      record.attention = `An order was sent to ${provider.label}, but no server called ${record.hostname} is listed. Check your ${provider.label} account. Adopt the server by its ID if it is there, or retry to order again.`
      return
    }
    // Recheck at the point of purchase, including retries and orders resumed after a restart.
    if (!config.paid) throw status('Paid provisioning is disabled.', 403)
    const listing = await catalog(provider.id, true)
    const price = provider.priceOf(listing, record.plan, record.region)
    if (!price || !Number.isSafeInteger(price.firstChargeCents) || price.firstChargeCents <= 0 ||
        (config.maxChargeCents !== null && price.firstChargeCents > config.maxChargeCents) ||
        price.currency !== record.price.currency || price.firstChargeCents !== record.price.firstChargeCents ||
        price.monthlyCents !== record.price.monthlyCents || price.term !== record.price.term) {
      throw status('The price changed or exceeds the current spending cap. Request a new quote.', 409)
    }
    const key = await sshPublicKey()
    record.orderSent = true
    record.reorderConfirmed = false
    log(record, `Ordering ${record.planName} in ${record.regionName} from ${provider.label}. ${record.price.term}.`)
    await save()
    let result
    try {
      result = await provider.order({ requestId: record.id, plan: record.plan, region: record.region, image: record.image, hostname: record.hostname, publicKey: key })
    } catch (error) {
      // A clear refusal means nothing was bought; anything else may have gone through.
      if (error instanceof ProviderError && error.definite) {
        record.orderSent = false
        throw error
      }
      move(record, 'attention', null)
      record.attention = `It is not known whether ${provider.label} took the order: ${(error as Error).message}. Retry looks for the server before ordering again.`
      return
    }
    await deps.record('info', record.hostname, `Server ordered from ${provider.label}${deps.actor() || record.by ? ` by ${deps.actor() || record.by}` : ''}: ${record.planName}, ${record.price.term}.`)
    if (!result.machine) {
      move(record, 'attention', null)
      record.attention = result.pending
      return
    }
    adoptMachine(record, result.machine)
    log(record, `${provider.label} is making server ${result.machine.id}${result.orderRef ? ` (order ${result.orderRef})` : ''}.`)
  }

  function adoptMachine(record: ProvisionRecord, machine: Machine) {
    record.machineId = machine.id
    record.orderSent = true
    if (machine.ipv4) record.ip = machine.ipv4
    if (machine.cpus) record.cpus = machine.cpus
    if (machine.memoryBytes) record.memoryBytes = machine.memoryBytes
    move(record, 'booting', 'waiting for the server to run')
  }

  async function booting(record: ProvisionRecord, provider: Provider) {
    for (;;) {
      const machine = await provider.get(record.machineId!)
      if (machine.cpus) record.cpus = machine.cpus
      if (machine.memoryBytes) record.memoryBytes = machine.memoryBytes
      if (machine.state === 'running' && machine.ipv4) {
        record.ip = machine.ipv4
        log(record, `Server ${machine.id} is running at ${machine.ipv4}.`)
        move(record, 'registering', 'adding the server to Coolify')
        return
      }
      if (machine.state === 'needs-setup') {
        move(record, 'attention', null)
        record.attention = `${provider.label} bought server ${machine.id} but did not set it up. Finish the setup with the Coolify public key in its control panel, then retry.`
        return
      }
      if (machine.state === 'failed') {
        move(record, 'attention', null)
        record.attention = `${provider.label} reports server ${machine.id} as ${machine.rawState}. Check it in the provider's control panel, then retry or dismiss.`
        return
      }
      if (now() - record.stepStartedAt > config.waitMs) {
        move(record, 'attention', null)
        record.attention = `Server ${machine.id} is still ${machine.rawState} after ${config.waitMs / 60_000} minutes. Retry keeps waiting.`
        return
      }
      record.step = `waiting for the server to run (${machine.rawState})`
      record.updatedAt = now()
      await sleep(config.pollMs)
    }
  }

  async function registering(record: ProvisionRecord) {
    if (!config.coolifyKeyUuid) throw new Error('Set PROVISION_COOLIFY_KEY_UUID so Coolify knows which key opens the new server')
    const listed = await deps.coolify<any[]>('GET', '/servers')
    const same = (Array.isArray(listed) ? listed : []).find((server) => server?.ip === record.ip)
    if (same) {
      record.coolifyUuid = String(same.uuid)
      log(record, `Coolify already has ${record.ip} as ${same.name ?? same.uuid}. Using it.`)
    } else {
      const created = await deps.coolify<{ uuid: string }>('POST', '/servers', {
        name: record.hostname,
        description: `Ordered by Camberdock from ${providerOf(record.provider).label}: ${record.planName}, ${record.regionName}`,
        ip: record.ip,
        port: 22,
        user: 'root',
        private_key_uuid: config.coolifyKeyUuid,
        instant_validate: true,
      })
      record.coolifyUuid = String(created.uuid)
      log(record, `Added to Coolify as ${record.coolifyUuid}.`)
    }
    move(record, 'validating', 'Coolify is checking the connection and installing Docker')
  }

  async function validating(record: ProvisionRecord) {
    let askedAt = 0
    for (;;) {
      if (now() - askedAt > 120_000) {
        await deps.coolify('GET', `/servers/${record.coolifyUuid}/validate`).catch((error: Error) => log(record, `Coolify validation request failed: ${error.message}`))
        askedAt = now()
      }
      await deps.inventory.refresh()
      const server = deps.inventory.get(record.coolifyUuid!)
      if (server?.reachable === true && server.usable === true) {
        const own = server.settings
        const memory = own.memory ?? (record.memoryBytes ? `${Math.round(record.memoryBytes / MiB)}M` : null)
        const settings = validateSettings({ ...own, cpus: own.cpus ?? record.cpus, memory, publicIp: own.publicIp ?? (isPublicV4(record.ip) ? record.ip : null), note: own.note || `${providerOf(record.provider).label} ${record.planName}, ${record.regionName}` })
        await deps.inventory.update(server.uuid, settings)
        move(record, 'ready', null)
        log(record, `Coolify validated ${record.hostname}. It takes new instances now.`)
        await deps.record('info', record.hostname, 'New server is validated in Coolify and ready for instances.')
        return
      }
      if (now() - record.stepStartedAt > config.waitMs) {
        move(record, 'attention', null)
        record.attention = `Coolify has not validated ${record.hostname} after ${config.waitMs / 60_000} minutes. Open it in Coolify to see why, then retry.`
        return
      }
      record.step = `Coolify is checking the connection (${server ? (server.reachable === false ? 'not reachable yet' : 'reachable, not usable yet') : 'not listed yet'})`
      record.updatedAt = now()
      await sleep(config.pollMs)
    }
  }

  async function run(record: ProvisionRecord): Promise<void> {
    if (running.has(record.id)) return
    running.add(record.id)
    const provider = providerOf(record.provider)
    try {
      while (ACTIVE.includes(record.state)) {
        const before = record.state
        if (record.state === 'ordering') await ordering(record, provider)
        else if (record.state === 'booting') await booting(record, provider)
        else if (record.state === 'registering') await registering(record)
        else if (record.state === 'validating') await validating(record)
        await save()
        if (record.state === before) break
      }
    } catch (error) {
      const message = (error as Error).message
      record.error = message
      log(record, `Stopped: ${message}`)
      if (!record.machineId && !record.orderSent) move(record, 'failed', null)
      else {
        move(record, 'attention', null)
        record.attention = `Stopped while ${stage(record)}: ${message}. Retry continues from there.`
      }
      await deps.record('error', record.hostname, `Server order stopped: ${message}`).catch(() => {})
    } finally {
      if (record.state === 'attention' && record.attention) {
        log(record, record.attention)
        await deps.record('warn', record.hostname, record.attention).catch(() => {})
      }
      running.delete(record.id)
      // run() is not awaited by anyone, so a rejection here would end the process.
      await save().catch(async (error: Error) => {
        record.error = `The order ledger could not be saved: ${error.message}`
        log(record, record.error)
        await deps.record('error', record.hostname, record.error).catch(() => {})
      })
    }
  }
  const stage = (record: ProvisionRecord) => (record.coolifyUuid ? 'waiting for Coolify to validate it' : record.ip ? 'adding it to Coolify' : record.machineId ? 'waiting for it to boot' : 'ordering')

  // The quote is claimed before anything is awaited, so two confirmations of one quote cannot both order.
  async function place(body: any, key: string): Promise<ProvisionView> {
    if (!config.paid) throw status('Ordering servers is off. Set PROVISION_PAID=true on the panel to allow it.', 403)
    const quote = quotes.get(String(body.quote ?? ''))
    if (!quote || quote.expiresAt < now()) throw status('The quote expired, was used, or is unknown. Check the plan again.', 409)
    if (String(body.confirm ?? '').trim().toLowerCase() !== quote.hostname) throw status(`Type ${quote.hostname} to confirm`, 400)
    if (Number(body.acknowledgeCents) !== quote.price.firstChargeCents) throw status(`Confirm the charge of ${(quote.price.firstChargeCents / 100).toFixed(2)} ${quote.price.currency}`, 400)
    quotes.delete(quote.id)
    const { checks } = await checksFor(quote)
    const failed = checks.filter((check) => check.state === 'fail')
    if (failed.length) {
      quotes.set(quote.id, quote)
      throw status(failed.map((check) => `${check.name}: ${check.detail}`).join(' '), 400)
    }
    if (requests.some((entry) => entry.hostname === quote.hostname && entry.state !== 'dismissed' && entry.state !== 'failed')) throw status(`${quote.hostname} is already being ordered`, 409)
    const record: ProvisionRecord = {
      id: `prv-${randomUUID().slice(0, 13)}`,
      idempotencyKey: key,
      provider: quote.provider,
      plan: quote.plan,
      region: quote.region,
      image: quote.image,
      hostname: quote.hostname,
      planName: quote.planName,
      regionName: quote.regionName,
      imageName: quote.imageName,
      price: quote.price,
      cpus: quote.cpus,
      memoryBytes: quote.memoryBytes,
      state: 'ordering',
      step: 'placing the order',
      machineId: null,
      ip: null,
      coolifyUuid: null,
      orderSent: false,
      reorderConfirmed: false,
      createdAt: now(),
      updatedAt: now(),
      stepStartedAt: now(),
      by: deps.actor(),
      attention: null,
      error: null,
      log: [],
    }
    log(record, `Confirmed${record.by ? ` by ${record.by}` : ''}: ${record.planName} in ${record.regionName}, ${record.price.term}.`)
    requests.push(record)
    // Not on disk means not ordered: left in memory, a later save would have a restart buy it.
    await save().catch((error) => {
      requests = requests.filter((entry) => entry !== record)
      quotes.set(quote.id, quote)
      throw error
    })
    void run(record)
    return view(record)
  }

  function find(id: string) {
    const record = requests.find((entry) => entry.id === id)
    if (!record) throw status('No such server order', 404)
    return record
  }

  const service = {
    async init() {
      // An unreadable ledger read as empty would be overwritten, and paid servers ordered twice.
      const read = (path: string) => readFile(path, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '{}'; throw error })
      const stored = JSON.parse(await read(file))
      requests = Array.isArray(stored.requests) ? stored.requests : []
      const costs = JSON.parse(await read(costFile))
      if (costs.settings) costSettings = { ...costSettings, ...costs.settings }
      serverBills = costs.servers ?? {}
      // Orders a restart interrupted carry on. Ordering itself looks for the machine before buying another.
      for (const record of requests.filter((entry) => ACTIVE.includes(entry.state))) {
        log(record, 'Panel restarted. Continuing.')
        void run(record)
      }
    },
    status(): ProvisioningStatus {
      return {
        paidActions: config.paid,
        coolifyKey: Boolean(config.coolifyKeyUuid),
        maxChargeCents: config.maxChargeCents,
        providers: providers.map((provider) => ({ id: provider.id, label: provider.label, configured: provider.configured })),
        requests: requests.filter((entry) => entry.state !== 'dismissed').map(view).sort((a, b) => b.createdAt - a.createdAt),
      }
    },
    catalog: (id: string, fresh = false) => catalog(providerOf(id).id, fresh),
    async plan(body: any) {
      const input = { provider: String(body.provider ?? ''), plan: String(body.plan ?? ''), region: String(body.region ?? ''), image: String(body.image ?? ''), hostname: String(body.hostname ?? '') }
      const { checks, quote } = await checksFor(input)
      if (quote) quotes.set(quote.id, quote)
      for (const [id, entry] of quotes) if (entry.expiresAt < now()) quotes.delete(id)
      return { ok: Boolean(quote) && checks.every((check) => check.state !== 'fail'), checks, quote }
    },
    async order(body: any): Promise<{ request: ProvisionView; replayed: boolean }> {
      const key = String(body.idempotencyKey ?? '')
      if (!/^[\w-]{8,80}$/.test(key)) throw status('Send an idempotencyKey of 8 to 80 letters, digits, - or _', 400)
      const earlier = requests.find((entry) => entry.idempotencyKey === key)
      if (earlier) return { request: view(earlier), replayed: true }
      const pending = placing.get(key)
      if (pending) return pending.then((request) => ({ request, replayed: true }))
      const placed = place(body, key)
      placing.set(key, placed)
      try {
        return { request: await placed, replayed: false }
      } finally {
        placing.delete(key)
      }
    },
    async retry(id: string, body: any) {
      const record = find(id)
      if (running.has(id) || ACTIVE.includes(record.state)) throw status('This order is still running', 409)
      if (!['attention', 'failed'].includes(record.state)) throw status('Only an order that stopped can be retried', 409)
      if (String(body.confirm ?? '').trim().toLowerCase() !== record.hostname) throw status(`Type ${record.hostname} to confirm`, 400)
      const before = { ...record }
      if (!record.machineId) {
        const other = requests.find((entry) => entry.id !== id && entry.hostname === record.hostname && entry.state !== 'dismissed' && entry.state !== 'failed')
        if (other) throw status(`Another order for ${record.hostname} is already placed. Dismiss this one.`, 409)
        // This retry may buy a server, so it needs the same yes as the first order.
        if (!config.paid) throw status('Ordering servers is off. Set PROVISION_PAID=true on the panel to allow it.', 403)
        if (Number(body.acknowledgeCents) !== record.price.firstChargeCents) throw status(`Confirm the charge of ${(record.price.firstChargeCents / 100).toFixed(2)} ${record.price.currency}`, 400)
        record.reorderConfirmed = true
      }
      record.attention = null
      record.error = null
      move(record, !record.machineId ? 'ordering' : !record.ip ? 'booting' : !record.coolifyUuid ? 'registering' : 'validating', 'retrying')
      log(record, `Retried${deps.actor() ? ` by ${deps.actor()}` : ''}.`)
      // Unsaved, it goes back as it was rather than sit as running with nothing running it.
      await save().catch((error) => {
        Object.assign(record, before)
        throw error
      })
      void run(record)
      return view(record)
    },
    async adopt(id: string, body: any) {
      const record = find(id)
      if (running.has(id) || !['attention', 'failed'].includes(record.state)) throw status('Only an order that stopped can adopt a server', 409)
      if (String(body.confirm ?? '').trim().toLowerCase() !== record.hostname) throw status(`Type ${record.hostname} to confirm`, 400)
      const machineId = String(body.machineId ?? '').trim()
      if (!/^[\w-]{1,40}$/.test(machineId)) throw status('Give the server ID the provider shows', 400)
      if (requests.some((entry) => entry.id !== id && entry.provider === record.provider && entry.machineId === machineId && entry.state !== 'dismissed')) throw status('Another order already tracks that server', 409)
      const machine = await providerOf(record.provider).get(machineId)
      const before = { ...record }
      adoptMachine(record, machine)
      record.attention = null
      record.error = null
      log(record, `Adopted ${providerOf(record.provider).label} server ${machine.id}${deps.actor() ? ` by ${deps.actor()}` : ''}.`)
      await save().catch((error) => {
        Object.assign(record, before)
        throw error
      })
      void run(record)
      return view(record)
    },
    async dismiss(id: string) {
      const record = find(id)
      if (running.has(id) || ACTIVE.includes(record.state)) throw status('This order is still running', 409)
      move(record, 'dismissed', null)
      log(record, `Dismissed${deps.actor() ? ` by ${deps.actor()}` : ''}. Nothing at the provider or in Coolify was deleted.`)
      await save()
      return view(record)
    },
    costs(): CostReport {
      const ready = requests.filter((entry) => entry.state === 'ready' && entry.coolifyUuid)
      return estimateCosts({
        settings: costSettings,
        sampleSeconds: deps.sampleSeconds,
        now: now(),
        servers: deps.inventory.list().map((server) => {
          const entered = serverBills[server.uuid]
          const ordered = ready.find((entry) => entry.coolifyUuid === server.uuid)
          return {
            uuid: server.uuid,
            name: server.name,
            cpus: server.capacity.cpus,
            memoryBytes: server.capacity.memory,
            bill: entered ? { ...entered, source: 'entered' as const } : ordered ? { monthlyCents: ordered.price.monthlyCents, currency: ordered.price.currency, source: 'provisioned' as const } : null,
          }
        }),
        instances: deps.instances().map((inst) => ({ ...inst, samples: deps.samples(inst.uuid) })),
      })
    },
    async setCostSettings(body: any) {
      costSettings = parseCostSettings(body, costSettings)
      await saveCosts()
      return costSettings
    },
    async setServerBill(uuid: string, body: any) {
      if (!deps.inventory.get(uuid)) throw status('No such server', 404)
      if (body.monthly === null || body.monthly === '') delete serverBills[uuid]
      else {
        const monthly = Number(body.monthly)
        if (!Number.isFinite(monthly) || monthly < 0 || monthly > 1_000_000) throw status('The monthly bill is an amount from 0 up', 400)
        const currency = String(body.currency ?? costSettings.currency).toUpperCase()
        if (!/^[A-Z]{3}$/.test(currency)) throw status('Currency is a three-letter code, like USD or EUR', 400)
        serverBills[uuid] = { monthlyCents: Math.round(monthly * 100), currency }
      }
      await saveCosts()
    },
    // Lets tests wait for background runs to settle.
    idle: async () => {
      while (running.size) await new Promise((resolve) => setTimeout(resolve, 5))
      await saving.catch(() => {})
    },
  }
  return service
}

export type Provisioning = ReturnType<typeof createProvisioning>
