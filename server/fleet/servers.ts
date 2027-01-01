// The servers Coolify manages, which instance runs on which, and what the panel is told about each.
import { readFile } from 'node:fs/promises'
import { parseMemory } from '../../sizing'
import { saveFile } from '../services/save'
import { capacityOf, type Capacity } from './capacity'

export type ServerSettings = {
  cpus?: number | null
  memory?: string | null
  reserved?: string | null
  publicIp?: string | null
  destinationUuid?: string | null
  cordoned?: boolean
  note?: string
}

export type ManagedServer = {
  uuid: string
  name: string
  ip: string | null
  // Runs the Docker daemon the panel reads, so its capacity and container use can be detected.
  local: boolean
  reachable: boolean | null
  usable: boolean | null
  destination: string | null
  destinationProblem: string | null
  services: string[] | null
  settings: ServerSettings
  capacity: Capacity
}

type Coolify = <T = any>(method: string, path: string, body?: unknown) => Promise<T>

export type InventoryOptions = {
  coolify: Coolify
  file: string
  defaultServerUuid: string
  defaultDestinationUuid: string
  detectLocal: () => { cpus: number | null; memory: number | null } | null
  localIp: () => Promise<string>
}

export const isPublicV4 = (ip: unknown): ip is string =>
  typeof ip === 'string' && /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((part) => Number(part) <= 255) && !/^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)

const flag = (...values: unknown[]): boolean | null => {
  for (const value of values) if (typeof value === 'boolean') return value
  return null
}

export function validateSettings(body: any): ServerSettings {
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 })
  const text = (value: unknown) => (value === undefined || value === null || value === '' ? null : String(value).trim())
  const settings: ServerSettings = {
    cpus: text(body.cpus) === null ? null : Number(body.cpus),
    memory: text(body.memory),
    reserved: text(body.reserved),
    publicIp: text(body.publicIp),
    destinationUuid: text(body.destinationUuid),
    cordoned: body.cordoned === true,
    note: String(body.note ?? '').trim().slice(0, 200),
  }
  if (settings.cpus !== null && !(Number.isFinite(settings.cpus!) && settings.cpus! > 0 && settings.cpus! <= 1024)) throw bad('Cores is a number above zero')
  for (const [key, label] of [['memory', 'Memory'], ['reserved', 'Reserved memory']] as const)
    if (settings[key] && !/^\d+(\.\d+)?\s*[MG]$/i.test(settings[key]!)) throw bad(`${label} looks like 32G or 1536M`)
  if (settings.memory && settings.reserved && parseMemory(settings.reserved)! >= parseMemory(settings.memory)!) throw bad('Reserved memory must be less than the server memory')
  if (settings.publicIp && !isPublicV4(settings.publicIp)) throw bad('The public address is a public IPv4 address, like 203.0.113.7')
  if (settings.destinationUuid && !/^[\w-]{1,64}$/.test(settings.destinationUuid)) throw bad('That is not a Coolify destination UUID')
  return settings
}

export function createInventory(options: InventoryOptions) {
  let settings: Record<string, ServerSettings> = {}
  let servers: ManagedServer[] = []
  let refreshedAt = 0
  let attemptedAt = 0
  let error: string | null = null
  let pending: Promise<void> | undefined

  async function destinationsOf(uuid: string, detail: any): Promise<string[]> {
    const listed = [...(detail?.destinations ?? []), ...(detail?.standalone_dockers ?? [])].map((entry: any) => entry?.uuid).filter(Boolean)
    if (listed.length) return [...new Set<string>(listed)]
    const rows = await options.coolify<any[]>('GET', `/servers/${uuid}/destinations`).catch(() => [])
    return Array.isArray(rows) ? rows.map((row) => row?.uuid).filter(Boolean) : []
  }

  async function load() {
    const list = await options.coolify<any[]>('GET', '/servers')
    const localUuid =
      list.find((server) => server.ip === 'host.docker.internal' || server.settings?.is_localhost === true)?.uuid ?? (list.length === 1 ? list[0].uuid : null)
    servers = await Promise.all(
      list.map(async (server): Promise<ManagedServer> => {
        const uuid = String(server.uuid)
        const own = settings[uuid] ?? {}
        const detail = await options.coolify('GET', `/servers/${uuid}`).catch(() => server)
        const resources = await options.coolify<any[]>('GET', `/servers/${uuid}/resources`).catch(() => null)
        const found = await destinationsOf(uuid, detail)
        const fallback = uuid === options.defaultServerUuid || (!options.defaultServerUuid && uuid === localUuid) ? options.defaultDestinationUuid : ''
        const destination = own.destinationUuid || fallback || (found.length === 1 ? found[0] : null)
        const local = uuid === localUuid
        return {
          uuid,
          name: String(server.name ?? uuid),
          ip: typeof server.ip === 'string' ? server.ip : null,
          local,
          reachable: flag(detail?.is_reachable, detail?.settings?.is_reachable, server.is_reachable, server.settings?.is_reachable),
          usable: flag(detail?.is_usable, detail?.settings?.is_usable, server.is_usable, server.settings?.is_usable),
          destination,
          destinationProblem: destination ? null : found.length > 1 ? 'Coolify has several destinations here. Choose one in the server settings.' : 'Coolify lists no destination here.',
          services: Array.isArray(resources) ? resources.filter((row) => !row?.type || /service/i.test(String(row.type))).map((row) => String(row.uuid)) : null,
          settings: own,
          capacity: capacityOf(own, local ? options.detectLocal() : null),
        }
      }),
    )
    servers.sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name))
    refreshedAt = Date.now()
    error = null
  }

  const inventory = {
    async init() {
      settings = JSON.parse(await readFile(options.file, 'utf8').catch(() => '{}'))
    },
    refresh(): Promise<void> {
      attemptedAt = Date.now()
      return (pending ??= load()
        .catch((problem: Error) => void (error = problem.message))
        .finally(() => (pending = undefined)))
    },
    list: () => servers,
    get: (uuid: string) => servers.find((server) => server.uuid === uuid) ?? null,
    status: () => ({ refreshedAt, attemptedAt, error }),
    // Unknown only when Coolify listed resources for every server and this one was on none of them.
    serverOf(serviceUuid: string): ManagedServer | null {
      const listed = servers.find((server) => server.services?.includes(serviceUuid))
      if (listed) return listed
      if (servers.length === 1) return servers[0]
      if (servers.length && servers.every((server) => server.services)) return null
      return servers.find((server) => server.uuid === options.defaultServerUuid) ?? servers.find((server) => server.local) ?? null
    },
    // Where a service actually runs. Coolify's own listing wins over the server recorded when it was
    // created, and that record wins over serverOf's guess, so a retry follows the real placement.
    locate(serviceUuid: string, recorded?: string | null): ManagedServer | null {
      const listed = servers.find((server) => server.services?.includes(serviceUuid))
      if (listed) return listed
      const known = recorded ? inventory.get(recorded) : null
      return known ?? inventory.serverOf(serviceUuid)
    },
    // The address an instance's DNS records should lead to, or null when no public address is known.
    async ipOf(server: ManagedServer | null): Promise<string | null> {
      if (!server) return servers.length > 1 ? null : options.localIp()
      if (server.settings.publicIp) return server.settings.publicIp
      if (isPublicV4(server.ip)) return server.ip
      return server.local ? options.localIp() : null
    },
    async ipFor(serviceUuid: string) {
      return inventory.ipOf(inventory.serverOf(serviceUuid))
    },
    async update(uuid: string, next: ServerSettings) {
      if (!inventory.get(uuid)) throw Object.assign(new Error('No such server'), { status: 404 })
      settings[uuid] = next
      await saveFile(options.file, JSON.stringify(settings, null, 2))
      await inventory.refresh()
    },
    // Coolify checks the connection in the background; the next refresh shows the outcome.
    async validate(uuid: string) {
      if (!inventory.get(uuid)) throw Object.assign(new Error('No such server'), { status: 404 })
      await options.coolify('GET', `/servers/${uuid}/validate`)
    },
  }
  return inventory
}

export type Inventory = ReturnType<typeof createInventory>
