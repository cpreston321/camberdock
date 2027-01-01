// Guards for the disposable backend in BACKUP_VERIFY_URL. A restore test runs `convex import --replace-all`
// against it, so it must never be an instance of the fleet under another name, alias or port.

export type KeyProbe = 'accepted' | 'rejected' | 'unknown'

// Every Convex backend Coolify runs, hidden ones included (an old copy kept during a rebuild, a move's source).
export type KnownBackend = {
  name: string
  instanceName: string | null
  // Every address it may answer on: origins from its variables and each domain Coolify routes to it.
  addresses: (string | null | undefined)[]
  // Where to ask whether it accepts a key. Null when it has no address.
  url: string | null
  // Its own admin key, or null when it cannot be derived (no INSTANCE_SECRET, or Coolify hides it).
  key: () => Promise<string | null>
}

export type ParsedTarget = { url: string; hostname: string }

export function canonicalHostname(address: string | null | undefined): string | null {
  if (!address) return null
  try {
    const withScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`
    return new URL(withScheme).hostname.toLowerCase().replace(/\.+$/, '') || null
  } catch {
    return null
  }
}

export function parseVerifyUrl(raw: string): ParsedTarget | string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'BACKUP_VERIFY_URL is not a valid URL. Use the full address of the test backend, like https://verify.example.com.'
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'BACKUP_VERIFY_URL must start with https:// or http://.'
  if (url.username || url.password) return 'BACKUP_VERIFY_URL must not contain a user name or password.'
  if (url.search || url.hash || raw.includes('?') || raw.includes('#')) return 'BACKUP_VERIFY_URL must not contain a query or fragment.'
  const hostname = canonicalHostname(raw)
  if (!hostname) return 'BACKUP_VERIFY_URL has no host name.'
  return { url: raw.replace(/\/+$/, ''), hostname }
}

// `<instance name>|<secret part>` is how Convex self-hosted admin keys look. The name is only a label
// anyone can choose, so a match is a warning sign, never proof that two backends differ.
export const keyInstanceName = (key: string) => (key.includes('|') ? key.slice(0, key.indexOf('|')).trim() || null : null)

// Cheap checks that need no network. Hostnames are compared without port, case or trailing dot, because
// another port of the same host is usually the same server, and often the same backend behind a proxy.
export function staticTargetProblem(raw: string, verifyKey: string, fleet: Pick<KnownBackend, 'name' | 'instanceName' | 'addresses'>[], sharedNames: ReadonlySet<string>): string | null {
  if (!raw) return 'BACKUP_VERIFY_URL is not set'
  const target = parseVerifyUrl(raw)
  if (typeof target === 'string') return target
  for (const backend of fleet)
    if (backend.addresses.some((address) => canonicalHostname(address) === target.hostname))
      return `BACKUP_VERIFY_URL uses the host ${target.hostname}, which belongs to ${backend.name}, an instance of the fleet. Restore tests need a separate, disposable backend on its own host name.`
  const name = keyInstanceName(verifyKey)
  const sameName = name && !sharedNames.has(name) ? fleet.find((backend) => backend.instanceName === name) : undefined
  if (sameName) return `BACKUP_VERIFY_ADMIN_KEY is made for the instance name "${name}", which ${sameName.name} uses. Restore tests need a separate, disposable backend.`
  return null
}

async function eachLimited<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item)
  }))
}

// Fails closed: a restore test may go ahead only when, for every backend Coolify runs, one side has
// explicitly refused the other's admin key. Being unreachable, timing out or redirecting proves nothing.
export async function runtimeTargetProblem(input: {
  verifyUrl: string
  verifyKey: string
  backends: KnownBackend[]
  sharedNames: ReadonlySet<string>
  probe: (url: string, key: string) => Promise<KeyProbe>
}): Promise<string | null> {
  const { verifyUrl, verifyKey, backends, probe } = input
  const fixed = staticTargetProblem(verifyUrl, verifyKey, backends, input.sharedNames)
  if (fixed) return fixed
  const own = await probe(verifyUrl, verifyKey)
  if (own !== 'accepted') return `The test backend at BACKUP_VERIFY_URL did not ${own === 'rejected' ? 'accept BACKUP_VERIFY_ADMIN_KEY' : 'answer the admin key check'}, so the panel cannot tell which backend it is. Nothing was imported.`
  const problems: string[] = []
  await eachLimited(backends, 8, async (backend) => {
    const theirs = backend.url ? await probe(backend.url, verifyKey) : 'unknown'
    if (theirs === 'accepted') return void problems.push(`${backend.name} accepts BACKUP_VERIFY_ADMIN_KEY, so the test backend may be ${backend.name} itself`)
    const key = await backend.key().catch(() => null)
    const ours = key ? (key === verifyKey ? 'accepted' : await probe(verifyUrl, key)) : 'unknown'
    if (ours === 'accepted') return void problems.push(`the test backend accepts the admin key of ${backend.name}, so it is ${backend.name} or a copy sharing its secret`)
    if (theirs !== 'rejected' && ours !== 'rejected') problems.push(`the panel could not prove the test backend is not ${backend.name} (${backend.url ? 'it did not answer the admin key check' : 'it has no address'}${key ? '' : ' and its admin key is unknown'})`)
  })
  return problems.length ? `Restore test refused: ${problems.sort().join('; ')}. Nothing was imported.` : null
}
