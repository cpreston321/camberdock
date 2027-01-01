import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { convexExport } from './zip'
import { fakeS3 } from './s3'
import { exportFor, fakeTools, fakeWorld, jobById, removeTempDirs, sleep, startPanel, tempDir, touch } from './panel-harness'

afterAll(removeTempDirs)

describe('backup protection', () => {
  const world = fakeWorld()
  const s3 = fakeS3()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  let first = ''
  const run = async (method: string, path: string, body?: unknown) => {
    const response = await panel.api(method, path, body)
    expect(response.status).toBe(202)
    return jobById(panel, response.body.job)
  }
  const backups = async () => (await panel.api('GET', '/instances/svc1/backups')).body as any[]
  // Same server as the fake instances, under another host name, as a separate backend would be.
  const verifyUrl = `${world.base.replace('127.0.0.1', 'localhost')}/verify`
  const imports = async () => (await tools.calls()).split('\n').filter((line) => line.startsWith('import')).length
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.strictKeys = true
    tools = await fakeTools()
    panel = await startPanel(world, { ...tools.env, ...s3.env, BACKUP_VERIFY_URL: verifyUrl, BACKUP_VERIFY_ADMIN_KEY: 'verify-admin-key' })
    await panel.until((state) => state.instances[0]?.health.ok)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), s3.server.stop(true)))

  test('every backup is read back in full, copied off-site and read back from there too', async () => {
    expect((await run('POST', '/instances/svc1/backups')).status).toBe('done')
    const list = await backups()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ kind: 'manual', verified: true, local: true, offsite: true, offsiteVerified: true, tables: 2, documents: 5, protected: 'Newest checked backup' })
    first = list[0].name
    const manifest = JSON.parse(new TextDecoder().decode(s3.objects.get(`svc1/${first}.json`)!.body))
    expect(manifest).toMatchObject({ sha256: list[0].sha256, instance: 'alpha', tables: { messages: 3, users: 2 } })
  })

  test('a damaged export is thrown away and never listed', async () => {
    await touch(join(tools.dir, 'export-corrupt'))
    const job = await run('POST', '/instances/svc1/backups')
    await rm(join(tools.dir, 'export-corrupt'))
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('failed its check and was discarded')
    expect(await backups()).toHaveLength(1)
  })

  test('an off-site copy that reads back different is removed, and the backup fails', async () => {
    s3.state.corruptReads = true
    const job = await run('POST', '/instances/svc1/backups')
    s3.state.corruptReads = false
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('the off-site copy failed')
    expect([...s3.objects.keys()].filter((key) => key.endsWith('.zip'))).toEqual([`svc1/${first}`])
    expect((await backups()).map((entry) => entry.offsite)).toEqual([false, true])
  })

  test('a restore refuses to start without a safety backup, or from a file that changed', async () => {
    await touch(join(tools.dir, 'export-fail'))
    const blocked = await run('POST', `/instances/svc1/backups/${first}/restore`, { confirm: 'alpha' })
    await rm(join(tools.dir, 'export-fail'))
    expect(blocked.status).toBe('failed')
    expect(blocked.log.join('\n')).toContain('No safety backup could be taken, so nothing was changed')
    expect(await tools.calls()).not.toContain('import')

    const [localOnly] = (await backups()).filter((entry) => !entry.offsite)
    await writeFile(join(panel.data, 'backups', 'svc1', localOnly.name), convexExport(9, 9))
    const tampered = await run('POST', `/instances/svc1/backups/${localOnly.name}/restore`, { confirm: 'alpha' })
    expect(tampered.log.join('\n')).toContain('no longer matches the checksum')
    expect((await backups()).find((entry) => entry.name === localOnly.name)).toMatchObject({ verified: false, problem: expect.stringContaining('checksum') })
    expect(await tools.calls()).not.toContain('import')
  })

  test('a restore takes a safety backup, replaces the data and checks every table afterwards', async () => {
    const job = await run('POST', `/instances/svc1/backups/${first}/restore`, { confirm: 'alpha' })
    expect(job.status).toBe('done')
    const log = job.log.join('\n')
    expect(log).toContain('Checksum matches')
    expect(log).toMatch(/Safety backup .+\.zip taken and checked/)
    expect(log).toContain('all 2 tables hold the same 5 documents')
    expect(await tools.calls()).toContain(`import --replace-all -y ${panel.data}/backups/svc1/${first}`)
    expect((await backups()).some((entry) => entry.kind === 'safety' && entry.protected === 'Undoes the last restore')).toBe(true)
  })

  test('a restore whose result differs from the backup says so, and where the old data is', async () => {
    const instanceUrl = `${world.base}/inst/svc1`
    await writeFile(join(tools.dir, exportFor(instanceUrl)), convexExport(1, 2))
    const job = await run('POST', `/instances/svc1/backups/${first}/restore`, { confirm: 'alpha' })
    await rm(join(tools.dir, exportFor(instanceUrl)))
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toMatch(/does not match the backup \(messages: expected 3, found 1\)\. Safety backup .+ holds what was there before/)
  })

  test('a restore test writes only to the separate test backend, and records the result', async () => {
    const job = await run('POST', `/instances/svc1/backups/${first}/verify`)
    expect(job.status).toBe('done')
    expect(await tools.calls()).toContain(`import --replace-all -y ${panel.data}/backups/svc1/${first} --url ${verifyUrl} --admin-key verify-admin-key`)
    expect((await backups()).find((entry) => entry.name === first).restoreTest).toMatchObject({ ok: true })

    await writeFile(join(tools.dir, exportFor(verifyUrl)), convexExport(3, 1))
    const failed = await run('POST', `/instances/svc1/backups/${first}/verify`)
    await rm(join(tools.dir, exportFor(verifyUrl)))
    expect(failed.status).toBe('failed')
    expect(failed.log.join('\n')).toContain('users: expected 2, found 1')
    expect(failed.log.join('\n')).not.toContain('verify-admin-key')
    expect((await backups()).find((entry) => entry.name === first).restoreTest).toMatchObject({ ok: false })
  })

  test('the protection view reports schedule, retries and the newest good backup', async () => {
    const view = (await panel.api('GET', '/protection')).body
    expect(view.settings).toMatchObject({ retryMinutes: [15, 60, 240], maxAgeHours: 26, verifyTarget: true, offsite: true })
    expect(view.instances[0]).toMatchObject({ name: 'alpha', retry: null, age: { level: 'ok' }, lastGood: { verified: true } })
    expect(view.instances[0].lastRestoreTest.ok).toBe(false)
  })

  test('a restore test refuses a test backend that is an instance under another address or port', async () => {
    const before = await imports()
    world.verify.alsoAccepts = ['convex-self-hosted|key-for-' + 'a'.repeat(64)]
    const job = await run('POST', `/instances/svc1/backups/${first}/verify`)
    world.verify.alsoAccepts = []
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('the test backend accepts the admin key of alpha')
    expect(job.log.join('\n')).not.toContain('verify-admin-key')
    expect(await imports()).toBe(before)
    // Refused, not tested: the backup keeps the result of its last real test.
    expect((await backups()).find((entry) => entry.name === first).restoreTest).toMatchObject({ ok: false, detail: expect.stringContaining('users: expected 2') })
  })

  test('a restore test fails closed when it cannot tell the test backend from an instance', async () => {
    const before = await imports()
    world.down.add('svc1')
    world.verify.otherKeys = 500
    const job = await run('POST', `/instances/svc1/backups/${first}/verify`)
    world.down.delete('svc1')
    world.verify.otherKeys = 401
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('could not prove the test backend is not alpha')
    expect(await imports()).toBe(before)
    await panel.until((state) => state.instances[0]?.health.ok)
    expect((await run('POST', `/instances/svc1/backups/${first}/verify`)).status).toBe('done')
    expect(await imports()).toBe(before + 1)
  })

  test('off-site recovery downloads and checks a plan, and replaces data only on explicit approval', async () => {
    expect((await run('POST', '/instances/svc1/backups')).status).toBe('done')
    const recoverySource = (await backups()).find(entry => entry.verified && entry.offsiteVerified)
    expect(recoverySource).toBeDefined()
    s3.put('gone-1/2026-12-01T03-00-00-000Z.zip', convexExport(), Date.parse('2026-12-01'))
    const folders = (await panel.api('GET', '/protection/offsite')).body
    expect(folders.map((folder: any) => [folder.instance, folder.inFleet])).toEqual([['alpha', true], ['gone-1', false]])
    expect(folders[1].backups[0]).toMatchObject({ checksum: false, tables: null })

    const created = await panel.api('POST', '/protection/recovery', { source: 'svc1', name: recoverySource.name, target: 'svc1' })
    expect(created.status).toBe(202)
    const id = created.body.plan.id
    expect((await jobById(panel, created.body.job)).status).toBe('done')
    const plan = (await panel.api('GET', '/protection/recovery')).body.find((entry: any) => entry.id === id)
    expect(plan).toMatchObject({ status: 'ready', checksum: 'match', sourceInstance: 'alpha', targetName: 'alpha', tables: { messages: 3, users: 2 } })
    expect(await tools.calls()).not.toContain(`recovery/${id}.zip`)

    expect((await panel.api('POST', `/protection/recovery/${id}/approve`, { confirm: 'alpha' })).body.error).toContain('Approve')
    expect((await panel.api('POST', `/protection/recovery/${id}/approve`, { approve: true, confirm: 'beta' })).status).toBe(400)
    const approved = await panel.api('POST', `/protection/recovery/${id}/approve`, { approve: true, confirm: 'alpha' })
    const job = await jobById(panel, approved.body.job)
    expect(job.status).toBe('done')
    expect(job.log.join('\n')).toContain('Approved. The file still matches what was checked.')
    expect(await tools.calls()).toContain(`import --replace-all -y ${panel.data}/recovery/${id}.zip`)
    expect((await readdir(join(panel.data, 'recovery'))).filter((name) => name.endsWith('.zip'))).toEqual([])
    expect((await panel.api('GET', '/protection/recovery')).body.find((entry: any) => entry.id === id).status).toBe('done')
    expect((await panel.api('POST', `/protection/recovery/${id}/approve`, { approve: true, confirm: 'alpha' })).status).toBe(400)
  })

  test('Docker cleanup keeps the stopped container of an instance a recovery plan restores from', async () => {
    const data = await tempDir()
    const source = '0ldsource0001'
    await writeFile(join(data, 'recovery-plans.json'), JSON.stringify([{ id: 'p1', source, sourceInstance: 'old-app', name: '2026-12-01T03-00-00-000Z.zip', target: 'svc1', targetName: 'alpha', createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, status: 'ready' }]))
    world.docker.containers = [{ Id: 'c1', Names: [`/backend-${source}`], Image: 'ghcr.io/convex/convex-backend:latest', ImageID: 'sha256:1', State: 'exited', Created: 1 }]
    const restarted = await startPanel(world, { DOCKER_HOST: `${world.base}/docker` }, data)
    const { body } = await restarted.api('GET', '/upkeep/cleanup')
    world.docker.containers = []
    await restarted.stop()
    expect(body.candidates).toEqual([])
    expect(body.kept).toEqual([expect.objectContaining({ ref: `backend-${source}`, protectedBy: 'Named in recovery plan 2026-12-01T03-00-00-000Z.zip' })])
  }, 30_000)

  test('a backup with no recorded checksum needs that accepted, and a plan can be cancelled', async () => {
    s3.put('gone-1/2026-12-01T03-00-00-000Z.zip', convexExport(), Date.parse('2026-12-01'))
    const created = await panel.api('POST', '/protection/recovery', { source: 'gone-1', name: '2026-12-01T03-00-00-000Z.zip', target: 'svc1' })
    await jobById(panel, created.body.job)
    const id = created.body.plan.id
    expect((await panel.api('GET', '/protection/recovery')).body.find((entry: any) => entry.id === id)).toMatchObject({ status: 'ready', checksum: 'missing', sourceInstance: 'gone-1' })
    expect((await panel.api('POST', `/protection/recovery/${id}/approve`, { approve: true, confirm: 'alpha' })).body.error).toContain('no recorded checksum')
    expect((await panel.api('DELETE', `/protection/recovery/${id}`)).status).toBe(200)
    expect((await panel.api('GET', '/protection/recovery')).body.find((entry: any) => entry.id === id).status).toBe('cancelled')
    expect((await panel.api('POST', '/protection/recovery', { source: '../etc', name: 'x.zip', target: 'svc1' })).status).toBe(400)
  })
})

describe('nightly backups cut off by a restart', () => {
  const world = fakeWorld()
  afterAll(() => world.server.stop(true))

  test('resume only the instances not yet handled, without a separate retry for them', async () => {
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    const tools = await fakeTools()
    const data = await tempDir()
    const today = new Date().toISOString().slice(0, 10)
    const startedAt = Date.now() - 60_000
    await writeFile(join(data, 'last-nightly.txt'), today)
    await writeFile(join(data, 'protection.json'), JSON.stringify({
      retries: { svc2: { attempts: 0, nextAt: 0, lastError: 'export broke', since: startedAt, gaveUp: false } },
      nightly: { key: `backup@${today}`, source: 'regular', startedAt, targets: ['svc1', 'svc2'], pending: ['svc2'] },
    }))
    const panel = await startPanel(world, { ...tools.env, BACKUP_HOUR: '0' }, data)
    try {
      const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Nightly backup' && job.status !== 'running'), 30)
      const job = state.jobs.find((entry: any) => entry.kind === 'Nightly backup')
      expect(job).toMatchObject({ status: 'done', target: '1 instance (resumed)' })
      expect(job.log.join('\n')).toContain('Resuming the nightly backup a panel restart cut off: beta.')
      expect(state.jobs.filter((entry: any) => entry.kind === 'Nightly backup' || entry.kind === 'Backup retry')).toHaveLength(1)
      expect((await panel.api('GET', '/instances/svc1/backups')).body).toHaveLength(0)
      expect((await panel.api('GET', '/instances/svc2/backups')).body).toHaveLength(1)
      const saved = JSON.parse(await readFile(join(data, 'protection.json'), 'utf8'))
      expect(saved.nightly).toBeNull()
      expect(saved.retries.svc2).toBeUndefined()
    } finally {
      await panel.stop()
    }
  }, 60_000)

  test('a run skipped after it started is not resumed', async () => {
    const tools = await fakeTools()
    const data = await tempDir()
    const today = new Date().toISOString().slice(0, 10)
    await writeFile(join(data, 'last-nightly.txt'), today)
    await writeFile(join(data, 'schedule-overrides.json'), JSON.stringify({ skips: [`backup@${today}`], moves: [] }))
    await writeFile(join(data, 'protection.json'), JSON.stringify({ nightly: { key: `backup@${today}`, source: 'regular', startedAt: Date.now() - 60_000, targets: ['svc1'], pending: ['svc1'] } }))
    const panel = await startPanel(world, { ...tools.env, BACKUP_HOUR: '0' }, data)
    try {
      const state = await panel.until((current) => current.events.some((event: any) => /was not resumed because that run was skipped/.test(event.text)), 20)
      expect(state.jobs.some((job: any) => job.kind === 'Nightly backup')).toBe(false)
      expect(JSON.parse(await readFile(join(data, 'protection.json'), 'utf8')).nightly).toBeNull()
    } finally {
      await panel.stop()
    }
  }, 40_000)
})

describe('nightly backups that fail', () => {
  const world = fakeWorld()
  let tools: Awaited<ReturnType<typeof fakeTools>>
  let data = ''
  let panel: Awaited<ReturnType<typeof startPanel>>
  const env = () => ({ ...tools.env, BACKUP_HOUR: '0', BACKUP_RETRY_MINUTES: '0.05,0.05,0.05', BACKUP_MAX_AGE_HOURS: '0.001', ALERT_WEBHOOK_URL: `${world.base}/alert` })
  const retry = async () => (await panel.api('GET', '/protection')).body.instances[0].retry
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    tools = await fakeTools()
    data = await tempDir()
    await writeFile(join(data, 'last-nightly.txt'), '2000-01-01')
    await touch(join(tools.dir, 'export-fail'))
    panel = await startPanel(world, env(), data)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('are retried per instance on a schedule that survives a restart, and alert when backups get old', async () => {
    const nightly = await panel.until((state) => state.jobs.some((job: any) => job.kind === 'Nightly backup' && job.status !== 'running'), 30)
    expect(nightly.jobs.find((job: any) => job.kind === 'Nightly backup').log.join('\n')).toMatch(/export broke\. Trying again at \d\d:\d\d UTC/)
    expect(await retry()).toMatchObject({ attempts: 0, gaveUp: false, lastError: expect.stringContaining('export broke') })

    await panel.until((state) => state.jobs.some((job: any) => job.kind === 'Backup retry' && job.status === 'failed'), 30)
    expect((await retry()).attempts).toBe(1)
    expect(JSON.parse(await readFile(join(data, 'protection.json'), 'utf8')).retries.svc1.attempts).toBe(1)

    await panel.stop()
    await rm(join(tools.dir, 'export-fail'))
    panel = await startPanel(world, env(), data)
    expect((await retry()).attempts).toBe(1)
    const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Backup retry' && job.status === 'done'), 30)
    expect(state.jobs.filter((job: any) => job.kind === 'Nightly backup')).toHaveLength(1)
    expect(await retry()).toBeNull()
    expect(state.events.some((event: any) => event.text === 'Backed up on retry 2.')).toBe(true)
    expect(world.alerts.some((alert) => /No good backup in the \d+ (seconds|minutes) since the panel first saw it/.test(alert.text))).toBe(true)
    await panel.until((current) => current.events.some((event: any) => event.text === 'Backups are current again.'), 15)
  }, 90_000)
})

describe('off-site copies that fail', () => {
  const world = fakeWorld()
  const s3 = fakeS3()
  afterAll(() => void (world.server.stop(true), s3.server.stop(true)))

  test('keep the checked local backup and upload that same file again 15 minutes later, across a restart', async () => {
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    const data = await tempDir()
    const exports = async () => (await tools.calls()).split('\n').filter((line) => line.startsWith('export')).length
    const env = { ...tools.env, ...s3.env, BACKUP_HOUR: '0' }
    await writeFile(join(data, 'last-nightly.txt'), '2000-01-01')
    s3.state.corruptReads = true
    let panel = await startPanel(world, env, data)
    try {
      const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Nightly backup' && job.status !== 'running'), 30)
      const nightly = state.jobs.find((job: any) => job.kind === 'Nightly backup')
      // The export worked, so the nightly run neither fails nor starts a retry series that would export again.
      expect(nightly.status).toBe('done')
      expect(nightly.log.join('\n')).toMatch(/its upload is tried again at \d\d:\d\d UTC without a new export/)
      const view = (await panel.api('GET', '/protection')).body.instances[0]
      expect(view.retry).toBeNull()
      expect(view.lastGood).toMatchObject({ verified: true, offsite: false })
      expect(view.upload).toMatchObject({ attempts: 1, lastError: expect.stringContaining('does not match') })
      expect(view.upload.nextAt - Date.now()).toBeGreaterThan(14 * 60_000)
      expect(await exports()).toBe(1)
      const name = view.upload.name
      expect([...s3.objects.keys()].filter((key) => key.endsWith('.zip'))).toEqual([])
      await panel.stop()

      // Fifteen minutes pass while the panel is down.
      const saved = JSON.parse(await readFile(join(data, 'protection.json'), 'utf8'))
      expect(saved.uploads.svc1.name).toBe(name)
      saved.uploads.svc1.nextAt = Date.now() - 1000
      await writeFile(join(data, 'protection.json'), JSON.stringify(saved))
      s3.state.corruptReads = false
      panel = await startPanel(world, env, data)
      const after = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Off-site copy retry' && job.status !== 'running'), 30)
      expect(after.jobs.find((job: any) => job.kind === 'Off-site copy retry').status).toBe('done')
      expect(await exports()).toBe(1)
      expect([...s3.objects.keys()].filter((key) => key.endsWith('.zip'))).toEqual([`svc1/${name}`])
      const recovered = (await panel.api('GET', '/protection')).body.instances[0]
      expect(recovered.upload).toBeNull()
      expect(recovered.lastOffsite).toBeGreaterThan(0)
      expect(JSON.parse(await readFile(join(data, 'protection.json'), 'utf8')).uploads).toEqual({})
    } finally {
      s3.state.corruptReads = false
      await panel.stop()
    }
  }, 90_000)
})

describe('data-only backups while a full upload waits', () => {
  const world = fakeWorld()
  const s3 = fakeS3()
  afterAll(() => void (world.server.stop(true), s3.server.stop(true)))

  test('neither replace nor clear the waiting full upload, and never push the full backup off the server', async () => {
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    const panel = await startPanel(world, { ...tools.env, ...s3.env, BACKUP_KEEP: '1', UPGRADE_WAIT_SECONDS: '3' })
    const upload = async () => (await panel.api('GET', '/protection')).body.instances[0].upload
    const local = async () => ((await panel.api('GET', '/instances/svc1/backups')).body as any[]).filter((entry) => entry.local).map((entry) => entry.name)
    const partial = async () => {
      const response = await panel.api('POST', '/upgrade', { tag: 'next', uuids: ['svc1'], includeFiles: false })
      expect(response.status).toBe(202)
      return (await jobById(panel, response.body.job)).log.join('\n')
    }
    try {
      await panel.until((state) => state.instances[0]?.health.ok)
      s3.state.corruptReads = true
      const manual = await panel.api('POST', '/instances/svc1/backups')
      expect((await jobById(panel, manual.body.job)).status).toBe('failed')
      const waiting = await upload()
      expect(waiting).toMatchObject({ attempts: 1 })

      expect(await partial()).toContain(`because the full backup ${waiting.name} is still waiting for its own upload`)
      expect(await upload()).toEqual(waiting)
      expect(await local()).toContain(waiting.name)

      s3.state.corruptReads = false
      expect(await partial()).toContain('Copied off the server')
      expect(await upload()).toEqual(waiting)
      expect(await local()).toContain(waiting.name)
      const state = await panel.until(() => true)
      expect(state.events.some((event: any) => event.text === 'Off-site copies work again.')).toBe(false)
    } finally {
      s3.state.corruptReads = false
      await panel.stop()
    }
  }, 90_000)
})

describe('backups more often than nightly', () => {
  const world = fakeWorld()
  afterAll(() => world.server.stop(true))

  test('a recent backup without file storage does not postpone the next full one', async () => {
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    const data = await tempDir()
    const dir = join(data, 'backups', 'svc1')
    await Bun.write(join(dir, 'keep'), '')
    const name = `${new Date().toISOString().replace(/[:.]/g, '-')}.zip`
    await writeFile(join(dir, name), convexExport())
    await writeFile(join(dir, `${name}.json`), JSON.stringify({ version: 1, name, uuid: 'svc1', instance: 'alpha', kind: 'manual', createdAt: Date.now(), includeFiles: false, sha256: 'x', bytes: 1, tables: {}, storageFiles: 0, checkedAt: Date.now() }))
    await writeFile(join(data, 'policy.json'), JSON.stringify({ backupEvery: { svc1: 6 } }))
    const panel = await startPanel(world, tools.env, data)
    try {
      const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Scheduled backup' && job.status !== 'running'), 30)
      expect(state.jobs.find((job: any) => job.kind === 'Scheduled backup').status).toBe('done')
      const view = (await panel.api('GET', '/protection')).body.instances[0]
      expect(view.lastGood.name).not.toBe(name)
      expect(view.age.limitHours).toBe(12)
      expect(view.schedule.nextAt - view.lastGood.time).toBeGreaterThan(5.9 * 3_600_000)
    } finally {
      await panel.stop()
    }
  }, 60_000)
})

describe('backing up more often than nightly', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    const tools = await fakeTools()
    panel = await startPanel(world, tools.env)
    await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.health.ok))
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('backs up the chosen instance on its own, once per interval, and leaves the others to the nightly run', async () => {
    const policy = (await panel.api('GET', '/policy')).body.policy
    const saved = (await panel.api('POST', '/policy', { ...policy, backupEvery: { svc1: 1, gone: 1, svc2: 5 } })).body.policy
    expect(saved.backupEvery).toEqual({ svc1: 1 })
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Scheduled backup' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect(state.jobs[0].target).toBe('alpha')
    const backups = (await panel.api('GET', '/instances/svc1/backups')).body
    expect(backups.length).toBe(1)
    expect(backups[0].kind).toBe('interval')
    await sleep(3500)
    expect((await panel.api('GET', '/instances/svc1/backups')).body.length).toBe(1)
    expect((await panel.api('GET', '/instances/svc2/backups')).body.length).toBe(0)
    const shown = await panel.until((current) => current.instances.find((instance: any) => instance.uuid === 'svc1')?.backup?.lastAt)
    const [alpha, beta] = ['svc1', 'svc2'].map((uuid) => shown.instances.find((instance: any) => instance.uuid === uuid).backup)
    expect(alpha.every).toBe(1)
    expect(alpha.nextAt).toBeGreaterThan(Date.now())
    expect(alpha.nextAt - alpha.lastAt).toBe(3_600_000)
    expect(beta).toMatchObject({ lastAt: null, every: null, nightlyHour: null, nextAt: null, running: false })
    const protection = (await panel.api('GET', '/protection')).body.instances.find((instance: any) => instance.uuid === 'svc1')
    expect(protection.schedule.every).toBe(1)
  }, 30_000)
})

test('the first nightly day is settled on the first start, not again on a restart', async () => {
  const world = fakeWorld()
  const data = await tempDir()
  const saved = () => readFile(join(data, 'last-nightly.txt'), 'utf8')
  await (await startPanel(world, { BACKUP_HOUR: '0' }, data)).stop()
  expect(await saved()).toBe(new Date().toISOString().slice(0, 10))
  await writeFile(join(data, 'last-nightly.txt'), '2000-01-01')
  await (await startPanel(world, { BACKUP_HOUR: 'off' }, data)).stop()
  expect(await saved()).toBe('2000-01-01')
  world.server.stop(true)
}, 30_000)

describe('interrupted downloads, exports and recoveries', () => {
  const world = fakeWorld()
  const s3 = fakeS3()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  const env = () => ({ ...tools.env, ...s3.env })
  const backups = async () => (await panel.api('GET', '/instances/svc1/backups')).body as any[]
  const run = async (path: string, body?: unknown) => jobById(panel, (await panel.api('POST', path, body)).body.job)
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    tools = await fakeTools()
    panel = await startPanel(world, env())
    await panel.until((state) => state.instances[0]?.health.ok)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), s3.server.stop(true)))

  test('a checksum that could not be downloaded is asked for again, not forgotten', async () => {
    await run('/instances/svc1/backups')
    const [{ name }] = await backups()
    const dir = join(panel.data, 'backups', 'svc1')
    await rm(join(dir, name))
    await rm(join(dir, `${name}.json`))
    s3.put(`svc1/${name}`, convexExport(4, 4))

    s3.state.failManifestReads = true
    expect((await run(`/instances/svc1/backups/${name}/restore`, { confirm: 'alpha' })).status).toBe('failed')
    expect((await readdir(dir)).filter((file) => file.endsWith('.zip'))).toEqual([])

    s3.state.failManifestReads = false
    const job = await run(`/instances/svc1/backups/${name}/restore`, { confirm: 'alpha' })
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('no longer matches the checksum')
  }, 30_000)

  test('a recovery that cannot start its job leaves a plan that can be removed', async () => {
    s3.put('gone-1/2026-12-01T03-00-00-000Z.zip', convexExport())
    s3.state.delayManifestReads = 1500
    await touch(join(tools.dir, 'hold-svc1'))
    const recovery = panel.api('POST', '/protection/recovery', { source: 'gone-1', name: '2026-12-01T03-00-00-000Z.zip', target: 'svc1' })
    await sleep(300)
    const backup = await panel.api('POST', '/instances/svc1/backups')
    expect((await recovery).status).toBe(409)
    s3.state.delayManifestReads = 0
    const [plan] = (await panel.api('GET', '/protection/recovery')).body
    expect(plan.status).toBe('failed')
    expect((await panel.api('DELETE', `/protection/recovery/${plan.id}`)).status).toBe(200)
    await rm(join(tools.dir, 'hold-svc1'))
    await jobById(panel, backup.body.job)
  }, 30_000)

  test('an export cut off by a restart never counts as a backup, and is removed', async () => {
    const dir = join(panel.data, 'backups', 'svc1')
    const before = (await backups()).map((entry) => entry.name)
    const files = await readdir(dir).catch(() => [] as string[])
    await touch(join(tools.dir, 'export-hang'))
    await panel.api('POST', '/instances/svc1/backups')
    for (let i = 0; i < 100 && (await readdir(dir).catch(() => [])).length === files.length; i++) await sleep(50)
    expect((await readdir(dir)).length).toBeGreaterThan(files.length)
    expect((await backups()).map((entry) => entry.name)).toEqual(before)
    await panel.stop()
    await rm(join(tools.dir, 'export-hang'))
    panel = await startPanel(world, env(), panel.data)
    expect((await backups()).map((entry) => entry.name)).toEqual(before)
    expect((await readdir(dir)).sort()).toEqual(files.sort())
  }, 30_000)
})
