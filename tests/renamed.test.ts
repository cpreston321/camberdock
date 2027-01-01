import { afterAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeBundle } from '../server/config-backup/bundle'
import { createConfigBackups, offsiteBackups } from '../server/config-backup/scheduler'
import before from './fixtures/config-backup-before-rename.json'

// What the panel stored while it was called Stackberth has to keep working.
const KEY = 'a passphrase for the fixture'
const dir = await mkdtemp(join(tmpdir(), 'renamed-test-'))
afterAll(() => rm(dir, { recursive: true, force: true }))

test('opens configuration backups made under the old name, and still tells a wrong key', () => {
  const sealed = Buffer.from(before.sealed, 'base64')
  for (const opened of [decodeBundle(sealed, KEY), decodeBundle(Buffer.from(before.plain, 'base64'), null)]) {
    expect(opened.problems).toEqual([])
    expect(opened.bundle.files['policy.json']!.content).toBe('{"quietHour":3}\n')
  }
  expect(() => decodeBundle(sealed, 'another passphrase entirely')).toThrow('Wrong CONFIG_BACKUP_KEY')
})

test('old and new backups are one list by age, here and in the bucket, and the oldest go first', async () => {
  const old = (day: number) => `stackberth-config-2026-12-0${day}T00-00-00-000Z.sbcfg`
  const objects = new Map<string, Uint8Array>([1, 2, 3].map((day) => [`stackberth-config/${old(day)}`, new Uint8Array()]))
  await mkdir(join(dir, 'config-backups'))
  for (const day of [1, 2, 3]) await writeFile(join(dir, 'config-backups', old(day)), '')
  const store = {
    write: async (key: string, data: Uint8Array) => void objects.set(key, data),
    read: async (key: string) => objects.get(key)!,
    list: async (prefix: string) => [...objects.keys()].filter((key) => key.startsWith(prefix)),
    delete: async (key: string) => void objects.delete(key),
  }
  const settings = { key: KEY, everyHours: 6, keep: 2, offsite: true, offsiteKeep: 2 }
  const backups = createConfigBackups({ dataDir: dir, settings, offsite: store, fleet: () => [], env: {}, record: () => {}, now: () => Date.UTC(2026, 11, 26) })
  await backups.run()
  const fresh = 'camberdock-config-2026-12-26T00-00-00-000Z.sbcfg'
  expect((await backups.status()).local.map((file) => file.name)).toEqual([fresh, old(3)])
  expect((await readdir(join(dir, 'config-backups'))).filter((name) => name.endsWith('.sbcfg')).sort()).toEqual([fresh, old(3)])
  expect(await offsiteBackups(store)).toEqual([`camberdock-config/${fresh}`, `stackberth-config/${old(3)}`])
})

test('what a browser saved under the old name moves over once', async () => {
  const fake = (entries: Record<string, string>) => Object.defineProperties({ ...entries } as any, {
    getItem: { value(key: string) { return Object.hasOwn(this, key) ? this[key] : null } },
    setItem: { value(key: string, value: string) { this[key] = value } },
    removeItem: { value(key: string) { delete this[key] } },
  })
  const local = fake({ 'stackberth-mode': 'dark', 'stackberth-heights': 'old', 'camberdock-heights': 'new', other: 'kept' })
  const session = fake({ 'stackberth-password': 'x' })
  const had = (globalThis as any).window
  ;(globalThis as any).window = { localStorage: local, sessionStorage: session }
  try {
    await import('../web/src/renamed')
  } finally {
    if (had === undefined) delete (globalThis as any).window
    else (globalThis as any).window = had
  }
  expect({ ...local }).toEqual({ 'camberdock-mode': 'dark', 'camberdock-heights': 'new', other: 'kept' })
  expect({ ...session }).toEqual({ 'camberdock-password': 'x' })
})
