import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BACKED_UP, captureEnv, classify, FILES } from './catalog'
import { CONFIG_FORMATS, open, seal, type ConfigFormat, type SealedHeader } from './crypto'

export type FleetEntry = { uuid: string; name: string; url?: string | null; siteUrl?: string | null; domains?: string[]; tag?: string | null; stopped?: boolean }
// The newest checked backup of an instance, so a recovery knows which one to bring back and where it is.
export type NewestBackup = { uuid: string; instance: string; name: string; createdAt: number; sha256: string; bytes: number; offsite: boolean; restoreTested: boolean }
export type BundleFile = { sha256: string; bytes: number; content: string }

export type Bundle = {
  format: ConfigFormat
  version: 1
  createdAt: number
  panelVersion: string
  files: Record<string, BundleFile>
  env: ReturnType<typeof captureEnv>
  fleet: FleetEntry[]
  backups: NewestBackup[]
  left: { name: string; why: string }[]
}

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

// Sizing state and memory alerts are what the panel last saw. Only the choices people made are configuration.
function prepare(name: string, text: string): string {
  if (name === 'sizing.json') return JSON.stringify({ modes: JSON.parse(text)?.modes ?? {}, state: {} }, null, 2)
  if (name === 'memory.json') return JSON.stringify({ settings: JSON.parse(text)?.settings ?? {}, alerts: {} }, null, 2)
  return text
}

async function newestBackups(dataDir: string): Promise<NewestBackup[]> {
  const root = join(dataDir, 'backups')
  const found: NewestBackup[] = []
  for (const uuid of await readdir(root).catch(() => [] as string[])) {
    const names = (await readdir(join(root, uuid)).catch(() => [] as string[])).filter((name) => name.endsWith('.zip.json')).sort().reverse()
    for (const name of names) {
      const manifest = await readFile(join(root, uuid, name), 'utf8').then(JSON.parse).catch(() => null)
      if (manifest?.version !== 1 || typeof manifest.sha256 !== 'string' || manifest.problem) continue
      found.push({
        uuid,
        instance: String(manifest.instance ?? uuid),
        name: String(manifest.name ?? name.slice(0, -5)),
        createdAt: Number(manifest.createdAt) || 0,
        sha256: manifest.sha256,
        bytes: Number(manifest.bytes) || 0,
        offsite: Boolean(manifest.offsite),
        restoreTested: manifest.restoreTest?.ok === true,
      })
      break
    }
  }
  return found
}

export async function collect(input: { dataDir: string; env: Record<string, string | undefined>; fleet?: FleetEntry[]; panelVersion?: string; now?: number }): Promise<Bundle> {
  const files: Record<string, BundleFile> = {}
  const left: Bundle['left'] = []
  for (const name of (await readdir(input.dataDir).catch(() => [] as string[])).sort()) {
    const kind = classify(name)
    if (kind === 'runnable') left.push({ name, why: `${FILES[name].label}: work in flight is never backed up or restored` })
    else if (kind === 'unknown') left.push({ name, why: 'Not a file this version of Camberdock knows, so it was left out' })
  }
  for (const name of BACKED_UP) {
    // Only a missing file may be skipped: a backup without one it could not read would push complete copies out of rotation.
    const raw = await readFile(join(input.dataDir, name), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw new Error(`${name} could not be read (${error.code}). Check it on the server.`)
    })
    if (raw === null) continue
    try {
      JSON.parse(raw)
    } catch {
      left.push({ name, why: 'Not valid JSON, so it was left out. Check it on the server.' })
      continue
    }
    const content = prepare(name, raw)
    files[name] = { sha256: sha256(content), bytes: Buffer.byteLength(content), content }
  }
  const backups = await newestBackups(input.dataDir)
  const fleet: FleetEntry[] = input.fleet?.length ? input.fleet : backups.map((entry) => ({ uuid: entry.uuid, name: entry.instance }))
  return {
    format: 'camberdock-config',
    version: 1,
    createdAt: input.now ?? Date.now(),
    panelVersion: input.panelVersion ?? 'unknown',
    files,
    env: captureEnv(input.env),
    fleet: fleet.map(({ uuid, name, url, siteUrl, domains, tag, stopped }) => ({ uuid, name, url: url ?? null, siteUrl: siteUrl ?? null, ...(domains?.length ? { domains } : {}), tag: tag ?? null, stopped: Boolean(stopped) })),
    backups,
    left,
  }
}

// Only explicit plaintext mode passes null. Missing or empty encryption keys never select it.
export function encodeBundle(bundle: Bundle, key: string | null) {
  if (key !== null) return seal(Buffer.from(JSON.stringify(bundle)), key, bundle.createdAt)
  for (const name of ['monitoring.json', 'api-tokens.json']) {
    if (!bundle.files[name]) continue
    delete bundle.files[name]
    bundle.left.push({ name, why: 'Excluded from plaintext backups to protect credentials.' })
  }
  return Buffer.from(JSON.stringify({ format: 'camberdock-plaintext-v1', sha256: sha256(JSON.stringify(bundle)), bundle }))
}

function readPlain(bytes: Uint8Array) {
  const envelope = JSON.parse(Buffer.from(bytes).toString('utf8'))
  if (!['camberdock-plaintext-v1', 'stackberth-plaintext-v1'].includes(envelope?.format) || !envelope.bundle) throw new Error('Expected a plaintext configuration backup')
  const plaintext = Buffer.from(JSON.stringify(envelope.bundle))
  if (sha256(plaintext) !== envelope.sha256) throw new Error('Plaintext backup checksum mismatch')
  return { header: { cipher: 'none' as const, createdAt: Number(envelope.bundle.createdAt) }, plaintext }
}

export type Opened = { header: SealedHeader | { cipher: 'none'; createdAt: number }; bundle: Bundle; problems: string[] }

// Decrypts and checks every file. Problems are returned, not thrown, so `verify` can list them all.
export function decodeBundle(sealed: Uint8Array, key: string | null): Opened {
  const { header, plaintext } = key === null ? readPlain(sealed) : open(sealed, key)
  const bundle = JSON.parse(plaintext.toString('utf8')) as Bundle
  const problems: string[] = []
  if (!CONFIG_FORMATS.includes(bundle?.format) || bundle.version !== 1) problems.push('The contents are not a configuration bundle this version understands')
  if (bundle.createdAt !== header.createdAt) problems.push('The contents and the header disagree about when the backup was made')
  for (const [name, file] of Object.entries(bundle.files ?? {})) {
    if (!BACKED_UP.includes(name)) problems.push(`${name} is not a file a configuration backup may contain`)
    else if (sha256(file.content) !== file.sha256) problems.push(`${name} does not match its checksum`)
    else {
      try {
        JSON.parse(file.content)
      } catch {
        problems.push(`${name} is not valid JSON`)
      }
    }
  }
  return { header, bundle, problems }
}

export const backupName = (at: number) => `camberdock-config-${new Date(at).toISOString().replace(/[:.]/g, '-')}.sbcfg`
export const BACKUP_FILE = /^(camberdock|stackberth)-config-\d{4}-\d{2}-\d{2}T[\d-]+Z\.sbcfg$/
// By the time in the name, whichever name the panel had when it made the file.
export const newestFirst = (a: string, b: string) => {
  const at = (name: string) => name.slice(name.search(/\d{4}-\d{2}-\d{2}T/))
  return at(b).localeCompare(at(a))
}

// What a person may see without the key material leaving the bundle: names, counts and dates, never contents.
export function describe(bundle: Bundle) {
  return {
    createdAt: bundle.createdAt,
    panelVersion: bundle.panelVersion,
    files: Object.entries(bundle.files).map(([name, file]) => ({ name, label: FILES[name]?.label ?? name, bytes: file.bytes })),
    instances: bundle.fleet.length,
    backups: bundle.backups.length,
    secretsSet: Object.entries(bundle.env.secrets).filter(([, set]) => set).map(([name]) => name),
    left: bundle.left,
  }
}
