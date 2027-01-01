import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fakeTools, fakeWorld, removeTempDirs, startPanel } from './panel-harness'

afterAll(removeTempDirs)

describe('creating an instance', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => void (panel = await startPanel(world)))
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('rejects bad input before touching Coolify', async () => {
    const input = { name: 'new one', projectUuid: 'p1', apiHost: 'cloud.example.com', siteHost: 'site.example.com' }
    expect((await panel.api('POST', '/instances', { ...input, name: 'x' })).status).toBe(400)
    expect((await panel.api('POST', '/instances', { ...input, siteHost: input.apiHost })).status).toBe(400)
    expect((await panel.api('POST', '/instances', { ...input, apiHost: 'https://cloud.example.com' })).status).toBe(400)
    expect((await panel.api('POST', '/instances', { ...input, backendMemory: 'lots' })).status).toBe(400)
    expect(world.calls).toEqual([])
  })

  test('refuses to create an instance whose R2 keys are not set, and Setup says so', async () => {
    const input = { name: 'new one', projectUuid: 'p1', apiHost: 'cloud.example.com', siteHost: 'site.example.com' }
    const { status, body } = await panel.api('POST', '/instances', input)
    expect(status).toBe(400)
    expect(body.error).toContain('R2_ACCESS_KEY_ID')
    expect(world.calls).toEqual([])
    const checks = (await panel.api('GET', '/doctor')).body
    expect(checks.find((check: any) => check.name === 'New instances')?.state).toBe('fail')
  })

  test('points a new instance at the Coolify team variables instead of copying the keys', async () => {
    Object.assign(world.team, { R2_ACCESS_KEY_ID: 'key-1', R2_SECRET_ACCESS_KEY: 'secret-1', R2_ENDPOINT_URL: 'https://r2.example.com' })
    expect((await panel.api('GET', '/doctor')).body.find((check: any) => check.name === 'New instances')?.state).toBe('ok')
    const { status } = await panel.api('POST', '/instances', { name: 'new one', projectUuid: 'p1', apiHost: 'cloud.example.invalid', siteHost: 'site.example.invalid' })
    expect(status).toBe(202)
    await panel.until((current) => current.jobs[0]?.kind === 'Create' && current.jobs[0].status !== 'running', 20)
    expect(world.envWrites.find((write) => write.uuid === 'new1')?.data).toMatchObject({
      AWS_ACCESS_KEY_ID: '{{team.R2_ACCESS_KEY_ID}}',
      AWS_SECRET_ACCESS_KEY: '{{team.R2_SECRET_ACCESS_KEY}}',
      S3_ENDPOINT_URL: '{{team.R2_ENDPOINT_URL}}',
    })
  }, 30_000)
})

describe('placing instances on a fleet of servers', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  const clones = world.clones
  beforeAll(async () => {
    world.fleet = {
      servers: [
        { uuid: 'local', name: 'main', ip: 'host.docker.internal', is_reachable: true, is_usable: true },
        { uuid: 'far', name: 'edge', ip: '198.51.100.20', is_reachable: true, is_usable: true },
      ],
      resources: { local: [], far: ['svc1'] },
      destinations: { local: ['d-local', 'd-local-2'], far: ['d-far'] },
    }
    world.addService('svc1', 'alpha')
    world.services[0].docker_compose_raw = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n    cpus: 2\n    mem_limit: 2G\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 1G\n"
    Object.assign(world.team, { R2_ACCESS_KEY_ID: 'key-1', R2_SECRET_ACCESS_KEY: 'secret-1', R2_ENDPOINT_URL: 'https://r2.example.com' })
    tools = await fakeTools()
    panel = await startPanel(world, {
      ...tools.env, COOLIFY_SERVER_UUID: 'local', COOLIFY_DESTINATION_UUID: 'panel-dest',
      CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7',
    })
    await panel.until((state) => state.instances[0]?.health.ok)
    expect((await panel.api('PATCH', '/servers/far', { cpus: 8, memory: '32G' })).status).toBe(200)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('refuses a chosen server that cannot take the instance before changing anything', async () => {
    world.calls.length = 0
    const input = { name: 'beta', projectUuid: 'p1', apiHost: 'beta-cloud.example.com', siteHost: 'beta-site.example.com' }
    const unknown = await panel.api('POST', '/instances', { ...input, serverUuid: 'local' })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error).toContain('main cannot take this instance')
    expect((await panel.api('POST', '/instances', { ...input, serverUuid: 'nope' })).body.error).toContain('not one Coolify lists')
    expect(world.calls).toEqual([])
    expect(world.dns.filter((record) => record.name.startsWith('beta-'))).toEqual([])
  })

  test('creates on the best fit with its destination, and points DNS at that server, not the panel', async () => {
    world.calls.length = 0
    const { status } = await panel.api('POST', '/instances', { name: 'beta', projectUuid: 'p1', apiHost: 'beta-cloud.example.com', siteHost: 'beta-site.example.com' })
    expect(status).toBe(202)
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Create' && current.jobs[0].status !== 'running', 20)
    expect(state.jobs[0].log.join('\n')).toContain('Placing it on edge, the best fit')
    expect(world.services.find((service) => service.uuid === 'new1')).toMatchObject({ server_uuid: 'far', destination_uuid: 'd-far' })
    expect(world.dns.filter((record) => record.name.startsWith('beta-')).map((record) => [record.name, record.content])).toEqual([
      ['beta-cloud.example.com', '198.51.100.20'],
      ['beta-site.example.com', '198.51.100.20'],
    ])
  }, 30_000)

  test('a clone stays on the source server and destination, not the panel default', async () => {
    await panel.until((current) => current.instances.find((inst: any) => inst.uuid === 'svc1')?.adminKeyOk === true, 10)
    await writeFile(join(tools.dir, 'env'), '')
    world.calls.length = 0
    await panel.api('POST', '/instances/svc1/clone', { name: 'alpha copy', apiHost: 'copy-cloud.example.com', siteHost: 'copy-site.example.com' })
    await panel.until((current) => current.jobs[0]?.kind === 'Clone' && current.jobs[0].status !== 'running', 30)
    expect(world.calls).toContain('POST /api/v1/services/svc1/clone')
    // The half-made clone is deleted again because it never answers, so the request is what is checked.
    expect(clones).toEqual(['d-far'])
    expect(world.dns.filter((record) => record.name.startsWith('copy-')).map((record) => record.content)).toEqual(['198.51.100.20', '198.51.100.20'])
  }, 40_000)
})

test('fresh installs discover without writes and create local volumes without team keys', async () => {
  const world = fakeWorld()
  world.addService('svc1', 'demo')
  const panel = await startPanel(world, { INSTANCE_STORAGE: '', AUTOFIX: '', BACKUP_HOUR: '', DOCKER_HOST: world.base + '/docker' })
  try {
    const state = await panel.until(s => s.instances.length === 1 && s.instances[0].health.checkedAt)
    expect(state.settings).toMatchObject({ storage: 'local', autofix: false, autoPin: false, dashboardUpdates: false, sizing: 'suggest', fixes: false })
    expect((await panel.api('GET', '/policy')).body.policy.cleanStorage).toBe(false)
    expect(world.calls).toEqual([])
    const input = { name: 'local app', projectUuid: 'p1', apiHost: 'cloud.example.invalid', siteHost: 'site.example.invalid' }
    expect((await panel.api('POST', '/instances', input)).status).toBe(202)
    await panel.until(() => world.envWrites.some(w => w.uuid === 'new1'))
    const compose = world.services.find(s => s.uuid === 'new1')!.docker_compose_raw
    expect(compose).toContain('convex-data:/convex/data')
    expect(compose).not.toContain('S3_')
    expect(world.envWrites[0].data).not.toHaveProperty('AWS_ACCESS_KEY_ID')
  } finally { await panel.stop(); world.server.stop(true) }
}, 20000)

test('a first instance needs only a name: free addresses and a first project', async () => {
  const world = fakeWorld()
  world.projects.length = 0
  const panel = await startPanel(world, { INSTANCE_STORAGE: '', SERVER_IP: '203.0.113.7' })
  try {
    expect((await panel.api('POST', '/instances', { name: 'My first app!', apiHost: '', siteHost: '' })).status).toBe(400)
    expect((await panel.api('POST', '/instances', { name: 'My first app', projectUuid: '', apiHost: 'cloud.example.invalid', siteHost: '' })).status).toBe(400)
    expect(world.calls).toEqual([])
    expect((await panel.api('POST', '/instances', { name: 'My first app' })).status).toBe(202)
    await panel.until(() => world.envWrites.some((write) => write.uuid === 'new1'))
    expect(world.services.find((service) => service.uuid === 'new1')).toMatchObject({
      project_uuid: 'made',
      urls: [{ name: 'backend', url: 'https://my-first-app-api.203-0-113-7.sslip.io:3210,https://my-first-app-site.203-0-113-7.sslip.io:3211' }],
    })
    expect(world.projects.map((project) => project.name)).toEqual(['Convex'])
  } finally {
    await panel.stop()
    world.server.stop(true)
  }
}, 20_000)

test('with several projects, none is picked for you', async () => {
  const world = fakeWorld()
  world.projects.push({ uuid: 'p2', name: 'Other' })
  const panel = await startPanel(world, { INSTANCE_STORAGE: '', SERVER_IP: '203.0.113.7' })
  try {
    expect((await panel.api('POST', '/instances', { name: 'one more' })).body.error).toContain('Pick a Coolify project')
    expect(world.calls).toEqual([])
  } finally {
    await panel.stop()
    world.server.stop(true)
  }
}, 20_000)
