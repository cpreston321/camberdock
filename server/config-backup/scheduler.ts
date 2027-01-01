import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKUP_FILE, backupName, collect, decodeBundle, encodeBundle, newestFirst, type FleetEntry } from './bundle'
import { keyProblem } from './crypto'
import { ALIVE_FILE } from './restore'

export type ConfigBackupSettings = { key: string | null; everyHours: number; keep: number; offsite: boolean; offsiteKeep: number }

export function configBackupSettings(env: Record<string, string | undefined>): ConfigBackupSettings | null {
  const key = env.CONFIG_BACKUP_KEY ?? ''
  const plain = env.CONFIG_BACKUP_PLAINTEXT === 'true'
  if (!key && !plain) return null
  const problem = plain ? null : keyProblem(key)
  if (problem) throw new Error(problem)
  const number = (name: string, fallback: number, min: number, max: number) => {
    const value = Number(env[name] || fallback)
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`)
    return value
  }
  return {
    key: plain ? null : key,
    everyHours: number('CONFIG_BACKUP_HOURS', 24, 0, 168),
    keep: number('CONFIG_BACKUP_KEEP', 14, 1, 500),
    offsite: (env.CONFIG_BACKUP_OFFSITE ?? 'true') !== 'false',
    offsiteKeep: number('CONFIG_BACKUP_OFFSITE_KEEP', 60, 1, 5000),
  }
}

// The few object-store calls a copy needs, so tests and other providers can stand in for Bun's S3Client.
export type ObjectStore = {
  write(key: string, data: Uint8Array): Promise<unknown>
  read(key: string): Promise<Uint8Array>
  list(prefix: string): Promise<string[]>
  delete(key: string): Promise<unknown>
}
export const OFFSITE_PREFIX = 'camberdock-config/'
const PREFIXES = [OFFSITE_PREFIX, 'stackberth-config/']

/** Every copy in the bucket as its full key, newest first, those from before the rename included. */
export async function offsiteBackups(store: ObjectStore): Promise<string[]> {
  const found = await Promise.all(PREFIXES.map(async (prefix) => (await store.list(prefix)).filter((key) => BACKUP_FILE.test(key.slice(prefix.length)))))
  return found.flat().sort(newestFirst)
}
const RETRY_AFTER_FAILURE = 3_600_000

type S3Like = {
  write(key: string, data: Uint8Array): Promise<unknown>
  file(key: string): { bytes(): Promise<Uint8Array> }
  delete(key: string): Promise<unknown>
  list(input: { prefix: string; continuationToken?: string }): Promise<{ contents?: { key: string }[]; isTruncated?: boolean; nextContinuationToken?: string }>
}

export function s3Store(client: S3Like): ObjectStore {
  return {
    write: (key, data) => client.write(key, data),
    read: (key) => client.file(key).bytes(),
    delete: (key) => client.delete(key),
    async list(prefix) {
      const keys: string[] = []
      let token: string | undefined
      do {
        const page = await client.list({ prefix, ...(token ? { continuationToken: token } : {}) })
        keys.push(...(page.contents ?? []).map((object) => object.key))
        token = page.isTruncated ? page.nextContinuationToken : undefined
      } while (token)
      return keys
    },
  }
}

export type ConfigBackupStatus = {
  enabled: boolean
  everyHours: number
  offsite: boolean
  last: { plaintext?: boolean; name: string; at: number; bytes: number; offsite: boolean | null } | null
  lastError: string | null
  local: { name: string; bytes: number }[]
}

type Deps = {
  dataDir: string
  settings: ConfigBackupSettings | null
  offsite: ObjectStore | null
  fleet: () => FleetEntry[]
  env: Record<string, string | undefined>
  panelVersion?: string
  record: (level: 'info' | 'warn' | 'error', text: string) => void
  now?: () => number
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')

export function createConfigBackups(deps: Deps) {
  const now = deps.now ?? Date.now
  const dir = join(deps.dataDir, 'config-backups')
  const statusFile = join(dir, 'status.json')
  let last: ConfigBackupStatus['last'] = null
  let lastError: string | null = null
  let running: Promise<ConfigBackupStatus['last']> | null = null
  let failedAt = -Infinity

  async function local() {
    const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => BACKUP_FILE.test(name)).sort(newestFirst)
    return Promise.all(names.map(async (name) => ({ name, bytes: (await stat(join(dir, name)).catch(() => null))?.size ?? 0 })))
  }

  async function saveStatus() {
    await writeFile(`${statusFile}.tmp`, JSON.stringify({ last, lastError }))
    await rename(`${statusFile}.tmp`, statusFile)
  }

  async function once(): Promise<ConfigBackupStatus['last']> {
    const settings = deps.settings
    if (!settings) throw Object.assign(new Error('Configuration backups are off. Set CONFIG_BACKUP_KEY first.'), { status: 400 })
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const at = now()
    const bundle = await collect({ dataDir: deps.dataDir, env: deps.env, fleet: deps.fleet(), panelVersion: deps.panelVersion, now: at })
    const sealed = encodeBundle(bundle, settings.key)
    const name = backupName(at)
    const path = join(dir, name)
    // Left by a run that was cut off.
    for (const file of await readdir(dir)) if (file.endsWith('.tmp') && BACKUP_FILE.test(file.slice(0, -4))) await unlink(join(dir, file)).catch(() => {})
    try {
      await writeFile(`${path}.tmp`, sealed, { mode: 0o600 })
      // Counts only once it decrypts from disk and every file matches its checksum.
      const check = decodeBundle(await readFile(`${path}.tmp`), settings.key)
      if (check.problems.length) throw new Error(`The new configuration backup did not read back: ${check.problems.join('; ')}`)
      await rename(`${path}.tmp`, path)
    } catch (error) {
      await unlink(`${path}.tmp`).catch(() => {})
      throw error
    }
    for (const old of (await local()).slice(settings.keep)) await unlink(join(dir, old.name)).catch(() => {})
    let copied: boolean | null = null
    if (deps.offsite && settings.offsite) {
      copied = false
      try {
        await deps.offsite.write(`${OFFSITE_PREFIX}${name}`, sealed)
        const back = await deps.offsite.read(`${OFFSITE_PREFIX}${name}`)
        if (sha256(back) !== sha256(sealed)) {
          await deps.offsite.delete(`${OFFSITE_PREFIX}${name}`).catch(() => {})
          throw new Error('the copy read back from the bucket does not match')
        }
        copied = true
      } catch (error) {
        last = { plaintext: settings.key === null, name, at, bytes: sealed.length, offsite: false }
        throw new Error(`Saved on the server, but the off-site copy failed: ${(error as Error).message}`)
      }
      try {
        const remote = await offsiteBackups(deps.offsite)
        for (const key of remote.slice(settings.offsiteKeep)) await deps.offsite.delete(key).catch(() => {})
      } catch (error) {
        deps.record('warn', `Copied off-site, but old copies could not be removed: ${(error as Error).message}`)
      }
    }
    last = { plaintext: settings.key === null, name, at, bytes: sealed.length, offsite: copied }
    return last
  }

  function run() {
    running ??= once()
      .then((result) => {
        lastError = null
        failedAt = -Infinity
        deps.record('info', `Configuration backed up${result?.offsite ? ' and copied off-site' : ''}: ${result?.name}.`)
        return result
      })
      .catch((error: Error) => {
        lastError = error.message
        failedAt = now()
        deps.record('error', `Configuration backup failed: ${error.message}`)
        throw error
      })
      .finally(() => {
        running = null
        saveStatus().catch(() => {})
      })
    return running
  }

  // Marks the data directory as in use, so an offline restore refuses to write under a running panel.
  async function heartbeat() {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = join(deps.dataDir, ALIVE_FILE)
    const at = new Date(now())
    await utimes(file, at, at).catch(() => writeFile(file, ''))
  }

  async function tick() {
    await heartbeat().catch(() => {})
    const settings = deps.settings
    if (!settings || settings.everyHours === 0 || running || now() - failedAt < RETRY_AFTER_FAILURE) return
    const newest = last?.at ?? 0
    if (Boolean(last?.plaintext) !== (settings.key === null) || now() - newest >= settings.everyHours * 3_600_000) await run().catch(() => {})
  }

  return {
    async load() {
      const saved = await readFile(statusFile, 'utf8').then(JSON.parse).catch(() => null)
      last = saved?.last ?? null
      lastError = saved?.lastError ?? null
      if (!last) {
        const newest = (await local())[0]
        if (newest) last = { name: newest.name, at: (await stat(join(dir, newest.name))).mtimeMs, bytes: newest.bytes, offsite: null }
      }
    },
    // The first backup waits one interval, so the panel has discovered the fleet it records.
    start(everyMs = 60_000) {
      const timer = setInterval(() => void tick(), everyMs)
      void heartbeat().catch(() => {})
      return () => clearInterval(timer)
    },
    tick,
    run,
    async status(): Promise<ConfigBackupStatus> {
      return { enabled: Boolean(deps.settings), everyHours: deps.settings?.everyHours ?? 0, offsite: Boolean(deps.offsite && deps.settings?.offsite), last, lastError, local: await local() }
    },
  }
}
