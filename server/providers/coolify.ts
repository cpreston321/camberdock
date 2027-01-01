import type { PowerVerb } from '../../shared/power'
import { cfg } from '../config'
// Restarts the panel asks for, so the sizing watch does not mistake them for crashes.
export const startedByPanel = new Map<string, number>()

// Told after Coolify has accepted one of these, whoever asked.
export const lifecycle: { asked: (uuid: string, verb: PowerVerb) => void } = { asked: () => {} }

let wroteAt = 0
export const lastCoolifyWrite = () => wroteAt

export async function coolify<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const asked = path.match(/^\/services\/([\w-]+)\/(restart|start|stop)/)
  if (asked) startedByPanel.set(asked[1], Date.now())
  const res = await fetch(`${cfg.coolifyUrl}/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${cfg.coolifyToken}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await res.text()
  if (method !== 'GET') wroteAt = Date.now()
  if (res.status === 403 && /Missing required permissions/.test(text)) throw Object.assign(new Error(`The Coolify API token lacks a permission this needs (${text.match(/permissions: ([\w:, ]+)/)?.[1] ?? 'unknown'}). Create a token that also has it and set COOLIFY_TOKEN.`), { coolifyStatus: 403 })
  if (!res.ok) throw Object.assign(new Error(`Coolify ${method} ${path} answered ${res.status}`), { coolifyStatus: res.status })
  if (asked && method === 'POST') lifecycle.asked(asked[1], asked[2] as PowerVerb)
  return text ? JSON.parse(text) : (undefined as T)
}
