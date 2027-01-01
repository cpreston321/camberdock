type Peer = { requestIP: (req: Request) => { address: string } | null } | undefined

/**
 * Whether a write comes from the panel's own page. A browser sends the sign-in cookie along from every site on the
 * same domain, and people run apps of their own there, so "same-site" is not enough. Programs send neither header.
 */
export function fromOwnPage(req: Request): boolean {
  if (req.method === 'GET' || req.method === 'HEAD') return true
  const site = req.headers.get('sec-fetch-site')
  if (site) return site === 'same-origin' || site === 'none'
  const origin = req.headers.get('origin')
  if (!origin) return true
  return URL.canParse(origin) && new URL(origin).host === req.headers.get('host')
}

export const PAGE_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
}

// The proxy in front appends the address it was reached from, so only the last entry is its word and not the caller's.
export const callerOf = (req: Request, server: Peer) => req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim().slice(0, 60) || server?.requestIP(req)?.address || 'unknown'

/** Wrong guesses per caller, so a stranger who keeps guessing locks out themselves and not the owner. */
export function createGuesses(perCaller = 10, inAll = 600, now: () => number = Date.now) {
  const wrong = new Map<string, number[]>()
  const recent = (times: number[]) => times.filter((time) => time > now() - 60_000)
  return {
    blocked(caller: string) {
      if (recent(wrong.get(caller) ?? []).length >= perCaller) return true
      let sum = 0
      for (const [key, times] of wrong) {
        const left = recent(times)
        if (left.length) wrong.set(key, left)
        else wrong.delete(key)
        sum += left.length
      }
      return sum >= inAll
    },
    miss(caller: string) {
      wrong.set(caller, [...recent(wrong.get(caller) ?? []), now()].slice(-perCaller))
    },
  }
}
