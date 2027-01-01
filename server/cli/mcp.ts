// MCP server over stdio (newline-delimited JSON-RPC 2.0). It talks only to /api/v1 with a scoped token,
// so an agent can never reach more than the token allows. Writes are off unless CAMBERDOCK_MCP_ALLOW_WRITES=true.
import pkg from '../../package.json'
import type { Scope } from '../access/scopes'
import { encodeId, v1Client, type V1Request } from '../../shared/v1-client'

type Tool = {
  name: string
  description: string
  scope: Scope
  write: boolean
  input: Record<string, { type: string; description: string; enum?: string[] }>
  required?: string[]
  run: (request: V1Request, args: Record<string, unknown>) => Promise<unknown>
}

const uuid = { type: 'string', description: 'Instance uuid, from list_instances' }
const id = (args: Record<string, unknown>) => encodeId(String(args.uuid ?? ''))
const TOOLS: Tool[] = [
  { name: 'list_instances', description: 'List Convex instances with health, version and open issues.', scope: 'fleet:read', write: false, input: {}, run: (r) => r('GET', '/instances') },
  { name: 'get_instance', description: 'One instance with health, version, usage and open issues.', scope: 'fleet:read', write: false, input: { uuid }, required: ['uuid'], run: (r, a) => r('GET', `/instances/${id(a)}`) },
  { name: 'list_events', description: 'Recent fleet activity, newest first.', scope: 'events:read', write: false, input: { limit: { type: 'number', description: '1 to 60, default 60' } }, run: (r, a) => r('GET', `/events?limit=${Math.min(Math.max(Number(a.limit) || 60, 1), 60)}`) },
  { name: 'list_jobs', description: 'The five most recent panel jobs (upgrades, backups, restores).', scope: 'jobs:read', write: false, input: {}, run: (r) => r('GET', '/jobs') },
  { name: 'get_job', description: 'One recent job with its log.', scope: 'jobs:read', write: false, input: { id: { type: 'number', description: 'Job id' } }, required: ['id'], run: (r, a) => r('GET', `/jobs/${Math.trunc(Number(a.id)) || 0}`) },
  { name: 'get_metrics', description: 'Latency, memory, CPU and database size samples.', scope: 'metrics:read', write: false, input: { uuid, range: { type: 'string', enum: ['24h', '7d'], description: 'Time range' } }, required: ['uuid'], run: (r, a) => r('GET', `/instances/${id(a)}/metrics?range=${a.range === '7d' ? '7d' : '24h'}`) },
  { name: 'get_logs', description: 'Recent backend log lines, with known secrets redacted.', scope: 'logs:read', write: false, input: { uuid, lines: { type: 'number', description: '1 to 2000, default 200' } }, required: ['uuid'], run: (r, a) => r('GET', `/instances/${id(a)}/logs?lines=${Math.min(Math.max(Number(a.lines) || 200, 1), 2000)}`) },
  { name: 'get_function_insights', description: 'The Convex functions of one instance worth fixing: what was measured, the cause and line in the deployed code, and a prompt to fix each (brief). Also reports functions a deploy made better or worse. Call it again after a deploy to check a fix worked.', scope: 'logs:read', write: false, input: { uuid, range: { type: 'string', enum: ['24h', '7d'], description: 'Time range' } }, required: ['uuid'], run: (r, a) => r('GET', `/instances/${id(a)}/functions?range=${a.range === '7d' ? '7d' : '24h'}`) },
  { name: 'list_backups', description: 'Backups of one instance.', scope: 'backups:read', write: false, input: { uuid }, required: ['uuid'], run: (r, a) => r('GET', `/instances/${id(a)}/backups`) },
  { name: 'create_backup', description: 'Start a backup of one instance. Returns a job id.', scope: 'backups:create', write: true, input: { uuid }, required: ['uuid'], run: (r, a) => r('POST', `/instances/${id(a)}/backups`) },
  ...(['restart', 'stop', 'start'] as const).map((action): Tool => ({
    name: `${action}_instance`, description: `${action[0].toUpperCase()}${action.slice(1)} one instance.`, scope: 'instances:operate', write: true, input: { uuid }, required: ['uuid'],
    run: (r, a) => r('POST', `/instances/${id(a)}/${action}`),
  })),
  {
    name: 'upgrade_instance', description: 'Upgrade one instance to an image tag. A backup always runs first. Returns a job id.', scope: 'instances:upgrade', write: true,
    input: { uuid, tag: { type: 'string', description: 'Image tag, like latest' } }, required: ['uuid', 'tag'], run: (r, a) => r('POST', `/instances/${id(a)}/upgrade`, { tag: String(a.tag ?? '') }),
  },
]

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const allowWrites = process.env.CAMBERDOCK_MCP_ALLOW_WRITES === 'true'
let request: V1Request | null = null
let scopes: Scope[] | null = null
let configError: string | null = null
try {
  request = v1Client(process.env.CAMBERDOCK_URL, process.env.CAMBERDOCK_TOKEN, process.env.CAMBERDOCK_ALLOW_HTTP === 'true', { id: process.env.CF_ACCESS_CLIENT_ID, secret: process.env.CF_ACCESS_CLIENT_SECRET })
} catch (error) {
  configError = (error as Error).message
}

async function available(): Promise<Tool[]> {
  if (!request) return []
  scopes ??= ((await request('GET', '/whoami')) as { scopes: Scope[] }).scopes
  return TOOLS.filter((tool) => scopes!.includes(tool.scope) && (allowWrites || !tool.write))
}

const describe = (tool: Tool) => ({
  name: tool.name,
  description: tool.description,
  inputSchema: { type: 'object', properties: tool.input, required: tool.required ?? [], additionalProperties: false },
  annotations: { readOnlyHint: !tool.write, destructiveHint: tool.write, idempotentHint: !tool.write, openWorldHint: false },
})

async function handle(message: any): Promise<unknown> {
  switch (message.method) {
    case 'initialize': {
      const asked = message.params?.protocolVersion
      return {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'camberdock', version: pkg.version },
        instructions: configError ? `Not configured: ${configError}` : 'Camberdock fleet tools. Every call uses a scoped API token; tools outside its scopes are not listed.',
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools: (await available()).map(describe) }
    case 'tools/call': {
      const tool = (await available()).find((entry) => entry.name === message.params?.name)
      if (!tool) return { content: [{ type: 'text', text: configError ?? `Unknown or unavailable tool: ${message.params?.name}` }], isError: true }
      try {
        const result = await tool.run(request!, message.params?.arguments ?? {})
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false }
      } catch (error) {
        return { content: [{ type: 'text', text: (error as Error).message }], isError: true }
      }
    }
  }
  throw Object.assign(new Error(`Method not found: ${message.method}`), { code: -32601 })
}

const send = (payload: unknown) => process.stdout.write(`${JSON.stringify(payload)}\n`)

async function dispatch(line: string) {
  let message: any
  try {
    message = JSON.parse(line)
  } catch {
    return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
  }
  if (!message || typeof message !== 'object') return send({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
  if (message.id === undefined || message.id === null) return // A notification needs no answer.
  try {
    send({ jsonrpc: '2.0', id: message.id, result: await handle(message) })
  } catch (error) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: (error as { code?: number }).code ?? -32603, message: (error as Error).message } })
  }
}

let buffer = ''
const decoder = new TextDecoder()
for await (const chunk of Bun.stdin.stream()) {
  buffer += decoder.decode(chunk, { stream: true })
  let newline: number
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line) void dispatch(line)
  }
}
