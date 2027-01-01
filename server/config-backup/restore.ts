import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Bundle } from './bundle'
import { FILES, RUNNABLE } from './catalog'

export type UuidMap = Record<string, string>
// What a restore turned off. `resume` turns each back on, unless a person already changed it since.
export type Held = {
  policy: Partial<{ autoUpgrade: boolean; cleanStorage: boolean; fixes: boolean; restarts: string[]; sizing: string }>
  sizingAuto: string[]
  autoDeploy: string[]
  previews: string[]
}
export type RestoreRecord = { restoredAt: number; bundleCreatedAt: number; map: UuidMap; held: Held; resumedAt: number | null; aside: string | null }

export type RestorePlan = {
  write: { name: string; label: string; replaces: boolean }[]
  moveAside: { name: string; why: string }[]
  held: string[]
  dropped: string[]
  unmapped: { uuid: string; name: string }[]
  warnings: string[]
  contents: Record<string, string>
  record: Omit<RestoreRecord, 'restoredAt' | 'aside'>
}

export const ALIVE_FILE = join('config-backups', '.panel-alive')
export const ALIVE_MS = 180_000
const UUID = /^[\w-]{1,64}$/

export function parseMap(raw: unknown): UuidMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('The map is a JSON object of old service uuid to new service uuid')
  const map: UuidMap = {}
  const targets = new Set<string>()
  for (const [from, to] of Object.entries(raw as Record<string, unknown>)) {
    if (!UUID.test(from) || typeof to !== 'string' || !UUID.test(to)) throw new Error(`"${from}" → "${String(to)}" is not a pair of service uuids`)
    if (targets.has(to)) throw new Error(`Two old instances map to ${to}. Each new instance takes the place of one old one.`)
    targets.add(to)
    map[from] = to
  }
  return map
}

function remap(value: unknown, map: UuidMap): unknown {
  if (typeof value === 'string') return Object.hasOwn(map, value) ? map[value] : value
  if (Array.isArray(value)) return value.map((item) => remap(item, map))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [Object.hasOwn(map, key) ? map[key] : key, remap(item, map)]))
  return value
}

const day = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'

// Turns a bundle into the files to write. Nothing that could start work on its own survives: automation that
// changes instances is held, past schedule moves are dropped, and runs that never finished are closed.
export function planRestore(bundle: Bundle, options: { map?: UuidMap; existing: Set<string>; now?: number; skipTokens?: boolean }): RestorePlan {
  const now = options.now ?? Date.now()
  const map = options.map ?? {}
  const held: Held = { policy: {}, sizingAuto: [], autoDeploy: [], previews: [] }
  const heldText: string[] = []
  const dropped: string[] = []
  const warnings: string[] = []
  const contents: Record<string, string> = {}
  const known = new Map(bundle.fleet.map((entry) => [entry.uuid, entry.name]))
  for (const from of Object.keys(map)) if (!known.has(from)) warnings.push(`The map names ${from}, which is not an instance in this backup`)

  for (const [name, file] of Object.entries(bundle.files)) {
    if (name === 'api-tokens.json' && options.skipTokens) continue
    let data = remap(JSON.parse(file.content), map) as any
    if (name === 'policy.json' && data) {
      for (const key of ['autoUpgrade', 'cleanStorage', 'fixes'] as const)
        if (data[key] === true) {
          held.policy[key] = true
          data[key] = false
        }
      if (Array.isArray(data.restarts) && data.restarts.length) {
        held.policy.restarts = data.restarts
        data.restarts = []
      }
      if (data.sizing === 'auto') {
        held.policy.sizing = 'auto'
        data.sizing = 'suggest'
      }
      const names: Record<string, string> = { autoUpgrade: 'automatic upgrades', cleanStorage: 'storage cleanup', fixes: 'automatic fixes', restarts: 'scheduled restarts', sizing: 'automatic resizing' }
      for (const key of Object.keys(held.policy)) heldText.push(`Turned off ${names[key]} until you resume automation`)
    }
    if (name === 'sizing.json' && data?.modes) {
      for (const [uuid, mode] of Object.entries(data.modes as Record<string, string>))
        if (mode === 'auto') {
          held.sizingAuto.push(uuid)
          data.modes[uuid] = 'suggest'
        }
      data.state = {}
      if (held.sizingAuto.length) heldText.push(`Automatic resizing set to suggest for ${held.sizingAuto.length} instance(s)`)
    }
    if (name === 'sources.json' && data && typeof data === 'object') {
      for (const [uuid, source] of Object.entries(data as Record<string, any>))
        if (source?.autoDeploy === true) {
          held.autoDeploy.push(uuid)
          source.autoDeploy = false
        }
      if (held.autoDeploy.length) heldText.push(`Automatic deploys from git turned off for ${held.autoDeploy.length} instance(s)`)
    }
    if (name === 'applications.json' && Array.isArray(data?.applications)) {
      for (const app of data.applications) {
        // Reconfirm development and production identities on the replacement fleet.
        if (app?.sleep?.enabled || app?.refresh?.enabled)
          heldText.push(`${app.name}: review development sleep and refresh settings before enabling them manually`)
        if (app?.sleep) app.sleep.enabled = false
        if (app?.refresh) {
          app.refresh.enabled = false
          app.refresh.nextAt = null
          app.refresh.allowPersonal = false
          app.refresh.bound = null
        }
        if (app?.previews?.enabled === true) {
          held.previews.push(app.id)
          app.previews.enabled = false
        }
        for (const run of Array.isArray(app?.runs) ? app.runs : [])
          if (run && run.finishedAt === undefined) {
            run.finishedAt = now
            run.ok = false
            dropped.push(`${app.name}: ${run.kind} run started ${day(run.startedAt)} was in progress when backed up. It is marked failed and does not resume.`)
          }
      }
      if (held.previews.length) heldText.push(`Pull request previews turned off for ${held.previews.length} application(s)`)
    }
    if (name === 'schedule-overrides.json' && Array.isArray(data?.moves)) {
      data.moves = data.moves.filter((move: any) => {
        if (Number(move?.at) > now) return true
        dropped.push(`${move?.key ?? 'A run'} was moved to ${day(Number(move?.at))}, which has passed. It is dropped instead of running at once.`)
        return false
      })
    }
    if (name === 'maintenance.json' && Array.isArray(data)) data = data.filter((window: any) => !(window?.kind === 'once' && Number(window.end) <= now))
    contents[name] = JSON.stringify(data, null, 2)
  }

  const mapped = new Set(Object.keys(map))
  const unmapped = Object.keys(map).length ? bundle.fleet.filter((entry) => !mapped.has(entry.uuid)).map(({ uuid, name }) => ({ uuid, name })) : []
  if (unmapped.length)
    warnings.push(`${unmapped.length} instance(s) are not in the map. That is fine for one whose uuid did not change. Otherwise its settings keep the old uuid, and the panel drops maintenance windows of instances it cannot find.`)
  return {
    write: Object.keys(contents).map((name) => ({ name, label: FILES[name]?.label ?? name, replaces: options.existing.has(name) })),
    moveAside: RUNNABLE.filter((name) => options.existing.has(name)).map((name) => ({ name, why: `${FILES[name].label}: would resume on start` })),
    held: heldText,
    dropped,
    unmapped,
    warnings,
    contents,
    record: { bundleCreatedAt: bundle.createdAt, map, held, resumedAt: null },
  }
}

export async function panelAlive(dataDir: string, now = Date.now()) {
  const info = await stat(join(dataDir, ALIVE_FILE)).catch(() => null)
  return Boolean(info && now - info.mtimeMs < ALIVE_MS)
}

const stamp = (at: number) => new Date(at).toISOString().replace(/[:.]/g, '-')

async function existingNames(dataDir: string, names: string[]) {
  const found = new Set<string>()
  await Promise.all(names.map(async (name) => (await stat(join(dataDir, name)).catch(() => null)) && found.add(name)))
  return found
}

export const existingFiles = (dataDir: string, bundle: Bundle) => existingNames(dataDir, [...new Set([...Object.keys(bundle.files), ...RUNNABLE])])

// Writes the plan into DATA_DIR while the panel is stopped. Files it replaces and every file of work in flight
// move to pre-restore-<time>/ first, so nothing is lost and nothing resumes.
export async function applyRestore(dataDir: string, plan: RestorePlan, options: { now?: number; force?: boolean } = {}) {
  const now = options.now ?? Date.now()
  if (!options.force && (await panelAlive(dataDir, now))) throw new Error('The panel is running on this data directory. Stop it first: a restore only runs offline.')
  await mkdir(dataDir, { recursive: true })
  const staging = join(dataDir, `.restore-${stamp(now)}`)
  await mkdir(staging, { recursive: true, mode: 0o700 })
  try {
    for (const [name, text] of Object.entries(plan.contents)) await writeFile(join(staging, name), text, { mode: 0o600 })
    const replacing = [...plan.write.filter((entry) => entry.replaces).map((entry) => entry.name), ...plan.moveAside.map((entry) => entry.name)]
    let aside: string | null = null
    if (replacing.length) {
      aside = `pre-restore-${stamp(now)}`
      await mkdir(join(dataDir, aside), { recursive: true, mode: 0o700 })
      for (const name of replacing) await rename(join(dataDir, name), join(dataDir, aside, name)).catch((error) => { if (error.code !== 'ENOENT') throw error })
    }
    for (const name of Object.keys(plan.contents)) await rename(join(staging, name), join(dataDir, name))
    // Without this the first storage cleanup could run at once, before the new instances are mapped.
    await writeFile(join(dataDir, 'last-storage-clean.txt'), String(now))
    const record: RestoreRecord = { ...plan.record, restoredAt: now, aside }
    await writeFile(join(dataDir, 'config-restore.json'), JSON.stringify(record, null, 2), { mode: 0o600 })
    return record
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function editJson(dataDir: string, name: string, change: (data: any) => boolean) {
  const path = join(dataDir, name)
  const data = await readFile(path, 'utf8').then(JSON.parse).catch(() => null)
  if (!data || !change(data)) return
  await writeFile(`${path}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 })
  await rename(`${path}.tmp`, path)
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Turns held automation back on. A setting a person changed since the restore is theirs and stays.
export async function resumeAutomation(dataDir: string, options: { now?: number; force?: boolean } = {}) {
  const now = options.now ?? Date.now()
  if (!options.force && (await panelAlive(dataDir, now))) throw new Error('The panel is running on this data directory. Stop it first, or turn automation back on under Automation.')
  const file = join(dataDir, 'config-restore.json')
  const record = (await readFile(file, 'utf8').then(JSON.parse).catch(() => null)) as RestoreRecord | null
  if (!record) throw new Error('No configuration restore is recorded in this data directory')
  if (record.resumedAt) throw new Error(`Automation was already resumed at ${day(record.resumedAt)}`)
  const resumed: string[] = []
  const kept: string[] = []
  const { held } = record
  await editJson(dataDir, 'policy.json', (policy) => {
    const off: Record<string, unknown> = { autoUpgrade: false, cleanStorage: false, fixes: false, restarts: [], sizing: 'suggest' }
    for (const [key, value] of Object.entries(held.policy)) {
      if (same(policy[key], off[key])) {
        policy[key] = value
        resumed.push(key)
      } else kept.push(key)
    }
    return true
  })
  await editJson(dataDir, 'sizing.json', (sizing) => {
    for (const uuid of held.sizingAuto) if (sizing.modes?.[uuid] === 'suggest') (sizing.modes[uuid] = 'auto'), resumed.push(`sizing:${uuid}`)
    return true
  })
  await editJson(dataDir, 'sources.json', (sources) => {
    for (const uuid of held.autoDeploy) if (sources[uuid]?.autoDeploy === false) (sources[uuid].autoDeploy = true), resumed.push(`autoDeploy:${uuid}`)
    return true
  })
  await editJson(dataDir, 'applications.json', (store) => {
    for (const app of store.applications ?? []) if (held.previews.includes(app.id) && app.previews?.enabled === false) (app.previews.enabled = true), resumed.push(`previews:${app.id}`)
    return true
  })
  record.resumedAt = now
  await writeFile(file, JSON.stringify(record, null, 2), { mode: 0o600 })
  return { resumed, kept }
}
