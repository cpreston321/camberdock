import type { Domain, DomainStep, DomainTest } from '../../shared/domains'

export type DomainTestDeps = {
  // Why the domain is not proven to be theirs, null when it is. Undefined when Cloudflare is not connected.
  ownership: (host: string) => Promise<string | null | undefined>
  // What is wrong with its DNS record, null when it leads to the server. Undefined when that cannot be seen.
  dns: (host: string) => Promise<string | null | undefined>
  origin?: (host: string) => string
}

const TIMEOUT = 8000

function whyNoAnswer(error: unknown): string {
  const { code = '', name = '', message = '' } = error as { code?: string; name?: string; message?: string }
  const text = `${code} ${message}`
  if (name === 'TimeoutError') return 'No answer within 8 seconds.'
  if (/CERT|SSL|TLS|self.signed/i.test(text)) return 'Its certificate is not valid yet. A new domain can need a minute or two.'
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo|DNS/i.test(text)) return 'The name does not resolve yet. A new record can need a few minutes.'
  return `No connection (${(code || message).slice(0, 80)}).`
}

function opensSocket(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new WebSocket(url)
    const end = (ok: boolean) => {
      clearTimeout(timer)
      socket.close()
      resolve(ok)
    }
    const timer = setTimeout(() => end(false), TIMEOUT)
    socket.onopen = () => end(true)
    socket.onerror = () => end(false)
  })
}

/** Goes the way an app would, from the outside, and stops being certain at the first thing that is wrong. No key is sent. */
export async function testDomain({ host, to }: Domain, deps: DomainTestDeps): Promise<DomainTest> {
  const steps: DomainStep[] = []
  const add = (name: string, state: DomainStep['state'], detail: string) => steps.push({ name, state, detail })
  const [owned, dns] = await Promise.all([deps.ownership, deps.dns].map((ask) => ask(host).catch((error: Error) => ({ error: error.message }))))
  const judge = (name: string, answer: typeof owned, good: string, unseen: string) =>
    answer === null ? add(name, 'ok', good) : answer === undefined ? add(name, 'unknown', unseen) : typeof answer === 'string' ? add(name, 'fail', `${answer}.`) : add(name, 'unknown', `Could not be checked: ${answer.error}`)
  // Not a failure: a domain that was here before may live in another account and work.
  if (typeof owned === 'string') add('In your Cloudflare', 'unknown', `${owned}.`)
  else if (owned !== undefined) judge('In your Cloudflare', owned, 'The domain is active in your account.', '')
  judge('DNS', dns, 'The record leads to the server of this instance.', 'It leads to another address first, such as a proxy. The next steps show whether it arrives.')

  const base = (deps.origin ?? ((name) => `https://${name}`))(host)
  const started = performance.now()
  let ms: number | null = null
  try {
    // The API gives its name here. HTTP actions answer with whatever the app does with an unknown path.
    const res = await fetch(`${base}/instance_name`, { redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) })
    const text = (await res.text()).slice(0, 2000)
    ms = Math.round(performance.now() - started)
    add('Connection', 'ok', 'It answers over HTTPS.')
    const isApi = res.status === 200 && /^[\w-]{1,100}$/.test(text.trim())
    if (res.status >= 500) add('Backend', 'fail', res.status >= 520 && res.status <= 530 ? `Cloudflare cannot reach the server (${res.status}). A new domain can need a minute or two.` : `The server answered ${res.status}, so nothing is running behind it.`)
    else if (res.status === 404 && text.startsWith('404 page not found')) add('Backend', 'fail', 'The server does not know this domain. Set the domains again.')
    else if (res.status >= 300 && res.status < 400) add('Backend', 'fail', `It redirects to ${(res.headers.get('location') ?? 'another page').slice(0, 120)} instead of answering.`)
    else if (to === 'site') add('Backend', isApi ? 'fail' : 'ok', isApi ? 'It leads to the API. Change it to HTTP actions.' : 'HTTP actions answer.')
    else if (!isApi) add('Backend', 'fail', res.status === 403 ? 'Something in front of it, such as a firewall rule, refuses the request.' : 'It does not lead to the Convex API. Check that it is set to API.')
    else {
      add('Backend', 'ok', 'The Convex API answers.')
      const live = await opensSocket(`${base.replace(/^http/, 'ws')}/api/sync`)
      add('Live updates', live ? 'ok' : 'fail', live ? 'A live connection opens, as an app needs.' : 'No live connection opens. Turn on WebSockets for this domain in Cloudflare, under Network.')
    }
  } catch (error) {
    add('Connection', 'fail', whyNoAnswer(error))
  }
  return { host, to, ok: !steps.some((step) => step.state === 'fail'), ms, steps }
}
