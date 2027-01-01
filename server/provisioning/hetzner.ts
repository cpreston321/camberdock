// Hetzner Cloud through https://api.hetzner.cloud/v1. Servers are billed by the hour up to a monthly cap, in euros.
import type { Catalog, Image, PlanOption, Price, Region } from '../../shared/provisioning'
import { client, GiB, type Fetch, type Machine, type Provider } from './provider'

const LABEL = 'camberdock-request'
const cents = (value: unknown) => Math.round(Number(value) * 100)

export function machineOf(server: any): Machine {
  const raw = String(server?.status ?? 'unknown')
  return {
    id: String(server?.id),
    hostname: String(server?.name ?? ''),
    state: raw === 'running' ? 'running' : raw === 'deleting' ? 'failed' : 'pending',
    rawState: raw,
    ipv4: server?.public_net?.ipv4?.ip ?? null,
    cpus: typeof server?.server_type?.cores === 'number' ? server.server_type.cores : null,
    memoryBytes: typeof server?.server_type?.memory === 'number' ? server.server_type.memory * GiB : null,
  }
}

// The two fields that identify a key: Hetzner stores it without the trailing comment.
const keyBody = (key: string) => key.trim().split(/\s+/).slice(0, 2).join(' ')

export function hetzner(options: { token: string; baseUrl?: string; fetch?: Fetch }): Provider {
  const request = client('Hetzner', (options.baseUrl ?? 'https://api.hetzner.cloud/v1').replace(/\/$/, ''), options.token, options.fetch ?? fetch)

  async function sshKeyId(publicKey: string): Promise<number> {
    for (let page = 1; page; ) {
      const { data } = await request('GET', `/ssh_keys?per_page=50&page=${page}`)
      const found = (data?.ssh_keys ?? []).find((key: any) => keyBody(String(key?.public_key ?? '')) === keyBody(publicKey))
      if (found) return found.id
      page = Number(data?.meta?.pagination?.next_page ?? 0)
    }
    const name = `camberdock-${Bun.hash(keyBody(publicKey)).toString(16).slice(0, 10)}`
    const created = await request('POST', '/ssh_keys', { name, public_key: publicKey.trim() })
    return created.data.ssh_key.id
  }

  return {
    id: 'hetzner',
    label: 'Hetzner Cloud',
    configured: Boolean(options.token),
    async catalog(): Promise<Catalog> {
      const [types, locations, images] = await Promise.all([
        request('GET', '/server_types?per_page=50'),
        request('GET', '/locations'),
        request('GET', '/images?type=system&os_flavor=ubuntu&per_page=50'),
      ])
      const plans: PlanOption[] = (types.data?.server_types ?? [])
        .filter((type: any) => !type?.deprecated && !type?.deprecation)
        .map((type: any) => ({
          id: String(type.name),
          name: `${String(type.name).toUpperCase()}${type.architecture === 'arm' ? ' (Arm)' : ''}`,
          cpus: type.cores ?? null,
          memoryBytes: typeof type.memory === 'number' ? type.memory * GiB : null,
          diskBytes: typeof type.disk === 'number' ? type.disk * GiB : null,
          specsFrom: 'provider' as const,
          regions: (type.prices ?? []).map((row: any) => String(row.location)),
          prices: Object.fromEntries(
            (type.prices ?? []).map((row: any) => {
              const monthly = cents(row.price_monthly?.gross)
              const price: Price = { currency: 'EUR', firstChargeCents: monthly, monthlyCents: monthly, term: `Billed hourly, at most ${(monthly / 100).toFixed(2)} EUR a month, until deleted` }
              return [String(row.location), price]
            }),
          ),
        }))
      const regions: Region[] = (locations.data?.locations ?? []).map((loc: any) => ({ id: String(loc.name), name: [loc.city, loc.country].filter(Boolean).join(', ') || String(loc.name) }))
      const list: Image[] = (images.data?.images ?? [])
        .filter((image: any) => image?.name && !image?.deprecated)
        .map((image: any) => ({ id: String(image.name), name: String(image.description ?? image.name), recommended: image.name === 'ubuntu-24.04' }))
      return { provider: 'hetzner', plans, regions, images: list, fetchedAt: Date.now() }
    },
    priceOf: (catalog, plan, region) => {
      const prices = catalog.plans.find((option) => option.id === plan)?.prices
      return prices && !('firstChargeCents' in prices) ? ((prices as Record<string, Price>)[region] ?? null) : null
    },
    async findExisting({ requestId, hostname }) {
      const labelled = await request('GET', `/servers?label_selector=${encodeURIComponent(`${LABEL}=${requestId}`)}`)
      const server = labelled.data?.servers?.[0] ?? (await request('GET', `/servers?name=${encodeURIComponent(hostname)}`)).data?.servers?.[0]
      return server ? machineOf(server) : null
    },
    async order(input) {
      const { data } = await request('POST', '/servers', {
        name: input.hostname,
        server_type: input.plan,
        location: input.region,
        image: input.image,
        ssh_keys: [await sshKeyId(input.publicKey)],
        labels: { [LABEL]: input.requestId },
        start_after_create: true,
        public_net: { enable_ipv4: true, enable_ipv6: true },
      })
      return { machine: machineOf(data?.server), orderRef: data?.action?.id != null ? String(data.action.id) : null }
    },
    async get(id) {
      const { data } = await request('GET', `/servers/${encodeURIComponent(id)}`)
      return machineOf(data?.server)
    },
  }
}
