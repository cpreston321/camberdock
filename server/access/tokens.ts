import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseScopes, ROLE_SCOPES, type Role, type Scope } from './scopes'

export type TokenRecord = {
  id: string
  name: string
  hash: string
  scopes: Scope[]
  createdAt: number
  createdBy: string
  expiresAt: number
  // The one instance a deploy token is for.
  instance?: string
}
export type TokenView = Omit<TokenRecord, 'hash'> & { lastUsedAt: number | null }
export type TokenIdentity = { id: string; name: string; scopes: Scope[]; instance?: string }
export type RevokeBy = 'id' | 'name'

const TOKEN_RE = /^sbk_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/
const NAME_RE = /^[\w .:@-]{1,60}$/
const ID_LIKE_RE = /^[0-9a-f]{12}$/
export const MAX_DAYS = 365
export const DEFAULT_DAYS = 90
// A lock is held for a few milliseconds. One older than this belongs to a process that died mid-write.
const LOCK_STALE_MS = 30_000
const LOCK_WAIT_MS = 10_000
const digest = (secret: string) => createHash('sha256').update(secret).digest('hex')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const httpError = (message: string, status: number, cause?: unknown) => Object.assign(new Error(message, { cause }), { status })
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code
export const looksLikeToken = (value: string) => value.startsWith('sbk_')
export const isRevokeBy = (value: unknown): value is RevokeBy => value === 'id' || value === 'name'

export function parseExpiry(input: unknown, now = Date.now()): number {
  const text = String(input ?? `${DEFAULT_DAYS}d`).trim()
  const match = text.match(/^(\d{1,3})d$/)
  const days = match ? Number(match[1]) : NaN
  if (!(days >= 1 && days <= MAX_DAYS)) throw httpError(`Expiry is 1d to ${MAX_DAYS}d`, 400)
  return now + days * 86_400_000
}

// The CLI on the host and the panel both write the token file. Every change takes an exclusive lock file, re-reads
// the token file from disk under that lock, and replaces it with an fsynced rename, so a create and a revoke from
// different processes both land. Readers compare the file's bytes rather than its mtime, which can repeat within
// one clock tick. Last-use times stay in a separate file so verifying a token never rewrites the token list.
export class TokenStore {
  private raw: string | null = null
  private records: TokenRecord[] = []
  private lastUsed = new Map<string, number>()
  // When each token's use was last scheduled to be written.
  private savedAt = new Map<string, number>()
  private usageLoaded = false
  private usageTimer?: ReturnType<typeof setTimeout>
  private usageWrite = Promise.resolve()
  private queue: Promise<unknown> = Promise.resolve()
  constructor(private readonly dir: string) {}

  get file() { return join(this.dir, 'api-tokens.json') }
  private get lockFile() { return `${this.file}.lock` }
  private get usageFile() { return join(this.dir, 'api-tokens-usage.json') }

  private async readDisk(): Promise<{ raw: string | null; records: TokenRecord[] }> {
    const raw = await readFile(this.file, 'utf8').catch((error) => {
      if (code(error) === 'ENOENT') return null
      throw httpError(`Could not read ${this.file}: ${(error as Error).message}`, 500, error)
    })
    if (raw === null) return { raw, records: [] }
    if (raw === this.raw) return { raw, records: this.records }
    let records: unknown
    try {
      records = JSON.parse(raw)
    } catch (error) {
      throw httpError(`${this.file} is not valid JSON. Fix or remove it.`, 500, error)
    }
    if (!Array.isArray(records)) throw httpError(`${this.file} must hold a JSON array`, 500)
    return { raw, records: records as TokenRecord[] }
  }

  private async load() {
    const { raw, records } = await this.readDisk()
    this.raw = raw
    this.records = records
    if (!this.usageLoaded) {
      this.usageLoaded = true
      const saved = await readFile(this.usageFile, 'utf8').then((text) => JSON.parse(text) as Record<string, number>).catch(() => ({}))
      for (const [id, at] of Object.entries(saved)) if (!this.lastUsed.has(id)) this.lastUsed.set(id, at)
    }
  }

  private async breakStaleLock() {
    const info = await stat(this.lockFile).catch(() => null)
    if (!info || Date.now() - info.mtimeMs < LOCK_STALE_MS) return
    const again = await stat(this.lockFile).catch(() => null)
    if (again && again.ino === info.ino && again.mtimeMs === info.mtimeMs) await unlink(this.lockFile).catch(() => {})
  }

  private async holdsLock(nonce: string) {
    return (await readFile(this.lockFile, 'utf8').catch(() => '')) === nonce
  }

  private async withLock<T>(work: (nonce: string) => Promise<T>): Promise<T> {
    await mkdir(this.dir, { recursive: true })
    const nonce = `${process.pid}:${randomBytes(8).toString('hex')}`
    const deadline = Date.now() + LOCK_WAIT_MS
    for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
      try {
        await writeFile(this.lockFile, nonce, { flag: 'wx', mode: 0o600 })
        break
      } catch (error) {
        if (code(error) !== 'EEXIST') throw httpError(`Could not lock ${this.file}: ${(error as Error).message}`, 500, error)
      }
      await this.breakStaleLock()
      if (Date.now() > deadline) throw httpError(`The API token file is locked by another process (${this.lockFile}). Try again.`, 503)
      await sleep(delay + Math.random() * delay)
    }
    try {
      return await work(nonce)
    } finally {
      if (await this.holdsLock(nonce)) await unlink(this.lockFile).catch(() => {})
    }
  }

  private async write(records: TokenRecord[], nonce: string) {
    const text = JSON.stringify(records, null, 2)
    const temp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      handle = await open(temp, 'wx', 0o600)
      await handle.writeFile(text)
      await handle.sync()
      await handle.close()
      handle = undefined
      // Another process may have judged this lock stale and taken it. Its change would then be lost to this rename.
      if (!(await this.holdsLock(nonce))) throw new Error('lost the lock on the token file')
      await rename(temp, this.file)
    } catch (error) {
      await handle?.close().catch(() => {})
      await unlink(temp).catch(() => {})
      throw httpError(`Could not save API tokens, nothing was changed: ${(error as Error).message}`, 500, error)
    }
    const dir = await open(this.dir, 'r').catch(() => null)
    await dir?.sync().catch(() => {})
    await dir?.close().catch(() => {})
    this.raw = text
    this.records = records
  }

  // Serialised in this process as well, so callers in the same panel queue instead of polling the lock file.
  private mutate<T>(change: (records: TokenRecord[]) => { records?: TokenRecord[]; result: T }): Promise<T> {
    const run = this.queue.then(() =>
      this.withLock(async (nonce) => {
        const { records } = await this.readDisk()
        const outcome = change(records)
        if (outcome.records) await this.write(outcome.records, nonce)
        return outcome.result
      }),
    )
    this.queue = run.catch(() => {})
    return run
  }

  private view(record: TokenRecord): TokenView {
    const { hash, ...rest } = record
    return { ...rest, lastUsedAt: this.lastUsed.get(rest.id) ?? null }
  }

  async list(): Promise<TokenView[]> {
    await this.load()
    return this.records.map((record) => this.view(record))
  }

  // `ceiling` is the creator's role: nobody can mint a token that does more than they can.
  async create(input: { name: unknown; scopes: unknown; expires?: unknown; instance?: unknown; createdBy: string; ceiling: Role }): Promise<{ token: string; record: TokenView }> {
    const name = String(input.name ?? '').trim()
    if (!NAME_RE.test(name)) throw httpError('Name: 1 to 60 letters, digits, spaces or . : @ - _', 400)
    if (ID_LIKE_RE.test(name)) throw httpError('Name cannot be 12 hex characters: that is what a token id looks like', 400)
    const scopes = parseScopes(input.scopes)
    const beyond = scopes.filter((scope) => !ROLE_SCOPES[input.ceiling].includes(scope))
    if (beyond.length) throw httpError(`Your role (${input.ceiling}) cannot grant: ${beyond.join(', ')}`, 403)
    const expiresAt = parseExpiry(input.expires)
    const deploys = scopes.includes('code:deploy')
    const instance = String(input.instance ?? '')
    if (deploys && !/^[\w-]{1,64}$/.test(instance)) throw httpError('A deploy token needs the instance it is for', 400)
    if (!deploys && instance) throw httpError('Only a deploy token is for one instance', 400)
    const secret = randomBytes(32).toString('base64url')
    const record = await this.mutate((records) => {
      if (records.some((entry) => entry.name === name)) throw httpError('A token with that name exists', 409)
      let id = randomBytes(6).toString('hex')
      while (records.some((entry) => entry.id === id)) id = randomBytes(6).toString('hex')
      const created: TokenRecord = { id, name, hash: digest(secret), scopes, createdAt: Date.now(), createdBy: input.createdBy, expiresAt, ...(deploys ? { instance } : {}) }
      return { records: [...records, created], result: created }
    })
    return { token: `sbk_${record.id}_${secret}`, record: this.view(record) }
  }

  /** Deploy tokens follow an instance that moves to a new id. */
  async rebind(from: string, to: string): Promise<void> {
    await this.load()
    if (!this.records.some((record) => record.instance === from)) return
    await this.mutate((records) => ({ records: records.map((record) => (record.instance === from ? { ...record, instance: to } : record)), result: undefined }))
  }

  // Without `by`, a target that is one token's id and another token's name is refused rather than guessed.
  async revoke(target: string, by?: RevokeBy): Promise<TokenView | null> {
    return this.mutate((records) => {
      const byId = by === 'name' ? undefined : records.find((record) => record.id === target)
      const byName = by === 'id' ? undefined : records.find((record) => record.name === target)
      if (byId && byName && byId !== byName)
        throw httpError(`"${target}" is the id of token "${byId.name}" and the name of token ${byName.id}. Revoke by id or by name explicitly.`, 409)
      const hit = byId ?? byName
      if (!hit) return { result: null }
      this.lastUsed.delete(hit.id)
      return { records: records.filter((record) => record !== hit), result: this.view(hit) }
    })
  }

  async verify(presented: string): Promise<TokenIdentity | null> {
    const match = TOKEN_RE.exec(presented)
    if (!match) return null
    try {
      await this.load()
    } catch (error) {
      console.error(`API tokens unavailable, refusing all tokens: ${(error as Error).message}`)
      return null
    }
    const record = this.records.find((entry) => entry.id === match[1])
    if (!record || record.expiresAt <= Date.now()) return null
    const given = Buffer.from(digest(match[2]), 'hex')
    const wanted = Buffer.from(String(record.hash), 'hex')
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null
    this.lastUsed.set(record.id, Date.now())
    if (Date.now() - (this.savedAt.get(record.id) ?? 0) > 60_000 && !this.usageTimer) {
      this.savedAt.set(record.id, Date.now())
      this.usageTimer = setTimeout(() => {
        void this.flushUsage().catch((error) => console.error(`Could not save API token usage: ${(error as Error).message}`))
      }, 1000)
    }
    return { id: record.id, name: record.name, scopes: record.scopes, ...(record.instance ? { instance: record.instance } : {}) }
  }

  flushUsage() {
    if (this.usageTimer) {
      clearTimeout(this.usageTimer)
      this.usageTimer = undefined
      this.usageWrite = this.usageWrite.catch(() => {}).then(() => this.saveUsage())
    }
    return this.usageWrite
  }

  private async saveUsage() {
    const live = new Set(this.records.map((record) => record.id))
    const usage = Object.fromEntries([...this.lastUsed].filter(([id]) => live.has(id)))
    const temp = `${this.usageFile}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, JSON.stringify(usage), { mode: 0o600, flag: 'wx' })
      await rename(temp, this.usageFile)
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }
}
