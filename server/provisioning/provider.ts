import type { Catalog, Price, ProviderId } from '../../shared/provisioning'

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>

export type Machine = {
  id: string
  hostname: string
  // pending: still being made or started. needs-setup: bought but not installed (Hostinger hands that to hPanel).
  state: 'pending' | 'running' | 'needs-setup' | 'failed'
  rawState: string
  ipv4: string | null
  cpus: number | null
  memoryBytes: number | null
}

export type OrderInput = {
  requestId: string
  plan: string
  region: string
  image: string
  hostname: string
  publicKey: string
}

// ordered: the provider took the order and named the machine. pending: it took the money but set nothing up yet.
export type OrderResult = { machine: Machine; orderRef: string | null } | { machine: null; orderRef: string | null; pending: string }

export type Provider = {
  id: ProviderId
  label: string
  configured: boolean
  catalog(): Promise<Catalog>
  priceOf(catalog: Catalog, plan: string, region: string): Price | null
  // Finds a machine an earlier attempt of this request made, so a retry never orders twice.
  findExisting(input: { requestId: string; hostname: string }): Promise<Machine | null>
  order(input: OrderInput): Promise<OrderResult>
  get(id: string): Promise<Machine>
}

// A refusal the provider gave on purpose (bad input, no funds). Anything else, such as a timeout or a 5xx, leaves it
// unknown whether the order went through.
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message)
  }
  get definite() {
    return this.status !== null && this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429
  }
}

export function client(label: string, base: string, token: string, fetcher: Fetch) {
  return async function request<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
    let res: Response
    try {
      res = await fetcher(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      })
    } catch (error) {
      throw new ProviderError(`${label} did not answer ${method} ${path.split('?')[0]}: ${(error as Error).message}`, null)
    }
    const text = await res.text()
    let data: any = undefined
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {}
    if (!res.ok) {
      const said = data?.error?.message ?? data?.message ?? data?.error ?? ''
      throw new ProviderError(`${label} answered ${res.status} to ${method} ${path.split('?')[0]}${typeof said === 'string' && said ? `: ${said.slice(0, 200)}` : ''}`, res.status)
    }
    return { status: res.status, data }
  }
}

export const GiB = 1024 ** 3
export const MiB = 1024 ** 2
