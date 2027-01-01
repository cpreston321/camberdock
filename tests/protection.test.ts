import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RecoveryPlan } from '../shared/contracts'
import { compareTables, inspectArchive, userTables } from '../server/backup/archive'
import { afterFailure, afterUpload, ageLimitHours, assessAge, dueRetries, dueUploads, isFullBackup, localToDelete, nextBackupAt, nextNightlyAt, offsiteToDelete, pendingToResume, resumeDecision, UPLOAD_RETRY_MS, uploadFailed } from '../server/backup/policy'
import { ProtectionStore, type NightlyRun } from '../server/backup/store'
import { canonicalHostname, parseVerifyUrl, runtimeTargetProblem, staticTargetProblem, type KeyProbe, type KnownBackend } from '../server/backup/target'
import { approvalProblem, RecoveryPlans } from '../server/backup/recovery'
import { convexExport, makeZip } from './zip'

const dirs: string[] = []
const dir = async () => {
  const made = await mkdtemp(join(tmpdir(), 'protection-test-'))
  dirs.push(made)
  return made
}
afterAll(() => Promise.all(dirs.map((made) => rm(made, { recursive: true, force: true }))))
const archive = async (bytes: Uint8Array) => {
  const file = join(await dir(), 'backup.zip')
  await writeFile(file, bytes)
  return inspectArchive(file)
}

describe('archive checks', () => {
  test('reads a Convex export back in full and counts its documents', async () => {
    const report = await archive(convexExport(3, 2))
    expect(report).toMatchObject({ ok: true, entries: 7, storageFiles: 1, problems: [] })
    expect(report.tables).toEqual({ _tables: 2, messages: 3, users: 2, _storage: 1 })
    expect(userTables(report.tables)).toEqual({ messages: 3, users: 2 })
  })

  test('rejects text, a cut-off file, flipped bytes and broken JSON', async () => {
    const good = convexExport()
    expect((await archive(new TextEncoder().encode('backup-bytes\n'))).problems[0]).toContain('not a zip file')
    expect((await archive(good.subarray(0, good.length - 30))).ok).toBe(false)
    const flipped = Buffer.from(good)
    flipped[45] ^= 0xff
    expect((await archive(flipped)).ok).toBe(false)
    const broken = await archive(makeZip({ 'users/documents.jsonl': '{"_id":"u1"}\n{not json\n' }))
    expect(broken.problems[0]).toBe('users/documents.jsonl: line 2 is not valid JSON')
    expect((await archive(makeZip({ '../escape/documents.jsonl': '' }))).problems[0]).toContain('unsafe path')
  })

  test('compares only the tables people write to', () => {
    expect(compareTables({ a: 1, _tables: 3 }, { a: 1, _tables: 9 })).toEqual([])
    expect(compareTables({ a: 1, b: 2 }, { a: 1 })).toEqual(['b: expected 2, found no table'])
  })
})

describe('retries', () => {
  const delays = [15, 60, 240].map((minutes) => minutes * 60_000)

  test('a failed nightly backup is tried again after 15 minutes, 1 hour and 4 hours, then left for a person', () => {
    const first = afterFailure(undefined, 0, 'down', delays, true)
    expect(first).toEqual({ attempts: 0, nextAt: 15 * 60_000, lastError: 'down', since: 0, gaveUp: false })
    const second = afterFailure(first, 1000, 'down', delays, false)
    expect(second.nextAt).toBe(1000 + 3_600_000)
    const third = afterFailure(second, 2000, 'down', delays, false)
    expect(third.nextAt).toBe(2000 + 4 * 3_600_000)
    const last = afterFailure(third, 3000, 'still down', delays, false)
    expect(last).toMatchObject({ attempts: 3, nextAt: null, gaveUp: true, since: 0 })
    expect(afterFailure(last, 86_400_000, 'down', delays, true)).toMatchObject({ attempts: 0, gaveUp: false, since: 86_400_000 })
  })

  test('only retries that are due and not given up run', () => {
    expect(dueRetries({ a: { attempts: 0, nextAt: 10, lastError: '', since: 0, gaveUp: false }, b: { attempts: 0, nextAt: 99, lastError: '', since: 0, gaveUp: false }, c: { attempts: 3, nextAt: null, lastError: '', since: 0, gaveUp: true } }, 50)).toEqual(['a'])
  })
})

describe('retention', () => {
  const name = (day: number) => `2026-12-${String(day).padStart(2, '0')}T03-00-00-000Z.zip`

  test('keeps the newest good backups and never counts a failed one towards them', () => {
    const entries = [1, 2, 3, 4, 5].map((day) => ({ name: name(day), kind: 'nightly' as const, verified: day !== 5 ? true : false }))
    expect(localToDelete(entries, 2, new Set())).toEqual([name(5), name(2), name(1)])
  })

  test('keeps backups needed for rollback, the newest checked one and the newest safety backup', () => {
    const entries = [
      { name: name(1), kind: 'upgrade' as const, verified: true },
      { name: name(2), kind: 'safety' as const, verified: true },
      { name: name(3), kind: 'nightly' as const, verified: null },
      { name: name(4), kind: 'nightly' as const, verified: null },
    ]
    expect(localToDelete(entries, 1, new Set([name(1)]))).toEqual([name(3)])
  })

  test('keeps the newest checked full backup when newer data-only ones fill BACKUP_KEEP', () => {
    const entries = [
      { name: name(1), kind: 'nightly' as const, verified: true, full: true },
      { name: name(2), kind: 'manual' as const, verified: true, full: false },
      { name: name(3), kind: 'upgrade' as const, verified: true, full: false },
      { name: name(4), kind: 'nightly' as const, verified: false, full: true },
    ]
    expect(localToDelete(entries, 1, new Set())).toEqual([name(4), name(2)])
  })

  test('off-site never thins a full copy away in favour of a newer data-only one', () => {
    const now = Date.parse('2026-12-20T12:00:00Z')
    const at = (iso: string) => ({ name: `${iso.replace(/[:.]/g, '-')}.zip`, modified: Date.parse(iso) })
    const objects = [
      { ...at('2026-12-20T11:00:00.000Z'), full: false },
      { ...at('2026-12-20T10:00:00.000Z'), full: false },
      { ...at('2026-12-20T09:00:00.000Z'), full: false },
      { ...at('2026-12-15T22:00:00.000Z'), full: false },
      { ...at('2026-12-15T03:00:00.000Z'), full: true },
      { ...at('2026-12-15T02:00:00.000Z'), full: true },
      { ...at('2026-12-14T23:00:00.000Z'), full: false },
      { ...at('2026-12-14T03:00:00.000Z'), full: true },
      { ...at('2026-12-14T02:00:00.000Z'), full: false },
    ]
    expect(offsiteToDelete(objects, now, 14, new Set())).toEqual([objects[5].name, objects[8].name])
    // Past the retention window only the newest full copy is left, however many data-only ones are newer.
    const late = Date.parse('2027-01-20T12:00:00Z')
    expect(offsiteToDelete(objects, late, 14, new Set())).toEqual(objects.slice(3).filter((object) => object !== objects[4]).map((object) => object.name))
  })

  test('off-site keeps the newest three and anything protected, however old', () => {
    const objects = [1, 2, 3, 4, 5].map((day) => ({ name: name(day), modified: day }))
    expect(offsiteToDelete(objects, 100 * 86_400_000, 14, new Set([name(1)]))).toEqual([name(2)])
  })

  test('off-site thins frequent backups to the newest of each day once they are two days old', () => {
    const hour = 3_600_000
    const now = Date.parse('2026-12-20T12:00:00Z')
    const stamp = (at: number) => `${new Date(at).toISOString().replace(/[:.]/g, '-')}.zip`
    const hourly = Array.from({ length: 96 }, (_, index) => now - index * hour).map((at) => ({ name: stamp(at), modified: at }))
    const gone = new Set(offsiteToDelete(hourly, now, 14, new Set()))
    const kept = hourly.filter((object) => !gone.has(object.name))
    expect(kept.filter((object) => now - object.modified <= 48 * hour).length).toBe(49)
    const older = kept.filter((object) => now - object.modified > 48 * hour)
    // 18 December keeps its newest copy too, but that one is still inside the two days.
    expect(older.map((object) => object.name)).toEqual([stamp(Date.parse('2026-12-17T23:00:00Z')), stamp(Date.parse('2026-12-16T23:00:00Z'))])
    expect(kept.filter((object) => object.name.startsWith('2026-12-18')).length).toBe(12)
  })
})

describe('backup age', () => {
  const base = { lastOffsite: null, firstSeen: 0, offsite: false, stopped: false, maxAgeHours: 26 }
  const hour = 3_600_000
  test('alerts when the newest good backup is older than the limit', () => {
    expect(assessAge({ ...base, lastGood: 0, now: 25 * hour }).level).toBe('ok')
    expect(assessAge({ ...base, lastGood: 0, now: 27 * hour })).toEqual({ level: 'error', text: 'The newest good backup is 27 hours old.' })
  })
  test('gives a new instance time for its first backup, and ignores stopped ones', () => {
    expect(assessAge({ ...base, lastGood: null, now: 2 * hour }).level).toBe('ok')
    expect(assessAge({ ...base, lastGood: null, now: 30 * hour }).level).toBe('error')
    expect(assessAge({ ...base, lastGood: null, stopped: true, now: 300 * hour }).level).toBe('ok')
  })
  test('warns when the off-site copies fall behind', () => {
    expect(assessAge({ ...base, offsite: true, lastGood: 10 * hour, lastOffsite: null, now: 11 * hour }).level).toBe('warn')
    expect(assessAge({ ...base, offsite: true, lastGood: 10 * hour, lastOffsite: 10 * hour, now: 11 * hour }).level).toBe('ok')
  })
})

describe('recovery approval', () => {
  const plan = (change: Partial<RecoveryPlan> = {}): RecoveryPlan => ({
    id: 'p', source: 's', sourceInstance: 'old', name: 'n.zip', target: 't', targetName: 'alpha', createdAt: 0, expiresAt: 1000, status: 'ready', by: null,
    checksum: 'match', sha256: 'x', bytes: 1, tables: {}, storageFiles: 0, problem: null, approvedBy: null, ...change,
  })
  const yes = { approve: true, confirm: 'alpha' }

  test('needs an explicit approval, the exact name and an unexpired, checked plan', () => {
    expect(approvalProblem(plan(), yes, 10)).toBeNull()
    expect(approvalProblem(plan(), { confirm: 'alpha' }, 10)).toContain('Approve')
    expect(approvalProblem(plan(), { approve: true, confirm: 'Alpha' }, 10)).toContain('Type the target')
    expect(approvalProblem(plan(), yes, 2000)).toContain('expired')
    expect(approvalProblem(plan({ status: 'failed' }), yes, 10)).toContain('failed')
    expect(approvalProblem(plan({ checksum: 'mismatch' }), yes, 10)).toContain('does not match')
    expect(approvalProblem(plan({ checksum: 'missing' }), yes, 10)).toContain('no recorded checksum')
    expect(approvalProblem(plan({ checksum: 'missing' }), { ...yes, acceptMissingChecksum: true }, 10)).toBeNull()
    expect(approvalProblem(null, yes, 10)).toBe('No such recovery plan')
  })

  test('a plan cut off by a restart is failed, never left ready', async () => {
    const data = await dir()
    const first = new RecoveryPlans(data)
    await first.load()
    const made = await first.create({ source: 's', sourceInstance: 'old', name: 'n.zip', target: 't', targetName: 'alpha', by: null }, 60)
    await first.update(made.id, { status: 'running' })
    const second = new RecoveryPlans(data)
    await second.load()
    expect(second.get(made.id)).toMatchObject({ status: 'failed', problem: expect.stringContaining('Interrupted') })
  })
})

describe('restore test target', () => {
  const shared = new Set(['convex-self-hosted'])
  const alpha = { name: 'alpha', instanceName: 'convex-self-hosted', addresses: ['https://alpha.example.com', 'https://alpha-site.example.com'] }

  test('compares host names without case, port or trailing dot', () => {
    expect(canonicalHostname('https://Alpha.Example.COM.:8443/x')).toBe('alpha.example.com')
    expect(canonicalHostname('alpha.example.com:3210')).toBe('alpha.example.com')
    for (const url of ['https://ALPHA.example.com', 'http://alpha.example.com:3210', 'https://alpha.example.com./', 'https://alpha-site.example.com'])
      expect(staticTargetProblem(url, 'k', [alpha], shared)).toContain('belongs to alpha')
    expect(staticTargetProblem('https://verify.example.com', 'k', [alpha], shared)).toBeNull()
  })

  test('accepts only a plain http(s) address', () => {
    expect(parseVerifyUrl('https://verify.example.com/')).toEqual({ url: 'https://verify.example.com', hostname: 'verify.example.com' })
    expect(parseVerifyUrl('verify.example.com:3210')).toContain('https:// or http://')
    expect(parseVerifyUrl('ftp://verify.example.com')).toContain('https:// or http://')
    expect(parseVerifyUrl('https://user:pw@verify.example.com')).toContain('user name or password')
    expect(parseVerifyUrl('https://verify.example.com/?to=alpha.example.com')).toContain('query or fragment')
    expect(parseVerifyUrl('not a url')).toContain('not a valid URL')
    expect(staticTargetProblem('', 'k', [], shared)).toBe('BACKUP_VERIFY_URL is not set')
  })

  test('treats a shared instance name as normal, but a fleet name in the test key as a clash', () => {
    expect(staticTargetProblem('https://verify.example.com', 'convex-self-hosted|abc', [alpha], shared)).toBeNull()
    expect(staticTargetProblem('https://verify.example.com', 'shop-prod|abc', [{ ...alpha, instanceName: 'shop-prod' }], shared)).toContain('instance name "shop-prod"')
  })

  const VERIFY = 'https://verify.example.com'
  const backend = (name: string, change: Partial<KnownBackend> = {}): KnownBackend => ({ name, instanceName: 'convex-self-hosted', addresses: [`https://${name}.example.com`], url: `https://${name}.example.com`, key: async () => `key-${name}`, ...change })
  // Each backend accepts only its own key; `answers` overrides what a given url says to a given key.
  const prober = (answers: Record<string, KeyProbe> = {}) => {
    const asked: string[] = []
    const probe = async (url: string, key: string): Promise<KeyProbe> => {
      asked.push(`${url} ${key}`)
      return answers[`${url} ${key}`] ?? answers[url] ?? (url === VERIFY ? (key === 'verify-key' ? 'accepted' : 'rejected') : key === `key-${new URL(url).hostname.split('.')[0]}` ? 'accepted' : 'rejected')
    }
    return { probe, asked }
  }
  const check = (backends: KnownBackend[], answers?: Record<string, KeyProbe>, verifyUrl = VERIFY) =>
    runtimeTargetProblem({ verifyUrl, verifyKey: 'verify-key', backends, sharedNames: shared, probe: prober(answers).probe })

  test('allows a backend that every instance and the test backend tell apart by their keys', async () => {
    expect(await check([backend('alpha'), backend('beta')])).toBeNull()
  })

  test('refuses an alias or other port of an instance: it accepts that instance\'s key', async () => {
    expect(await check([backend('alpha')], { [`${VERIFY} key-alpha`]: 'accepted' })).toContain('accepts the admin key of alpha')
  })

  test('refuses when an instance accepts the test key, including a key equal to its own', async () => {
    expect(await check([backend('alpha')], { 'https://alpha.example.com verify-key': 'accepted' })).toContain('alpha accepts BACKUP_VERIFY_ADMIN_KEY')
    expect(await check([backend('alpha', { key: async () => 'verify-key' })], { 'https://alpha.example.com verify-key': 'rejected' })).toContain('accepts the admin key of alpha')
  })

  test('fails closed when neither side can rule an instance out', async () => {
    const down = { 'https://alpha.example.com': 'unknown' as const }
    // Down but its key is known: the test backend refusing that key is proof enough.
    expect(await check([backend('alpha')], down)).toBeNull()
    expect(await check([backend('alpha', { key: async () => null })], down)).toContain('could not prove the test backend is not alpha')
    expect(await check([backend('alpha', { url: null, key: async () => null })])).toContain('it has no address')
    expect(await check([backend('alpha', { key: async () => { throw new Error('generate_key failed') } })], down)).toContain('could not prove')
    expect(await check([backend('alpha')], { ...down, [`${VERIFY} key-alpha`]: 'unknown' })).toContain('could not prove')
  })

  test('refuses a test backend that does not answer, or does not take its own key', async () => {
    expect(await check([backend('alpha')], { [`${VERIFY} verify-key`]: 'unknown' })).toContain('did not answer the admin key check')
    expect(await check([backend('alpha')], { [`${VERIFY} verify-key`]: 'rejected' })).toContain('did not accept BACKUP_VERIFY_ADMIN_KEY')
  })

  test('runs the address check first, without touching the network', async () => {
    const { probe, asked } = prober()
    expect(await runtimeTargetProblem({ verifyUrl: 'https://ALPHA.example.com:3210', verifyKey: 'verify-key', backends: [backend('alpha')], sharedNames: shared, probe })).toContain('belongs to alpha')
    expect(asked).toEqual([])
  })
})

describe('interrupted nightly runs', () => {
  const run = (change: Partial<NightlyRun> = {}): NightlyRun => ({ key: 'backup@2026-12-19', source: 'regular', startedAt: 1000, targets: ['a', 'b', 'c', 'd'], pending: ['b', 'c', 'd'], ...change })
  const context = { regularDueNow: false, nightlyOn: true, skipped: () => false, movedLater: () => false }

  test('resumes only instances with no good backup since the run started, and forgets deleted ones', () => {
    const facts: Record<string, { exists: boolean; lastGoodAt: number | null }> = { b: { exists: true, lastGoodAt: 1500 }, c: { exists: true, lastGoodAt: 500 }, d: { exists: false, lastGoodAt: null } }
    expect(pendingToResume(run(), (uuid) => facts[uuid])).toEqual({ resume: ['c'], done: ['b'], gone: ['d'] })
  })

  test('respects schedule changes made after the run started', () => {
    expect(resumeDecision(run(), context).action).toBe('resume')
    expect(resumeDecision(run(), { ...context, regularDueNow: true }).action).toBe('drop')
    expect(resumeDecision(run(), { ...context, skipped: (key) => key === 'backup@2026-12-19' }).reason).toBe('that run was skipped')
    expect(resumeDecision(run(), { ...context, movedLater: (key) => key === 'backup@2026-12-19' }).action).toBe('drop')
    expect(resumeDecision(run(), { ...context, nightlyOn: false }).reason).toBe('the nightly backup is now turned off')
    // A moved run is marked skipped as it fires, and a run started by hand ignores BACKUP_HOUR.
    expect(resumeDecision(run({ source: 'moved' }), { ...context, skipped: () => true }).action).toBe('resume')
    expect(resumeDecision(run({ source: 'manual' }), { ...context, nightlyOn: false }).action).toBe('resume')
  })

  test('the pending list survives a restart, and an empty one is not kept', async () => {
    const folder = await dir()
    const store = await new ProtectionStore(folder).load()
    store.nightly = run()
    await store.save()
    expect((await new ProtectionStore(folder).load()).nightly).toEqual(run())
    store.nightly = run({ pending: [] })
    await store.save()
    expect((await new ProtectionStore(folder).load()).nightly).toBeNull()
  })
})

describe('cadence-aware age alerts', () => {
  const hour = 3_600_000
  const base = { lastGood: 0, lastOffsite: null, firstSeen: 0, offsite: false, stopped: false, maxAgeHours: 26 }
  test('an instance backed up every few hours is stale after one missed run, never later than the fleet limit', () => {
    expect(ageLimitHours(26, null)).toBe(26)
    expect(ageLimitHours(26, 1)).toBe(2)
    expect(ageLimitHours(26, 2)).toBe(4)
    expect(ageLimitHours(26, 12)).toBe(24)
    expect(ageLimitHours(10, 12)).toBe(10)
    expect(assessAge({ ...base, every: 2, now: 3 * hour }).level).toBe('ok')
    expect(assessAge({ ...base, every: 2, now: 5 * hour })).toEqual({ level: 'error', text: 'The newest good backup is 5 hours old, and it is due every 2 hours.' })
    expect(assessAge({ ...base, every: null, now: 5 * hour }).level).toBe('ok')
  })
  test('off-site copies fall behind on the same cadence', () => {
    expect(assessAge({ ...base, every: 1, offsite: true, lastGood: 10 * hour, lastOffsite: 7 * hour, now: 10 * hour }).level).toBe('warn')
    expect(assessAge({ ...base, every: 1, offsite: true, lastGood: 10 * hour, lastOffsite: 9 * hour, now: 10 * hour }).level).toBe('ok')
  })
})

describe('next backup time', () => {
  const hour = 3_600_000
  const now = Date.UTC(2026, 11, 19, 10, 30)
  const at = (d: number, h: number) => Date.UTC(2026, 11, d, h)
  const none = { skips: [], moves: [] }

  test('the nightly run is today if its hour is still ahead, tomorrow once it ran', () => {
    expect(nextNightlyAt(14, none, now, false)).toBe(at(19, 14))
    expect(nextNightlyAt(14, none, now, true)).toBe(at(20, 14))
    expect(nextNightlyAt(2, none, now, false)).toBe(now)
    expect(nextNightlyAt(2, { skips: ['backup@2026-12-19'], moves: [] }, now, false)).toBe(at(20, 2))
    expect(nextNightlyAt(null, none, now, false)).toBeNull()
  })
  test('a skipped occurrence is passed over and a moved one counts at its new time', () => {
    expect(nextNightlyAt(2, { skips: ['backup@2026-12-20'], moves: [] }, now, true)).toBe(at(21, 2))
    const moved = { skips: [], moves: [{ task: 'backup' as const, key: 'backup@2026-12-20', at: at(22, 9) }] }
    expect(nextNightlyAt(2, moved, now, true)).toBe(at(21, 2))
    const movedEarlier = { skips: [], moves: [{ task: 'backup' as const, key: 'backup@2026-12-20', at: at(19, 18) }] }
    expect(nextNightlyAt(2, movedEarlier, now, true)).toBe(at(19, 18))
    // With the nightly run off, a moved one-off occurrence still runs.
    expect(nextNightlyAt(null, moved, now, false)).toBe(at(22, 9))
    // Other automations' moves do not count.
    expect(nextNightlyAt(null, { skips: [], moves: [{ task: 'upgrade', key: 'upgrade@2026-12-20', at: at(19, 12) }] }, now, false)).toBeNull()
  })
  test('takes the earliest of the nightly run, the interval and a pending retry', () => {
    const input = { now, stopped: false, nightlyAt: now + 10 * hour, every: null, lastFull: null, intervalTriedAt: null, retry: null }
    expect(nextBackupAt(input)).toBe(now + 10 * hour)
    expect(nextBackupAt({ ...input, every: 2, lastFull: now - hour })).toBe(now + hour)
    expect(nextBackupAt({ ...input, every: 2, lastFull: now - 5 * hour })).toBe(now)
    expect(nextBackupAt({ ...input, every: 2, lastFull: null })).toBe(now)
    // A failed interval backup comes round 15 minutes after it failed, not a full interval after the last success.
    expect(nextBackupAt({ ...input, every: 4, lastFull: now - 5 * hour, intervalTriedAt: now - 4 * hour + 15 * 60_000 })).toBe(now + 15 * 60_000)
    const retry = { attempts: 0, nextAt: now + 30 * 60_000, lastError: 'x', since: now, gaveUp: false }
    expect(nextBackupAt({ ...input, retry })).toBe(now + 30 * 60_000)
    expect(nextBackupAt({ ...input, retry: { ...retry, gaveUp: true, nextAt: null } })).toBe(now + 10 * hour)
    expect(nextBackupAt({ ...input, stopped: true })).toBeNull()
    expect(nextBackupAt({ ...input, nightlyAt: null })).toBeNull()
  })
})

describe('off-site upload retries', () => {
  test('a failed upload comes round every 15 minutes for the same file, and starts over for a newer one', () => {
    const first = uploadFailed(undefined, 'a.zip', 1000, 'bucket down')
    expect(first).toEqual({ name: 'a.zip', attempts: 1, nextAt: 1000 + UPLOAD_RETRY_MS, lastError: 'bucket down', since: 1000 })
    const again = uploadFailed(first, 'a.zip', 5000, 'still down')
    expect(again).toMatchObject({ attempts: 2, nextAt: 5000 + UPLOAD_RETRY_MS, since: 1000 })
    expect(uploadFailed(again, 'b.zip', 9000, 'down')).toMatchObject({ name: 'b.zip', attempts: 1, since: 9000 })
    expect(dueUploads({ x: first, y: again }, 1000 + UPLOAD_RETRY_MS)).toEqual(['x'])
  })
  test('a data-only backup neither replaces nor clears a waiting full upload, and leaves its retry time alone', () => {
    const waiting = uploadFailed(undefined, 'full.zip', 1000, 'bucket down')
    const full = { retry: waiting, full: true }
    expect(afterUpload(full, { name: 'partial.zip', full: false }, 5000, 'still down')).toBe(waiting)
    expect(afterUpload(full, { name: 'partial.zip', full: false }, 5000, null)).toBe(waiting)
    expect(afterUpload(full, { name: 'newer.zip', full: true }, 5000, null)).toBeUndefined()
    expect(afterUpload(full, { name: 'newer.zip', full: true }, 5000, 'down')).toMatchObject({ name: 'newer.zip', attempts: 1, nextAt: 5000 + UPLOAD_RETRY_MS })
    const partial = { retry: uploadFailed(undefined, 'partial.zip', 1000, 'down'), full: false }
    expect(afterUpload(partial, { name: 'later.zip', full: false }, 5000, null)).toBeUndefined()
    expect(afterUpload(partial, { name: 'later.zip', full: false }, 5000, 'down')).toMatchObject({ name: 'later.zip', attempts: 1 })
    expect(afterUpload(undefined, { name: 'a.zip', full: false }, 5000, null)).toBeUndefined()
  })

  test('the waiting upload survives a restart', async () => {
    const made = await dir()
    const store = await new ProtectionStore(made).load()
    store.uploads.svc = uploadFailed(undefined, 'a.zip', 1000, 'down')
    await store.save()
    expect((await new ProtectionStore(made).load()).uploads.svc).toMatchObject({ name: 'a.zip', attempts: 1 })
  })
})

describe('partial exports', () => {
  test('only a checked backup with file storage counts as a full one', () => {
    expect(isFullBackup({ includeFiles: true })).toBe(true)
    expect(isFullBackup({ includeFiles: false })).toBe(false)
    expect(isFullBackup({ includeFiles: true, problem: 'damaged' })).toBe(false)
    expect(isFullBackup(null)).toBe(false)
  })
})

test('unknown off-site copies cannot displace a verified full backup', () => {
  const objects = [
    { name: '2026-12-03', modified: 0, full: null },
    { name: '2026-12-02', modified: 0, full: true },
    { name: '2026-12-01', modified: 0, full: true },
  ]
  expect(offsiteToDelete(objects, 20 * 86_400_000, 14, new Set(), 0)).toEqual(['2026-12-01'])
})

describe('state files written from two places at once', () => {
  test('every save of the protection state and of the recovery plans succeeds', async () => {
    const at = await dir()
    const store = new ProtectionStore(at)
    const plans = new RecoveryPlans(at)
    const saves = [1, 2, 3, 4, 5].flatMap((n) => ((store.firstSeen[`i${n}`] = n), [store.save(), plans.save()]))
    await Promise.all(saves)
    expect(Object.keys((await new ProtectionStore(at).load()).firstSeen)).toHaveLength(5)
  })
})

describe('downloads of recovery plans', () => {
  const input = { source: 'a', sourceInstance: 'a', name: 'n.zip', target: 'b', targetName: 'b', by: null }
  const left = async (at: string) => (await readdir(join(at, 'recovery'))).sort()
  const withDownload = async (plans: RecoveryPlans, status: RecoveryPlan['status']) => {
    const plan = await plans.create(input, 1)
    await writeFile(plans.archive(plan), 'zip')
    await plans.update(plan.id, { status })
    return plan
  }

  test('are removed once a plan expires, is interrupted or drops off the list', async () => {
    const at = await dir()
    await mkdir(join(at, 'recovery'))
    const plans = new RecoveryPlans(at)
    const expiring = await withDownload(plans, 'ready')
    plans.list(Date.now() + 120_000)
    await Bun.sleep(50)
    expect(await left(at)).not.toContain(`${expiring.id}.zip`)

    await withDownload(plans, 'preparing')
    const kept = await withDownload(plans, 'ready')
    await writeFile(join(at, 'recovery', 'orphan-of-it.zip'), 'zip')
    await writeFile(join(at, 'recovery', 'check-0123456789ab.zip'), 'zip')
    await new RecoveryPlans(at).load()
    expect(await left(at)).toEqual([`${kept.id}.zip`, 'check-0123456789ab.zip'].sort())

    const again = new RecoveryPlans(at)
    await again.load()
    for (let i = 0; i < 20; i++) await again.create(input, 1)
    expect(await left(at)).toEqual(['check-0123456789ab.zip'])
  })
})
