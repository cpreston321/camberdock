import type { Occurrence, TaskId } from '../../shared/automation'
import type { AuditEntry } from '../../shared/audit'
import type { Limits, OffsiteFolder, ProtectionView } from '../../shared/contracts'
import type { CodePreview, CodeVersion, CodeView } from '../../shared/code'
import type { FunctionRange, FunctionsView, FunctionView } from '../../shared/functions'
import type { CapacityResult, MemoryView } from '../../shared/memory'
import type { MemoryHistory, MemoryPoint, MemoryRange } from '../../shared/memory-history'
import type { CostReport } from '../../shared/provisioning'
import type { CleanupPlan, ReleasesView, WindowsView } from '../../shared/upkeep'

// The views behind the pages that read more than the live fleet state. Type imports only: like the rest of
// the demo, nothing here can reach a real service.
type Backup = { name: string; time: number; size: number; tables: number; documents: number; offsite: boolean; verified: boolean }
export type PageInstance = { uuid: string; name: string; url: string; tag: string; stopped: boolean; down: boolean; memory: number; updateAvailable: boolean; every: number | null; backups: Backup[]; limits: Limits }

const HOUR = 3_600_000
const DAY = 24 * HOUR
const GiB = 2 ** 30
const SERVER = { uuid: 'main', name: 'main', cpus: 16, memory: 64 * GiB, reserved: 1.5 * GiB }
const LABELS: Record<TaskId, string> = { backup: 'Nightly backup', upgrade: 'Automatic upgrade', restart: 'Scheduled restart', resize: 'Automatic resize', storage: 'Storage cleanup' }
const TASK_HOURS: [TaskId, number, number][] = [['backup', 3, 1], ['upgrade', 4, 1], ['storage', 4, 7]]
const RANGES: Record<MemoryRange, [span: number, bucket: number]> = { '1h': [HOUR, 60_000], '24h': [DAY, 15 * 60_000], '7d': [7 * DAY, HOUR], '30d': [30 * DAY, DAY] }

const bytes = (limit: string) => Number.parseFloat(limit) * (/g/i.test(limit) ? GiB : 2 ** 20)
const memoryOf = (limits: Limits) => bytes(limits.backendMemory) + bytes(limits.postgresMemory)
export const partsOf = (inst: PageInstance) => ({ backend: inst.memory * 0.78, postgres: inst.memory * 0.22 })

export function createPages(deps: { now: () => number; started: number; commit: string; fleet: () => PageInstance[]; newestCommit: string }) {
  const { now, started, fleet } = deps
  const skipped = new Set<string>()
  const moved = new Map<string, number>()
  const byName = () => fleet().sort((a, b) => a.name.localeCompare(b.name))
  const claimed = () => fleet().reduce((sum, inst) => sum + memoryOf(inst.limits), 0)
  const cores = () => fleet().reduce((sum, inst) => sum + Number(inst.limits.backendCpus) + Number(inst.limits.postgresCpus), 0)
  const coverage = { days: 30, complete: 29, maintenance: 0, firstDay: new Date(started - 30 * DAY).toISOString().slice(0, 10) }

  function occurrences(): Occurrence[] {
    const list: Occurrence[] = []
    const day = new Date(now())
    for (const [task, hour, every] of TASK_HOURS)
      for (let offset = 0; offset <= 7; offset += every) {
        const at = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + offset, hour)
        if (at + HOUR <= now()) continue
        const key = `${task}@${new Date(at).toISOString().slice(0, 10)}`
        const to = moved.get(key)
        list.push({ task, key, at: to ?? at, skipped: skipped.has(key), moved: to !== undefined, paused: [], note: null })
      }
    return list.sort((a, b) => a.at - b.at)
  }

  const schedule = () => ({
    now: now(),
    quietHour: 4,
    occurrences: occurrences(),
    labels: LABELS,
    windows: [],
    maintenance: [],
    queue: [],
    rollout: null,
    settings: { pacing: { batchSize: 5, batchPauseMinutes: 15, quietOnly: true }, guard: { maxLatencyFactor: 2, maxLatencyMs: null, maxErrorRate: 0.05, minSamples: 10, watchMinutes: 60, autoRollback: true } },
    autoUpgrade: true,
    canary: '5',
    soakHours: 24,
  })

  const protection = (): ProtectionView => ({
    busy: null,
    settings: { nightlyHour: 3, retryMinutes: [15, 60, 240], maxAgeHours: 26, keep: 5, offsite: true, retentionDays: 14, verifyTarget: true, verifyEveryDays: 7 },
    instances: byName().map((inst, index) => {
      const last = inst.backups[0]
      return {
        uuid: inst.uuid,
        name: inst.name,
        stopped: inst.stopped,
        busy: null,
        lastGood: last ? { name: last.name, time: last.time, verified: true, offsite: last.offsite } : null,
        lastOffsite: last?.time ?? null,
        lastRestoreTest: last ? { at: started - (index + 1) * DAY, ok: true, detail: `Restored ${last.tables} tables and ${last.documents} documents (simulated).` } : null,
        retry: null,
        upload: null,
        age: last || inst.stopped ? { level: 'ok', text: 'Backed up.', limitHours: 26 } : { level: 'warn', text: 'No backup yet.', limitHours: 26 },
        schedule: { every: inst.every, nightlyHour: 3, nextAt: last ? last.time + (inst.every ?? 24) * HOUR : null },
      }
    }),
  })

  const offsite = (): OffsiteFolder[] =>
    byName().map((inst) => ({ uuid: inst.uuid, instance: inst.name, inFleet: true, backups: inst.backups.filter((entry) => entry.offsite).map((entry) => ({ name: entry.name, time: entry.time, size: entry.size, checksum: true, tables: entry.tables, documents: entry.documents })) }))

  const servers = () => ({
    refreshedAt: now() - 12_000,
    attemptedAt: now() - 12_000,
    error: null,
    servers: [
      {
        uuid: SERVER.uuid,
        name: SERVER.name,
        ip: '192.0.2.10',
        local: true,
        reachable: true,
        usable: true,
        destination: 'demo',
        destinationProblem: null,
        settings: {},
        capacity: { cpus: SERVER.cpus, memory: SERVER.memory, reserved: SERVER.reserved, source: 'detected' },
        load: { memory: claimed(), cpus: cores(), instances: fleet().length, unlimited: [] },
        instances: byName().map(({ uuid, name, stopped }) => ({ uuid, name, stopped })),
      },
    ],
    migrations: [],
  })

  function memory(): MemoryView {
    const flat = { growing: false, perDay: null, r2: null, days: 29, detail: 'Daily peaks are flat or falling.' }
    const used = fleet().reduce((sum, inst) => sum + (inst.stopped ? 0 : inst.memory), 0)
    const available = SERVER.memory - SERVER.reserved
    return {
      settings: { alerts: true, notify: true, sustainMinutes: 15, hysteresis: 5, lookbackDays: 30 },
      intervalSeconds: 300,
      generatedAt: now(),
      servers: [{ uuid: SERVER.uuid, name: SERVER.name, measured: true, reason: null, available, usage: used, at: now(), pct: (used / available) * 100, growth: flat, forecast: null, savings: 0, needs: 0, coverage }],
      instances: byName().map((inst) => {
        const parts = partsOf(inst)
        const limits = { backend: bytes(inst.limits.backendMemory), postgres: bytes(inst.limits.postgresMemory) }
        return {
          uuid: inst.uuid,
          name: inst.name,
          server: SERVER.uuid,
          serverName: SERVER.name,
          stopped: inst.stopped,
          measured: true,
          reason: null,
          at: now(),
          usage: inst.stopped ? { backend: null, postgres: null } : parts,
          limits,
          growth: { backend: flat, postgres: flat },
          forecast: { backend: null, postgres: null },
          rightSize: (['backend', 'postgres'] as const).map((part) => ({ part, limit: limits[part], peak: parts[part] * 1.1, recommended: limits[part], change: 0, verdict: 'ok' as const, detail: 'Its limit fits its peak.' })),
          savings: 0,
          needs: 0,
          coverage,
        }
      }),
      alerts: [],
    }
  }

  function history(range: MemoryRange, uuid?: string): MemoryHistory {
    const [span, bucketMs] = RANGES[range]
    const to = now()
    const from = to - span
    return {
      range,
      from,
      to,
      bucketMs,
      generatedAt: to,
      instances: byName()
        .filter((inst) => !uuid || inst.uuid === uuid)
        .map((inst) => {
          const points: MemoryPoint[] = []
          const { backend, postgres } = partsOf(inst)
          for (let time = Math.ceil(from / bucketMs) * bucketMs; time <= to; time += bucketMs) {
            const wave = Math.sin(time / (5 * HOUR) + Number(inst.uuid)) * 0.08 + Math.sin(time / (41 * 60_000)) * 0.03
            points.push([time, backend * (0.9 + wave), postgres * (0.95 + wave / 3)])
          }
          return { uuid: inst.uuid, name: inst.name, server: SERVER.uuid, stopped: inst.stopped, measured: true, limits: { backend: bytes(inst.limits.backendMemory), postgres: bytes(inst.limits.postgresMemory) }, points }
        }),
    }
  }

  function capacity(body: any): CapacityResult {
    const size = (limits: any, fallback: number) => (limits?.backendMemory && limits?.postgresMemory ? memoryOf(limits) : fallback) || fallback
    const prod = size(body.prod, 6 * GiB)
    const dev = size(body.dev, 3 * GiB)
    const available = SERVER.memory - SERVER.reserved
    const free = Math.max(0, available - claimed())
    const fits = { prod: Math.floor(free / prod), dev: Math.floor(free / dev) }
    const wanted = { prod: Math.max(0, Number(body.prodCount) || 0), dev: Math.max(0, Number(body.devCount) || 0) }
    const placedProd = Math.min(wanted.prod, fits.prod)
    const placedDev = Math.min(wanted.dev, Math.floor((free - placedProd * prod) / dev))
    const short = { prod: wanted.prod - placedProd, dev: wanted.dev - placedDev }
    return {
      rightSized: body.rightSized === true,
      servers: [{ uuid: SERVER.uuid, name: SERVER.name, available, committed: claimed(), fitsDev: fits.dev, fitsProd: fits.prod, placedDev, placedProd, reasons: [], warnings: [] }],
      totals: fits,
      placed: { dev: placedDev, prod: placedProd },
      unplaced: { ...short, why: short.dev + short.prod ? `${SERVER.name}: its memory limits would total more than it can give.` : null },
      notes: ['Simulated: memory limits only.'],
    }
  }

  function costs(): CostReport {
    const settings = { currency: 'USD', cpuCoreMonthCents: 200, memoryGbMonthCents: 100, windowDays: 7, minCoverage: 0.6 }
    const instances = byName().map((inst) => {
      const cpuCores = inst.stopped ? null : 0.08 + (Number(inst.uuid) % 4) * 0.05
      return { uuid: inst.uuid, name: inst.name, server: SERVER.uuid, stopped: inst.stopped, samples: 2016, coverage: 1, confident: true, cpuCores, memoryBytes: inst.stopped ? null : inst.memory, peakMemoryBytes: inst.stopped ? null : inst.memory * 1.1, rateCents: cpuCores == null ? null : Math.round(cpuCores * 200 + (inst.memory / GiB) * 100), shareCents: null }
    })
    return {
      settings,
      sampleSeconds: 300,
      generatedAt: now(),
      instances,
      servers: [{ uuid: SERVER.uuid, name: SERVER.name, monthlyCents: null, currency: null, source: null, allocatedCents: null, idleCents: null, note: 'Its monthly bill is unknown. Enter it to split it between instances.' }],
      totals: { rateCents: instances.reduce((sum, inst) => sum + (inst.rateCents ?? 0), 0), shareCents: 0, serversCents: 0, lowCoverage: 0 },
    }
  }

  function applications() {
    const limits = { backendCpus: '2', backendMemory: '4G', postgresCpus: '1', postgresMemory: '2G' }
    const stage = (branch: string, autoDeploy: boolean, suffix: string) => ({ limits, tag: 'latest', apiHost: `{app}${suffix}.{domain}`, siteHost: `{app}${suffix}-site.{domain}`, branch, autoDeploy, backup: !suffix })
    const stages = { production: stage('main', false, ''), development: stage('develop', true, '-dev'), preview: stage('main', false, '-pr-{pr}') }
    const sha = (seed: string) => seed.repeat(40).slice(0, 40)
    const environment = (uuid: string, kind: 'production' | 'development', live: string) => {
      const inst = fleet().find((entry) => entry.uuid === uuid)
      return {
        uuid,
        stage: kind,
        name: inst?.name ?? 'Deleted instance',
        createdAt: started - 60 * DAY,
        createdBy: 'demo@example.com',
        baseline: stages[kind],
        missing: !inst,
        instance: inst ? { name: inst.name, url: inst.url, healthy: !inst.stopped && !inst.down, version: 'demo', tag: inst.tag, liveCommit: live, branch: stages[kind].branch, autoDeploy: stages[kind].autoDeploy } : null,
        drift: [],
        templateChanges: [],
        sleepStatus: null,
        savings: null,
      }
    }
    const application = (id: string, name: string, production: string, development: string, seeds: [string, string]) => ({
      id,
      name,
      slug: id,
      domain: `${id}.demo.invalid`,
      projectUuid: 'demo',
      templateId: 'standard',
      template: 'Standard',
      repo: `demo/${id}`,
      path: '',
      previews: { enabled: false, label: 'preview', ttlHours: 72, maxActive: 3, github: { status: false, comment: false } },
      environments: [environment(production, 'production', sha(seeds[0])), environment(development, 'development', sha(seeds[1]))],
      runs: [],
      promotions: [{ at: started - 2 * DAY, by: 'demo@example.com', from: development, to: production, sha: sha(seeds[0]), ok: true }],
      createdAt: started - 60 * DAY,
      previewStatus: null,
      sleep: { enabled: false, idleHours: 4, cpuPercent: 5, pricePerCpuHour: null, pricePerGbHour: null },
      refresh: { enabled: false, everyHours: 24, tables: {}, allowPersonal: false, nextAt: null, last: null, bound: null },
      savings: { days: 30, hoursAsleep: 0, cpuHours: 0, gbHours: 0, cost: null },
    })
    return {
      applications: [application('storefront', 'Storefront', '3', '4', ['4f9c2ab', '9b03de1']), application('field-notes', 'Field notes', '1', '5', ['71ce05d', '71ce05d'])],
      templates: [{ id: 'standard', name: 'Standard', description: 'Production on main with a backup before every promotion, development on develop.', builtIn: true, env: {}, updatedAt: started, stages }],
      presets: [{ id: 'dev-small', name: 'Dev small', stage: 'development', limits: { backendCpus: '0.5', backendMemory: '1G', postgresCpus: '0.5', postgresMemory: '512M' }, builtIn: true, updatedAt: started }],
      features: { git: true, dns: true, githubWrite: false },
    }
  }

  function upkeep(hours: number): { releases: ReleasesView; windows: WindowsView } {
    const load = Array.from({ length: 24 }, (_, hour) => 0.35 + 0.3 * Math.sin(((hour - 10) / 24) * 2 * Math.PI))
    const pick = (startHour: number, value: number) => ({ startHour, hours, load: value, coverage: 1 })
    return {
      releases: {
        latest: { commit: deps.newestCommit, built: new Date(started - DAY).toISOString(), checkedAt: now() - 20 * 60_000 },
        checkError: null,
        releases: [
          {
            commit: deps.newestCommit,
            built: new Date(started - DAY).toISOString(),
            detectedAt: started - DAY / 2,
            summary: { from: deps.commit, to: deps.newestCommit, total: 14, read: 14, counts: { reliability: 5, dashboard: 6, performance: 3 }, risk: 'low', headline: '14 commits: 5 reliability and 3 performance changes.', highlights: [{ sha: '1'.repeat(40), title: 'Retry index flushes after a dropped connection (simulated)', category: 'reliability' }], url: null },
            summaryError: null,
          },
        ],
        behind: byName().filter((inst) => inst.updateAvailable).map((inst) => ({ uuid: inst.uuid, name: inst.name, commit: deps.commit })),
        unknown: [],
      },
      windows: {
        basis: 'proxy',
        proxyNote: 'Estimated from backend CPU, Postgres CPU and response time, not from request counts (simulated).',
        signals: [{ id: 'backendCpu', label: 'Backend CPU', weight: 0.5, samples: 2016 }, { id: 'postgresCpu', label: 'Postgres CPU', weight: 0.2, samples: 2016 }, { id: 'latency', label: 'Response time', weight: 0.3, samples: 2016 }],
        hours,
        days: 7,
        confidence: 'high',
        picks: [pick(28, 0.06), pick(52, 0.08), pick(76, 0.11)],
        hourOfDay: load,
        quietHour: { hour: 4, load: load[4], rank: 1 },
        instances: byName().map((inst) => ({ uuid: inst.uuid, name: inst.name, pick: pick(28, 0.06), confidence: 'high', days: 7 })),
      },
    }
  }

  const cleanup = (): CleanupPlan => ({ planId: 'demo', createdAt: now(), expiresAt: now() + HOUR, candidates: [], kept: [], blocked: null, executeEnabled: false, minAgeDays: 7 })
  const audit = (query: string): AuditEntry[] =>
    [
      ['POST', 'instances/backups', '0', 202, 1],
      ['POST', 'upgrade', '3', 202, 20],
      ['POST', 'policy', null, 200, 26],
      ['GET', 'instances/admin-key', '4', 200, 30],
      ['POST', 'instances/restart', '2', 200, 51],
    ]
      .map(([method, action, target, status, ago]) => ({ at: started - Number(ago) * HOUR, actor: 'demo@example.com', method, action, target, status }) as AuditEntry)
      .filter((entry) => JSON.stringify(entry).toLowerCase().includes(query.toLowerCase()))
  const storage = () => ({
    scannedAt: started - 2 * HOUR,
    unidentified: [],
    folders: byName().map((inst, index) => ({ prefix: `demo-bucket/${inst.name.toLowerCase().replace(/ /g, '-')}`, bytes: (6 - (index % 6)) * 420e6, objects: (6 - (index % 6)) * 1830, newest: started - (index + 1) * HOUR, owner: inst.name, state: 'live' })),
  })

  const versions = new Map<string, CodeVersion[]>()
  function code(uuid: string): CodeVersion[] {
    if (!versions.has(uuid)) versions.set(uuid, [5, 74, 193].map((hours, index) => ({ id: `${3 - index}`.repeat(16), at: started - hours * HOUR, pushedAt: started - hours * HOUR, functions: 48 - index * 3, problem: null, from: null })))
    return versions.get(uuid)!
  }
  function putBack(uuid: string, id: string) {
    const list = code(uuid)
    const target = list.find((version) => version.id === id)
    if (target) versions.set(uuid, [{ ...target, pushedAt: now(), from: target.pushedAt }, ...list.filter((version) => version !== target)])
  }

  // [kind, name, runs a day, average ms, documents per run, share of errors]
  const FUNCTIONS: [FunctionView['kind'], string, number, number, number, number][] = [
    ['Query', 'feed:recent', 4200, 24, 40, 0],
    ['Query', 'reports:monthlyTotals', 96, 840, 6400, 0],
    ['Mutation', 'orders:place', 610, 31, 9, 0],
    ['Action', 'mail:sendReceipt', 590, 420, 0, 0.08],
    ['HttpAction', 'POST /webhooks/payments', 640, 55, 0, 0.004],
    ['Query', 'users:current', 9800, 4, 1, 0],
    ['Mutation', 'outbox:drain', 17_280, 6, 1, 0],
  ]
  function functions(range: FunctionRange, uuid?: string): FunctionsView {
    const days = range === '7d' ? 7 : 1
    const shown = byName().filter((inst) => !uuid || inst.uuid === uuid)
    return {
      enabled: true,
      range,
      generatedAt: now(),
      sources: shown.map((inst) => ({ uuid: inst.uuid, name: inst.name, state: inst.stopped ? 'stopped' : 'ok', detail: null, readAt: now() - 20_000, since: now() - days * DAY, partial: false, deployedAt: started - 5 * HOUR })),
      functions: shown.flatMap((inst) =>
        FUNCTIONS.map(([kind, name, daily, ms, docs, failing]): FunctionView => {
          // The slow report exists on two instances only, so the demo has something to find.
          const heavy = name === 'reports:monthlyTotals' && !['1', '3'].includes(inst.uuid)
          const perRun = heavy ? 60 : docs
          const avgMs = heavy ? 35 : ms
          const runs = Math.round((daily * days) / (1 + Number(inst.uuid)))
          const cached = kind === 'Query' ? Math.round(runs * 0.4) : 0
          const errors = inst.uuid === '3' ? Math.round((runs - cached) * failing) : 0
          const findings: FunctionView['findings'] = []
          if (errors >= 3 && failing >= 0.05) findings.push({ kind: 'errors', level: 'warn', text: `${Math.round(failing * 100)}% of runs failed (${errors}).`, fix: 'Open its details for the latest error, and the Logs tab for the full trace.' })
          if (perRun >= 1000) findings.push({ kind: 'reads', level: 'warn', text: `Reads ${perRun.toLocaleString('en-US')} documents per run.`, fix: 'Usually a .filter() or .collect() over a whole table. Use .withIndex(), .take() or a stored total.' })
          if (name === 'outbox:drain' && inst.uuid === '1') findings.push({ kind: 'often', level: 'warn', text: 'Starts itself about every 10 s, and 98% of the time it wrote nothing and read almost nothing.', fix: 'Start it when there is work: call ctx.scheduler.runAfter(0, …) in the mutation that adds the work, and keep a cron every few minutes as a safety net.' })
          return { uuid: inst.uuid, instance: inst.name, kind, name, component: null, runs, cached, errors, conflicts: 0, avgMs, p95Ms: avgMs * 1.8, totalMs: avgMs * (runs - cached), docsPerRun: perRun, maxDocs: Math.round(perRun * 1.4), totalDocs: perRun * (runs - cached), bytesPerRun: perRun * 420, maxBytes: perRun * 600, change: null, diagnosis: heavy || name !== 'reports:monthlyTotals' ? null : { file: 'convex/reports.ts', line: 12, confirmed: true, indexes: [{ table: 'orders', name: 'by_customer', fields: ['customerId'] }], causes: [{ kind: 'filter', what: 'Reads `orders` (6,400 rows), then drops rows by `month`. Dropped rows still count as read.', fix: 'Add an index on `month` and ask for exactly the rows you keep.', table: 'orders', rows: 6400, file: 'convex/reports.ts', line: 18 }] }, lastError: errors ? { at: now() - 11 * 60_000, text: 'Uncaught Error: The mail provider answered 503 (simulated)' } : null, findings }
        }),
      ),
    }
  }

  /** The answer for a page's own request, or null when the demo has none. */
  function answer(method: string, path: string, query: URLSearchParams, body: any): unknown {
    const range = path.match(/^\/memory\/history\/(1h|24h|7d|30d)(?:\/([\w-]+))?$/)
    if (method === 'GET' && range) return history(range[1] as MemoryRange, range[2])
    if (method === 'GET' && /^\/instances\/[\w-]+\/rehearsals$/.test(path))
      return {
        available: true,
        rehearsals: [
          { id: '2', uuid: '0', instance: 'Demo', kind: 'deploy', at: started - 2 * HOUR, ms: 21_000, ok: true, by: null, what: 'demo/storefront at 9b03de1: Add gift cards', backup: null, checks: [], steps: [{ label: 'Loading the backup', ok: true, ms: 4200, detail: null }, { label: 'Deploying it onto the copy', ok: true, ms: 9100, detail: null }], findings: [{ level: 'warn', text: 'The new code reads settings this instance does not have: `GIFT_CARD_KEY`.' }, { level: 'info', text: '2 indexes would be added, with new tables `giftCards`.' }] },
          { id: '1', uuid: '0', instance: 'Demo', kind: 'restore', at: started - 26 * HOUR, ms: 7000, ok: true, by: null, what: null, backup: null, checks: [], findings: [], steps: [{ label: 'Loading the backup', ok: true, ms: 4100, detail: null }] },
        ],
      }
    const kept = path.match(/^\/instances\/([\w-]+)\/code(?:\/(\d{16}))?$/)
    if (method === 'GET' && kept && !kept[2]) return { enabled: true, versions: code(kept[1]), problem: null, worse: [] } satisfies CodeView
    if (method === 'GET' && kept) return { from: code(kept[1])[0].id, to: kept[2], files: ['checkout.js', 'reports.js'], shared: false, gone: ['checkout:applyGiftCard'], back: [], components: [], schema: 'kept', indexesAdded: [], indexesDeleted: [], settings: [] } satisfies CodePreview
    if (method === 'GET' && path === '/access') return { state: 'off', host: null, emails: [], ready: false, canMove: true }
    const perInstance = path.match(/^\/instances\/([\w-]+)\/functions$/)
    if (method === 'GET' && (path === '/functions' || perInstance)) return functions(query.get('range') === '7d' ? '7d' : '24h', perInstance?.[1])
    switch (`${method} ${path}`) {
      case 'GET /applications': return applications()
      case 'GET /tokens': return { tokens: [] }
      case 'POST /tokens': return { token: 'sbk_demo_token', record: { id: 'demo', name: String((body as { name?: string })?.name), scopes: (body as { scopes?: string[] })?.scopes ?? [], expiresAt: now() + 90 * 24 * HOUR, lastUsedAt: null, instance: (body as { instance?: string })?.instance } }
      case 'GET /projects': return [{ uuid: 'demo', name: 'Demo project' }]
      case 'GET /protection': return protection()
      case 'GET /protection/offsite': return offsite()
      case 'GET /protection/recovery': return []
      case 'GET /schedule': return schedule()
      case 'GET /servers': return servers()
      case 'POST /servers/refresh': return servers()
      case 'GET /memory': return memory()
      case 'POST /memory/capacity': return capacity(body)
      case 'POST /servers/placement': return { candidates: [{ uuid: SERVER.uuid, name: SERVER.name, fits: true, recommended: true, reasons: [], warnings: [], memoryAfter: claimed() + 6 * GiB, available: SERVER.memory - SERVER.reserved, shareAfter: (claimed() + 6 * GiB) / (SERVER.memory - SERVER.reserved) }] }
      case 'GET /costs': return costs()
      case 'GET /provisioning': return { paidActions: false, coolifyKey: false, maxChargeCents: 0, providers: [], requests: [] }
      case 'GET /upkeep': return upkeep(Number(query.get('hours')) || 2)
      case 'GET /upkeep/cleanup': return cleanup()
      case 'GET /audit': return audit(query.get('q') ?? '')
      case 'GET /storage': return storage()
      case 'POST /schedule/skip': return skipped.add(String(body.key)), { ok: true }
      case 'POST /schedule/unskip': return skipped.delete(String(body.key)), { ok: true }
      case 'POST /schedule/reschedule': return moved.set(String(body.key), Number(body.at)), { ok: true }
    }
    return null
  }
  return { answer, putBack }
}
