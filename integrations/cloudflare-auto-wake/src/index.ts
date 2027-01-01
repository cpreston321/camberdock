// Cloudflare Worker in front of development hostnames. It forwards every request to the origin unchanged and only
// steps in when the origin looks down: it asks the Camberdock panel, through a signed request naming the hostname,
// whether that development environment is asleep, which starts a wake. See docs/auto-wake.md.
//
// Invariant: a request with a body or side effects (anything but GET, HEAD, OPTIONS) is sent to the origin at most
// once. While the environment wakes it gets a 503 with Retry-After; whether to retry is the client's decision.

export interface Env {
  PANEL_WAKE_URL?: string
  WAKE_SECRET?: string
  ALLOWED_HOSTS?: string
  HOLD_SECONDS?: string
  CF_ACCESS_CLIENT_ID?: string
  CF_ACCESS_CLIENT_SECRET?: string
}

export type Answer =
  | { state: 'awake' }
  | { state: 'waking' | 'starting' | 'queued' | 'limited'; retryAfter: number }
  | { state: 'refused'; code: string }
  | { state: 'unavailable' }

export type Deps = {
  origin: (request: Request) => Promise<Response>
  panel: (request: Request) => Promise<Response>
  now: () => number
  wait: (ms: number) => Promise<void>
}

export const SIGNATURE_HEADER = 'x-camberdock-wake'
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
// Gateway and Cloudflare origin errors. 530 and 52x come from Cloudflare when the origin cannot be reached.
const DOWN_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 530])
const POLL_MS = 3000
const SHARED_ANSWER_MS = 2000

const clamp = (value: number, min: number, max: number) => (Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min)

export const allowedHosts = (raw: string | undefined) =>
  new Set((raw ?? '').split(',').map((host) => host.trim().toLowerCase()).filter(Boolean))

// Coolify's proxy answers a stopped service with its own plain 404 because the route is gone with the container.
export async function looksDown(res: Response | null): Promise<boolean> {
  if (!res) return true
  if (res.status === 101) return false
  if (DOWN_STATUSES.has(res.status)) return true
  if (res.status === 404 && (res.headers.get('content-type') ?? '').startsWith('text/plain')) {
    const text = await res.clone().text().catch(() => '')
    return text.trim() === '404 page not found'
  }
  return false
}

export async function hmacHex(secret: string, data: string) {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(data))
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function wakingResponse(request: Request, retryAfter: number) {
  const seconds = Math.round(clamp(retryAfter, 5, 300))
  const headers = { 'retry-after': String(seconds), 'cache-control': 'no-store', 'x-camberdock-wake': 'waking' }
  const page = request.method === 'GET' && !request.headers.get('upgrade') && (request.headers.get('accept') ?? '').includes('text/html')
  if (page)
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="${seconds}"><title>Starting</title><body style="font:16px system-ui;margin:3rem"><h1>This development environment is starting</h1><p>It was asleep. This page reloads in ${seconds} seconds.</p></body>`,
      { status: 503, headers: { ...headers, 'content-type': 'text/html; charset=utf-8' } },
    )
  return Response.json(
    { code: 'EnvironmentWaking', message: `This development environment was asleep and is starting. The request was not retried. Try again in ${seconds} seconds.`, retryAfter: seconds },
    { status: 503, headers },
  )
}

export function createHandler(deps: Deps) {
  // Concurrent requests for one host share a panel answer for a moment, so a page load polls once, not per asset.
  const shared = new Map<string, { at: number; answer: Promise<Answer> }>()

  async function askPanel(env: Env, host: string, kind: 'http' | 'websocket'): Promise<Answer> {
    const cached = shared.get(host)
    if (cached && deps.now() - cached.at < SHARED_ANSWER_MS) return cached.answer
    const answer = (async (): Promise<Answer> => {
      const body = JSON.stringify({ host, kind })
      const seconds = Math.floor(deps.now() / 1000)
      const nonce = crypto.randomUUID().replace(/-/g, '')
      const signature = await hmacHex(env.WAKE_SECRET!, `${seconds}.${nonce}.${body}`)
      const headers: Record<string, string> = { 'content-type': 'application/json', [SIGNATURE_HEADER]: `t=${seconds},n=${nonce},s=${signature}` }
      if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
        headers['cf-access-client-id'] = env.CF_ACCESS_CLIENT_ID
        headers['cf-access-client-secret'] = env.CF_ACCESS_CLIENT_SECRET
      }
      try {
        const res = await deps.panel(new Request(env.PANEL_WAKE_URL!, { method: 'POST', redirect: 'error', headers, body }))
        if (res.status === 429) return { state: 'limited', retryAfter: Number(res.headers.get('retry-after')) || 30 }
        if (!res.ok) return { state: 'unavailable' }
        const data = (await res.json()) as Answer
        return typeof data?.state === 'string' ? data : { state: 'unavailable' }
      } catch {
        return { state: 'unavailable' }
      }
    })()
    shared.set(host, { at: deps.now(), answer })
    for (const [key, entry] of shared) if (deps.now() - entry.at > SHARED_ANSWER_MS) shared.delete(key)
    return answer
  }

  return async function handle(request: Request, env: Env): Promise<Response> {
    const host = new URL(request.url).hostname.toLowerCase()
    const configured = Boolean(env.PANEL_WAKE_URL?.startsWith('https://') && (env.WAKE_SECRET?.length ?? 0) >= 32)
    if (!configured || !allowedHosts(env.ALLOWED_HOSTS).has(host)) return deps.origin(request)

    const websocket = (request.headers.get('upgrade') ?? '').toLowerCase() === 'websocket'
    const kind = websocket ? 'websocket' : 'http'
    const safe = SAFE_METHODS.has(request.method)
    let first: Response | null = null
    try {
      first = await deps.origin(request)
    } catch {
      first = null
    }
    if (!(await looksDown(first))) return first!

    let answer = await askPanel(env, host, kind)
    const passThrough = () => first ?? new Response('Bad gateway', { status: 502 })
    if (answer.state === 'awake' || answer.state === 'refused' || answer.state === 'unavailable') return passThrough()
    if (!safe || answer.state === 'limited') return wakingResponse(request, answer.retryAfter)

    // Only safe requests (and WebSocket handshakes, which are GETs) are held and sent again once it answers.
    const deadline = deps.now() + clamp(Number(env.HOLD_SECONDS ?? 25), 0, 90) * 1000
    let retryAfter = answer.retryAfter
    while (deps.now() < deadline) {
      await deps.wait(Math.min(POLL_MS, Math.max(0, deadline - deps.now())))
      answer = await askPanel(env, host, kind)
      if (answer.state === 'awake') {
        for (let attempt = 0; attempt < 3; attempt++) {
          const again = await deps.origin(request).catch(() => null)
          if (!(await looksDown(again))) return again!
          await deps.wait(1500)
        }
        break
      }
      if (answer.state !== 'waking' && answer.state !== 'starting' && answer.state !== 'queued') break
      retryAfter = answer.retryAfter
    }
    return wakingResponse(request, answer.state === 'limited' ? answer.retryAfter : retryAfter)
  }
}

const handler = createHandler({
  origin: (request) => fetch(request),
  panel: (request) => fetch(request, { signal: AbortSignal.timeout(8000) }),
  now: () => Date.now(),
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
})

export default { fetch: (request: Request, env: Env) => handler(request, env) }
