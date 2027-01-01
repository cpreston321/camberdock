import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fakeS3 } from './s3'
import { jobById, PASSWORD, fakeTools, fakeWorld, r2, removeTempDirs, sleep, startPanel, tempDir } from './panel-harness'

afterAll(removeTempDirs)

describe('sign-in', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => void (panel = await startPanel(world)))
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('serves what a phone needs to install the panel, and no other file', async () => {
    const manifest = await fetch(`${panel.url}/manifest.webmanifest`)
    expect(manifest.status).toBe(200)
    expect((await manifest.json()).name).toBe('Camberdock')
    const icon = await fetch(`${panel.url}/apple-touch-icon.png`)
    expect(icon.headers.get('content-type')).toContain('image/png')
    for (const path of ['/server.ts', '/../server.ts', '/icon-192.png.bak', '/assets/../../server.ts']) {
      const res = await fetch(`${panel.url}${path}`)
      expect(res.headers.get('content-type')).toContain('text/html')
    }
  })

  test('accepts the password and rejects a wrong one', async () => {
    expect((await panel.api('GET', '/state')).status).toBe(200)
    expect((await panel.api('GET', '/state', undefined, { authorization: 'Bearer nope' })).status).toBe(401)
  })

  test('asking without a password is no guess, so it locks nobody out', async () => {
    for (let i = 0; i < 15; i++) expect((await panel.api('GET', '/state', undefined, i % 2 ? {} : { authorization: 'Bearer ' })).status).toBe(401)
    expect((await panel.api('GET', '/state')).status).toBe(200)
  })

  test('locks out after repeated wrong passwords, including the right one', async () => {
    for (let i = 0; i < 10; i++) await panel.api('GET', '/state', undefined, { authorization: 'Bearer nope' })
    expect((await panel.api('GET', '/state')).status).toBe(429)
  })
})

describe('Cloudflare Access', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let sign: (claims: object, header?: object, key?: CryptoKey) => Promise<string>
  const now = Math.floor(Date.now() / 1000)
  const good = { aud: ['aud-1'], iss: 'https://team.cloudflareaccess.com', exp: now + 600, email: 'me@example.com' }

  beforeAll(async () => {
    const algorithm = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }
    const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify'])
    const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }
    const certs = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json({ keys: [jwk] }) })
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
    sign = async (claims, header = { alg: 'RS256', kid: 'k1' }, key = pair.privateKey) => {
      const signed = `${b64(header)}.${b64(claims)}`
      return `${signed}.${Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, Buffer.from(signed))).toString('base64url')}`
    }
    panel = await startPanel(world, { CF_ACCESS_TEAM_DOMAIN: 'team', CF_ACCESS_AUD: 'aud-1', CF_ACCESS_CERTS_URL: `http://127.0.0.1:${certs.port}` })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  const status = async (headers: Record<string, string>) => (await panel.api('GET', '/state', undefined, headers)).status

  test('accepts a token signed for this application and reports who it is', async () => {
    const res = await panel.api('GET', '/state', undefined, { 'cf-access-jwt-assertion': await sign(good) })
    expect(res.status).toBe(200)
    expect(res.body.user).toBe('me@example.com')
  })

  test('rejects everything else, including the panel password', async () => {
    const other = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])
    expect(await status({})).toBe(401)
    expect(await status({ authorization: `Bearer ${PASSWORD}` })).toBe(401)
    expect(await status({ 'cf-access-jwt-assertion': await sign({ ...good, aud: ['another-app'] }) })).toBe(401)
    expect(await status({ 'cf-access-jwt-assertion': await sign({ ...good, iss: 'https://evil.cloudflareaccess.com' }) })).toBe(401)
    expect(await status({ 'cf-access-jwt-assertion': await sign({ ...good, exp: now - 5 }) })).toBe(401)
    expect(await status({ 'cf-access-jwt-assertion': await sign(good, undefined, other.privateKey) })).toBe(401)
    expect(await status({ 'cf-access-jwt-assertion': await sign(good, { alg: 'none', kid: 'k1' }) })).toBe(401)
  })
})

test('DNS rate limits suspend reads and writes, then retry without a repair', async () => {
  const world = fakeWorld()
  world.rateLimitDns = true
  world.addService('svc1', 'limited', { CONVEX_CLOUD_ORIGIN: 'https://limited.example.com', CONVEX_SITE_ORIGIN: 'https://limited.example.com' })
  world.dns.push({ id: 'ok', zone: 'z1', type: 'A', name: 'limited.example.com', content: '203.0.113.7', proxied: true })
  const panel = await startPanel(world, { AUTOFIX: 'true', CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7' })
  try {
    const warning = (state: any) => state.instances[0]?.issues.find((issue: any) => issue.text.includes('Cloudflare rate limit'))
    const state = await panel.until(warning)
    expect(warning(state).level).toBe('warn')
    expect(warning(state).action).toBeUndefined()
    expect(world.dnsCalls).toBe(1)
    world.rateLimitDns = false
    await sleep(1100)
    expect(world.dnsCalls).toBe(1)
    await panel.until(current => world.dnsCalls > 1 && !warning(current))
    expect(world.dns).toHaveLength(1)
  } finally {
    await panel.stop()
    world.server.stop(true)
  }
}, 15000)

test('stopped development skips wildcard DNS checks and rechecks on start without offering a CNAME repair', async () => {
  const world = fakeWorld()
  world.addService('dev1', 'dev', { CONVEX_CLOUD_ORIGIN: 'https://dev.example.com', CONVEX_SITE_ORIGIN: 'https://site.example.com' })
  world.services[0].status = 'exited'
  world.dns.push({ id: 'wc', zone: 'z1', type: 'CNAME', name: '*.example.com', content: 'external.example.net', proxied: true })
  const panel = await startPanel(world, { CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7' })
  try {
    const stopped = await panel.until(state => state.instances[0]?.stopped && state.instances[0].health.checkedAt)
    expect(stopped.instances[0].issues.some((issue: any) => issue.text.includes('DNS'))).toBe(false)
    expect(world.dnsCalls).toBe(0)
    world.services[0].status = 'running'
    const active = await panel.until(state => !state.instances[0]?.stopped && world.dnsCalls > 0)
    expect(active.instances[0].issues.some((issue: any) => issue.action === 'dns')).toBe(false)
  } finally {
    await panel.stop()
    world.server.stop(true)
  }
}, 15000)

describe('DNS', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const withHosts = (uuid: string, name: string, api: string, site: string) => world.addService(uuid, name, { CONVEX_CLOUD_ORIGIN: `https://${api}`, CONVEX_SITE_ORIGIN: `https://${site}` })
  beforeAll(async () => {
    withHosts('svc1', 'wrong', 'cloud.example.com', 'site.example.com')
    withHosts('svc2', 'conflict', 'cloud.app.example.co.uk', 'site.app.example.co.uk')
    withHosts('svc3', 'wild', 'wild-cloud.example.com', 'wild-site.example.com')
    withHosts('svc4', 'cname', 'cn-cloud.example.com', 'cn-site.example.com')
    world.dns.push(
      { id: 'r1', zone: 'z1', type: 'A', name: 'cloud.example.com', content: '198.51.100.9', proxied: true },
      { id: 'r2', zone: 'z1', type: 'A', name: 'site.example.com', content: '203.0.113.7', proxied: false },
      { id: 'r3', zone: 'z2', type: 'CNAME', name: 'site.app.example.co.uk', content: 'elsewhere.example.net', proxied: true },
    )
    panel = await startPanel(world, { CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  const dnsIssue = (state: any, name: string) => state.instances.find((instance: any) => instance.name === name).issues.find((issue: any) => issue.action === 'dns')

  test('flags a wrong address and a record with the proxy off', async () => {
    const state = await panel.until((current) => Boolean(dnsIssue(current, 'wrong')))
    expect(dnsIssue(state, 'wrong').text).toContain('points at 198.51.100.9')
    expect(dnsIssue(state, 'wrong').text).toContain('is not a proxied record')
  })

  test('repairs both into proxied records at the server', async () => {
    expect((await panel.api('POST', '/instances/svc1/dns')).status).toBe(200)
    expect(world.dns.filter((record) => record.zone === 'z1').map(({ content, proxied }) => ({ content, proxied }))).toEqual([{ content: '203.0.113.7', proxied: true }, { content: '203.0.113.7', proxied: true }])
    expect(dnsIssue((await panel.api('GET', '/state')).body, 'wrong')).toBeUndefined()
  })

  test('accepts a host that resolves through a wildcard, and overrides a wildcard that points elsewhere', async () => {
    world.dns.push({ id: 'w1', zone: 'z1', type: 'A', name: '*.example.com', content: '203.0.113.7', proxied: true })
    const covered = await panel.api('POST', '/instances/svc3/dns')
    expect(covered.body.lines.join(' ')).toContain('covered by the wildcard *.example.com')
    expect(world.dns.some((record) => record.name === 'wild-cloud.example.com')).toBe(false)
    world.dns.find((record) => record.id === 'w1').proxied = false
    expect((await panel.api('POST', '/instances/svc3/dns')).body.lines.join(' ')).toContain('covered by the wildcard *.example.com')
    expect(world.dns.some((record) => record.name === 'wild-cloud.example.com')).toBe(false)
    world.dns.find((record) => record.id === 'w1').content = '198.51.100.1'
    await panel.api('POST', '/instances/svc3/dns')
    expect(world.dns.find((record) => record.name === 'wild-cloud.example.com')).toMatchObject({ type: 'A', content: '203.0.113.7', proxied: true })
    world.dns.splice(world.dns.findIndex((record) => record.id === 'w1'), 1)
  })

  test('finds the zone of a multi-part suffix and leaves a CNAME that points elsewhere alone', async () => {
    const res = await panel.api('POST', '/instances/svc2/dns')
    expect(res.body.lines.join(' ')).toContain('which the panel cannot check. Left as it is')
    expect(world.dns.find((record) => record.name === 'cloud.app.example.co.uk')).toMatchObject({ zone: 'z2', type: 'A', proxied: true })
    expect(world.dns.find((record) => record.id === 'r3').type).toBe('CNAME')
  })

  test('follows a wildcard CNAME to the server and accepts it', async () => {
    world.dns.push({ id: 'c1', zone: 'z1', type: 'CNAME', name: '*.example.com', content: 'origin.example.com', proxied: true }, { id: 'c2', zone: 'z1', type: 'A', name: 'origin.example.com', content: '203.0.113.7', proxied: true })
    world.dns.push({ id: 'txt', zone: 'z1', type: 'TXT', name: 'origin.example.com', content: 'verification', proxied: false })
    const before = world.dns.length
    const res = await panel.api('POST', '/instances/svc4/dns')
    expect(res.body.lines.join(' ')).toContain('covered by the wildcard *.example.com, which leads to 203.0.113.7')
    expect(world.dns.length).toBe(before)
    const state = await panel.api('GET', '/state')
    expect(dnsIssue(state.body, 'cname')).toBeUndefined()
  })
})

describe('updates', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => void (panel = await startPanel(world, { GITHUB_TOKEN: 'ghp_test' })))
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('reads the commit behind latest from the registry', async () => {
    const { body } = await panel.api('POST', '/updates')
    expect(body.latest).toMatchObject({ commit: 'b'.repeat(40), built: '2026-12-17T00:00:00Z' })
  })

  test('an old stopped instance with a retired image name does not hide updates for the others', async () => {
    world.services.unshift({ uuid: 'old1', name: 'old', status: 'exited', docker_compose_raw: "services:\n  backend:\n    image: 'ghcr.io/get-convex/convex-backend:latest'\n", env: {} })
    const own = await startPanel(world)
    try {
      const { body } = await own.api('POST', '/updates')
      expect(body.latest.commit).toBe('b'.repeat(40))
      expect(body.error).toBeNull()
      const old = body.instances.find((inst: any) => inst.uuid === 'old1')
      expect(old).toMatchObject({ updateAvailable: false })
      expect(old.updateProblem).toContain('403 for ghcr.io/get-convex/convex-backend')
      expect(body.instances.filter((inst: any) => inst.uuid !== 'old1').every((inst: any) => inst.updateProblem === null)).toBe(true)
    } finally {
      world.services.shift()
      await own.stop()
    }
  })

  test('says so when the registry cannot be asked, and keeps the last answer', async () => {
    world.registryDown = true
    const { body } = await panel.api('POST', '/updates')
    expect(body.error).toContain('503')
    expect(body.latest.commit).toBe('b'.repeat(40))
    expect(body.instances.every((inst: any) => inst.updateProblem.includes('503'))).toBe(true)
    world.registryDown = false
    const again = await panel.api('POST', '/updates')
    expect(again.body.error).toBeNull()
    expect(again.body.instances.every((inst: any) => inst.updateProblem === null)).toBe(true)
  })

  test('returns the commits since a given one, newest first, marking backend changes', async () => {
    const { body } = await panel.api('GET', `/changelog?from=${'a'.repeat(40)}`)
    expect(body.total).toBe(3)
    expect(world.compareAuth).toBe('Bearer ghp_test')
    expect(body.commits.map((commit: any) => [commit.title, commit.notable])).toEqual([
      ['dashboard: self-hosted login copy', false],
      ['Fix a panic in the search index flusher', true],
      ['dashboard: tweak a button', false],
    ])
    expect((await panel.api('GET', '/changelog?from=not-a-commit')).status).toBe(400)
  })
})

describe('a quiet fleet', () => {
  test('is probed every check but read from Coolify rarely, and one stopped there meanwhile is not restarted', async () => {
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    for (const service of world.services) service.status = 'running:healthy'
    const panel = await startPanel(world, { COOLIFY_REFRESH_SECONDS: '3600', AUTOFIX: 'true', FAILS_BEFORE_RESTART: '1' })
    try {
      const first = await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.health.ok))
      await sleep(1500)
      const reads = world.listReads()
      const later = await panel.until((state) => state.instances[0].health.checkedAt > first.instances[0].health.checkedAt + 3000)
      expect(later.instances.every((instance: any) => instance.health.ok)).toBe(true)
      expect(world.listReads()).toBe(reads)

      world.services[0].status = 'exited'
      world.down.add('svc1')
      await panel.until((state) => state.instances.find((instance: any) => instance.name === 'alpha').stopped)
      expect(world.calls).not.toContain('POST /api/v1/services/svc1/restart')

      world.down.add('svc2')
      await panel.until((state) => state.events.some((event: any) => event.instance === 'beta' && /Restarted it automatically/.test(event.text)))
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 60_000)
})

describe('jobs side by side', () => {
  test('a job holds its own instance, and work on the whole fleet waits for all of them', async () => {
    const world = fakeWorld()
    const tools = await fakeTools()
    for (const n of [1, 2, 3, 4]) world.addService(`svc${n}`, `inst${n}`)
    const hold = (n: number) => join(tools.dir, `hold-svc${n}`)
    await Promise.all([1, 2, 3].map((n) => writeFile(hold(n), '')))
    const panel = await startPanel(world, tools.env)
    const backup = async (n: number) => (await panel.api('POST', `/instances/svc${n}/backups`)).status
    const running = (state: any) => state.jobs.filter((job: any) => job.status === 'running').map((job: any) => job.target).sort()
    try {
      await panel.until((state) => state.instances.length === 4 && state.instances.every((instance: any) => instance.health.ok))
      expect(await Promise.all([backup(1), backup(2)])).toEqual([202, 202])
      const state = await panel.until((current) => running(current).length === 2)
      expect(running(state)).toEqual(['inst1', 'inst2'])
      expect(new Set(state.jobs.map((job: any) => job.id)).size).toBe(2)

      expect(await backup(1)).toBe(409)
      expect((await panel.api('POST', '/storage/scan')).status).toBe(409)
      expect((await panel.api('POST', '/upgrade', { tag: 'x', backup: false })).status).toBe(409)
      const rows = (await panel.api('GET', '/protection')).body.instances
      expect(rows.map((row: any) => [row.name, row.busy])).toEqual([['inst1', 'Backup'], ['inst2', 'Backup'], ['inst3', null], ['inst4', null]])

      expect(await backup(3)).toBe(202)
      expect(await backup(4)).toBe(409)

      await rm(hold(2))
      await panel.until((current) => running(current).join() === 'inst1,inst3')
      expect(await backup(4)).toBe(202)
      await Promise.all([rm(hold(1)), rm(hold(3))])
      const done = await panel.until((current) => !running(current).length)
      expect(done.jobs.map((job: any) => job.status)).toEqual(['done', 'done', 'done', 'done'])
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 60_000)
})

describe('fixing known problems on its own', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'uploads', r2)
    world.services[0].docker_compose_raw = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:latest'\n    environment:\n      - AWS_REGION=us-east-1\n  postgres:\n    image: 'postgres:17-alpine'\n"
    world.services[0].logs = `${new Date().toISOString()} ERROR common::errors: service error: unhandled error (InvalidPart): All non-trailing parts must have the same length.`
    world.addService('svc2', 'unlisted', { CONVEX_CLOUD_ORIGIN: 'https://new-cloud.example.com', CONVEX_SITE_ORIGIN: 'https://new-site.example.com' })
    panel = await startPanel(world, { AUTOFIX: 'true', LOG_CHECK_SECONDS: '1', CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('adds the R2 setting as soon as uploads fail, without being asked', async () => {
    const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Automatic R2 fix' && job.status !== 'running'), 30)
    expect(state.jobs.find((job: any) => job.kind === 'Automatic R2 fix').status).toBe('done')
    expect(world.services[0].docker_compose_raw).toContain('STORAGE_MAX_INTERMEDIATE_PART_SIZE=5242880')
  }, 40_000)

  test('creates missing DNS records, and says so', async () => {
    const state = await panel.until((current) => current.events.some((event: any) => event.text.startsWith('Fixed DNS automatically')), 30)
    expect(world.dns.filter((record) => record.name.startsWith('new-')).map((record) => [record.name, record.content])).toEqual([
      ['new-cloud.example.com', '203.0.113.7'],
      ['new-site.example.com', '203.0.113.7'],
    ])
    expect(state.events.find((event: any) => event.text.startsWith('Fixed DNS automatically')).instance).toBe('unlisted')
  }, 40_000)

  test('turning it off leaves problems for you', async () => {
    const { body } = await panel.api('GET', '/policy')
    expect(body.policy.fixes).toBe(true)
    expect((await panel.api('POST', '/policy', { ...body.policy, fixes: false })).status).toBe(200)
    world.addService('svc3', 'later', { CONVEX_CLOUD_ORIGIN: 'https://later-cloud.example.com', CONVEX_SITE_ORIGIN: 'https://later-site.example.com' })
    const state = await panel.until((current) => current.instances.find((instance: any) => instance.name === 'later')?.issues.some((issue: any) => issue.action === 'dns'), 30)
    const issue = state.instances.find((instance: any) => instance.name === 'later').issues.find((item: any) => item.action === 'dns')
    expect(issue.fix).not.toContain('automatically')
    expect(world.dns.some((record) => record.name.startsWith('later-'))).toBe(false)
  }, 40_000)
})

describe('sizing an instance to what it uses', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const limited = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:${CONVEX_TAG:-latest}'\n    cpus: 2\n    mem_limit: 1G\n    memswap_limit: 1G\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 512M\n    memswap_limit: 512M\n"
  beforeAll(async () => {
    for (const [uuid, name] of [['svc1', 'suggested'], ['svc2', 'automatic']]) {
      world.addService(uuid, name)
      world.services.at(-1).docker_compose_raw = limited
      world.docker.memory[`backend-${uuid}`] = 0.95 * 1024 ** 3
    }
    const data = await tempDir()
    await writeFile(join(data, 'sizing.json'), JSON.stringify({ modes: { svc2: 'auto' }, state: {} }))
    panel = await startPanel(world, { DOCKER_HOST: `tcp://127.0.0.1:${world.server.port}/docker`, METRIC_EVERY_SECONDS: '1', CHECK_INTERVAL_SECONDS: '1', UPGRADE_WAIT_SECONDS: '6' }, data)
    await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.parts?.backend))
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('reads each container on its own', async () => {
    const { body } = await panel.api('GET', '/state')
    const backend = body.instances[0].parts.backend
    expect(backend.working).toBe(0.95 * 1024 ** 3)
    expect(body.instances[0].parts.postgres.working).toBe(100 * 1024 ** 2)
  })

  test('raises the limit only for an instance opted into automatic sizing', async () => {
    const state = await panel.until((current) => current.jobs.some((job: any) => job.kind === 'Automatic resize' && job.status !== 'running'), 40)
    expect(state.jobs.find((job: any) => job.kind === 'Automatic resize').status).toBe('done')
    expect(world.services[1].docker_compose_raw).toContain('mem_limit: 1536M')
    expect(world.services[1].docker_compose_raw).toContain('mem_limit: 512M')
    expect(state.events.some((event: any) => event.text.startsWith('Resized automatically: Backend memory 1 GB to 1.5 GB'))).toBe(true)
  }, 60_000)

  test('set to suggest, it only suggests, and applies the suggestion when asked', async () => {
    const state = await panel.until((current) => current.instances.find((instance: any) => instance.uuid === 'svc1')?.issues.some((issue: any) => issue.action === 'resize'), 30)
    const suggested = state.instances.find((instance: any) => instance.uuid === 'svc1')
    expect(suggested.sizing.mode).toBe('suggest')
    expect(world.services[0].docker_compose_raw).toContain('mem_limit: 1G')
    await panel.until((current) => !current.jobs.some((job: any) => job.status === 'running'), 30)
    expect((await panel.api('POST', '/instances/svc1/resize')).status).toBe(202)
    await panel.until((current) => current.jobs[0]?.kind === 'Resize' && current.jobs[0]?.status === 'done', 40)
    expect(world.services[0].docker_compose_raw).toContain('mem_limit: 1536M')
  }, 90_000)

  test('turning sizing off removes the suggestion', async () => {
    world.docker.memory['backend-svc1'] = 1.45 * 1024 ** 3
    expect((await panel.api('POST', '/instances/svc1/sizing', { mode: 'off' })).status).toBe(200)
    const { body } = await panel.api('GET', '/state')
    const off = body.instances.find((instance: any) => instance.uuid === 'svc1')
    expect(off.sizing.mode).toBe('off')
    expect(off.issues.some((issue: any) => issue.action === 'resize')).toBe(false)
    expect((await panel.api('POST', '/instances/svc1/sizing', { mode: 'sideways' })).status).toBe(400)
  })
})

describe('a limit changed by hand after running out of memory', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let data: string
  beforeAll(async () => {
    world.addService('svc1', 'oomed')
    world.services[0].docker_compose_raw = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:latest'\n    cpus: 2\n    mem_limit: 4G\n  postgres:\n    image: 'postgres:17-alpine'\n    cpus: 1\n    mem_limit: 1G\n"
    data = await tempDir()
    await writeFile(join(data, 'sizing.json'), JSON.stringify({ modes: {}, state: { svc1: { lastChange: 0, changes: [], started: {}, oom: { backend: true, postgres: true } } } }))
    panel = await startPanel(world, { DOCKER_HOST: `tcp://127.0.0.1:${world.server.port}/docker`, CHECK_INTERVAL_SECONDS: '1', UPGRADE_WAIT_SECONDS: '6' }, data)
    await panel.until((state) => state.instances[0]?.sizing?.plan)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('forgets it for the part that changed, and drops the suggestion made for the old limit', async () => {
    const limits = { backendCpus: '2', backendMemory: '8G', postgresCpus: '1', postgresMemory: '1G' }
    expect((await panel.api('POST', '/instances/svc1/settings', { limits })).status).toBe(202)
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Apply settings' && current.jobs[0]?.status === 'done', 40)
    expect(state.instances[0].sizing.plan?.changes.some((change: any) => change.part === 'backend') ?? false).toBe(false)
    expect(JSON.parse(await readFile(join(data, 'sizing.json'), 'utf8')).state.svc1.oom).toEqual({ postgres: true })
  }, 60_000)
})

describe('an instance stopped on purpose', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'running one')
    world.addService('svc2', 'stopped one')
    world.services[1].status = 'exited'
    world.down.add('svc2')
    panel = await startPanel(world, { AUTOFIX: 'true', FAILS_BEFORE_RESTART: '1', UPGRADE_WAIT_SECONDS: '3' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('is never restarted, upgraded or counted as down', async () => {
    const state = await panel.until((current) => current.instances.length === 2 && current.instances[0].health.ok)
    await sleep(3500)
    await panel.api('POST', '/upgrade', { tag: 'next', backup: false })
    const after = await panel.until((current) => current.jobs[0]?.status === 'done', 30)
    expect(after.jobs[0].log.join('\n')).toContain('stopped one: skipped because it is stopped in Coolify')
    expect(world.calls.filter((call) => call.includes('svc2'))).toEqual([])
    const stopped = after.instances.find((instance: any) => instance.name === 'stopped one')
    expect(stopped).toMatchObject({ stopped: true })
    expect(stopped.issues.filter((issue: any) => issue.level === 'error' && issue.text.includes('answering'))).toEqual([])
    expect(state.instances.length).toBe(2)
  }, 60_000)
})

describe('a Coolify that lists services the way the real one does', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    // The real list carries no compose file, only the sub-applications with their image and addresses.
    const service = world.services[0]
    service.applications = [{ name: 'backend', image: 'ghcr.io/convex/convex-backend:latest', fqdn: `${world.base}/inst/svc1,${world.base}/inst/svc1/site` }]
    service.detailCompose = service.docker_compose_raw
    delete service.docker_compose_raw
    delete service.env.CONVEX_CLOUD_ORIGIN
    delete service.env.CONVEX_SITE_ORIGIN
    panel = await startPanel(world)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('finds the instance by its image and takes its addresses from Coolify', async () => {
    const state = await panel.until((current) => current.instances[0]?.health.ok)
    expect(state.instances[0]).toMatchObject({ name: 'alpha', url: `${world.base}/inst/svc1`, siteUrl: `${world.base}/inst/svc1/site`, tag: 'latest' })
  }, 20_000)

  test('says so when the token cannot read sensitive values', async () => {
    world.hideSensitive = true
    const state = await panel.until((current) => current.instances[0]?.issues.some((issue: any) => issue.text.includes('hiding')))
    expect(state.instances[0].issues.find((issue: any) => issue.text.includes('hiding')).fix).toContain('read:sensitive')
    const checks = (await panel.api('GET', '/doctor')).body as any[]
    expect(checks.find((check) => check.name === 'Secrets from Coolify')).toMatchObject({ state: 'fail' })
  })
})

describe('reading backend logs', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const stuck = Array(4).fill('ERROR common::errors: Caught out_of_retention error: SearchAndVectorBootstrapWorker died: Index snapshot timestamp out of optimistic leader retention window: 1 < 2').join('\n')
  const rejected = '\x1b[31mERROR\x1b[0m common::errors: service error: unhandled error (InvalidPart): Error { code: "InvalidPart", message: "All non-trailing parts must have the same length." }'
  beforeAll(async () => {
    world.addService('svc1', 'broken', r2)
    world.addService('svc2', 'quiet', r2)
    world.services[0].docker_compose_raw = "services:\n  backend:\n    image: 'ghcr.io/convex/convex-backend:latest'\n    environment:\n      - AWS_REGION=us-east-1\n  postgres:\n    image: 'postgres:17-alpine'\n"
    const now = () => new Date().toISOString()
    const old = '2026-01-01T00:00:00.000000Z ERROR common::errors: Caught error: InvalidPart: non-trailing parts must have the same length'
    // An old error outside the window must not count, and lines without a timestamp belong to the line above.
    world.services[1].logs = `${old}\n  continuation of the old line: Export failed`
    world.services[0].logs = `${stuck.split('\n').map((line) => `${now()} ${line}`).join('\n')}\n${now()} ${rejected}`
    panel = await startPanel(world, { LOG_CHECK_SECONDS: '1', ALERT_WEBHOOK_URL: `${world.base}/alert` })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))
  const issues = (state: any, name: string) => state.instances.find((instance: any) => instance.name === name).issues

  test('turns stuck search indexes and rejected R2 uploads into problems, and alerts on them', async () => {
    const state = await panel.until((current) => issues(current, 'broken')?.length >= 2)
    const texts = issues(state, 'broken').map((issue: any) => issue.text)
    expect(texts).toContain('Search and vector indexes cannot load, so every search query fails.')
    expect(issues(state, 'broken').find((issue: any) => issue.text.startsWith('Cloudflare R2 is rejecting'))).toMatchObject({ level: 'error', action: 'r2fix' })
    expect(issues(state, 'quiet').find((issue: any) => issue.action === 'r2fix')).toMatchObject({ level: 'warn', text: 'Cloudflare R2 will reject this instance\'s larger uploads.' })
    expect(issues(state, 'quiet').some((issue: any) => issue.text.startsWith('Search'))).toBe(false)
    await sleep(300)
    expect(world.alerts.map((alert) => alert.text)).toEqual(expect.arrayContaining([expect.stringContaining('Search and vector indexes cannot load')]))
  })

  test('the R2 fix adds the setting to the backend and restarts it', async () => {
    world.calls.length = 0
    await panel.api('POST', '/instances/svc1/r2-fix')
    const state = await panel.until((current) => current.jobs[0]?.kind === 'R2 upload fix' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect(world.services[0].docker_compose_raw).toContain("    environment:\n      - STORAGE_MAX_INTERMEDIATE_PART_SIZE=5242880\n      - AWS_REGION=us-east-1")
    expect(world.calls).toEqual(['PATCH /api/v1/services/svc1', 'POST /api/v1/services/svc1/restart'])
    world.services[0].logs = ''
    const after = await panel.until((current) => !issues(current, 'broken').some((issue: any) => issue.text.startsWith('Search and vector')))
    expect(issues(after, 'broken').some((issue: any) => issue.action === 'r2fix')).toBe(false)
  }, 30_000)

  test('the logs tab asks Coolify for the lines it wants, up to 2,000', async () => {
    world.logQueries.length = 0
    await panel.api('GET', '/instances/svc2/logs?lines=1000')
    await panel.api('GET', '/instances/svc2/logs?lines=999999')
    await panel.api('GET', '/instances/svc2/logs')
    expect(world.logQueries.filter((query) => query.includes('sub_service_name=backend&lines=')).map((query) => query.split('lines=')[1])).toEqual(['1000', '2000', '300'])
  })
})

describe('keeping the Convex dashboard current', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let data: string
  let port: number
  const release = async (tag: string, html: string) => {
    const dir = await tempDir()
    await writeFile(join(dir, 'index.html'), html)
    await Bun.spawn(['zip', '-q', '-j', join(dir, 'dashboard.zip'), join(dir, 'index.html')]).exited
    world.dashboard.zip = new Uint8Array(await Bun.file(join(dir, 'dashboard.zip')).arrayBuffer())
    world.dashboard.tag = tag
  }
  beforeAll(async () => {
    await release('precompiled-1', '<p>first</p>')
    data = await tempDir()
    const probe = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
    port = probe.port
    probe.stop(true)
    panel = await startPanel(world, { DASHBOARD_AUTO_UPDATE: 'true', DASHBOARD_URL: 'http://dash.test', DASHBOARD_PORT: String(port), DASHBOARD_DIR: join(data, 'none') }, data)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('installs the newest dashboard on its own, and serves it', async () => {
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Dashboard update' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('<p>first</p>')
    // A broken escape in the address is refused, not answered with Bun's error page.
    expect((await fetch(`http://127.0.0.1:${port}/%E0%A4%A`)).status).toBe(400)
    const check = (await panel.api('GET', '/doctor')).body.find((entry: any) => entry.name === 'Convex dashboard')
    expect(check.state).toBe('ok')
    expect(check.detail).toContain('precompiled-1')
  })

  test('updates to a newer release from Setup, keeping the one before', async () => {
    await release('precompiled-2', '<p>second</p>')
    const check = (await panel.api('GET', '/doctor')).body.find((entry: any) => entry.name === 'Convex dashboard')
    expect(check.action).toEqual({ label: 'Update to precompiled-2', path: '/dashboard/update' })
    expect((await panel.api('POST', '/dashboard/update')).status).toBe(202)
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Dashboard update' && current.jobs[0].target === 'Convex dashboard' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('<p>second</p>')
    expect((await readdir(join(data, 'dashboard'))).sort()).toEqual(['precompiled-1', 'precompiled-2'])
  })

  test('keeps serving the installed one when a download is broken', async () => {
    world.dashboard.tag = 'precompiled-3'
    world.dashboard.zip = new TextEncoder().encode('not a zip')
    await panel.api('POST', '/dashboard/update')
    const state = await panel.until((current) => current.jobs[0]?.status !== 'running' && current.jobs[0]?.log.some((line: string) => line.includes('precompiled-3')))
    expect(state.jobs[0].status).toBe('failed')
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe('<p>second</p>')
    expect((await readdir(join(data, 'dashboard'))).sort()).toEqual(['precompiled-1', 'precompiled-2'])
  })
})

describe('the setup check with a stopped instance', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'a stopped one')
    world.services[0].status = 'exited'
    world.down.add('svc1')
    world.docker.gone.add('svc1')
    world.addService('svc2', 'running one')
    panel = await startPanel(world, { DOCKER_HOST: `${world.base}/docker` })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('does not blame the Docker proxy for a container that is not there', async () => {
    await panel.until((current) => current.instances.length === 2)
    const checks = (await panel.api('GET', '/doctor')).body
    expect(checks.find((check: any) => check.name === 'Docker access')?.state).toBe('ok')
    expect(checks.find((check: any) => check.name === 'Resource use')).toBeUndefined()
    world.docker.gone.add('svc2')
    const broken = (await panel.api('GET', '/doctor')).body
    expect(broken.find((check: any) => check.name === 'Docker access')?.detail).toContain('running one')
    expect(broken.find((check: any) => check.name === 'Docker access')?.detail).not.toContain('a stopped one')
  })
})

describe('serving the page', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => void (panel = await startPanel(world)))
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('answers a missing asset with 404 instead of the page', async () => {
    const res = await fetch(`${panel.url}/assets/Monitoring-replaced.js`)
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type') ?? '').not.toContain('html')
  })

  test('takes a crash report from the page, and only from someone signed in', async () => {
    const report = { message: 'Importing a module script failed.', stack: 'at x', page: '#/monitoring', agent: 'test' }
    expect((await panel.api('POST', '/client-error', report)).body).toEqual({ ok: true })
    expect((await panel.api('POST', '/client-error', report, {})).status).toBe(401)
  })
})

describe('deleting the trash for good', () => {
  const world = fakeWorld()
  const s3 = fakeS3()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha', {
      AWS_ACCESS_KEY_ID: 'id', AWS_SECRET_ACCESS_KEY: 'secret-key-value', S3_ENDPOINT_URL: `http://127.0.0.1:${s3.server.port}`,
      S3_STORAGE_EXPORTS_BUCKET: 'exports', S3_STORAGE_SNAPSHOT_IMPORTS_BUCKET: 'imports', S3_STORAGE_MODULES_BUCKET: 'modules', S3_STORAGE_FILES_BUCKET: 'files', S3_STORAGE_SEARCH_BUCKET: 'search',
    })
    s3.put('_fleet-trash/2026-12-19/alpha-folder/modules/old-one', 'x')
    s3.put('_fleet-trash/2026-12-19/alpha-folder/modules/old-two', 'x')
    s3.put('alpha-folder/modules/in-use', 'x')
    panel = await startPanel(world)
    await panel.until((state) => state.instances.length === 1)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true), s3.server.stop(true)))

  test('needs the word typed, then removes every trashed file and nothing else', async () => {
    expect((await panel.api('POST', '/storage/empty-trash', {})).status).toBe(400)
    expect([...s3.objects.keys()].filter((key) => key.startsWith('_fleet-trash/')).length).toBe(2)
    expect((await panel.api('POST', '/storage/empty-trash', { confirm: 'delete' })).status).toBe(202)
    const state = await panel.until((current) => current.jobs[0]?.kind === 'Empty trash' && current.jobs[0].status !== 'running')
    expect(state.jobs[0].status).toBe('done')
    expect([...s3.objects.keys()]).toEqual(['alpha-folder/modules/in-use'])
  })
})

describe('rounds of checks', () => {
  test('a first answer is not reported as a recovery', async () => {
    const world = fakeWorld()
    world.addService('svc1', 'alpha')
    const panel = await startPanel(world, { ALERT_WEBHOOK_URL: `${world.base}/alert` })
    try {
      const first = await panel.until((state) => state.instances[0]?.health.ok)
      await panel.until((state) => state.instances[0].health.checkedAt > first.instances[0].health.checkedAt + 1500)
      world.addService('svc2', 'beta')
      await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.health.ok))
      await sleep(300)
      expect(world.alerts.filter((alert) => alert.text.includes('Answering again'))).toEqual([])
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 30_000)

  test('never run two at once, even when a job ends during one', async () => {
    const world = fakeWorld()
    const tools = await fakeTools()
    world.addService('svc1', 'alpha')
    world.addService('svc2', 'beta')
    world.slow.svc2 = 1500
    const panel = await startPanel(world, tools.env)
    try {
      await panel.until((state) => state.instances.length === 2 && state.instances.every((instance: any) => instance.health.ok))
      for (let i = 0; i < 4; i++) {
        const { body } = await panel.api('POST', '/instances/svc1/backups')
        await jobById(panel, body.job)
        await sleep(400)
      }
      expect(world.probes.most).toBe(1)
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 60_000)
})

describe('pinning while the registry is in trouble', () => {
  test('asks again after a refusal instead of remembering that the build is not there', async () => {
    const world = fakeWorld()
    world.commitTag = 429
    world.addService('svc1', 'alpha')
    const panel = await startPanel(world, { AUTO_PIN: 'true', DOCKER_HOST: `${world.base}/docker` })
    const tagOf = async (uuid: string) => {
      for (let i = 0; i < 100 && !world.services.find((service) => service.uuid === uuid).env.CONVEX_TAG; i++) await sleep(100)
      return world.services.find((service) => service.uuid === uuid).env.CONVEX_TAG
    }
    try {
      expect(await tagOf('svc1')).toStartWith('fleet-')
      world.commitTag = 200
      world.addService('svc2', 'beta')
      expect(await tagOf('svc2')).toBe('c'.repeat(40))
    } finally {
      await panel.stop()
      world.server.stop(true)
    }
  }, 30_000)
})
