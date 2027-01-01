import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { transferPolicy } from '../server/fleet/transfer'
import { ProtectionStore } from '../server/backup/store'
import { loadMaintenance, listWindows, addWindow, resetMaintenance, transferWindows, removeWindow } from '../server/services/maintenance'
import type { Policy } from '../shared/contracts'

test('a move and rollback preserve maintenance, schedules and unfinished backups across restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sb-transfer-'))
  try {
    const file = join(dir, 'windows.json')
    await loadMaintenance(file)
    await addWindow({ id: 'w', uuid: 'old', label: 'test', kind: 'once', start: 1, end: 20 })
    const policy: Policy = { autoUpgrade: true, canary: 'old', restarts: ['old','other'], quietHour: 1, soakHours: 1, cleanStorage: false, sizing: 'off', fixes: false, backupEvery: { old: 2, other: 6 } }
    let store = new ProtectionStore(dir)
    store.retries.old = { attempts: 1, nextAt: 3, lastError: 'test', since: 1, gaveUp: false }
    store.nightly = { source: 'regular', key: 'test', targets: ['old','other'], pending: ['old'], startedAt: 1 }
    for (const [from, to] of [['old','new'],['new','old']]) {
      transferPolicy(policy, store, from, to)
      await transferWindows(from, to)
      await store.save()
      store = await new ProtectionStore(dir).load()
      await loadMaintenance(file)
      expect(listWindows()[0].uuid).toBe(to)
      expect(policy.canary).toBe(to)
      expect(policy.restarts).toEqual([to,'other'])
      expect(policy.backupEvery).toEqual({ [to]: 2, other: 6 })
      expect(store.nightly?.pending).toEqual([to])
      expect(store.retries[to].attempts).toBe(1)
      expect(store.retries[from]).toBeUndefined()
    }
  } finally {
    resetMaintenance()
    await rm(dir, { recursive: true, force: true })
  }
})

test('a moved instance starts its backup age limit afresh, since its archives stay under the old UUID', () => {
  const policy: Policy = { autoUpgrade: false, canary: null, restarts: [], quietHour: 1, soakHours: 1, cleanStorage: false, sizing: 'off', fixes: false, backupEvery: {} }
  const store = new ProtectionStore('/unused')
  store.firstSeen.old = 1
  store.alerts.old = 'error'
  const before = Date.now()
  transferPolicy(policy, store, 'old', 'new')
  expect(store.firstSeen.new).toBeGreaterThanOrEqual(before)
  expect(store.firstSeen.old).toBeUndefined()
  expect(store.alerts).toEqual({})
})

test('maintenance windows are replaced whole, and an unreadable file is not loaded as empty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sb-windows-'))
  try {
    const file = join(dir, 'windows.json')
    await loadMaintenance(file)
    await Promise.all(Array.from({ length: 30 }, (_, i) => addWindow({ id: `w${i}`, uuid: 'a', label: 'x'.repeat((i % 7) * 30), kind: 'once', start: 1, end: 20 })).concat(removeWindow('w0') as Promise<any>))
    expect(JSON.parse(await readFile(file, 'utf8'))).toHaveLength(29)
    await rm(file)
    await mkdir(file)
    await expect(loadMaintenance(file)).rejects.toThrow('EISDIR')
  } finally {
    resetMaintenance()
    await rm(dir, { recursive: true, force: true })
  }
})
