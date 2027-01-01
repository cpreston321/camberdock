import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKED_UP, classify, ENV_SECRETS, ENV_VALUES, FILES } from '../server/config-backup/catalog'
import { backupName, collect, decodeBundle, describe as describeBundle, encodeBundle, type Bundle } from '../server/config-backup/bundle'
import { ConfigCryptoError, open, seal } from '../server/config-backup/crypto'
import { envTemplate, recoveryGuide, suggestMap } from '../server/config-backup/recovery'
import { ALIVE_FILE, applyRestore, existingFiles, parseMap, planRestore, resumeAutomation } from '../server/config-backup/restore'
import { configBackupSettings, createConfigBackups, OFFSITE_PREFIX, type ObjectStore } from '../server/config-backup/scheduler'
import { fakeS3 } from './s3'
import { startServer } from './spawn'

const KEY = 'correct horse battery staple 42'
const WEBHOOK = 'https://hooks.slack.test/services/T000/B000/very-secret-path'
const root = join(import.meta.dir, '..')
const PASSWORD = 'test-password-123456'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const NOW = Date.UTC(2026, 11, 19, 12)
const HOUR = 3_600_000

const dirs: string[] = []
const tempDir = async () => {
  const made = await mkdtemp(join(tmpdir(), 'config-backup-test-'))
  dirs.push(made)
  return made
}
afterAll(() => Promise.all(dirs.map((made) => rm(made, { recursive: true, force: true }))))

const put = (dir: string, name: string, data: unknown) => writeFile(join(dir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2))

// A data directory as a busy panel leaves it: settings, history, and work in flight that must never come back.
async function busyDataDir() {
  const dir = await tempDir()
  await put(dir, 'policy.json', { autoUpgrade: true, canary: 'old-a', soakHours: 24, quietHour: 4, restarts: ['old-b'], cleanStorage: true, sizing: 'auto', fixes: true, backupEvery: { 'old-a': 6 } })
  await put(dir, 'automation.json', { pacing: { batchSize: 2, batchPauseMinutes: 10, quietOnly: true } })
  await put(dir, 'schedule-overrides.json', { skips: ['backup@2026-12-18'], moves: [{ task: 'upgrade', key: 'upgrade@2026-12-18', at: NOW - 2 * HOUR }, { task: 'restart', key: 'restart@2026-12-20', at: NOW + 30 * HOUR }] })
  await put(dir, 'maintenance.json', [
    { id: 'w1', uuid: 'old-a', label: 'Weekly', kind: 'weekly', days: [1], startMinute: 60, durationMinutes: 60, timeZone: 'UTC' },
    { id: 'w2', uuid: 'old-b', label: 'Over', kind: 'once', start: NOW - 10 * HOUR, end: NOW - 5 * HOUR },
  ])
  await put(dir, 'sizing.json', { modes: { 'old-a': 'auto', 'old-b': 'off' }, state: { 'old-a': { lastChange: NOW, changes: [NOW], started: {}, oom: {} } } })
  await put(dir, 'held.json', ['old-b'])
  await put(dir, 'sources.json', { 'old-a': { repo: 'example/app', branch: 'main', path: '', autoDeploy: true } })
  await put(dir, 'prefixes.json', { 'old-a': 'alpha-1/' })
  await put(dir, 'monitoring.json', { channels: [{ id: 'c1', kind: 'slack', url: WEBHOOK, events: [] }], instances: {} })
  await put(dir, 'applications.json', {
    applications: [{ id: 'app1', name: 'Shop', sleep: { enabled: true }, refresh: { enabled: true, nextAt: NOW - HOUR }, previews: { enabled: true, label: 'preview', ttlHours: 48, maxActive: 3 }, environments: [{ uuid: 'old-a', stage: 'production' }], runs: [{ id: 1, kind: 'promote', startedAt: NOW - HOUR, by: null, steps: [] }, { id: 2, kind: 'provision', startedAt: NOW - 9 * HOUR, finishedAt: NOW - 8 * HOUR, by: null, steps: [], ok: true }], promotions: [] }],
    templates: [],
  })
  await put(dir, 'api-tokens.json', [{ id: 'abcdefabcdef', name: 'ci', hash: 'f'.repeat(64), scopes: ['read'], createdAt: NOW, createdBy: 'cli', expiresAt: NOW + 90 * 24 * HOUR }])
  await put(dir, 'code-deploys.json', { 'old-a': [{ commit: 'c'.repeat(40), message: 'ship', at: NOW, by: null, ok: true }] })
  await put(dir, 'queue.json', [{ id: 'q1', action: 'restart', target: 'alpha', params: { uuid: 'old-a' }, status: 'queued', attempts: 0, maxAttempts: 1, notBefore: NOW, enqueuedAt: NOW, priority: 0, batch: null, by: null, note: null }])
  await put(dir, 'rollout.json', { commit: 'd'.repeat(40), state: 'rolling', canaryAt: NOW, note: '' })
  await put(dir, 'rebuild-in-progress.json', { name: 'alpha', oldUuid: 'old-a', newUuid: 'doomed' })
  await put(dir, 'migrations.json', [{ id: 'm1', state: 'copying' }])
  await put(dir, 'protection.json', { retries: { 'old-a': { attempts: 1, nextAt: NOW } }, firstSeen: {}, alerts: {}, nightly: { key: 'backup@2026-12-19', source: 'regular', startedAt: NOW, targets: ['old-a'], pending: ['old-a'] } })
  await put(dir, 'events.jsonl', '{"t":1}\n')
  await put(dir, 'mystery.json', '{}')
  await mkdir(join(dir, 'backups', 'old-a'), { recursive: true })
  await put(join(dir, 'backups', 'old-a'), '2026-12-19T03-00-00-000Z.zip.json', { version: 1, name: '2026-12-19T03-00-00-000Z.zip', uuid: 'old-a', instance: 'alpha', kind: 'nightly', createdAt: NOW - 9 * HOUR, sha256: 'a'.repeat(64), bytes: 1234, tables: {}, storageFiles: 0, includeFiles: true, checkedAt: NOW, offsite: { sha256: 'a'.repeat(64), verifiedAt: NOW } })
  await put(join(dir, 'backups', 'old-a'), '2026-12-19T09-00-00-000Z.zip.json', { version: 1, name: '2026-12-19T09-00-00-000Z.zip', uuid: 'old-a', instance: 'alpha', createdAt: NOW - 3 * HOUR, sha256: 'b'.repeat(64), bytes: 1, tables: {}, storageFiles: 0, includeFiles: true, checkedAt: NOW, problem: 'damaged' })
  return dir
}

const fleet = [
  { uuid: 'old-a', name: 'alpha', url: 'https://alpha.example.com', tag: 'abc123' },
  { uuid: 'old-b', name: 'beta', url: 'https://beta.example.com', tag: 'abc123', stopped: true },
]
const env = { COOLIFY_API_URL: 'http://coolify:8080', COOLIFY_TOKEN: 'coolify-token-value', PANEL_PASSWORD: 'panel-password-value', BACKUP_S3_BUCKET: 'backups', BACKUP_S3_SECRET_ACCESS_KEY: 's3-secret-value', AUTOFIX: 'true', BACKUP_HOUR: '3', CONFIG_BACKUP_KEY: KEY, TEAM_ROLES: 'ops@example.com=owner' }

describe('encryption', () => {
  test('round-trips, and tells a wrong key apart from a damaged file', () => {
    const sealed = seal(Buffer.from('hello'), KEY, NOW)
    expect(open(sealed, KEY).plaintext.toString()).toBe('hello')
    expect(open(sealed, KEY).header.createdAt).toBe(NOW)
    expect(() => open(sealed, `${KEY}!`)).toThrow('Wrong CONFIG_BACKUP_KEY')
    const flipped = Buffer.from(sealed)
    flipped[flipped.length - 20] ^= 1
    expect(() => open(flipped, KEY)).toThrow('damaged')
    expect(() => open(sealed.subarray(0, 30), KEY)).toThrow(ConfigCryptoError)
    expect(() => open(Buffer.from('PK\x03\x04 not ours'), KEY)).toThrow('not a Camberdock configuration backup')
  })

  test('authenticates the header, and refuses key settings that would take minutes to derive', () => {
    const sealed = Buffer.from(seal(Buffer.from('hello'), KEY, NOW))
    const length = sealed.readUInt32BE(6)
    const rewrite = (change: (header: any) => void) => {
      const header = JSON.parse(sealed.subarray(10, 10 + length).toString())
      change(header)
      const bytes = Buffer.from(JSON.stringify(header))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(bytes.length)
      return Buffer.concat([sealed.subarray(0, 6), size, bytes, sealed.subarray(10 + length)])
    }
    expect(() => open(rewrite((header) => (header.createdAt = NOW + 1)), KEY)).toThrow('damaged')
    expect(() => open(rewrite((header) => (header.kdf.N = 2 ** 23)), KEY)).toThrow('does not accept')
    expect(() => open(rewrite((header) => (header.version = 2)), KEY)).toThrow('newer or unknown')
  })

  test('refuses a short passphrase', () => {
    expect(() => seal(Buffer.from('x'), 'short', NOW)).toThrow('at least 20')
    expect(() => configBackupSettings({ CONFIG_BACKUP_KEY: 'short' })).toThrow('at least 20')
    expect(configBackupSettings({})).toBeNull()
    expect(() => configBackupSettings({ CONFIG_BACKUP_KEY: KEY, CONFIG_BACKUP_HOURS: '1.5' })).toThrow('whole number')
    expect(configBackupSettings({ CONFIG_BACKUP_KEY: KEY })).toMatchObject({ everyHours: 24, keep: 14, offsite: true })
  })
})

describe('what a backup holds', () => {
  test('keeps settings and history, and leaves out work in flight, runtime files and secret values', async () => {
    const dir = await busyDataDir()
    const bundle = await collect({ dataDir: dir, env, fleet, now: NOW })
    expect(Object.keys(bundle.files).sort()).toEqual(['api-tokens.json', 'applications.json', 'automation.json', 'code-deploys.json', 'held.json', 'maintenance.json', 'monitoring.json', 'policy.json', 'prefixes.json', 'schedule-overrides.json', 'sizing.json', 'sources.json'])
    for (const name of ['queue.json', 'rollout.json', 'rebuild-in-progress.json', 'migrations.json', 'protection.json']) expect(bundle.left.map((entry) => entry.name)).toContain(name)
    expect(bundle.left.find((entry) => entry.name === 'mystery.json')?.why).toContain('Not a file')
    expect(JSON.parse(bundle.files['sizing.json'].content)).toEqual({ modes: { 'old-a': 'auto', 'old-b': 'off' }, state: {} })
    expect(bundle.env.values).toMatchObject({ COOLIFY_API_URL: 'http://coolify:8080', BACKUP_S3_BUCKET: 'backups', AUTOFIX: 'true' })
    expect(bundle.env.secrets).toMatchObject({ COOLIFY_TOKEN: true, PANEL_PASSWORD: true, GITHUB_TOKEN: false, CONFIG_BACKUP_KEY: true })
    const plain = JSON.stringify(bundle)
    for (const secret of ['coolify-token-value', 'panel-password-value', 's3-secret-value', KEY]) expect(plain).not.toContain(secret)
    // The newest checked backup counts; the damaged later one does not.
    expect(bundle.backups).toEqual([{ uuid: 'old-a', instance: 'alpha', name: '2026-12-19T03-00-00-000Z.zip', createdAt: NOW - 9 * HOUR, sha256: 'a'.repeat(64), bytes: 1234, offsite: true, restoreTested: false }])
    const sealed = Buffer.from(encodeBundle(bundle, KEY))
    for (const visible of [WEBHOOK, 'very-secret-path', 'alpha', 'example/app', 'f'.repeat(64)]) expect(sealed.includes(visible)).toBe(false)
    const summary = JSON.stringify(describeBundle(bundle))
    expect(summary).not.toContain('very-secret-path')
    expect(summary).not.toContain('f'.repeat(64))
  })

  test('a file that is there but cannot be read fails the backup', async () => {
    const dir = await busyDataDir()
    await mkdir(join(dir, 'costs.json'))
    await expect(collect({ dataDir: dir, env, fleet, now: NOW })).rejects.toThrow('costs.json could not be read (EISDIR)')
  })

  test('decoding reports a file whose checksum does not match, or that a backup may not hold', async () => {
    const bundle = await collect({ dataDir: await busyDataDir(), env, fleet, now: NOW })
    bundle.files['policy.json'].content = bundle.files['policy.json'].content.replace('true', 'false')
    bundle.files['queue.json'] = { sha256: '', bytes: 2, content: '[]' }
    const { problems } = decodeBundle(encodeBundle(bundle, KEY), KEY)
    expect(problems).toEqual(['policy.json does not match its checksum', 'queue.json is not a file a configuration backup may contain'])
  })

  test('every file the panel keeps in DATA_DIR has a class, so a new one is not silently left out', async () => {
    const sources = [await readFile(join(root, 'server.ts'), 'utf8')]
    for (const folder of ['server', 'shared']) {
      for (const entry of await readdir(join(root, folder), { recursive: true }))
        if (String(entry).endsWith('.ts')) sources.push(await readFile(join(root, folder, String(entry)), 'utf8'))
    }
    const names = new Set<string>()
    for (const source of sources)
      for (const match of source.matchAll(/join\((?:cfg\.dataDir|deps\.dataDir|host\.dataDir|this\.dir|dataDir|options\.dataDir),\s*[`'"]([\w.-]+)[`'"]/g)) names.add(match[1])
    for (const source of sources) for (const match of source.matchAll(/join\((?:resolve\(dataDir\)|cfg\.dataDir)\s*,\s*'([\w.-]+)'\)/g)) names.add(match[1])
    expect(names.size).toBeGreaterThan(20)
    expect([...names].filter((name) => classify(name) === 'unknown')).toEqual([])
    for (const name of BACKED_UP) expect(['config', 'record']).toContain(FILES[name].class)
  })
})

describe('restore plan', () => {
  const bundleOf = async () => collect({ dataDir: await busyDataDir(), env, fleet, now: NOW })

  test('holds every automation that changes instances, and nothing stale can run', async () => {
    const plan = planRestore(await bundleOf(), { existing: new Set(), now: NOW + HOUR })
    const policy = JSON.parse(plan.contents['policy.json'])
    expect(policy).toMatchObject({ autoUpgrade: false, cleanStorage: false, fixes: false, restarts: [], sizing: 'suggest', canary: 'old-a', backupEvery: { 'old-a': 6 } })
    expect(plan.record.held).toEqual({ policy: { autoUpgrade: true, cleanStorage: true, fixes: true, restarts: ['old-b'], sizing: 'auto' }, sizingAuto: ['old-a'], autoDeploy: ['old-a'], previews: ['app1'] })
    expect(JSON.parse(plan.contents['sizing.json']).modes['old-a']).toBe('suggest')
    expect(JSON.parse(plan.contents['sources.json'])['old-a'].autoDeploy).toBe(false)
    const app = JSON.parse(plan.contents['applications.json']).applications[0]
    expect(app.previews.enabled).toBe(false)
    expect(app.sleep.enabled).toBe(false)
    expect(app.refresh).toMatchObject({ enabled: false, nextAt: null })
    expect(app.runs[0]).toMatchObject({ finishedAt: NOW + HOUR, ok: false })
    expect(app.runs[1]).toMatchObject({ finishedAt: NOW - 8 * HOUR, ok: true })
    const overrides = JSON.parse(plan.contents['schedule-overrides.json'])
    expect(overrides.moves.map((move: any) => move.key)).toEqual(['restart@2026-12-20'])
    expect(plan.dropped.some((line) => line.includes('upgrade@2026-12-18'))).toBe(true)
    expect(JSON.parse(plan.contents['maintenance.json']).map((window: any) => window.id)).toEqual(['w1'])
    expect(plan.contents['queue.json']).toBeUndefined()
    expect(plan.contents['rollout.json']).toBeUndefined()
  })

  test('maps old instance uuids to new ones in keys and values, and says which are left', async () => {
    const plan = planRestore(await bundleOf(), { map: parseMap({ 'old-a': 'new-a', ghost: 'new-g' }), existing: new Set(), now: NOW })
    expect(JSON.parse(plan.contents['policy.json'])).toMatchObject({ canary: 'new-a', backupEvery: { 'new-a': 6 } })
    expect(JSON.parse(plan.contents['prefixes.json'])).toEqual({ 'new-a': 'alpha-1/' })
    expect(JSON.parse(plan.contents['maintenance.json'])[0].uuid).toBe('new-a')
    expect(JSON.parse(plan.contents['applications.json']).applications[0].environments[0].uuid).toBe('new-a')
    expect(plan.record.held.sizingAuto).toEqual(['new-a'])
    expect(plan.unmapped).toEqual([{ uuid: 'old-b', name: 'beta' }])
    expect(plan.warnings[0]).toContain('ghost')
    expect(() => parseMap({ a: 'x', b: 'x' })).toThrow('Two old instances')
    expect(() => parseMap({ a: '../etc' })).toThrow('not a pair')
    expect(() => parseMap(['a'])).toThrow()
  })

  test('an instance that kept its uuid is mapped to itself, not reported as left out', async () => {
    const bundle = await bundleOf()
    const map = parseMap(suggestMap(bundle, [{ uuid: 'old-a', name: 'alpha' }, { uuid: 'new-b', name: 'beta' }]).map)
    const plan = planRestore(bundle, { map, existing: new Set(), now: NOW })
    expect(plan.unmapped).toEqual([])
    expect(plan.warnings).toEqual([])
    expect(JSON.parse(plan.contents['prefixes.json'])).toEqual({ 'old-a': 'alpha-1/' })
  })

  test('can leave API tokens out', async () => {
    expect(planRestore(await bundleOf(), { existing: new Set(), skipTokens: true }).contents['api-tokens.json']).toBeUndefined()
  })
})

describe('offline restore', () => {
  test('refuses under a running panel, moves work in flight aside, and resume puts held automation back', async () => {
    const bundle = await collect({ dataDir: await busyDataDir(), env, fleet, now: NOW })
    // The same server, restored over its own data: the queue, rollout and rebuild journal must not survive.
    const target = await busyDataDir()
    await mkdir(join(target, 'config-backups'), { recursive: true })
    await writeFile(join(target, ALIVE_FILE), '')
    const plan = planRestore(bundle, { existing: await existingFiles(target, bundle), now: Date.now() })
    expect(plan.moveAside.map((entry) => entry.name).sort()).toEqual(['migrations.json', 'protection.json', 'queue.json', 'rebuild-in-progress.json', 'rollout.json'])
    await expect(applyRestore(target, plan)).rejects.toThrow('Stop it first')
    const old = new Date(Date.now() - 10 * 60_000)
    await utimes(join(target, ALIVE_FILE), old, old)
    const record = await applyRestore(target, plan)
    for (const name of ['queue.json', 'rollout.json', 'rebuild-in-progress.json', 'migrations.json', 'protection.json']) {
      expect(await stat(join(target, name)).catch(() => null)).toBeNull()
      expect(await stat(join(target, record.aside!, name))).toBeTruthy()
    }
    expect(JSON.parse(await readFile(join(target, record.aside!, 'policy.json'), 'utf8')).autoUpgrade).toBe(true)
    expect(JSON.parse(await readFile(join(target, 'policy.json'), 'utf8')).autoUpgrade).toBe(false)
    expect(Number(await readFile(join(target, 'last-storage-clean.txt'), 'utf8'))).toBeGreaterThan(NOW)
    expect((await readdir(target)).some((name) => name.startsWith('.restore-'))).toBe(false)

    // A person turned automatic upgrades on again by hand and then chose storage cleanup off: resume keeps both.
    const policyFile = join(target, 'policy.json')
    const policy = JSON.parse(await readFile(policyFile, 'utf8'))
    await writeFile(policyFile, JSON.stringify({ ...policy, quietHour: 7, restarts: ['picked-later'] }))
    const { resumed, kept } = await resumeAutomation(target)
    expect(resumed).toEqual(expect.arrayContaining(['autoUpgrade', 'cleanStorage', 'fixes', 'sizing', 'sizing:old-a', 'autoDeploy:old-a', 'previews:app1']))
    expect(kept).toEqual(['restarts'])
    expect(JSON.parse(await readFile(policyFile, 'utf8'))).toMatchObject({ autoUpgrade: true, cleanStorage: true, fixes: true, sizing: 'auto', quietHour: 7, restarts: ['picked-later'] })
    await expect(resumeAutomation(target)).rejects.toThrow('already resumed')
  })
})

describe('recovery guide', () => {
  test('matches instances by name, writes an env file without secrets, and lists each step', async () => {
    const bundle = await collect({ dataDir: await busyDataDir(), env, fleet, now: NOW })
    const suggestion = suggestMap(bundle, [{ uuid: 'new-a', name: 'alpha' }, { uuid: 'x1', name: 'beta' }, { uuid: 'x2', name: 'beta' }])
    expect(suggestion.map).toEqual({ 'old-a': 'new-a' })
    expect(suggestion.ambiguous).toEqual([{ uuid: 'old-b', name: 'beta', candidates: ['x1', 'x2'] }])
    const template = envTemplate(bundle)
    expect(template).toContain('COOLIFY_TOKEN=\n')
    expect(template).toContain('AUTOFIX=false')
    expect(template).toContain('TEAM_ROLES=ops@example.com=owner')
    expect(template).not.toContain('GITHUB_TOKEN')
    for (const secret of ['coolify-token-value', 'panel-password-value', 's3-secret-value', KEY]) expect(template).not.toContain(secret)
    const guide = recoveryGuide(bundle, 'x.sbcfg')
    expect(guide).toContain('## 1. Prepare the replacement server')
    expect(guide).toContain('`2026-12-19T03-00-00-000Z.zip`')
    expect(guide).toContain('**beta**: no checked backup was recorded')
    expect(guide).not.toContain(WEBHOOK)
    // The image ships server/, not scripts/.
    expect(guide).toContain('bun server/cli/config-backup.ts env x.sbcfg')
    expect(guide).not.toContain('scripts/')
  })

  test('names the other settings and secrets of the panel, and starts what acts on its own off', async () => {
    const more = { CONFIG_BACKUP_PLAINTEXT: 'true', AUTO_WAKE: 'true', AUTO_WAKE_SECRET: 'wake-secret-value', HETZNER_API_TOKEN: 'hetzner-secret-value', HOSTINGER_API_TOKEN: 'hostinger-secret-value', HOSTINGER_PAYMENT_METHOD_ID: '98765', PROVISION_PAID: 'true', FUNCTION_INSIGHTS: 'false', CODE_HISTORY: 'false', UPKEEP_CLEANUP: 'execute', COST_CURRENCY: 'EUR' }
    const bundle = await collect({ dataDir: await busyDataDir(), env: more, fleet, now: NOW })
    const template = envTemplate(bundle)
    for (const line of ['CONFIG_BACKUP_PLAINTEXT=true', 'AUTO_WAKE=false', 'PROVISION_PAID=false', 'UPKEEP_CLEANUP=preview', 'FUNCTION_INSIGHTS=false', 'CODE_HISTORY=false', 'COST_CURRENCY=EUR', 'AUTO_WAKE_SECRET=', 'HETZNER_API_TOKEN=', 'HOSTINGER_API_TOKEN=', 'HOSTINGER_PAYMENT_METHOD_ID=']) expect(template.split('\n')).toContain(line)
    const guide = recoveryGuide(bundle, 'x.sbcfg')
    for (const name of ['AUTO_WAKE_SECRET', 'HETZNER_API_TOKEN', 'HOSTINGER_API_TOKEN', 'HOSTINGER_PAYMENT_METHOD_ID']) expect(guide).toContain(`- \`${name}\``)
    for (const secret of ['wake-secret-value', 'hetzner-secret-value', 'hostinger-secret-value', '98765']) expect(JSON.stringify(bundle) + template + guide).not.toContain(secret)
  })

  test('every variable the compose files give the panel is recorded or left out on purpose', async () => {
    // Set by the compose file itself, or only used for the first start.
    const left = ['DOCKER_HOST', 'SETUP_CODE', 'SETUP_WIZARD', 'CAMBERDOCK_DEMO']
    for (const file of ['docker-compose.yaml', 'compose.standalone.yml', 'compose.coolify-database.yaml']) {
      const names = [...(await readFile(join(root, file), 'utf8')).matchAll(/^ {6}- '?([A-Z][A-Z0-9_]+)=/gm)].map(([, name]) => name).filter((name) => !/^(POSTGRES_|DB_)/.test(name))
      expect(names.length).toBeGreaterThan(50)
      expect(names.filter((name) => ![...ENV_VALUES, ...ENV_SECRETS, ...left].includes(name))).toEqual([])
    }
  })
})

function memoryStore(): ObjectStore & { objects: Map<string, Uint8Array>; corrupt: boolean } {
  const objects = new Map<string, Uint8Array>()
  const store = {
    objects,
    corrupt: false,
    write: async (key: string, data: Uint8Array) => void objects.set(key, new Uint8Array(data)),
    read: async (key: string) => {
      const data = objects.get(key)!
      return store.corrupt ? data.map((byte, i) => (i === 50 ? byte ^ 1 : byte)) : data
    },
    list: async (prefix: string) => [...objects.keys()].filter((key) => key.startsWith(prefix)),
    delete: async (key: string) => void objects.delete(key),
  }
  return store
}

describe('scheduled backups', () => {
  test('back up on schedule, keep the newest, copy off-site and check the copy', async () => {
    const dir = await busyDataDir()
    const store = memoryStore()
    let clock = NOW
    const events: string[] = []
    const backups = createConfigBackups({ dataDir: dir, settings: { key: KEY, everyHours: 6, keep: 2, offsite: true, offsiteKeep: 2 }, offsite: store, fleet: () => fleet, env, record: (level, text) => void events.push(`${level}: ${text}`), now: () => clock })
    await backups.load()
    for (let i = 0; i < 3; i++) {
      await backups.tick()
      clock += 6 * HOUR
    }
    await backups.tick()
    clock += HOUR
    await backups.tick()
    const status = await backups.status()
    expect(status.local).toHaveLength(2)
    expect([...store.objects.keys()].every((key) => key.startsWith(OFFSITE_PREFIX))).toBe(true)
    expect(store.objects.size).toBe(2)
    expect(events.filter((line) => line.startsWith('info'))).toHaveLength(4)
    const newest = await readFile(join(dir, 'config-backups', status.local[0].name))
    expect(decodeBundle(newest, KEY).bundle.fleet.map((entry) => entry.name)).toEqual(['alpha', 'beta'])
    expect(Buffer.from(newest).includes(WEBHOOK)).toBe(false)
    expect((await stat(join(dir, ALIVE_FILE))).mtimeMs).toBeGreaterThan(0)

    store.corrupt = true
    await expect(backups.run()).rejects.toThrow('off-site copy failed')
    expect((await backups.status()).lastError).toContain('does not match')
    expect(events.at(-1)).toStartWith('error')
  })

  test('a copy that arrived counts, even if old copies cannot be listed', async () => {
    const events: string[] = []
    const store = { ...memoryStore(), list: async () => Promise.reject(new Error('AccessDenied')) }
    const backups = createConfigBackups({ dataDir: await busyDataDir(), settings: { key: KEY, everyHours: 6, keep: 2, offsite: true, offsiteKeep: 2 }, offsite: store, fleet: () => fleet, env, record: (level, text) => void events.push(`${level}: ${text}`), now: () => NOW })
    await backups.run()
    expect(await backups.status()).toMatchObject({ lastError: null, last: { offsite: true } })
    expect(events[0]).toBe('warn: Copied off-site, but old copies could not be removed: AccessDenied')
    expect(events.some((line) => line.startsWith('error'))).toBe(false)
  })

  test('a failed backup leaves no temporary file and waits an hour before the next try', async () => {
    const dir = await busyDataDir()
    const folder = join(dir, 'config-backups')
    // A directory in the way of the finished file makes the last step fail.
    await mkdir(join(folder, backupName(NOW), 'x'), { recursive: true })
    await writeFile(join(folder, `${backupName(NOW - HOUR)}.tmp`), 'cut off')
    let clock = NOW
    const events: string[] = []
    const backups = createConfigBackups({ dataDir: dir, settings: { key: KEY, everyHours: 6, keep: 2, offsite: false, offsiteKeep: 2 }, offsite: null, fleet: () => fleet, env, record: (level) => void events.push(level), now: () => clock })
    for (let i = 0; i < 5; i++, clock += 60_000) await backups.tick()
    expect(events).toEqual(['error'])
    expect((await readdir(folder)).filter((name) => name.endsWith('.sbcfg.tmp'))).toEqual([])
    clock = NOW + HOUR
    await backups.tick()
    expect(events).toEqual(['error', 'info'])
  })
})

describe('end to end', () => {
  test('the CLI backs up, restores offline onto a replacement, and the panel starts with nothing stale', async () => {
    const source = await busyDataDir()
    const target = await tempDir()
    const run = async (args: string[], extra: Record<string, string> = {}) => {
      const proc = Bun.spawn(['bun', 'scripts/config-backup.ts', ...args], { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH!, CONFIG_BACKUP_KEY: KEY, ...extra } })
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      return { out, err, code }
    }
    const exported = await run(['export', '--data-dir', source], { COOLIFY_TOKEN: 'coolify-token-value', BACKUP_S3_BUCKET: 'backups' })
    expect(exported.code).toBe(0)
    const file = exported.out.trim()
    expect(exported.err).toContain('Left out queue.json')
    expect((await stat(file)).mode & 0o077).toBe(0)
    expect((await run(['verify', file])).out).toContain('Every file matches')
    const wrong = await run(['verify', file], { CONFIG_BACKUP_KEY: 'a different passphrase here' })
    expect([wrong.code, wrong.err.trim()]).toEqual([1, 'Wrong CONFIG_BACKUP_KEY for this backup'])
    const envFile = await run(['env', file])
    expect(envFile.out).toContain('COOLIFY_TOKEN=\n')
    expect(envFile.out).not.toContain('coolify-token-value')

    // The replacement Coolify gave the instances new uuids.
    const coolify = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        const parts = new URL(req.url).pathname.replace('/api/v1', '').split('/')
        if (parts[1] === 'services' && !parts[2]) return Response.json([{ uuid: 'new-a', name: 'alpha', docker_compose_raw: "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n" }])
        if (parts[1] === 'servers' && !parts[2]) return Response.json([{ uuid: 'main', name: 'main', ip: 'host.docker.internal', settings: { is_reachable: true, is_usable: true } }])
        if (parts[1] === 'servers' && parts[3] === 'destinations') return Response.json([{ uuid: 'dest' }])
        if (parts[3] === 'envs') return Response.json([])
        if (req.method === 'GET' && parts[1] === 'services') return Response.json({ uuid: parts[2], name: 'alpha' })
        return Response.json([])
      },
    })
    const s3 = fakeS3()
    try {
      const coolifyEnv = { COOLIFY_API_URL: `http://127.0.0.1:${coolify.port}`, COOLIFY_TOKEN: 'tok' }
      const mapFile = join(target, '..', `map-${Date.now()}.json`)
      dirs.push(mapFile)
      const mapped = await run(['map', file, '--out', mapFile], coolifyEnv)
      expect(mapped.err).toContain('alpha: old-a → new-a')
      // Run offline, the CLI knows the instances from their backups. A scheduled backup knows the whole fleet.
      expect(mapped.err).not.toContain('beta')
      const dry = await run(['restore', file, '--data-dir', target, '--map', mapFile])
      expect(dry.out).toContain('Turned off automatic upgrades')
      expect(dry.err).toContain('Nothing was written')
      expect(await readdir(target)).toEqual([])
      const applied = await run(['restore', file, '--data-dir', target, '--map', mapFile, '--apply'])
      expect(applied.code).toBe(0)
      expect(JSON.parse(await readFile(join(target, 'policy.json'), 'utf8'))).toMatchObject({ autoUpgrade: false, canary: 'new-a' })

      const { url, proc: panel } = await startServer({
        DATA_DIR: target, PANEL_PASSWORD: PASSWORD, ...coolifyEnv, DOCKER_SOCKET: '/nonexistent', CHECK_INTERVAL_SECONDS: '1',
        AUTOFIX: 'false', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', INSTANCE_STORAGE: 'local', REGISTRY_URL: `${coolifyEnv.COOLIFY_API_URL}/registry`, GITHUB_API_URL: `${coolifyEnv.COOLIFY_API_URL}/github`,
        CONFIG_BACKUP_KEY: KEY, ...s3.env,
      }, 'ignore')
      try {
        const api = async (method: string, path: string) => {
          const res = await fetch(`${url}/api${path}`, { method, headers: { authorization: `Bearer ${PASSWORD}`, 'content-type': 'application/json' } })
          return { status: res.status, body: (await res.json()) as any }
        }
        expect((await api('GET', '/queue')).body).toEqual([])
        expect((await api('GET', '/policy')).body).toMatchObject({ policy: { autoUpgrade: false, cleanStorage: false, canary: 'new-a' }, rollout: null })
        // The panel marks the directory as in use, so a second restore refuses to write under it.
        await sleep(300)
        const refused = await run(['restore', file, '--data-dir', target, '--apply'])
        expect([refused.code, refused.err.trim()]).toEqual([1, 'The panel is running on this data directory. Stop it first: a restore only runs offline.'])
        const made = await api('POST', '/config-backup')
        expect(made.status).toBe(200)
        expect(made.body.offsite).toBe(true)
        expect([...s3.objects.keys()].filter((key) => key.startsWith(OFFSITE_PREFIX))).toHaveLength(1)
        expect((await api('GET', '/config-backup')).body).toMatchObject({ enabled: true, everyHours: 24, offsite: true, lastError: null })
      } finally {
        panel.kill()
        await panel.exited
      }

      const listed = await run(['offsite', 'list'], s3.env)
      expect(listed.out.trim()).toMatch(/^camberdock-config-.*\.sbcfg$/)
      const fetched = await run(['offsite', 'fetch', 'latest', '--out', join(target, 'fetched.sbcfg')], s3.env)
      expect(fetched.err).toContain('Downloaded and checked')
      const resumed = await run(['resume', '--data-dir', target, '--force'])
      expect(resumed.out).toContain('autoUpgrade')
      expect(JSON.parse(await readFile(join(target, 'policy.json'), 'utf8')).autoUpgrade).toBe(true)
    } finally {
      coolify.stop(true)
      s3.server.stop(true)
    }
  }, 60_000)
})

export type { Bundle }

test('plaintext is explicit, omits credentials, and verifies integrity without a key', async () => {
  const settings = configBackupSettings({ CONFIG_BACKUP_PLAINTEXT: 'true', CONFIG_BACKUP_KEY: KEY })!
  expect(settings.key).toBeNull()
  const bundle = await collect({ dataDir: await busyDataDir(), env, fleet, now: NOW })
  const bytes = encodeBundle(bundle, settings.key)
  expect(bytes.toString()).not.toContain(WEBHOOK)
  const checked = decodeBundle(bytes, null)
  expect(checked.problems).toEqual([])
  expect(checked.bundle.files['api-tokens.json']).toBeUndefined()
  expect(checked.bundle.files['policy.json']).toBeDefined()
  const guide = recoveryGuide(checked.bundle, 'x.sbcfg')
  expect(guide).toContain('- `monitoring.json`: Monitoring checks and notification channels.')
  expect(guide).toContain('- `api-tokens.json`: API tokens (hashes only).')
  expect(() => decodeBundle(bytes, KEY)).toThrow()
  const changed = JSON.parse(bytes.toString())
  changed.bundle.fleet = []
  expect(() => decodeBundle(Buffer.from(JSON.stringify(changed)), null)).toThrow('checksum')
})
