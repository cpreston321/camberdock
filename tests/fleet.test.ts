import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { capacityOf, choose, DEFAULT_RESERVED, rank, type PlacementServer } from '../server/fleet/capacity'
import { createMigrations, type Migration, type MigrationDeps } from '../server/fleet/migration'
import { createInventory, isPublicV4, validateSettings } from '../server/fleet/servers'
import { parseLimits } from '../server/fleet/routes'

const GiB = 1024 ** 3
const dirs: string[] = []
const tempFile = async (name: string) => {
  const dir = await mkdtemp(join(tmpdir(), 'fleet-move-'))
  dirs.push(dir)
  return join(dir, name)
}
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const limits = { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' }
const server = (uuid: string, patch: Partial<PlacementServer> = {}): PlacementServer => ({
  uuid,
  name: uuid,
  reachable: true,
  usable: true,
  cordoned: false,
  destination: `dest-${uuid}`,
  capacity: { cpus: 8, memory: 32 * GiB, reserved: DEFAULT_RESERVED, source: 'declared' },
  load: { memory: 0, cpus: 0, instances: 0, unlimited: [] },
  ...patch,
})

describe('placement', () => {
  test('recommends the server that is least full after placing, and says why others do not fit', () => {
    const ranked = rank(
      [
        server('busy', { load: { memory: 20 * GiB, cpus: 6, instances: 3, unlimited: [] } }),
        server('quiet', { load: { memory: 4 * GiB, cpus: 2, instances: 1, unlimited: [] } }),
        server('full', { load: { memory: 26 * GiB, cpus: 4, instances: 4, unlimited: [] } }),
        server('closed', { cordoned: true }),
        server('unknown', { capacity: { cpus: null, memory: null, reserved: DEFAULT_RESERVED, source: 'unknown' } }),
        server('down', { reachable: false }),
      ],
      limits,
    )
    expect(ranked.map((candidate) => [candidate.uuid, candidate.fits])).toEqual([
      ['quiet', true], ['busy', true], ['closed', false], ['down', false], ['full', false], ['unknown', false],
    ])
    expect(ranked[0].recommended).toBe(true)
    expect(ranked.filter((candidate) => candidate.recommended)).toHaveLength(1)
    expect(ranked.find((candidate) => candidate.uuid === 'full')!.reasons[0]).toContain('more than the 30.5 GB')
    expect(ranked.find((candidate) => candidate.uuid === 'closed')!.reasons).toEqual(['It is cordoned and takes no new instances.'])
    expect(ranked.find((candidate) => candidate.uuid === 'unknown')!.reasons[0]).toContain('memory is unknown')
  })

  test('CPU beyond the cores warns, CPU beyond one instance blocks, unlimited neighbours are named', () => {
    const [crowded] = rank([server('a', { load: { memory: 0, cpus: 15, instances: 5, unlimited: ['legacy'] } })], limits)
    expect(crowded.fits).toBe(true)
    expect(crowded.warnings.join(' ')).toContain('CPU limits would total 18 cores on 8')
    expect(crowded.warnings.join(' ')).toContain('legacy has no memory limit')
    const [small] = rank([server('b', { capacity: { cpus: 2, memory: 32 * GiB, reserved: DEFAULT_RESERVED, source: 'declared' } })], limits)
    expect(small.fits).toBe(false)
    const [none] = rank([server('c')], { ...limits, backendMemory: '' })
    expect(none.reasons.join(' ')).toContain('no memory limits')
  })

  test('declared capacity wins over what Docker reports, and reserves 1.5 GB by default', () => {
    expect(capacityOf({}, { cpus: 4, memory: 8 * GiB })).toEqual({ cpus: 4, memory: 8 * GiB, reserved: DEFAULT_RESERVED, source: 'detected' })
    expect(capacityOf({ memory: '64G', reserved: '4G' }, { cpus: 4, memory: 8 * GiB })).toEqual({ cpus: 4, memory: 64 * GiB, reserved: 4 * GiB, source: 'declared' })
    expect(capacityOf({}, null).source).toBe('unknown')
  })

  test('rejects limits and settings that are not limits', () => {
    expect(() => parseLimits({ ...limits, backendMemory: 'lots' })).toThrow('Memory')
    expect(() => parseLimits({ ...limits, postgresCpus: '0' })).toThrow('CPUs')
    expect(() => validateSettings({ memory: '8G', reserved: '9G' })).toThrow('less than')
    expect(() => validateSettings({ publicIp: '10.0.0.4' })).toThrow('public IPv4')
    expect(validateSettings({ cpus: '16', memory: '64G', cordoned: true })).toMatchObject({ cpus: 16, memory: '64G', cordoned: true })
    expect([isPublicV4('203.0.113.7'), isPublicV4('100.64.1.1'), isPublicV4('host.docker.internal'), isPublicV4('300.1.1.1')]).toEqual([true, false, false, false])
  })
})

describe('choosing a server for a new instance', () => {
  const unknown = { cpus: null, memory: null, reserved: DEFAULT_RESERVED, source: 'unknown' as const }

  test('takes the best fit with its destination, or the one asked for if it fits', () => {
    const fleet = [server('busy', { load: { memory: 20 * GiB, cpus: 6, instances: 3, unlimited: [] } }), server('quiet')]
    expect(choose(fleet, limits)).toMatchObject({ uuid: 'quiet', destination: 'dest-quiet' })
    expect(choose(fleet, limits, 'busy')).toMatchObject({ uuid: 'busy', destination: 'dest-busy' })
  })

  test('refuses a server that does not fit, is cordoned, or is not listed, instead of falling back', () => {
    const fleet = [server('full', { load: { memory: 28 * GiB, cpus: 0, instances: 4, unlimited: [] } }), server('closed', { cordoned: true }), server('open')]
    expect(() => choose(fleet, limits, 'full')).toThrow('full cannot take this instance')
    expect(() => choose(fleet, limits, 'closed')).toThrow('cordoned')
    expect(() => choose(fleet, limits, 'gone')).toThrow('not one Coolify lists')
    expect(() => choose([server('a', { capacity: unknown }), server('b', { capacity: unknown })], limits)).toThrow('No server can take this instance')
    expect(() => choose([], limits)).toThrow('no server')
  })

  test('a lone server nobody has described still takes instances, as before the fleet existed', () => {
    const lone = server('only', { capacity: unknown, destination: null })
    const chosen = choose([lone], limits)
    expect(chosen).toMatchObject({ uuid: 'only', destination: null })
    expect(chosen.warnings.join(' ')).toContain('not checked')
    expect(choose([lone], limits, 'only').uuid).toBe('only')
    expect(() => choose([{ ...lone, cordoned: true }], limits)).toThrow('cordoned')
    expect(() => choose([{ ...lone, reachable: false }], limits)).toThrow('cannot reach')
    // Declared capacity is enforced even on a lone server.
    expect(() => choose([server('small', { capacity: { cpus: 8, memory: 4 * GiB, reserved: DEFAULT_RESERVED, source: 'declared' } })], limits)).toThrow('Memory limits would total')
  })
})

describe('server inventory', () => {
  const fakeCoolify = (paths: Record<string, unknown>) => {
    const seen: string[] = []
    const coolify = async (method: string, path: string): Promise<any> => {
      seen.push(`${method} ${path}`)
      if (path in paths) return paths[path]
      throw new Error(`Coolify ${method} ${path} answered 404`)
    }
    return { coolify: coolify as any, seen }
  }

  test('maps services to servers, finds the panel host and the address DNS should use', async () => {
    const { coolify } = fakeCoolify({
      '/servers': [
        { uuid: 'local', name: 'main', ip: 'host.docker.internal', settings: { is_reachable: true, is_usable: true } },
        { uuid: 'far', name: 'edge', ip: '198.51.100.20', is_reachable: false },
        { uuid: 'lan', name: 'lan box', ip: '10.0.0.9' },
      ],
      '/servers/local/resources': [{ uuid: 'svc-a', type: 'service' }, { uuid: 'app-x', type: 'application' }],
      '/servers/far/resources': [{ uuid: 'svc-b', type: 'service' }],
      '/servers/lan/resources': [],
      '/servers/local/destinations': [{ uuid: 'd1' }],
      '/servers/far/destinations': [{ uuid: 'd2' }, { uuid: 'd3' }],
      '/servers/lan/destinations': [{ uuid: 'd4' }],
    })
    const inventory = createInventory({ coolify, file: await tempFile('servers.json'), defaultServerUuid: '', defaultDestinationUuid: '', detectLocal: () => ({ cpus: 16, memory: 64 * GiB }), localIp: async () => '203.0.113.7' })
    await inventory.init()
    await inventory.refresh()
    expect(inventory.list().map((entry) => [entry.uuid, entry.local, entry.reachable, entry.destination, entry.capacity.source])).toEqual([
      ['local', true, true, 'd1', 'detected'],
      ['far', false, false, null, 'unknown'],
      ['lan', false, null, 'd4', 'unknown'],
    ])
    expect(inventory.get('far')!.destinationProblem).toContain('several destinations')
    expect(inventory.serverOf('svc-a')!.uuid).toBe('local')
    expect(inventory.serverOf('app-x')).toBeNull()
    expect(inventory.serverOf('svc-b')!.uuid).toBe('far')
    expect(await inventory.ipFor('svc-a')).toBe('203.0.113.7')
    expect(await inventory.ipFor('svc-b')).toBe('198.51.100.20')
    expect(await inventory.ipOf(inventory.get('lan'))).toBeNull()
    await inventory.update('lan', validateSettings({ publicIp: '198.51.100.30', memory: '16G', destinationUuid: 'd9' }))
    expect(await inventory.ipOf(inventory.get('lan'))).toBe('198.51.100.30')
    expect(inventory.get('lan')).toMatchObject({ destination: 'd9', capacity: { memory: 16 * GiB, source: 'declared' } })
  })

  test('with one server and no resource listing, every instance is on it, as before', async () => {
    const { coolify } = fakeCoolify({ '/servers': [{ uuid: 'only', ip: 'host.docker.internal' }], '/servers/only/destinations': [{ uuid: 'd' }] })
    const inventory = createInventory({ coolify, file: await tempFile('servers.json'), defaultServerUuid: '', defaultDestinationUuid: '', detectLocal: () => null, localIp: async () => '203.0.113.7' })
    await inventory.refresh()
    expect(inventory.serverOf('anything')!.uuid).toBe('only')
    expect(await inventory.ipFor('anything')).toBe('203.0.113.7')
  })

  test('locate follows the listing first, then the server recorded at creation, then the guess', async () => {
    const { coolify } = fakeCoolify({
      '/servers': [
        { uuid: 'local', name: 'main', ip: 'host.docker.internal' },
        { uuid: 'far', name: 'edge', ip: '198.51.100.20' },
      ],
      '/servers/local/resources': [{ uuid: 'svc-a', type: 'service' }],
      '/servers/local/destinations': [{ uuid: 'd1' }],
      '/servers/far/destinations': [{ uuid: 'd2' }],
    })
    const inventory = createInventory({ coolify, file: await tempFile('servers.json'), defaultServerUuid: '', defaultDestinationUuid: '', detectLocal: () => null, localIp: async () => '203.0.113.7' })
    await inventory.refresh()
    expect(inventory.locate('svc-a', 'far')!.uuid).toBe('local')
    expect(inventory.locate('new-one', 'far')!.uuid).toBe('far')
    expect(inventory.locate('new-one')!.uuid).toBe('local')
  })

  test('the panel destination belongs to the default server only', async () => {
    const { coolify } = fakeCoolify({
      '/servers': [
        { uuid: 'local', name: 'main', ip: 'host.docker.internal' },
        { uuid: 'far', name: 'edge', ip: '198.51.100.20' },
      ],
      '/servers/local/destinations': [{ uuid: 'd1' }, { uuid: 'd1b' }],
      '/servers/far/destinations': [{ uuid: 'd2' }],
    })
    const inventory = createInventory({ coolify, file: await tempFile('servers.json'), defaultServerUuid: 'local', defaultDestinationUuid: 'panel-dest', detectLocal: () => null, localIp: async () => '203.0.113.7' })
    await inventory.refresh()
    expect(inventory.get('local')!.destination).toBe('panel-dest')
    expect(inventory.get('far')!.destination).toBe('d2')
  })
})

// A small world of two servers, DNS and services, enough to tell which copy answers at an address.
function world() {
  const ips: Record<string, string> = { A: '198.51.100.1', B: '198.51.100.2' }
  type Svc = { uuid: string; name: string; server: string; running: boolean; hosts: { api: string; site: string }; data: string; env: Record<string, string> }
  const services = new Map<string, Svc>()
  const dns = new Map<string, string>()
  const calls: string[] = []
  const recorded: string[] = []
  let clock = 1_000_000
  let clones = 0
  let exports = 0
  const fail: Partial<Record<'import' | 'export' | 'targetLive' | 'siteDns' | 'record' | 'unknownStatus' | 'leak' | 'origin', boolean>> = {}
  const placedOn: Record<string, string> = {}
  const onDns: ((host: string) => void)[] = []
  const adopted: string[] = []

  services.set('src', { uuid: 'src', name: 'alpha', server: 'A', running: true, hosts: { api: 'cloud.example.com', site: 'site.example.com' }, data: 'v1', env: { INSTANCE_SECRET: 's', CONVEX_TAG: 'abc123' } })
  dns.set('cloud.example.com', ips.A)
  dns.set('site.example.com', ips.A)

  const answering = (url: string) => {
    const host = new URL(url).host
    const ip = dns.get(host)
    const server = Object.keys(ips).find((key) => ips[key] === ip)
    const svc = [...services.values()].find((entry) => entry.running && entry.server === server && entry.hosts.api === host)
    if (svc && svc.uuid !== 'src' && fail.targetLive && host === 'cloud.example.com') return null
    return svc ?? null
  }
  const where = (uuid: string) => {
    const svc = services.get(uuid)
    const at = placedOn[uuid] ?? svc?.server
    return svc && at ? { uuid: at, name: `server ${at}`, destination: `dest-${at}`, ip: ips[at] } : null
  }

  const deps: MigrationDeps = {
    now: () => clock,
    subject: (uuid) => {
      const svc = services.get(uuid)
      if (!svc) return null
      const up = Boolean(answering(`https://${svc.hosts.api}`)?.uuid === uuid)
      return { uuid, name: svc.name, url: `https://${svc.hosts.api}`, siteUrl: `https://${svc.hosts.site}`, answering: up, adminKeyOk: up, stopped: !svc.running, rebuilding: false, limits, tag: 'abc123' }
    },
    serverOf: async (uuid) => where(uuid),
    locate: async (uuid) => where(uuid),
    server: async (uuid) => (ips[uuid] ? { uuid, name: `server ${uuid}`, destination: `dest-${uuid}`, ip: ips[uuid] } : null),
    placement: () => [
      { uuid: 'A', name: 'server A', fits: true, recommended: false, reasons: [], warnings: [], memoryAfter: 0, available: 0, shareAfter: 0 },
      { uuid: 'B', name: 'server B', fits: true, recommended: true, reasons: [], warnings: [], memoryAfter: 0, available: 0, shareAfter: 0 },
    ],
    usedHosts: () => [],
    pinnedTag: async () => 'abc123',
    dns: true,
    dnsProblem: async () => null,
    pointDns: async (host, ip) => {
      onDns.forEach((hook) => hook(host))
      if (fail.siteDns && host === 'site.example.com') throw new Error('Cloudflare said no')
      calls.push(`dns ${host} ${ip}`)
      dns.set(host, ip)
    },
    exportData: async (uuid, _log, url) => {
      const svc = services.get(uuid)!
      if (fail.export || answering(url ?? `https://${svc.hosts.api}`)?.uuid !== uuid) throw new Error('export failed')
      calls.push(`export ${uuid}`)
      return { file: `/backups/${uuid}/${++exports}.zip#${svc.data}`, env: 'A=1', tables: { [`t_${svc.data}`]: 1 } }
    },
    importData: async (uuid, url, data) => {
      if (fail.import) throw new Error('import failed')
      if (answering(url)?.uuid !== uuid) throw new Error(`${uuid} is not answering at ${url}`)
      calls.push(`import ${uuid}`)
      services.get(uuid)!.data = data.file.split('#')[1] + (fail.leak ? '+late-write' : '')
    },
    tables: async (uuid, url) => {
      const svc = answering(url)
      if (svc?.uuid !== uuid) throw new Error(`${uuid} is not answering at ${url}`)
      return { [`t_${svc.data}`]: 1 }
    },
    cloneTo: async (uuid, destination, name) => {
      const svc = services.get(uuid)!
      const copy = `copy${++clones}`
      services.set(copy, { ...svc, uuid: copy, name, server: destination.replace('dest-', ''), running: false, data: '', env: {}, hosts: { api: '', site: '' } })
      calls.push(`clone ${uuid} ${destination}`)
      return copy
    },
    copyEnv: (uuid) => ({ ...services.get(uuid)!.env }),
    configure: async (uuid, hosts, options) => {
      const svc = services.get(uuid)!
      svc.hosts = { ...hosts }
      if (options.name) svc.name = options.name
      Object.assign(svc.env, options.env ?? {})
      calls.push(`configure ${uuid} ${hosts.api}`)
    },
    origin: async (uuid) => (fail.origin ? null : `https://${services.get(uuid)!.hosts.api}`),
    start: async (uuid) => void ((services.get(uuid)!.running = true), calls.push(`start ${uuid}`)),
    stop: async (uuid) => void ((services.get(uuid)!.running = false), calls.push(`stop ${uuid}`)),
    restart: async (uuid) => void calls.push(`restart ${uuid}`),
    remove: async (uuid) => void (services.delete(uuid), calls.push(`remove ${uuid}`)),
    status: async (uuid) => {
      const svc = services.get(uuid)
      if (!svc) return null
      if (svc.running) return 'running:healthy'
      return fail.unknownStatus ? 'unknown' : 'exited:unhealthy'
    },
    answers: async (url) => Boolean(answering(url)),
    adminKeyWorks: async (uuid, url) => answering(url)?.uuid === uuid,
    adopt: async (from, to) => void adopted.push(`${from}>${to}`),
    record: async (_level, _instance, text) => {
      if (fail.record) throw new Error('audit log is full')
      recorded.push(text)
    },
    sleep: async (ms) => void (clock += ms),
    waits: { upSeconds: 30, downSeconds: 30, manualDnsSeconds: 60, soakMinutes: 15 },
  }
  return { deps, services, dns, ips, calls, recorded, adopted, fail, placedOn, onDns, tick: (ms: number) => (clock += ms) }
}

const input = { instance: 'src', server: 'B', apiHost: 'cloud-move.example.com', siteHost: 'site-move.example.com' }
const noop = () => {}
const ack = { acknowledge: true }
async function prepared(setup: (w: ReturnType<typeof world>) => void = noop) {
  const w = world()
  setup(w)
  const file = await tempFile('migrations.json')
  const moves = createMigrations(w.deps, file)
  await moves.init()
  const move = await moves.begin(input)
  await moves.prepare(move, noop)
  return { w, moves, move, file }
}
const manualDns = (w: ReturnType<typeof world>) => {
  w.deps.dns = false
  w.dns.set('cloud-move.example.com', w.ips.B)
  w.dns.set('site-move.example.com', w.ips.B)
}

describe('moving an instance between servers', () => {
  test('the plan refuses what cannot work and lists what will happen', async () => {
    const w = world()
    const moves = createMigrations(w.deps, await tempFile('migrations.json'))
    const same = await moves.plan({ ...input, server: 'A' })
    expect(same.ok).toBe(false)
    expect(same.checks.find((check) => check.name === 'Target server')!.detail).toContain('already runs on')
    const clash = await moves.plan({ ...input, apiHost: 'cloud.example.com' })
    expect(clash.checks.find((check) => check.name === 'Temporary addresses')!.state).toBe('fail')
    w.deps.pinnedTag = async () => null
    w.deps.subject = ((original) => (uuid: string) => ({ ...original(uuid)!, tag: 'latest' }))(w.deps.subject)
    expect((await moves.plan(input)).checks.find((check) => check.name === 'Version')!.state).toBe('fail')
    await expect(moves.begin(input)).rejects.toThrow('follows "latest"')
    expect(moves.list()).toHaveLength(0)
  })

  test('prepare copies the data under temporary addresses and leaves the original serving', async () => {
    const { w, move } = await prepared()
    expect(move.state).toBe('prepared')
    expect(w.services.get('src')!.running).toBe(true)
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.A)
    const copy = w.services.get(move.targetUuid!)!
    expect(copy).toMatchObject({ server: 'B', running: true, data: 'v1', hosts: { api: 'cloud-move.example.com' } })
    expect(copy.env).toMatchObject({ INSTANCE_SECRET: 's', CONVEX_TAG: 'abc123' })
    expect(w.calls.some((call) => call.startsWith('stop'))).toBe(false)
  })

  test('prepare refuses a clone that Coolify placed on another server, before importing into it', async () => {
    const w = world()
    const moves = createMigrations(w.deps, await tempFile('migrations.json'))
    const move = await moves.begin(input)
    w.placedOn.copy1 = 'A'
    await expect(moves.prepare(move, noop)).rejects.toThrow('does not show the new copy copy1 on server B; it lists it on server A')
    expect(w.calls.filter((call) => call.startsWith('import') || call.startsWith('configure'))).toEqual([])
    expect(move.state).toBe('aborted')
    expect([...w.services.keys()]).toEqual(['src'])
  })

  test('cutover carries writes made since prepare, moves DNS, and keeps the original stopped until finish', async () => {
    const { w, moves, move } = await prepared()
    w.services.get('src')!.data = 'v2'
    await expect(moves.cutover(move, {}, noop)).resolves.toBeUndefined()
    expect(move).toMatchObject({ state: 'live', step: 'verified', settingsOn: 'target' })
    expect(w.services.get(move.targetUuid!)).toMatchObject({ data: 'v2', name: 'alpha', hosts: { api: 'cloud.example.com' } })
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.B)
    expect(w.services.get('src')!.running).toBe(false)
    expect(w.adopted).toEqual([`src>${move.targetUuid}`])
    expect(moves.hidden().has('src')).toBe(true)
    const order = w.calls.slice(w.calls.indexOf('export src', 2))
    expect(order.slice(0, 3)).toEqual(['export src', 'stop src', `import ${move.targetUuid}`])

    await expect(moves.finish(move, noop)).rejects.toThrow('Let the copy serve until')
    w.tick(16 * 60_000)
    await moves.finish(move, noop)
    expect(move.state).toBe('finished')
    expect(w.services.has('src')).toBe(false)
  })

  test('a cutover that fails after DNS moved waits for a person instead of starting the original', async () => {
    const { w, moves, move } = await prepared()
    w.fail.targetLive = true
    w.calls.length = 0
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow(/Cutover failed: Nothing answered.*Nothing was put back/)
    expect(move.state).toBe('reconcile')
    expect(move.attention).toContain('Complete cutover, Keep original or Roll back')
    expect(w.calls).not.toContain('start src')
    expect(w.services.get('src')!.running).toBe(false)
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.B)
    expect(moves.hidden().has('src')).toBe(true)
    await expect(moves.abort(move, noop)).rejects.toThrow('Settle it first')
    await expect(moves.finish(move, noop)).rejects.toThrow('reconcile')
  })

  test('DNS that moves only half way is never put back on its own; the step is on disk before the first change', async () => {
    const { w, moves, move, file } = await prepared()
    const stepsOnDisk: string[] = []
    w.onDns.push(() => stepsOnDisk.push(JSON.parse(require('node:fs').readFileSync(file, 'utf8'))[0].step))
    w.fail.siteDns = true
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow('Cloudflare said no')
    expect(stepsOnDisk[0]).toBe('switching-dns')
    expect(move.state).toBe('reconcile')
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.B)
    expect(w.services.get('src')!.running).toBe(false)

    w.fail.siteDns = false
    await moves.resume(move, {}, noop)
    expect(move).toMatchObject({ state: 'live', attention: null })
    expect(w.dns.get('site.example.com')).toBe(w.ips.B)
  })

  test('a failed import never touches DNS, and the original comes straight back', async () => {
    const { w, moves, move } = await prepared()
    w.fail.import = true
    w.calls.length = 0
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow('import failed')
    expect(w.calls.filter((call) => call.startsWith('dns'))).toEqual([])
    expect(w.calls).toContain('start src')
    expect(move.state).toBe('prepared')
  })

  test('an original whose status Coolify cannot confirm as stopped is never treated as stopped', async () => {
    const { w, moves, move } = await prepared()
    w.fail.unknownStatus = true
    w.calls.length = 0
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow('does not show alpha stopped')
    expect(w.calls.filter((call) => call.startsWith('import') || call.startsWith('dns'))).toEqual([])
    expect(w.calls).toContain('start src')
    expect(move.state).toBe('prepared')

    w.fail.unknownStatus = false
    await moves.cutover(move, {}, noop)
    w.tick(16 * 60_000)
    w.fail.unknownStatus = true
    await expect(moves.finish(move, noop)).rejects.toThrow('as unknown, not stopped')
    expect(w.services.has('src')).toBe(true)
  })

  test('a cutover whose restore also fails goes back to prepared, where a person can act', async () => {
    const { w, moves, move, file } = await prepared()
    const stop = w.deps.stop
    const start = w.deps.start
    w.deps.stop = w.deps.start = async () => Promise.reject(new Error('Coolify unreachable'))
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow('Start it in Coolify')
    expect(move).toMatchObject({ state: 'prepared', step: null })
    expect(move.attention).toContain('could not be started')

    await Bun.write(file, JSON.stringify([{ ...move, state: 'cutting-over', step: 'source-stopped', attention: null }]))
    const restarted = createMigrations(w.deps, file)
    await restarted.init()
    await restarted.recover()
    expect(restarted.find(move.id)).toMatchObject({ state: 'prepared', step: null })
    expect(restarted.find(move.id).attention).toContain('could not be started')
    Object.assign(w.deps, { stop, start })
  })

  test('finish moves settings left on the original before deleting it, and keeps it if that fails', async () => {
    const { w, moves, move } = await prepared()
    const adopt = w.deps.adopt
    w.deps.adopt = async () => Promise.reject(new Error('disk full'))
    await moves.cutover(move, {}, noop)
    expect(move.settingsOn).toBe('source')
    w.tick(16 * 60_000)
    await expect(moves.finish(move, noop)).rejects.toThrow('original was not deleted')
    expect(w.services.has('src')).toBe(true)
    expect(move.state).toBe('live')
    w.deps.adopt = adopt
    await moves.finish(move, noop)
    expect(w.adopted).toEqual([`src>${move.targetUuid}`])
    expect(w.services.has('src')).toBe(false)
    expect(move).toMatchObject({ state: 'finished', settingsOn: 'target' })
  })

  test('a journal that cannot be read stops the start instead of loading as empty', async () => {
    const file = await tempFile('migrations.json')
    await mkdir(file)
    await expect(createMigrations(world().deps, file).init()).rejects.toThrow('EISDIR')
  })

  test('a failure after the copy is live, such as the audit log, never puts the original back', async () => {
    const { w, moves, move } = await prepared()
    w.fail.record = true
    w.calls.length = 0
    await expect(moves.cutover(move, {}, noop)).resolves.toBeUndefined()
    expect(move.state).toBe('live')
    expect(w.calls).not.toContain('start src')
    expect(w.services.get('src')!.running).toBe(false)
  })

  test('with manual DNS, a failure once the copy holds the live addresses waits for a person', async () => {
    const { w, moves, move } = await prepared(manualDns)
    w.calls.length = 0
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow('Nothing answered')
    expect(move.state).toBe('reconcile')
    expect(w.calls).not.toContain('start src')

    w.dns.set('cloud.example.com', w.ips.B)
    w.dns.set('site.example.com', w.ips.B)
    await moves.resume(move, { manualDnsDone: true }, noop)
    expect(move.state).toBe('live')
  })

  test('keep original settles a stuck move only once the copy is stopped and the original runs', async () => {
    const { w, moves, move } = await prepared()
    w.fail.targetLive = true
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow()
    w.fail.targetLive = false
    await expect(moves.keepOriginal(move, noop)).rejects.toThrow('Stop it there first')
    w.services.get(move.targetUuid!)!.running = false
    await expect(moves.keepOriginal(move, noop)).rejects.toThrow('Start it there first')
    await expect(moves.resume(move, {}, noop)).resolves.toBeUndefined()
    expect(move.state).toBe('live')
  })

  test('keep original points DNS back and leaves the stopped copy for abort', async () => {
    const { w, moves, move } = await prepared()
    w.fail.targetLive = true
    await expect(moves.cutover(move, {}, noop)).rejects.toThrow()
    w.services.get(move.targetUuid!)!.running = false
    w.services.get('src')!.running = true
    await moves.keepOriginal(move, noop)
    expect(move).toMatchObject({ state: 'rolled-back', attention: null })
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.A)
    expect(w.services.get(move.targetUuid!)!.hosts.api).toBe('cloud-move.example.com')
    await moves.abort(move, noop)
    expect(w.services.has(move.targetUuid!)).toBe(false)
  })

  test('rollback brings the data written to the copy back to the original, then abort removes the copy', async () => {
    const { w, moves, move } = await prepared()
    await moves.cutover(move, {}, noop)
    w.services.get(move.targetUuid!)!.data = 'v3'
    await expect(moves.abort(move, noop)).rejects.toThrow('Roll it back first')
    await expect(moves.rollback(move, {}, noop)).rejects.toThrow('writers are paused')
    await moves.rollback(move, ack, noop)
    expect(move.state).toBe('rolled-back')
    expect(w.services.get('src')).toMatchObject({ running: true, data: 'v3' })
    expect(w.dns.get('cloud.example.com')).toBe(w.ips.A)
    expect(w.services.get(move.targetUuid!)).toMatchObject({ running: false, hosts: { api: 'cloud-move.example.com' } })
    expect(w.adopted.at(-1)).toBe(`${move.targetUuid}>src`)
    await moves.abort(move, noop)
    expect(move.state).toBe('aborted')
    expect(w.services.has(move.targetUuid!)).toBe(false)
  })

  test('rollback refuses while Coolify shows the original running, since the shared key cannot tell the two apart', async () => {
    const { w, moves, move } = await prepared()
    await moves.cutover(move, {}, noop)
    w.services.get('src')!.running = true
    w.calls.length = 0
    await expect(moves.rollback(move, ack, noop)).rejects.toThrow('running:healthy, not stopped')
    expect(w.calls).toEqual([])
    expect(move.state).toBe('live')
  })

  test('rollback checks the imported tables, and a write that slipped in leaves the move for a person', async () => {
    const { w, moves, move } = await prepared()
    await moves.cutover(move, {}, noop)
    w.fail.leak = true
    await expect(moves.rollback(move, ack, noop)).rejects.toThrow('does not hold what was exported')
    expect(move.state).toBe('reconcile')
    expect(w.services.get(move.targetUuid!)).toMatchObject({ running: false, data: 'v1' })
    await expect(moves.abort(move, noop)).rejects.toThrow('Settle it first')
  })

  test('rollback will not silently drop the copy\'s data when the copy is down', async () => {
    const { w, moves, move } = await prepared()
    await moves.cutover(move, {}, noop)
    w.services.get(move.targetUuid!)!.running = false
    await expect(moves.rollback(move, ack, noop)).rejects.toThrow('Roll back without its data')
    expect(move.state).toBe('live')
    await moves.rollback(move, { ...ack, withoutCopyData: true }, noop)
    expect(move.state).toBe('rolled-back')
    expect(w.services.get('src')).toMatchObject({ running: true, data: 'v1' })
  })

  test('abort refuses a copy that is configured for the live addresses, or whose address cannot be read', async () => {
    const { w, moves, move } = await prepared()
    w.services.get(move.targetUuid!)!.hosts.api = 'cloud.example.com'
    await expect(moves.abort(move, noop)).rejects.toThrow('may be serving')
    w.services.get(move.targetUuid!)!.hosts.api = 'cloud-move.example.com'
    w.fail.origin = true
    await expect(moves.abort(move, noop)).rejects.toThrow('cannot read which address')
    expect(w.services.has(move.targetUuid!)).toBe(true)
  })

  test('a failed prepare removes only its own half-made copy', async () => {
    const w = world()
    const moves = createMigrations(w.deps, await tempFile('migrations.json'))
    const move = await moves.begin(input)
    w.fail.import = true
    await expect(moves.prepare(move, noop)).rejects.toThrow('alpha was not touched')
    expect(move.state).toBe('aborted')
    expect([...w.services.keys()]).toEqual(['src'])
    expect(w.services.get('src')!.running).toBe(true)
  })

  test('the journal is replaced whole, with no side files left behind', async () => {
    const { moves, move, file } = await prepared()
    await moves.cutover(move, {}, noop)
    const { readdir } = await import('node:fs/promises')
    expect(await readdir(join(file, '..'))).toEqual(['migrations.json'])
    expect(JSON.parse(await Bun.file(file).text())[0]).toMatchObject({ state: 'live', step: 'verified' })
  })

  test('after a restart, the original is put back only while nobody can have reached the copy', async () => {
    const { w, moves, move } = await prepared()
    const file = await tempFile('migrations.json')
    const at = (id: string, step: Migration['step'], patch: Partial<Migration> = {}): Migration => ({ ...move, id, state: 'cutting-over', step, ...patch })
    await Bun.write(
      file,
      JSON.stringify([
        at('early', 'imported'),
        at('target', 'target-switched'),
        at('dns', 'switching-dns'),
        at('late', 'dns-switched'),
        at('manual', 'switching-target', { dns: 'manual' }),
        at('back', 'stopping-copy', { state: 'rolling-back' }),
        at('resumed', 'final-export', { committedAt: 1 }),
      ]),
    )
    w.services.get('src')!.running = false
    const restarted = createMigrations(w.deps, file)
    await restarted.init()
    w.calls.length = 0
    await restarted.recover()
    expect(restarted.find('early')).toMatchObject({ state: 'prepared', attention: null })
    expect(restarted.find('target')).toMatchObject({ state: 'prepared', step: null })
    for (const id of ['dns', 'late', 'manual', 'back', 'resumed']) {
      expect(restarted.find(id).state).toBe('reconcile')
      expect(restarted.find(id).attention).toContain('Nothing was put back')
    }
    expect(w.recorded.join(' ')).toContain('cut off by a panel restart')
  })
})

describe('the panel host address', () => {
  test('is never another server\'s, and never a private or Tailscale address', async () => {
    const script = `
      let servers, trace
      globalThis.fetch = async (url) => String(url).includes('cdn-cgi/trace') ? new Response('ip=' + trace + '\\n') : Response.json(servers)
      const { serverIp } = await import('./server/providers/cloudflare')
      const ask = () => serverIp().catch(() => 'unknown')
      const remote = { ip: '203.0.113.9' }
      servers = [{ ip: 'host.docker.internal' }, remote]; trace = '100.64.0.1'
      const first = await ask()
      servers = [{ ip: '100.101.102.103', settings: { is_localhost: true } }, remote]; trace = '198.51.100.7'
      console.log(JSON.stringify([first, await ask()]))
    `
    const child = Bun.spawn([process.execPath, '-e', script], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'inherit', env: { PATH: process.env.PATH!, COOLIFY_API_URL: 'http://coolify.test', COOLIFY_TOKEN: 't', PANEL_PASSWORD: 'test-password-123456' } })
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual(['unknown', '198.51.100.7'])
  })
})
