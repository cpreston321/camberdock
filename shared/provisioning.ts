// What the panel and the Servers page exchange about ordering servers and what instances cost.
// Money is always in minor units (cents) of the named currency.

export type ProviderId = 'hostinger' | 'hetzner'

export type Price = {
  currency: string
  // Charged when the order is placed (Hostinger bills the whole term up front), or the most the first month can cost (Hetzner bills by the hour up to a monthly cap).
  firstChargeCents: number
  monthlyCents: number
  term: string
}

export type PlanOption = {
  id: string
  name: string
  cpus: number | null
  memoryBytes: number | null
  diskBytes: number | null
  specsFrom: 'provider' | 'known plan' | 'unknown'
  // Region ids it can be ordered in, or null when the provider sells it everywhere it lists.
  regions: string[] | null
  // Hetzner prices differ by location; Hostinger has one price per price item.
  prices: Record<string, Price> | Price
}
export type Region = { id: string; name: string }
export type Image = { id: string; name: string; recommended: boolean }
export type Catalog = { provider: ProviderId; plans: PlanOption[]; regions: Region[]; images: Image[]; fetchedAt: number }

export type ProviderView = { id: ProviderId; label: string; configured: boolean }

export type PlanCheck = { name: string; state: 'ok' | 'warn' | 'fail'; detail: string }

export type Quote = {
  id: string
  provider: ProviderId
  plan: string
  planName: string
  region: string
  regionName: string
  image: string
  imageName: string
  hostname: string
  cpus: number | null
  memoryBytes: number | null
  diskBytes: number | null
  price: Price
  expiresAt: number
}

export type ProvisionState = 'ordering' | 'booting' | 'registering' | 'validating' | 'ready' | 'attention' | 'failed' | 'dismissed'

export type ProvisionView = {
  id: string
  provider: ProviderId
  hostname: string
  planName: string
  regionName: string
  imageName: string
  price: Price
  cpus: number | null
  memoryBytes: number | null
  state: ProvisionState
  step: string | null
  machineId: string | null
  ip: string | null
  coolifyUuid: string | null
  orderSent: boolean
  createdAt: number
  updatedAt: number
  by: string | null
  attention: string | null
  error: string | null
  log: string[]
}

export type ProvisioningStatus = {
  paidActions: boolean
  coolifyKey: boolean
  maxChargeCents: number | null
  providers: ProviderView[]
  requests: ProvisionView[]
}

export type CostSettings = {
  currency: string
  cpuCoreMonthCents: number
  memoryGbMonthCents: number
  windowDays: number
  minCoverage: number
}

export type InstanceCost = {
  uuid: string
  name: string
  server: string | null
  stopped: boolean
  samples: number
  coverage: number
  confident: boolean
  cpuCores: number | null
  memoryBytes: number | null
  peakMemoryBytes: number | null
  // Measured use priced at the configured rates.
  rateCents: number | null
  // The instance's measured share of its server's monthly bill, when that bill is known in the same currency.
  shareCents: number | null
}

export type ServerCost = {
  uuid: string
  name: string
  monthlyCents: number | null
  currency: string | null
  source: 'provisioned' | 'entered' | null
  allocatedCents: number | null
  idleCents: number | null
  note: string | null
}

export type CostReport = {
  settings: CostSettings
  sampleSeconds: number
  generatedAt: number
  instances: InstanceCost[]
  servers: ServerCost[]
  totals: { rateCents: number; shareCents: number; serversCents: number; lowCoverage: number }
}
