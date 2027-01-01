import type { WorkJob } from '../../shared/work'
import type { Power } from '../../shared/power'
import { type Domain, ownershipProblem, parseDomains } from '../../shared/domains'
import { defaultConfig } from '../../shared/monitoring'
import type { PanelUpdate } from '../../shared/panel-update'
import type { SetupStep } from '../../shared/setup'
import { createPages, partsOf } from './pages'

// A simulated fleet that answers the panel's API from memory. It imports nothing that reads the
// panel's config or talks to Coolify, Cloudflare, Docker, S3 or GitHub, and it never calls fetch:
// tests/demo.test.ts replaces fetch with one that throws and drives every route through it.

type Job = WorkJob & { status: 'running' | 'done' | 'failed'; log: string[] }
type Event = { t: number; level: 'info' | 'warn' | 'error'; instance: string; text: string }
type Backup = { name: string; time: number; size: number; local: boolean; offsite: boolean; kind: string; verified: boolean; offsiteVerified: boolean; problem: null; sha256: string; tables: number; documents: number; restoreTest: null; protected: string | null }
type DemoInstance = {
  uuid: string
  name: string
  url: string
  siteUrl: string
  domains?: Domain[]
  power?: Power
  tag: string
  stopped: boolean
  down: boolean
  baseLatency: number
  memory: number
  updateAvailable: boolean
  history: number[]
  backups: Backup[]
  every: number | null
  limits: { backendCpus: string; backendMemory: string; postgresCpus: string; postgresMemory: string }
}
export type DemoOptions = { stepMs?: number; now?: () => number }

const ZONES = [{ name: 'atlas-shop.invalid', active: true }, { name: 'demo.invalid', active: true }, { name: 'newshop.com', active: true }, { name: 'waiting.com', active: false }]
const SEED = [
  ['Atlas', 18, 1.2],
  ['Field notes', 27, 0.6],
  ['Harbor', 31, 2.1],
  ['Northwind', 42, 1.7],
  ['Relay', 35, 0.9],
  ['Studio', 28, 0.4],
] as const
const COMMIT = 'd3m0'.repeat(10)
const OLD_COMMIT = '0ld0'.repeat(10)
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })

export function createDemo(options: DemoOptions = {}) {
  const stepMs = options.stepMs ?? 700
  const now = options.now ?? Date.now
  const started = now()
  let nextId = 1
  let nextUuid = SEED.length
  const jobs: Job[] = []
  const events: Event[] = []
  const listeners = new Set<() => void>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const changed = () => listeners.forEach((listener) => listener())

  const backupsFor = (name: string, count: number): Backup[] =>
    Array.from({ length: count }, (_, i) => ({
      name: `${slug(name)}-${new Date(started - i * 86_400_000).toISOString().slice(0, 10)}.zip`,
      time: started - i * 86_400_000 - 3_600_000,
      size: 18e6 + i * 1.3e6,
      local: true,
      offsite: i < 3,
      kind: i === 0 ? 'manual' : 'nightly',
      verified: true,
      offsiteVerified: i < 3,
      problem: null,
      sha256: 'demo'.repeat(16),
      tables: 12,
      documents: 48_210 - i * 300,
      restoreTest: null,
      protected: i === 0 ? 'Newest checked backup' : null,
    }))

  const fleet = new Map<string, DemoInstance>(
    SEED.map(([name, latency, gb], index) => [
      String(index),
      {
        uuid: String(index),
        name,
        url: `https://${slug(name)}.demo.invalid`,
        siteUrl: `https://${slug(name)}-site.demo.invalid`,
        domains: index === 0 ? [{ host: 'convex.atlas-shop.invalid', to: 'api' }, { host: 'hooks.atlas-shop.invalid', to: 'site' }] : [],
        tag: 'latest',
        stopped: false,
        down: false,
        baseLatency: latency,
        memory: gb * 2 ** 30,
        updateAvailable: index === 1,
        history: Array.from({ length: 60 }, (_, i) => (index === 2 && i === 21 ? -1 : latency + ((i * 7 + index) % 9))),
        backups: backupsFor(name, 4),
        every: index === 0 ? 1 : null,
        limits: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' },
      },
    ]),
  )

  const record = (level: Event['level'], instance: string, text: string) => {
    events.push({ t: now(), level, instance, text })
    if (events.length > 60) events.shift()
  }
  record('info', 'Demo', 'Simulated fleet started. Nothing here reaches a real server.')
  record('warn', 'Harbor', 'Missed one health check, then answered again.')

  const later = (ms: number, work: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      work()
    }, ms)
    timers.add(timer)
  }

  function startJob(kind: string, target: string, lines: string[], done?: () => void, more: Pick<WorkJob, 'scope' | 'makes'> = {}): Job {
    const job: Job = { id: nextId++, kind, target, status: 'running', log: [], startedAt: now(), by: 'demo@example.com', usualMs: stepMs * (lines.length + 1), ...more }
    const stamp = () => new Date(now()).toISOString().slice(11, 19)
    jobs.push(job)
    if (jobs.length > 20) jobs.shift()
    const all = [...lines, 'Demo mode: simulated, nothing was changed.']
    all.forEach((line, i) =>
      later(stepMs * (i + 1), () => {
        job.log.push(`${stamp()}  ${line}`)
        if (i === all.length - 1) {
          job.status = 'done'
          job.finishedAt = now()
          done?.()
          record('info', target, `${kind} finished (simulated).`)
        }
        changed()
      }),
    )
    changed()
    return job
  }

  const part = (memory: number, limitGb: number, cpu: number) => ({ memory, working: memory, limit: limitGb * 2 ** 30, cpu, throttled: 0 })
  const pages = createPages({ now, started, commit: OLD_COMMIT, newestCommit: COMMIT, fleet: () => [...fleet.values()] })

  const publicInstance = (inst: DemoInstance) => {
    const wobble = Math.round(Math.sin((now() - started) / 9000 + Number(inst.uuid)) * 4)
    const ok = !inst.stopped && !inst.down
    const busy = jobs.some((job) => job.status === 'running' && job.kind === 'Backup' && job.target === inst.name)
    const last = inst.backups[0]?.time ?? null
    return {
      uuid: inst.uuid,
      name: inst.name,
      url: inst.url,
      siteUrl: inst.siteUrl,
      domains: inst.domains ?? [],
      tag: inst.tag,
      status: inst.stopped ? 'exited' : 'running:healthy',
      health: { ok, version: ok ? 'demo' : null, latencyMs: ok ? inst.baseLatency + wobble : null, checkedAt: now(), fails: ok ? 0 : 1 },
      history: inst.history,
      issues: inst.updateAvailable ? [{ level: 'warn', text: 'A newer Convex release is available.', fix: 'Upgrade from the overview. The demo only pretends.' }] : [],
      rebuild: null,
      image: { commit: inst.updateAvailable ? OLD_COMMIT : COMMIT, built: new Date(started - (inst.updateAvailable ? 5 : 1) * 86_400_000).toISOString() },
      updateAvailable: inst.updateAvailable,
      stopped: inst.stopped,
      power: inst.power ?? null,
      held: false,
      code: null,
      usage: inst.stopped ? null : { cpu: 3 + (Number(inst.uuid) % 4) * 4 + Math.abs(wobble), memory: inst.memory, memoryLimit: 6 * 2 ** 30 },
      parts: inst.stopped ? { backend: null, postgres: null } : { backend: part(partsOf(inst).backend, 4, 9 + Math.abs(wobble)), postgres: part(partsOf(inst).postgres, 2, 3) },
      limits: inst.limits,
      sizing: null,
      rollbacks: 0,
      backup: { lastAt: last, every: inst.every, nightlyHour: 3, nextAt: last ? last + (inst.every ?? 24) * 3_600_000 : null, running: busy },
    }
  }

  let update: PanelUpdate = {
    current: '0.3.0', helper: true, auto: true, quietHour: 4, phase: 'ready', problem: null, waitingFor: null, arrived: null,
    next: {
      version: '0.4.0', builtAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), before: [],
      notes: [
        { title: 'Cloudflare sign-in in one paste', text: 'The panel makes the Access application, the DNS record and its own address. Your password works until you have signed in that way.' },
        { title: 'Rehearsals', text: 'Try a restore, a deploy or an upgrade on a throwaway copy of the newest backup first.' },
        { title: 'Several jobs at once', text: 'Backing up one instance no longer waits for a job on another.' },
        { title: 'Pages keep their place while they load', text: '' },
        { title: 'Restarts are confirmed with Coolify first', text: '' },
      ],
    },
  }
  const setup: SetupStep[] = [
    { id: 'fleet', title: 'Connect your instances', why: '', state: 'done' },
    { id: 'sign-in', title: 'Sign in as yourself', why: '', state: 'done' },
    { id: 'backups', title: 'Back up every instance', why: '', state: 'done' },
    { id: 'offsite', title: 'Copy backups off this server', why: '', state: 'done' },
    { id: 'alerts', title: 'Send alerts somewhere', why: `${SEED.length} instances are checked every 30 seconds, but nobody is told when one goes down.`, href: '#/monitoring/notifications', label: 'Add a channel', state: 'todo' },
    { id: 'watch', title: 'Watch the panel itself', why: 'It runs beside your instances. If this server goes down, the alarm goes down with it.', how: 'Make a check at an outside service, such as healthchecks.io, and set HEARTBEAT_URL to its address.', state: 'todo' },
  ]

  function snapshot() {
    const instances = [...fleet.values()].map(publicInstance).sort((a, b) => a.name.localeCompare(b.name))
    const used = [...fleet.values()].filter((inst) => !inst.stopped).reduce((sum, inst) => sum + inst.memory, 0)
    return {
      role: 'owner' as const,
      demo: true,
      instances,
      jobs: jobs.slice(-5).reverse(),
      events: events.slice(-60).reverse(),
      error: null,
      user: 'demo@example.com',
      latest: { commit: COMMIT, built: new Date(started - 86_400_000).toISOString(), checkedAt: now() },
      updateError: null,
      host: { cpus: 16, memory: 64 * 2 ** 30, memoryUsed: used + 2 * 2 ** 30, memoryLimits: fleet.size * 6 * 2 ** 30, diskTotal: 500e9, diskFree: 295e9 },
      setup,
      update,
      settings: { oidc: false, storage: 'local', autoPin: false, dashboardUpdates: false, autofix: false, dns: true, checkSeconds: 30, prepull: true, dashboard: false, offsite: true, git: false, quietHour: 4, sizing: 'suggest', fixes: false },
    }
  }

  const doctor = () => [
    { name: 'Coolify', state: 'ok', detail: `Simulated. ${fleet.size} Convex services found.` },
    { name: 'Secrets from Coolify', state: 'ok', detail: 'Every instance has its INSTANCE_SECRET (simulated).' },
    { name: 'Docker access', state: 'ok', detail: 'Connected (simulated).' },
    { name: 'Cloudflare DNS', state: 'ok', detail: 'Token works for all addresses (simulated).' },
    { name: 'Off-site backups', state: 'ok', detail: 'Copied to demo-bucket, kept 14 days (simulated).' },
    { name: 'Restore tests', state: 'warn', detail: 'Restore tests are off.', fix: 'Set BACKUP_VERIFY_URL and BACKUP_VERIFY_ADMIN_KEY for a disposable backend.' },
    { name: 'Sign-in', state: 'warn', detail: 'Demo mode has no sign-in. Never put real data in it.' },
  ]

  const metrics = (inst: DemoInstance, range: string) => {
    const span = range === '7d' ? 7 * 86_400_000 : 86_400_000
    const step = range === '7d' ? 3_600_000 : 300_000
    const end = now()
    const out: [number, number | null, number | null, number | null, number | null][] = []
    for (let t = end - span; t <= end; t += step) {
      const wave = Math.sin(t / 3_600_000 + Number(inst.uuid))
      out.push([t, inst.baseLatency + wave * 6, inst.memory * (0.9 + wave * 0.05), 4 + Math.abs(wave) * 10, 40e6 + Number(inst.uuid) * 9e6])
    }
    return out
  }

  const instanceOr404 = (uuid: string) => fleet.get(uuid) ?? null

  function stream(): Response {
    const encoder = new TextEncoder()
    let send: () => void = () => {}
    let beat: ReturnType<typeof setInterval>
    return new Response(
      new ReadableStream({
        start(controller) {
          send = () => {
            try {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot())}\n\n`))
            } catch {
              listeners.delete(send)
            }
          }
          listeners.add(send)
          send()
          beat = setInterval(send, 5000)
        },
        cancel() {
          listeners.delete(send)
          clearInterval(beat)
        },
      }),
      { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } },
    )
  }

  async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const method = req.method
    const [, , resource, uuid, action] = url.pathname.split('/')
    const body: any = method === 'GET' || method === 'HEAD' ? {} : await req.json().catch(() => ({}))

    if (url.pathname === '/api/auth') return json({ mode: 'demo' })
    if (resource === 'state') return json(snapshot())
    if (resource === 'stream') return stream()
    if (resource === 'doctor') return json(doctor())
    if (resource === 'me') return json({ user: 'demo@example.com', role: 'owner', tokens: true, scopes: ['fleet:read', 'jobs:read', 'logs:read', 'backups:create', 'instances:operate', 'code:deploy'] })
    if (resource === 'policy' && method === 'GET')
      return json({ policy: { autoUpgrade: false, canary: null, soakHours: 24, quietHour: 4, restarts: [], cleanStorage: false, sizing: 'suggest', fixes: false, backupEvery: { '0': 1 } }, rollout: null, latest: snapshot().latest, canUpgrade: true })
    if (resource === 'monitoring' && ((!uuid && method === 'GET') || (method === 'POST' && (uuid === 'run' || uuid === 'config'))))
      return json({
        config: defaultConfig(),
        deliveries: [],
        results: [],
        maintenance: [],
        lastDigest: null,
        uptime: Object.fromEntries([...fleet.keys()].map((id) => [id, { day: 100, week: id === '2' ? 99.97 : 100 }])),
        database: {},
        disk: { samples: [], forecast: null },
        capabilities: { database: false, docker: true, buckets: false },
      })

    if (resource === 'panel-update' && method === 'POST') {
      if (uuid === 'auto') update.auto = body.on === true
      else if (uuid === 'skip') update = { ...update, next: null, phase: 'none' }
      else if (uuid === 'seen') update.arrived = null
      else if (uuid === 'start' && update.next) {
        const { version, notes } = update.next
        update.phase = 'switching'
        setTimeout(() => {
          update = { ...update, next: null, phase: 'none', arrived: { from: update.current, at: Date.now(), notes } }
          update.current = version
          changed()
        }, 6000)
      }
      changed()
      return json(update)
    }
    const step = resource === 'setup-steps' && method === 'POST' && setup.find((entry) => entry.id === uuid)
    if (step) {
      step.state = body.skip === true ? 'skipped' : 'todo'
      changed()
      return json({ setup })
    }
    const page = pages.answer(method, url.pathname.replace(/^\/api/, ''), url.searchParams, body)
    if (page !== null) return json(page)

    if (resource === 'instances' && !uuid && method === 'POST') {
      const name = String(body.name ?? '').trim()
      if (!/^[\w .-]{2,60}$/.test(name)) return json({ error: 'Name: 2 to 60 letters, digits, spaces, dots or dashes' }, 400)
      if (fleet.size >= 24) return json({ error: 'The demo holds at most 24 instances. Delete one first.' }, 400)
      const id = String(nextUuid++)
      const job = startJob('Create', name, ['Creating the Coolify service (simulated)', 'Starting the backend (simulated)', 'Answering at its address'], () => {
        fleet.set(id, { uuid: id, name, url: `https://${slug(name)}.demo.invalid`, siteUrl: `https://${slug(name)}-site.demo.invalid`, tag: 'latest', stopped: false, down: false, baseLatency: 22, memory: 0.3 * 2 ** 30, updateAvailable: false, history: [], backups: [], every: null, limits: { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' } })
      }, { makes: name })
      return json({ job: job.id }, 202)
    }

    if (resource === 'updates' && method === 'POST') {
      const { latest, updateError: error, instances } = snapshot()
      return json({ latest, error, instances })
    }
    if (resource === 'upgrade' && method === 'POST') {
      const targets = (Array.isArray(body.uuids) && body.uuids.length ? body.uuids.map(String) : [...fleet.keys()]).map(instanceOr404).filter(Boolean) as DemoInstance[]
      const job = startJob('Upgrade', targets.length === 1 ? targets[0].name : `${targets.length} instances`, targets.flatMap((inst) => [`Backing up ${inst.name}`, `Upgrading ${inst.name}`]), () => {
        for (const inst of targets) inst.updateAvailable = false
      }, { scope: targets.map((inst) => inst.uuid) })
      return json({ job: job.id }, 202)
    }

    if (resource === 'instances' && uuid) {
      const inst = instanceOr404(uuid)
      if (!inst) return json({ error: 'No such instance' }, 404)
      if (method === 'GET') {
        if (action === 'admin-key') return json({ adminKey: 'demo|this-is-not-a-real-admin-key', url: inst.url })
        if (action === 'backups') return json(inst.backups)
        if (action === 'deploys') return json([{ imageId: 'sha256:demo', commit: COMMIT, built: new Date(started - 5 * 86_400_000).toISOString(), since: started - 5 * 86_400_000, hasBackup: true, current: true }])
        if (action === 'settings') return json({ name: inst.name, limits: inst.limits })
        if (action === 'env') return json([{ name: 'DEMO_FLAG', value: 'on' }, { name: 'SITE_NAME', value: inst.name }])
        if (action === 'logs') return json({ logs: Array.from({ length: 30 }, (_, i) => `${new Date(now() - (30 - i) * 60_000).toISOString()} INFO demo: request handled in ${inst.baseLatency + (i % 7)}ms`).join('\n') })
        if (action === 'metrics') return json({ points: metrics(inst, url.searchParams.get('range') ?? '24h') })
        if (action === 'domains' && url.pathname.endsWith('/records')) return json([new URL(inst.url).host, new URL(inst.siteUrl).host, ...(inst.domains ?? []).map(({ host }) => host)].map((host) => (host.startsWith('convex.') ? { host, removable: false, why: 'has a record the panel did not make' } : { host, removable: true, why: null })))
        if (action === 'domains') return json({ managed: true, zones: ZONES })
        if (action === 'source') return json({ code: null, history: [], token: false })
      }
      if (method === 'POST' && action === 'code') return json({ job: startJob('Undo deploy', inst.name, ['The present schema also fits the older code, so it stays', 'The backend checked the code and switched (simulated)'], () => pages.putBack(inst.uuid, url.pathname.split('/')[5])).id }, 202)
      if (method === 'POST' && action === 'restart') {
        const verb = inst.stopped ? 'start' : 'restart'
        inst.down = true
        inst.power = { verb, going: true, at: now(), by: 'demo@example.com', via: 'panel' }
        later(stepMs * 5, () => {
          inst.down = inst.stopped = false
          inst.power = { ...inst.power!, going: false }
          changed()
        })
        startJob('Restart', inst.name, ['Restarting (simulated)', 'Answering again'])
        return json({ ok: true })
      }
      if (method === 'POST' && (action === 'stop' || action === 'start')) {
        inst.power = { verb: action, going: true, at: now(), by: 'demo@example.com', via: 'panel' }
        const job = startJob(action === 'stop' ? 'Stop' : 'Start', inst.name, [`${action === 'stop' ? 'Stopping' : 'Starting'} (simulated)`], () => {
          inst.stopped = action === 'stop'
          inst.power = { ...inst.power!, going: false }
        })
        return json({ job: job.id }, 202)
      }
      if (method === 'POST' && action === 'backups' && !url.pathname.split('/')[5]) {
        const job = startJob('Backup', inst.name, ['Exporting tables (simulated)', 'Checking the archive', 'Copying off-site'], () => {
          inst.backups.unshift({ ...backupsFor(inst.name, 1)[0], name: `${slug(inst.name)}-${new Date(now()).toISOString().replace(/[:.]/g, '-')}.zip`, time: now() })
        })
        const expected = inst.backups[0]?.size
        for (const share of [0.2, 0.4, 0.6, 0.8, 1])
          later(stepMs * (1 + share * 0.9), () => {
            job.download = share < 1 ? { bytes: Math.round((expected ?? 40e6) * share), ...(expected ? { expected } : {}) } : undefined
            changed()
          })
        return json({ job: job.id }, 202)
      }
      if (method === 'POST' && action === 'domains' && url.pathname.endsWith('/test')) {
        const steps = (to: string) => ['In your Cloudflare', 'DNS', 'Connection', 'Backend', ...(to === 'api' ? ['Live updates'] : [])].map((name) => ({ name, state: 'ok', detail: 'Simulated.' }))
        await Bun.sleep(stepMs)
        return json([{ host: new URL(inst.url).host, to: 'api' }, { host: new URL(inst.siteUrl).host, to: 'site' }, ...(inst.domains ?? [])].map(({ host, to }, index) => (host.startsWith('hooks.') ? { host, to, ok: false, ms: null, steps: [...steps(to).slice(0, 2), { name: 'Connection', state: 'fail', detail: 'Its certificate is not valid yet. A new domain can need a minute or two.' }] } : { host, to, ok: true, ms: inst.baseLatency + index * 3, steps: steps(to) })))
      }
      if (method === 'POST' && action === 'domains') {
        let domains: Domain[]
        try {
          domains = parseDomains(body.domains ?? [], [String(body.apiHost), String(body.siteHost)])
        } catch (error) {
          return json({ error: (error as Error).message }, 400)
        }
        const refused = domains.map(({ host }) => ownershipProblem(host, ZONES)).find(Boolean)
        if (refused) return json({ error: `${refused}.` }, 400)
        const job = startJob('Set domains', inst.name, ['Routing the addresses (simulated)', 'Answering again'], () => Object.assign(inst, { url: `https://${body.apiHost}`, siteUrl: `https://${body.siteHost}`, domains }))
        return json({ job: job.id }, 202)
      }
      if (method === 'POST' && action === 'resize') return json({ job: startJob('Resize', inst.name, ['Applying new limits (simulated)']).id }, 202)
      if (method === 'DELETE' && !action) {
        const job = startJob('Delete', inst.name, ['Taking a last backup (simulated)', 'Removing the Coolify service (simulated)'], () => fleet.delete(inst.uuid))
        return json({ job: job.id }, 202)
      }
    }

    if (method === 'GET') return json({ error: 'This page is not simulated in the demo.' }, 404)
    const job = startJob('Simulated action', url.pathname.replace(/^\/api\//, ''), [`${method} ${url.pathname} (simulated)`])
    return json({ ok: true, job: job.id }, 202)
  }

  return {
    handle,
    snapshot,
    stop() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      listeners.clear()
    },
  }
}
export type Demo = ReturnType<typeof createDemo>
