// Puts Cloudflare Access in front of the panel with a token its owner makes for this once. The token arrives with
// each request and is never stored or logged.

import type { AccessConnected, AccessDomain } from '../../shared/access'

type Fetch = (input: string, init?: RequestInit) => Promise<Response>
export type Protected = { team: string; aud: string; host: string; emails: string[] }

const APP = 'Camberdock panel'
const CERTIFICATES = 'Camberdock panel certificates'
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const EMAIL = /^[^\s@,;'"<>]+@([a-z0-9-]+\.)+[a-z]{2,}$/
const refuse = (message: string, status = 400) => Object.assign(new Error(message), { status })

export function parseEmails(raw: unknown): string[] {
  const list = [...new Set((Array.isArray(raw) ? raw.map(String) : String(raw ?? '').split(/[\s,;]+/)).map((email) => email.trim().toLowerCase()).filter(Boolean))]
  if (!list.length) throw refuse('Enter the email address of everyone who may sign in.')
  const wrong = list.find((email) => !EMAIL.test(email))
  if (wrong) throw refuse(`${wrong.slice(0, 80)} is not an email address.`)
  if (list.length > 50) throw refuse('Enter at most 50 addresses. Manage larger teams in Cloudflare.')
  return list
}

export function cloudflareAccess(token: string, options: { api: string; fetcher?: Fetch }) {
  if (!/^[\w.-]{20,200}$/.test(token)) throw refuse('That does not look like a Cloudflare API token.')
  const api = options.api.replace(/\/$/, '')

  async function ask(method: string, path: string, body?: unknown) {
    const res = await (options.fetcher ?? fetch)(`${api}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      throw refuse('Cloudflare did not answer. Try again.', 502)
    })
    const data: any = await res.json().catch(() => null)
    return { status: res.status, ok: res.ok && data?.success !== false, result: data?.result, why: String(data?.errors?.[0]?.message ?? `HTTP ${res.status}`).slice(0, 200) }
  }
  async function must(what: string, method: string, path: string, body?: unknown) {
    const answer = await ask(method, path, body)
    if (answer.ok) return answer.result
    throw failure(what, answer)
  }
  function failure(what: string, answer: { status: number; why: string }) {
    if (answer.status === 401) return refuse('Cloudflare refused the token. Make a new one with the link above.')
    if (answer.status === 403) return refuse(`The token may not ${what}. Make a new one with the link above, without removing a permission.`)
    return refuse(`Cloudflare could not ${what}: ${answer.why}`, 502)
  }

  async function domains(): Promise<AccessDomain[]> {
    const found: AccessDomain[] = []
    for (let page = 1; page <= 10; page++) {
      const zones: any[] = await must('list your domains', 'GET', `/zones?status=active&per_page=50&page=${page}`)
      found.push(...zones.map((zone) => ({ name: String(zone.name), accountId: String(zone.account?.id), account: String(zone.account?.name ?? '') })))
      if (zones.length < 50) break
    }
    return found
  }

  async function applications(account: string): Promise<any[]> {
    const found: any[] = []
    for (let page = 1; page <= 10; page++) {
      const some: any[] = await must('list Access applications', 'GET', `${account}/apps?per_page=100&page=${page}`)
      found.push(...some)
      if (some.length < 100) break
    }
    return found
  }

  // Null when Zero Trust was never turned on in that account.
  async function teamOf(accountId: string): Promise<string | null> {
    const answer = await ask('GET', `/accounts/${accountId}/access/organizations`)
    if (!answer.ok && answer.status !== 404 && !/not.enabled/i.test(answer.why)) throw failure('read your Zero Trust team', answer)
    const team = answer.ok ? String(answer.result?.auth_domain ?? '') : ''
    return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(team) ? team : null
  }

  async function connect(): Promise<AccessConnected> {
    const all = await domains()
    if (!all.length) throw refuse('The token sees no active domain. Access needs a domain whose DNS is on Cloudflare.')
    const accounts = [...new Map(all.map((domain) => [domain.accountId, domain.account]))].slice(0, 20)
    const teams = new Map(await Promise.all(accounts.map(async ([id]) => [id, await teamOf(id)] as const)))
    return {
      domains: all.filter((domain) => teams.get(domain.accountId)),
      needsZeroTrust: accounts.filter(([id]) => !teams.get(id)).map(([id, account]) => ({ account, url: `https://one.dash.cloudflare.com/${id}` })),
    }
  }

  /** Safe to run again: it picks up what an earlier run made, and refuses to touch anything it did not make. */
  async function protect(input: { host: string; emails: string[]; ip: string }): Promise<Protected> {
    const host = input.host.trim().toLowerCase()
    if (!HOST.test(host)) throw refuse('That is not an address, like panel.example.com.')
    const domain = (await domains()).filter((entry) => host === entry.name || host.endsWith(`.${entry.name}`)).sort((a, b) => b.name.length - a.name.length)[0]
    if (!domain) throw refuse(`The token sees no domain that holds ${host}.`)
    const account = `/accounts/${domain.accountId}/access`
    const team = await teamOf(domain.accountId)
    if (!team) throw refuse('Turn on Zero Trust in Cloudflare first, then try again.')

    // Everything that could refuse comes before the first change.
    const [zone]: any[] = await must('read the domain', 'GET', `/zones?name=${domain.name}`)
    const records: any[] = await must('read DNS records', 'GET', `/zones/${zone.id}/dns_records?name=${host}`)
    const routing = records.filter((record) => ['A', 'AAAA', 'CNAME'].includes(record.type))
    const own = routing.length === 1 && routing[0].type === 'A' && routing[0].content === input.ip ? routing[0] : null
    if (routing.length && !own) throw refuse(`${host} already points somewhere else (${routing.map((record) => record.content).join(', ')}). Pick another address.`, 409)
    const apps = await applications(account)
    const certificatePath = `${host}/.well-known/acme-challenge`
    const at = (where: string) => apps.find((app) => app.domain === where)
    const taken = [at(host), at(certificatePath)].find((app) => app && app.name !== APP && app.name !== CERTIFICATES)
    if (taken) throw refuse(`${host} already has an Access application called ${taken.name}. Pick another address, or enter that application's values by hand.`, 409)

    // A new team only lets members of its Cloudflare account in, so invited people need the emailed code.
    const providers: any[] = await must('read sign-in methods', 'GET', `${account}/identity_providers`)
    if (!providers.some((provider) => provider.type === 'onetimepin')) await must('turn on emailed sign-in codes', 'POST', `${account}/identity_providers`, { name: 'One-time PIN', type: 'onetimepin', config: {} })

    const save = async (what: string, where: string, app: Record<string, unknown>) => {
      const known = at(where)
      return must(what, known ? 'PUT' : 'POST', `${account}/apps${known ? `/${known.id}` : ''}`, { type: 'self_hosted', domain: where, ...app })
    }
    const app = await save('create the Access application', host, {
      name: APP,
      session_duration: '24h',
      policies: [{ name: 'People who may sign in', decision: 'allow', precedence: 1, include: input.emails.map((email) => ({ email: { email } })) }],
    })
    const aud = app?.aud ?? at(host)?.aud
    if (typeof aud !== 'string') throw refuse('Cloudflare made the application but did not say how to recognise it. Try again.', 502)
    // Let's Encrypt fetches this path without signing in. The panel serves nothing on it.
    await save('leave the certificate check open', certificatePath, { name: CERTIFICATES, app_launcher_visible: false, policies: [{ name: 'Certificate checks', decision: 'bypass', precedence: 1, include: [{ everyone: {} }] }] })
    if (!own) await must('add the DNS record', 'POST', `/zones/${zone.id}/dns_records`, { type: 'A', name: host, content: input.ip, proxied: true, ttl: 1, comment: APP })
    else if (!own.proxied) await must('send the address through Cloudflare', 'PATCH', `/zones/${zone.id}/dns_records/${own.id}`, { proxied: true })
    return { team, aud, host, emails: input.emails }
  }

  /** Deletes what `protect` made at that address, and only that. Says what went. */
  async function remove(host: string): Promise<string[]> {
    const domain = (await domains()).filter((entry) => host === entry.name || host.endsWith(`.${entry.name}`)).sort((a, b) => b.name.length - a.name.length)[0]
    if (!domain) throw refuse(`The token sees no domain that holds ${host}.`)
    const gone: string[] = []
    const account = `/accounts/${domain.accountId}/access`
    for (const app of await applications(account)) {
      const ours = (app.name === APP && app.domain === host) || (app.name === CERTIFICATES && app.domain === `${host}/.well-known/acme-challenge`)
      if (!ours) continue
      await must('delete the Access application', 'DELETE', `${account}/apps/${app.id}`)
      gone.push(`Access application ${app.name}`)
    }
    const [zone]: any[] = await must('read the domain', 'GET', `/zones?name=${domain.name}`)
    const records: any[] = await must('read DNS records', 'GET', `/zones/${zone.id}/dns_records?name=${host}`)
    for (const record of records.filter((entry) => entry.name === host && entry.comment === APP)) {
      await must('delete the DNS record', 'DELETE', `/zones/${zone.id}/dns_records/${record.id}`)
      gone.push(`DNS record ${host}`)
    }
    return gone
  }

  return { connect, protect, remove }
}

/** Whether Cloudflare already asks people to sign in at that address. */
export async function asksToSignIn(host: string, team: string, fetcher: Fetch = fetch): Promise<boolean> {
  const res = await fetcher(`https://${host}/`, { redirect: 'manual', signal: AbortSignal.timeout(8000) }).catch(() => null)
  const to = res?.headers.get('location') ?? ''
  await res?.body?.cancel().catch(() => {})
  return Boolean(res && res.status >= 300 && res.status < 400 && URL.canParse(to) && new URL(to).hostname === team)
}
