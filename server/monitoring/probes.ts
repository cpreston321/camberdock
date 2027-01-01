import { connect } from 'node:tls'
import type { HttpCheck } from '../../shared/monitoring'

export type TlsInfo = { validTo: number; authorized: boolean; error: string | null; issuer: string | null }

export function tlsExpiry(host: string, port = 443, timeoutMs = 10_000): Promise<TlsInfo> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new Error(`No TLS answer from ${host} in ${timeoutMs / 1000}s`))
    }, timeoutMs)
    socket.once('secureConnect', () => {
      clearTimeout(timer)
      const cert = socket.getPeerCertificate()
      const error = socket.authorizationError ? String(socket.authorizationError) : null
      socket.end()
      if (!cert?.valid_to) return reject(new Error(`${host} sent no certificate`))
      resolve({ validTo: new Date(cert.valid_to).getTime(), authorized: socket.authorized, error, issuer: (cert.issuer?.O as string | undefined) ?? (cert.issuer?.CN as string | undefined) ?? null })
    })
    socket.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export type HttpOutcome = { ok: boolean; status: number | null; latencyMs: number | null; detail: string }

// Read a bounded prefix even if the endpoint streams indefinitely.
async function bodyPrefix(body: ReadableStream<Uint8Array> | null) {
  if (!body) return ''
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let remaining = 65_536
  let text = ''
  try {
    while (remaining > 0) {
      const {done, value} = await reader.read()
      if (done) break
      const chunk = value.subarray(0, remaining)
      text += decoder.decode(chunk, { stream: true })
      remaining -= chunk.byteLength
    }
    return text + decoder.decode()
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function httpAction(base: string, check: HttpCheck, send: typeof fetch = fetch, timeoutMs = 10_000): Promise<HttpOutcome> {
  const started = performance.now()
  const path = check.path.split(/[?#]/, 1)[0]
  try {
    // Appended rather than resolved, so an origin served under a path keeps it.
    const res = await send(base.replace(/\/$/, '') + check.path, {
      method: check.method,
      headers: check.body ? { 'content-type': 'application/json' } : {},
      body: check.method === 'POST' ? (check.body ?? '') : undefined,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    const latencyMs = Math.round(performance.now() - started)
    const text = res.status === check.expectStatus && check.contains && check.method !== 'HEAD' ? await bodyPrefix(res.body) : (await res.body?.cancel(), '')
    if (res.status !== check.expectStatus) return { ok: false, status: res.status, latencyMs, detail: `${check.method} ${path} answered ${res.status}, expected ${check.expectStatus}.` }
    if (check.contains && check.method !== 'HEAD' && !text.includes(check.contains)) return { ok: false, status: res.status, latencyMs, detail: `${check.method} ${path} answered without the expected text.` }
    return { ok: true, status: res.status, latencyMs, detail: `${check.method} ${path} answered ${res.status} in ${latencyMs} ms.` }
  } catch (error) {
    const reason = (error as Error).name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000}s` : 'request failed'
    return { ok: false, status: null, latencyMs: null, detail: `${check.method} ${path}: ${reason}.` }
  }
}

// Opens the same sync socket the Convex client uses and closes it once the upgrade succeeds.
export function websocketOpens(url: string, timeoutMs = 10_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = performance.now()
    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch (error) {
      return reject(error)
    }
    const timer = setTimeout(() => {
      socket.close()
      reject(new Error(`no upgrade in ${timeoutMs / 1000}s`))
    }, timeoutMs)
    socket.onopen = () => {
      clearTimeout(timer)
      socket.close(1000)
      resolve(Math.round(performance.now() - started))
    }
    socket.onerror = () => {
      clearTimeout(timer)
      reject(new Error('the upgrade was refused'))
    }
    socket.onclose = (event) => {
      clearTimeout(timer)
      reject(new Error(`closed before opening (${event.code})`))
    }
  })
}

export const socketUrl = (origin: string, path: string) => origin.replace(/^http/, 'ws').replace(/\/$/, '') + path
