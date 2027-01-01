// Hostinger VPS through https://developers.hostinger.com. Buying a plan charges its whole billing term at once,
// and the purchase call sets the machine up in the same step when payment clears immediately.
import type { Catalog, Image, PlanOption, Price, Region } from '../../shared/provisioning'
import { client, GiB, MiB, type Fetch, type Machine, type Provider } from './provider'

// Published sizes of the KVM line, used when the catalog's metadata does not carry them.
const KNOWN: Record<string, { cpus: number; memory: number; disk: number }> = {
  kvm1: { cpus: 1, memory: 4, disk: 50 },
  kvm2: { cpus: 2, memory: 8, disk: 100 },
  kvm4: { cpus: 4, memory: 16, disk: 200 },
  kvm8: { cpus: 8, memory: 32, disk: 400 },
}

const list = (data: any): any[] => (Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : [])
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^\d+(\.\d+)?$/.test(value) ? Number(value) : null)

function specsOf(item: any): Pick<PlanOption, 'cpus' | 'memoryBytes' | 'diskBytes' | 'specsFrom'> {
  const meta = item?.metadata ?? {}
  const cpus = num(meta.cpus ?? meta.cpu ?? meta.vcpu ?? meta.vcpus)
  const memory = num(meta.memory ?? meta.ram)
  const disk = num(meta.disk ?? meta.storage)
  // Hostinger reports machine memory in megabytes; a small figure can only be gigabytes.
  const bytes = (value: number | null) => (value === null ? null : value >= 512 ? value * MiB : value * GiB)
  if (cpus !== null && memory !== null) return { cpus, memoryBytes: bytes(memory), diskBytes: bytes(disk), specsFrom: 'provider' }
  const known = KNOWN[String(item?.id ?? '').match(/kvm-?(\d+)/i)?.[0]?.replace('-', '').toLowerCase() ?? '']
  if (known) return { cpus: known.cpus, memoryBytes: known.memory * GiB, diskBytes: known.disk * GiB, specsFrom: 'known plan' }
  return { cpus: null, memoryBytes: null, diskBytes: null, specsFrom: 'unknown' }
}

export function priceOf(row: any): Price | null {
  const unit = String(row?.period_unit ?? '')
  const period = Number(row?.period ?? 0)
  const months = unit === 'month' ? period : unit === 'year' ? period * 12 : 0
  const price = num(row?.price)
  if (!months || price === null) return null
  const first = num(row?.first_period_price) ?? price
  const currency = String(row?.currency ?? 'USD').toUpperCase()
  const money = (cents: number) => `${(cents / 100).toFixed(2)} ${currency}`
  return {
    currency,
    firstChargeCents: first,
    monthlyCents: Math.round(price / months),
    term: months === 1 ? `Billed monthly: ${money(first)} now${first !== price ? `, then ${money(price)}` : ''}` : `Billed every ${months} months: ${money(first)} now${first !== price ? `, then ${money(price)} per term` : ''}`,
  }
}

export function machineOf(vm: any): Machine {
  const raw = String(vm?.state ?? 'unknown')
  const ipv4 = list(vm?.ipv4).map((entry) => entry?.address).find((address) => typeof address === 'string' && address.includes('.')) ?? null
  return {
    id: String(vm?.id),
    hostname: String(vm?.hostname ?? ''),
    state: raw === 'running' ? 'running' : raw === 'initial' ? 'needs-setup' : raw === 'error' || raw === 'destroyed' || raw === 'destroying' ? 'failed' : 'pending',
    rawState: raw,
    ipv4,
    cpus: num(vm?.cpus),
    memoryBytes: num(vm?.memory) === null ? null : num(vm?.memory)! * MiB,
  }
}

export function hostinger(options: { token: string; baseUrl?: string; paymentMethodId?: number | null; fetch?: Fetch }): Provider {
  const request = client('Hostinger', (options.baseUrl ?? 'https://developers.hostinger.com').replace(/\/$/, ''), options.token, options.fetch ?? fetch)
  return {
    id: 'hostinger',
    label: 'Hostinger',
    configured: Boolean(options.token),
    async catalog(): Promise<Catalog> {
      const [items, centers, templates] = await Promise.all([
        request('GET', '/api/billing/v1/catalog?category=VPS'),
        request('GET', '/api/vps/v1/data-centers'),
        request('GET', '/api/vps/v1/templates'),
      ])
      const plans: PlanOption[] = list(items.data).flatMap((item) =>
        list(item?.prices).flatMap((row) => {
          const price = priceOf(row)
          return price ? [{ id: String(row.id), name: `${item.name ?? item.id} · ${price.term.split(':')[0].toLowerCase()}`, ...specsOf(item), regions: null, prices: price }] : []
        }),
      )
      const regions: Region[] = list(centers.data).map((dc) => ({ id: String(dc.id), name: [dc.city, dc.location ? String(dc.location).toUpperCase() : null].filter(Boolean).join(', ') || String(dc.name ?? dc.id) }))
      const images: Image[] = list(templates.data).map((tpl) => ({ id: String(tpl.id), name: String(tpl.name ?? tpl.id), recommended: /^ubuntu 24\.04( lts)?$/i.test(String(tpl.name ?? '').trim()) }))
      return { provider: 'hostinger', plans, regions, images, fetchedAt: Date.now() }
    },
    priceOf: (catalog, plan) => {
      const prices = catalog.plans.find((option) => option.id === plan)?.prices
      return prices && 'firstChargeCents' in prices ? (prices as Price) : null
    },
    async findExisting({ hostname }) {
      const { data } = await request('GET', '/api/vps/v1/virtual-machines')
      const vm = list(data).find((entry) => String(entry?.hostname ?? '').toLowerCase() === hostname.toLowerCase())
      return vm ? machineOf(vm) : null
    },
    async order(input) {
      const body = {
        item_id: input.plan,
        ...(options.paymentMethodId ? { payment_method_id: options.paymentMethodId } : {}),
        setup: { template_id: Number(input.image), data_center_id: Number(input.region), hostname: input.hostname, ssh_keys: [input.publicKey], enable_backups: false, install_monarx: false },
      }
      const { status, data } = await request('POST', '/api/vps/v1/virtual-machines', body)
      const orderRef = data?.order?.id != null ? String(data.order.id) : null
      if (status === 202 || !data?.virtual_machine?.id)
        return { machine: null, orderRef, pending: 'Hostinger accepted the order but is still processing the payment, so the server was not set up. Finish its setup in hPanel, then adopt it here by its ID.' }
      return { machine: machineOf(data.virtual_machine), orderRef }
    },
    async get(id) {
      const { data } = await request('GET', `/api/vps/v1/virtual-machines/${encodeURIComponent(id)}`)
      return machineOf(data?.data ?? data)
    },
  }
}
