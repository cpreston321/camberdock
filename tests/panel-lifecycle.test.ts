import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { convexExport } from './zip'
import { PASSWORD, fakeTools, fakeWorld, jobById, r2, removeTempDirs, root, sleep, startPanel, tempDir, touch } from './panel-harness'
import { fakeS3 } from './s3'

afterAll(removeTempDirs)

describe('fleet upgrade without Docker', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    world.addService('svc3', 'gamma')
    panel = await startPanel(world)
    await panel.until((state) => state.instances.length === 3 && state.instances.every((instance: any) => instance.health.ok))
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('refuses a second job while one runs, stops at the first failure and returns that instance to its previous tag', async () => {
    expect((await panel.api('POST', '/upgrade', { tag: 'broken', backup: false })).status).toBe(202)
    expect((await panel.api('POST', '/upgrade', { tag: 'x', backup: false })).status).toBe(409)
    const state = await panel.until((current) => current.jobs[0]?.status === 'failed', 40)
    expect(state.jobs[0].log.join('\n')).toContain('alpha: did not come back healthy')
    const tags = Object.fromEntries(world.services.map((service) => [service.name, service.env.CONVEX_TAG]))
    expect(tags).toEqual({ alpha: 'latest', beta: undefined, gamma: undefined })
    expect(world.down.size).toBe(0)
  }, 60_000)
})

describe('surviving a restart', () => {
  const world = fakeWorld()
  afterAll(() => void world.server.stop(true))

  test('a job cut off by a restart is recorded as failed, and an alert goes out', async () => {
    world.addService('svc1', 'alpha')
    const first = await startPanel(world, { ALERT_WEBHOOK_URL: `${world.base}/alert`, HEARTBEAT_URL: `${world.base}/heartbeat`, UPGRADE_WAIT_SECONDS: '120' })
    await first.until((state) => state.instances[0]?.health.ok && world.heartbeats() > 0)
    await first.api('POST', '/upgrade', { tag: 'broken', backup: false })
    await first.until((state) => state.jobs[0]?.log.length > 0)
    await sleep(700)
    await first.stop()

    const second = await startPanel(world, { ALERT_WEBHOOK_URL: `${world.base}/alert` }, first.data)
    const { body } = await second.api('GET', '/state')
    expect(body.jobs[0].status).toBe('failed')
    expect(body.jobs[0].log.at(-1)).toContain('Interrupted')
    await sleep(300)
    expect(world.alerts.some((alert) => alert.text.includes('interrupted by a panel restart'))).toBe(true)
    await second.stop()
  }, 30_000)

  test('a cut off line in the event log does not stop the panel, and a restart lists each event once', async () => {
    const data = await tempDir()
    await writeFile(join(data, 'events.jsonl'), '{"t":1,"level":"info","instance":"alpha","text":"old"}\n{"t":2,"level":"info","inst')
    await writeFile(join(data, 'jobs.json'), JSON.stringify([{ id: 1, kind: 'Upgrade', target: 'alpha', status: 'running', startedAt: 1, log: [] }]))
    const panel = await startPanel(world, {}, data)
    const listed = async (from: typeof panel) => (await from.api('GET', '/state')).body.events.map((event: any) => event.text).filter((text: string) => !text.startsWith('Release '))
    const texts = await listed(panel)
    expect(texts).toEqual(['Upgrade was interrupted by a panel restart.', 'old'])
    // Jobs are saved half a second after a change.
    await sleep(800)
    await panel.stop()
    const second = await startPanel(world, {}, data)
    expect(await listed(second)).toEqual(texts)
    await second.stop()
  }, 30_000)

  test('the health bar keeps its checks across a restart', async () => {
    const data = await tempDir()
    const first = await startPanel(world, {}, data)
    await first.until((state) => state.instances[0]?.history.length >= 3)
    await first.stop()
    const second = await startPanel(world, {}, data)
    const { body } = await second.api('GET', '/state')
    expect(body.instances[0].history.length).toBeGreaterThanOrEqual(3)
    await second.stop()
  }, 30_000)

  test('a rebuild cut off after stopping the old copy puts the old copy back', async () => {
    const data = await tempDir()
    await writeFile(join(data, 'rebuild-in-progress.json'), JSON.stringify({ name: 'alpha', oldUuid: 'svc1', newUuid: 'svc-new' }))
    world.calls.length = 0
    const panel = await startPanel(world, {}, data)
    for (let i = 0; i < 30 && !world.calls.includes('POST /api/v1/services/svc1/start'); i++) await sleep(100)
    expect(world.calls).toContain('DELETE /api/v1/services/svc-new?delete_volumes=true&delete_configurations=true')
    expect(world.calls).toContain('POST /api/v1/services/svc1/start')
    await sleep(200)
    expect(await readFile(join(data, 'rebuild-in-progress.json'), 'utf8').catch(() => 'gone')).toBe('gone')
    await panel.stop()
  })
})

describe('day-to-day management', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    world.services[0].docker_compose_raw = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n    cpus: 2\n    mem_limit: 2G\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 1G\n"
    tools = await fakeTools()
    panel = await startPanel(world, { ...tools.env, DASHBOARD_AUTO_UPDATE: 'true', DASHBOARD_URL: 'http://dash.test' })
    await panel.until((state) => state.instances[0]?.health.ok)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))
  const jobDone = (kind: string) => panel.until((state) => state.jobs[0]?.kind === kind && state.jobs[0].status !== 'running')

  test('the setup check reports what works and what is not set up', async () => {
    const checks = Object.fromEntries(((await panel.api('GET', '/doctor')).body as any[]).map((check) => [check.name, check.state]))
    expect(checks).toMatchObject({ Coolify: 'ok', 'Secrets from Coolify': 'ok', 'Key generator': 'ok', 'Convex CLI': 'ok', 'Docker access': 'warn', 'Cloudflare DNS': 'warn', 'Off-site backups': 'warn', 'Sign-in': 'warn' })
  })

  test('sets, lists and removes Convex environment variables, keeping the value out of the command line', async () => {
    expect((await panel.api('POST', '/instances/svc1/env', { name: 'API_KEY', value: '-secret value' })).status).toBe(200)
    expect((await panel.api('GET', '/instances/svc1/env')).body).toEqual([{ name: 'API_KEY', value: '-secret value' }])
    expect(await tools.calls()).not.toContain('-secret value')
    expect((await panel.api('POST', '/instances/svc1/env', { name: 'bad name', value: 'x' })).status).toBe(400)
    await panel.api('DELETE', '/instances/svc1/env/API_KEY')
    expect((await panel.api('GET', '/instances/svc1/env')).body).toEqual([])
  })

  test('reads variables that span lines, and names the ones Convex keeps secret', async () => {
    const key = '-----BEGIN PRIVATE KEY-----\nabc=\n-----END PRIVATE KEY-----'
    // As convex 1.52.0 prints them.
    await writeFile(join(tools.dir, 'env'), [`JWT_PRIVATE_KEY='${key}'`, `JSON='{\n"a": "b",\nDEBUG=true\n}'`, `BOTH='{\n"a": "it's\\n"\n}'`, 'OPEN="unterminated', "TIS='tis the season", `SAID=it's 'here'`, `QUOTED="it's\\ntwo lines"`, '# STRIPE_KEY=[Secret omitted]', `HASH='a # b'`, 'PLAIN=x=y', ''].join('\n'))
    expect((await panel.api('GET', '/instances/svc1/env')).body).toEqual([
      { name: 'JWT_PRIVATE_KEY', value: key },
      { name: 'JSON', value: `{\n"a": "b",\nDEBUG=true\n}` },
      { name: 'BOTH', value: `{\n"a": "it's\\n"\n}` },
      { name: 'OPEN', value: '"unterminated' },
      { name: 'TIS', value: "'tis the season" },
      { name: 'SAID', value: "it's 'here'" },
      { name: 'QUOTED', value: "it's\ntwo lines" },
      { name: 'STRIPE_KEY', value: '', secret: true },
      { name: 'HASH', value: 'a # b' },
      { name: 'PLAIN', value: 'x=y' },
    ])
    await writeFile(join(tools.dir, 'env'), '')
  })

  test('will not delete an instance while a job is running on it', async () => {
    await writeFile(join(tools.dir, 'hold-svc1'), '')
    await panel.api('POST', '/instances/svc1/backups')
    world.calls.length = 0
    const refused = await panel.api('DELETE', '/instances/svc1', { confirm: 'alpha' })
    await rm(join(tools.dir, 'hold-svc1'))
    expect(refused).toMatchObject({ status: 409, body: { error: 'Wait for Backup of alpha to finish' } })
    expect(world.calls.filter((call) => call.startsWith('DELETE'))).toEqual([])
    const [backup] = (await jobDone('Backup')).jobs
    // Removed again, so the next test sees only its own backup.
    await rm(join(panel.data, 'backups', 'svc1'), { recursive: true })
    expect(backup.status).toBe('done')
  })

  test('takes a backup, lists it, serves it, and restores it only when the name is typed', async () => {
    await panel.api('POST', '/instances/svc1/backups')
    expect((await jobDone('Backup')).jobs[0].status).toBe('done')
    const [entry] = (await panel.api('GET', '/instances/svc1/backups')).body
    expect(entry).toMatchObject({ local: true, offsite: false, size: convexExport().length, kind: 'manual', verified: true, tables: 2, documents: 5 })
    const download = await fetch(`${panel.url}/api/instances/svc1/backups/${entry.name}/download`, { headers: { authorization: `Bearer ${PASSWORD}` } })
    expect(Buffer.from(await download.arrayBuffer()).equals(convexExport())).toBe(true)
    expect((await panel.api('GET', '/instances/svc1/backups/..%2Fserver.ts/download')).status).toBe(404)
    expect((await panel.api('POST', `/instances/svc1/backups/${entry.name}/restore`, { confirm: 'nope' })).status).toBe(400)
    await panel.api('POST', `/instances/svc1/backups/${entry.name}/restore`, { confirm: 'alpha' })
    expect((await jobDone('Restore')).jobs[0].status).toBe('done')
    expect(await tools.calls()).toContain(`import --replace-all -y ${panel.data}/backups/svc1/${entry.name}`)
  })

  test('changes limits in the compose file and rejects values that are not limits', async () => {
    expect((await panel.api('GET', '/instances/svc1/settings')).body.limits).toEqual({ backendCpus: '2', backendMemory: '2G', postgresCpus: '1', postgresMemory: '1G' })
    const limits = { backendCpus: '3', backendMemory: '6G', postgresCpus: '1', postgresMemory: '1G' }
    expect((await panel.api('POST', '/instances/svc1/settings', { name: 'alpha', limits: { ...limits, backendMemory: 'plenty' } })).status).toBe(400)
    world.calls.length = 0
    await panel.api('POST', '/instances/svc1/settings', { name: 'alpha', limits })
    expect((await jobDone('Apply settings')).jobs[0].status).toBe('done')
    expect(world.calls).toEqual(['PATCH /api/v1/services/svc1', 'POST /api/v1/services/svc1/restart'])
  })

  test('runs the nightly backup once the hour has passed and none ran today', async () => {
    const data = await tempDir()
    await writeFile(join(data, 'last-nightly.txt'), '2000-01-01')
    const nightly = await startPanel(world, { ...tools.env, BACKUP_HOUR: '0' }, data)
    const state = await nightly.until((current) => current.jobs[0]?.kind === 'Nightly backup' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect((await nightly.api('GET', '/instances/svc1/backups')).body.length).toBe(1)
    expect((await readFile(join(data, 'last-nightly.txt'), 'utf8')).trim()).toBe(new Date().toISOString().slice(0, 10))
    await nightly.stop()
  })

  test('restarts the chosen instances once during the quiet hour', async () => {
    const hour = new Date().getUTCHours()
    expect((await panel.api('POST', '/policy', { autoUpgrade: true, canary: null, soakHours: 24, quietHour: hour, restarts: [] })).body.error).toContain('Docker access')
    expect((await panel.api('POST', '/policy', { autoUpgrade: false, canary: null, soakHours: 24, quietHour: 24, restarts: [] })).status).toBe(400)
    world.calls.length = 0
    expect((await panel.api('POST', '/policy', { autoUpgrade: false, canary: null, soakHours: 24, quietHour: hour, restarts: ['svc1', 'gone'] })).body.policy.restarts).toEqual(['svc1'])
    expect((await jobDone('Scheduled restart')).jobs[0].status).toBe('done')
    await sleep(2500)
    expect(world.calls.filter((call) => call.endsWith('/restart'))).toEqual(['POST /api/v1/services/svc1/restart'])
    await panel.api('POST', '/policy', { autoUpgrade: false, canary: null, soakHours: 24, quietHour: (hour + 12) % 24, restarts: [] })
  })

  test('a clone gets its own secret and addresses, and is removed again if it never comes up', async () => {
    expect((await panel.api('POST', '/instances/svc1/clone', { name: 'alpha staging', apiHost: 'same.example.com', siteHost: 'same.example.com' })).status).toBe(400)
    world.team.R2_ACCESS_KEY_ID = 'key-1'
    world.services[0].env.AWS_ACCESS_KEY_ID = '{{team.R2_ACCESS_KEY_ID}}'
    await panel.until((current) => current.instances.length > 0, 5)
    await sleep(1500)
    world.calls.length = 0
    await panel.api('POST', '/instances/svc1/clone', { name: 'alpha staging', apiHost: 'cloud-staging.example.invalid', siteHost: 'site-staging.example.invalid' })
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Clone' && current.jobs[0].status !== 'running', 30)
    expect(state.jobs[0].log.join('\n')).toContain('The clone did not come up within 3 seconds. The half-made clone was removed; alpha was not touched')
    expect(world.calls).toEqual(['POST /api/v1/services/svc1/clone', 'PATCH /api/v1/services/clone1', 'PATCH /api/v1/services/clone1/envs/bulk', 'POST /api/v1/services/clone1/start', 'DELETE /api/v1/services/clone1?delete_volumes=true&delete_configurations=true'])
    expect(world.services.map((service) => service.uuid)).toEqual(['svc1'])
    expect(world.envWrites.find((write) => write.uuid === 'clone1')?.data.AWS_ACCESS_KEY_ID).toBe('{{team.R2_ACCESS_KEY_ID}}')
    delete world.services[0].env.AWS_ACCESS_KEY_ID
    expect(await tools.calls()).toContain('export ')
  }, 40_000)

  test('reports storage as unscanned until a scan has run', async () => {
    const { body } = await panel.api('GET', '/storage')
    // alpha keeps its files on local disk in this fake, so it has no bucket folder to identify.
    expect(body).toMatchObject({ scannedAt: null, folders: [], unidentified: [] })
    expect((await panel.api('POST', '/storage/delete', { prefix: 'x/', confirm: 'y/' })).status).toBe(400)
  })

  test('hands out a single-use dashboard link', async () => {
    const { body } = await panel.api('POST', '/instances/svc1/dashboard')
    expect(body.url).toMatch(/^http:\/\/dash\.test\/\?ticket=[0-9a-f]{48}$/)
  })
})

describe('deploying functions from git', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  beforeAll(async () => {
    // A tiny project with no dependencies, packed the way GitHub serves a commit: one top-level folder.
    const src = await tempDir()
    await Bun.$`mkdir -p ${src}/acme-app-abc/server && echo '{"name":"app","version":"1.0.0"}' > ${src}/acme-app-abc/server/package.json && cd ${src}/acme-app-abc/server && bun install --silent`.quiet()
    await Bun.$`tar -czf ${src}/code.tar.gz -C ${src} acme-app-abc`.quiet()
    world.tarball = new Uint8Array(await Bun.file(`${src}/code.tar.gz`).arrayBuffer())
    world.addService('svc1', 'alpha')
    tools = await fakeTools()
    panel = await startPanel(world, { ...tools.env, ALLOW_GIT_DEPLOYS: 'true', GIT_POLL_SECONDS: '1', METRIC_EVERY_SECONDS: '1' })
    await panel.until((state) => state.instances[0]?.health.ok)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))
  const jobDone = (kind: string) => panel.until((state) => state.jobs[0]?.kind === kind && state.jobs[0].status !== 'running', 30)

  test('refuses a repository GitHub does not have, then links one it does', async () => {
    expect((await panel.api('POST', '/instances/svc1/source', { repo: 'acme/missing' })).status).toBe(400)
    expect((await panel.api('POST', '/instances/svc1/source', { repo: '../etc' })).status).toBe(400)
    const { body } = await panel.api('POST', '/instances/svc1/source', { repo: 'https://github.com/acme/app.git', branch: 'main', path: 'server', autoDeploy: false })
    expect(body.code).toMatchObject({ repo: 'acme/app', branch: 'main', path: 'server', live: null, head: { sha: world.head } })
  })

  test('deploys the commit with the project folder, without passing the panel\'s own secrets', async () => {
    await panel.api('POST', '/instances/svc1/deploy', {})
    const state = await jobDone('Deploy functions')
    expect(state.jobs[0].status).toBe('done')
    expect(await readFile(join(tools.dir, 'deploys'), 'utf8')).toContain('"name":"app"')
    const env = await readFile(join(tools.dir, 'deploy-env'), 'utf8')
    expect(env).toContain('CONVEX_SELF_HOSTED_ADMIN_KEY=convex-self-hosted|key-for-')
    expect(env).not.toContain('COOLIFY_TOKEN')
    expect(env).not.toContain(PASSWORD)
    expect(state.instances[0].code.live).toMatchObject({ commit: world.head, ok: true })
  }, 40_000)

  test('will not delete an index unless allowed', async () => {
    await writeFile(join(tools.dir, 'delete-flag'), '1')
    await panel.api('POST', '/instances/svc1/deploy', {})
    const refused = await jobDone('Deploy functions')
    expect(refused.jobs[0].status).toBe('failed')
    expect(refused.jobs[0].log.join('\n')).toContain('would delete 1 index (things.by_name name). Nothing was deployed')
    await panel.api('POST', '/instances/svc1/deploy', { allowIndexDeletes: true })
    expect((await jobDone('Deploy functions')).jobs[0].status).toBe('done')
    await rm(join(tools.dir, 'delete-flag'))
  }, 60_000)

  test('auto-deploy follows a new commit on the branch', async () => {
    await panel.api('POST', '/instances/svc1/source', { repo: 'acme/app', branch: 'main', path: 'server', autoDeploy: true })
    world.head = 'b'.repeat(40)
    const state = await panel.until((current) => current.instances[0].code?.live?.commit === world.head, 40)
    expect(state.jobs[0].log.join('\n')).toContain('New commit on main')
  }, 60_000)

  test('streams state to the page and keeps metric history', async () => {
    const res = await fetch(`${panel.url}/api/stream`, { headers: { authorization: `Bearer ${PASSWORD}` } })
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    const { value } = await reader.read()
    await reader.cancel()
    expect(JSON.parse(value!.replace(/^data: /, '').trim()).instances[0].name).toBe('alpha')
    const { body } = await panel.api('GET', '/instances/svc1/metrics?range=24h')
    expect(body.points.length).toBeGreaterThan(0)
    expect(body.points.at(-1)[1]).toBeGreaterThanOrEqual(0)
  })
})

describe('state files cut off by a full disk or a kill', () => {
  test('a damaged health history is dropped, and damaged rebuild state stops the start by name', async () => {
    const world = fakeWorld()
    const data = await tempDir()
    await writeFile(join(data, 'history.json'), '{"svc1":[1,')
    const panel = await startPanel(world, {}, data)
    expect((await panel.api('GET', '/state')).status).toBe(200)
    await panel.stop()
    for (const name of ['rebuilds.json', 'policy.json']) {
      const broken = await tempDir()
      await writeFile(join(broken, name), '{')
      const proc = Bun.spawn(['bun', join(root, 'server.ts')], { stdout: 'ignore', stderr: 'pipe', env: { PATH: process.env.PATH!, PORT: '0', DASHBOARD_PORT: '0', DATA_DIR: broken, PANEL_PASSWORD: PASSWORD, COOLIFY_API_URL: world.base, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent' } })
      expect(await new Response(proc.stderr).text()).toContain(`${name} is not valid JSON`)
      expect(await proc.exited).not.toBe(0)
    }
    world.server.stop(true)
  }, 30_000)
})

describe('rebuild, undo and clone when a step fails', () => {
  const PREFIX = 'convex-self-hosted-00000000-0000-0000-0000-000000000000/'
  const record = { name: 'alpha', oldUuid: 'old', newUuid: 'svc1', prefix: PREFIX, buckets: ['e'], stoppedAt: Date.now(), startedAt: Date.now(), bytes: 1, objects: 1 }
  const read = (path: string) => readFile(path, 'utf8').catch(() => 'gone')
  // A rebuild waiting for Finish or Undo: svc1 is the new copy, and the old one is in Coolify unless left out.
  const waiting = async (over: { finishing?: boolean; withoutOld?: boolean } = {}) => {
    const world = fakeWorld()
    const s3 = fakeS3()
    const keys = { ...r2, S3_ENDPOINT_URL: s3.env.BACKUP_S3_ENDPOINT_URL }
    world.addService('svc1', 'alpha', keys)
    if (!over.withoutOld) world.addService('old', 'alpha', keys)
    s3.put(`${PREFIX}file`, 'data', Date.now() - 600_000)
    const data = await tempDir()
    await writeFile(join(data, 'rebuilds.json'), JSON.stringify([{ ...record, finishing: over.finishing }]))
    const panel = await startPanel(world, {}, data)
    await panel.until((state) => state.instances[0]?.health.ok)
    const run = async (step: 'finish' | 'undo') => jobById(panel, (await panel.api('POST', `/instances/svc1/rebuild/${step}`, { confirm: 'alpha' })).body.job)
    const uuids = () => world.services.map((service) => service.uuid)
    const stop = async () => void (await panel.stop(), world.server.stop(true), s3.server.stop(true))
    return { world, s3, panel, data, run, uuids, stop }
  }

  test('a Finish that fails on storage takes Undo away with the old copy', async () => {
    const { s3, panel, data, run, uuids, stop } = await waiting()
    s3.state.failDeletes = true
    const job = await run('finish')
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('The old copy is deleted')
    expect(JSON.parse(await read(join(data, 'rebuilds.json')))).toEqual([])
    expect((await panel.api('POST', '/instances/svc1/rebuild/undo', { confirm: 'alpha' })).status).toBe(202)
    await panel.until((state) => state.jobs[0].kind === 'Undo rebuild' && state.jobs[0].status === 'failed')
    expect(uuids()).toEqual(['svc1'])
    await stop()
  }, 30_000)

  test('after a restart between deleting the old copy and saving that, Undo refuses and Finish completes', async () => {
    const { s3, data, run, uuids, stop } = await waiting({ withoutOld: true })
    const refused = await run('undo')
    expect(refused.log.join('\n')).toContain('holds the only data')
    expect(uuids()).toEqual(['svc1'])
    expect((await run('finish')).status).toBe('done')
    expect(s3.objects.size).toBe(0)
    expect(JSON.parse(await read(join(data, 'rebuilds.json')))).toEqual([])
    await stop()
  }, 30_000)

  test('a delete Coolify may still carry out keeps Undo off, and a plain refusal does not', async () => {
    const { world, s3, run, uuids, stop } = await waiting()
    world.undeletable.old = 403
    expect((await run('finish')).status).toBe('failed')
    world.undeletable.old = 500
    expect((await run('finish')).status).toBe('failed')
    delete world.undeletable.old
    expect((await run('undo')).log.join('\n')).toContain('Press Finish again')
    expect(uuids()).toEqual(['svc1', 'old'])
    expect(s3.objects.size).toBe(1)
    await stop()

    const second = await waiting()
    second.world.undeletable.old = 403
    await second.run('finish')
    expect((await second.run('undo')).status).toBe('done')
    expect(second.uuids()).toEqual(['old'])
    await second.stop()
  }, 40_000)

  test('a rebuild recorded before its journal was removed is not rolled back at the next start', async () => {
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    const data = await tempDir()
    await writeFile(join(data, 'rebuilds.json'), JSON.stringify([record]))
    await writeFile(join(data, 'rebuild-in-progress.json'), JSON.stringify({ name: 'alpha', oldUuid: 'old', newUuid: 'svc1' }))
    const panel = await startPanel(world, {}, data)
    for (let i = 0; i < 30 && (await read(join(data, 'rebuild-in-progress.json'))) !== 'gone'; i++) await sleep(100)
    expect(await read(join(data, 'rebuild-in-progress.json'))).toBe('gone')
    expect(world.calls).toEqual([])
    expect(world.services).toHaveLength(1)
    await panel.stop()
    world.server.stop(true)
  }, 30_000)

  test('a new copy that cannot be removed is named, kept in the journal and removed at the next start', async () => {
    const world = fakeWorld()
    const s3 = fakeS3()
    world.addService('svc1', 'alpha', { ...r2, S3_ENDPOINT_URL: s3.env.BACKUP_S3_ENDPOINT_URL })
    s3.put(`${PREFIX}export.zip`, convexExport(), Date.now() + 60_000)
    const tools = await fakeTools()
    await writeFile(join(tools.dir, 'env'), '')
    let panel = await startPanel(world, tools.env)
    await panel.until((state) => state.instances[0]?.health.ok && state.instances[0].adminKeyOk)
    const rebuild = async () => jobById(panel, (await panel.api('POST', '/instances/svc1/rebuild', {})).body.job)
    world.undeletable.clone1 = 500
    const failed = await rebuild()
    expect(failed.log.join('\n')).toContain('Delete service clone1 in Coolify')
    expect(world.calls).toContain('POST /api/v1/services/clone1/stop')
    expect(world.calls).toContain('POST /api/v1/services/svc1/start')
    expect(await read(join(panel.data, 'rebuild-in-progress.json'))).toContain('clone1')

    await panel.until((state) => state.instances.some((instance: any) => instance.uuid === 'svc1' && instance.health.ok))
    expect((await rebuild()).log.join('\n')).toContain('was not cleaned up')

    await panel.stop()
    delete world.undeletable.clone1
    panel = await startPanel(world, tools.env, panel.data)
    for (let i = 0; i < 30 && world.services.length > 1; i++) await sleep(100)
    expect(world.services.map((service) => service.uuid)).toEqual(['svc1'])
    await panel.stop()
    world.server.stop(true)
    s3.server.stop(true)
  }, 60_000)

  test('a rebuild is refused before anything stops when the token may not delete, and on instances without a bucket', async () => {
    const world = fakeWorld()
    const s3 = fakeS3()
    world.addService('svc1', 'alpha', { ...r2, S3_ENDPOINT_URL: s3.env.BACKUP_S3_ENDPOINT_URL })
    world.addService('svc2', 'beta')
    world.tokenCannotDelete = true
    const tools = await fakeTools()
    const panel = await startPanel(world, tools.env)
    await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.health.ok && instance.adminKeyOk))
    const job = await jobById(panel, (await panel.api('POST', '/instances/svc1/rebuild', {})).body.job)
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('the Coolify token may not delete. Nothing was changed.')
    expect(await tools.calls()).not.toContain('export')
    expect(world.calls.filter((call) => /\/(stop|clone)$/.test(call))).toEqual([])

    const { instances } = (await panel.api('GET', '/state')).body
    expect(instances.map((instance: any) => [instance.name, instance.onDisk])).toEqual([['alpha', false], ['beta', true]])
    const refused = await panel.api('POST', '/instances/svc2/rebuild', {})
    expect([refused.status, refused.body.error]).toEqual([400, "beta keeps its files on its server's disk. A rebuild only clears old files out of S3 or R2 buckets."])
    await panel.stop()
    world.server.stop(true)
    s3.server.stop(true)
  }, 40_000)

  test('an export that never ends is given up, and the panel is free again', async () => {
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    await touch(join(tools.dir, 'export-hang'))
    const panel = await startPanel(world, { ...tools.env, EXPORT_LIMIT_MINUTES: '0.01' })
    await panel.until((state) => state.instances[0]?.health.ok && state.instances[0].adminKeyOk)
    const job = await jobById(panel, (await panel.api('POST', '/instances/svc1/backups', {})).body.job)
    expect(job.status).toBe('failed')
    expect(job.log.join('\n')).toContain('Convex did not finish the export within 0.01 minutes')
    await rm(join(tools.dir, 'export-hang'))
    await panel.stop()
    world.server.stop(true)
  }, 40_000)

  test('a failed clone that cannot be removed says so', async () => {
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    const tools = await fakeTools()
    await writeFile(join(tools.dir, 'env'), '')
    const panel = await startPanel(world, tools.env)
    await panel.until((state) => state.instances[0]?.health.ok && state.instances[0].adminKeyOk)
    world.undeletable.clone1 = 500
    const { body } = await panel.api('POST', '/instances/svc1/clone', { name: 'copy', apiHost: 'cloud-copy.example.invalid', siteHost: 'site-copy.example.invalid' })
    const log = (await jobById(panel, body.job)).log.join('\n')
    expect(log).toContain('The half-made clone clone1 could not be removed')
    expect(log).not.toContain('was removed')
    await panel.stop()
    world.server.stop(true)
  }, 40_000)
})
