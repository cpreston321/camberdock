// A small client for the token API under /api/v1, shared by the CLI and the MCP server.

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/

export function v1Client(baseUrl: string | undefined, token: string | undefined, allowHttp = false, access: { id?: string; secret?: string } = {}) {
  if (!baseUrl) throw new Error('Set CAMBERDOCK_URL to the panel address, like https://panel.example.com')
  if (!token) throw new Error('Set CAMBERDOCK_TOKEN to an API token (sbk_...)')
  const base = new URL(baseUrl)
  // A token sent over plain HTTP can be read on the way, so only a local panel may skip TLS unless told otherwise.
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && (LOCAL.test(base.hostname) || allowHttp)))
    throw new Error('CAMBERDOCK_URL must use https:// (plain http is allowed only for localhost, or with CAMBERDOCK_ALLOW_HTTP=true)')
  const root = base.href.replace(/\/$/, '')
  // A service token lets the request past Cloudflare Access when it guards the panel.
  const service: Record<string, string> = access.id && access.secret ? { 'cf-access-client-id': access.id, 'cf-access-client-secret': access.secret } : {}
  return async function request<T = any>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${root}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...service, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
    const data = (await res.json().catch(() => ({}))) as any
    if (!res.ok) throw new ApiError(typeof data?.error === 'string' ? data.error : `HTTP ${res.status}`, res.status)
    return data as T
  }
}
export type V1Request = ReturnType<typeof v1Client>

export const encodeId = (value: string) => {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) throw new Error(`Not an instance id: ${value}`)
  return value
}
