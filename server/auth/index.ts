import { timingSafeEqual } from 'node:crypto'
import { cfg } from '../config'
const fromBase64Url = (value: string) => Buffer.from(value, 'base64url')
const accessKeys = new Map<string, CryptoKey>()
let retryAt = 0
let team = 0
let loading: Promise<void> | null = null

async function loadKeys(asked: number) {
  const res = await fetch(cfg.accessCertsUrl || `https://${cfg.accessTeam}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) throw new Error(`Cloudflare Access keys answered ${res.status}`)
  const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] }
  const next: [string, CryptoKey][] = []
  for (const jwk of keys) next.push([jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify'])])
  if (asked !== team) return
  accessKeys.clear()
  for (const [kid, key] of next) accessKeys.set(kid, key)
}

async function accessKey(kid: string): Promise<CryptoKey | undefined> {
  // Cloudflare rotates its signing keys, so an unknown key id triggers one reload, at most once a minute
  // (5 seconds after a failed one). Requests that arrive while it loads wait for it.
  if (!accessKeys.has(kid) && (loading || Date.now() >= retryAt)) {
    const asked = team
    loading ??= loadKeys(asked)
      .then(() => void (asked === team && (retryAt = Date.now() + 60_000)))
      .catch((error) => {
        if (asked === team) retryAt = Date.now() + 5_000
        throw error
      })
      .finally(() => asked === team && (loading = null))
    await loading
  }
  return accessKeys.get(kid)
}

// Another team signs with other keys.
export function forgetAccessKeys() {
  team++
  accessKeys.clear()
  retryAt = 0
  loading = null
}

// Returns the signed-in email when the request carries a token Cloudflare Access issued for this application.
export async function accessUser(req: Request): Promise<string | null> {
  const token = req.headers.get('cf-access-jwt-assertion') ?? req.headers.get('cookie')?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  const parts = token?.split('.')
  if (parts?.length !== 3) return null
  try {
    const header = JSON.parse(fromBase64Url(parts[0]).toString())
    const claims = JSON.parse(fromBase64Url(parts[1]).toString())
    if (header.alg !== 'RS256') return null
    const key = await accessKey(String(header.kid))
    if (!key || !(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromBase64Url(parts[2]), Buffer.from(`${parts[0]}.${parts[1]}`)))) return null
    const now = Date.now() / 1000
    const audiences: unknown[] = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
    if (!audiences.includes(cfg.accessAud) || claims.iss !== `https://${cfg.accessTeam}`) return null
    if (typeof claims.exp !== 'number' || claims.exp < now || (typeof claims.nbf === 'number' && claims.nbf > now + 60)) return null
    return typeof claims.email === 'string' && claims.email ? claims.email : 'a service token'
  } catch {
    return null
  }
}

// Only a guess counts as one. Otherwise anything that asks for a page without a password, such as a scanner,
// would lock the owner out.
export const guessed = (req: Request) => Boolean(req.headers.get('authorization')?.replace(/^Bearer\s*/, ''))

export function passwordOk(req: Request): boolean {
  const given = Buffer.from(req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '')
  const wanted = Buffer.from(cfg.password)
  return given.length === wanted.length && timingSafeEqual(given, wanted)
}
