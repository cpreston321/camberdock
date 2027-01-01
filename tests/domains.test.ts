import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { testDomain } from '../server/fleet/domain-test'
import { ownershipProblem, parseDomains, readRoutes, writeRoutes } from '../shared/domains'
import { fakeWorld, jobById, removeTempDirs, startPanel } from './panel-harness'

const MAIN = ['https://cloud.example.com', 'https://site.example.com']

// Outside every describe: later ones start panels of their own.
afterAll(removeTempDirs)

describe('routes', () => {
  test('all but the main addresses, in either form Coolify writes them', () => {
    const routed = 'https://cloud.example.com:3210,https://site.example.com:3211,https://hooks.other.org:3211,https://api.other.org:3210'
    expect(readRoutes(routed, MAIN)).toEqual({ domains: [{ host: 'hooks.other.org', to: 'site' }, { host: 'api.other.org', to: 'api' }], other: [] })
    expect(readRoutes('https://cloud.example.com, https://site.example.com/', MAIN)).toEqual({ domains: [], other: [] })
    expect(readRoutes('', [null, null])).toEqual({ domains: [], other: [] })
  })
  test('what the panel does not manage is kept word for word', () => {
    const { domains, other } = readRoutes('https://cloud.example.com:3210,https://site.example.com:3211,https://x.org/path:3211,http://y.org:3210,https://no-port.org', MAIN)
    expect(domains).toEqual([])
    expect(writeRoutes('cloud.example.com', 'site.example.com', domains, other)).toBe('https://cloud.example.com:3210,https://site.example.com:3211,https://x.org/path:3211,http://y.org:3210,https://no-port.org')
  })
  test('refuses what could not work', () => {
    const parse = (...domains: unknown[]) => () => parseDomains(domains, ['cloud.example.com', 'site.example.com'])
    expect(parse({ host: ' API.Other.org ', to: 'api' })()).toEqual([{ host: 'api.other.org', to: 'api' }])
    expect(parse({ host: 'a.org,https://evil.org', to: 'api' })).toThrow('plain hostname')
    expect(parse({ host: '', to: 'api' })).toThrow('empty line')
    expect(parse({ host: 'a.org', to: '22' })).toThrow('Choose what a.org leads to')
    expect(parse({ host: 'site.example.com', to: 'api' })).toThrow('there twice')
    expect(parse(...Array.from({ length: 21 }, (_, i) => ({ host: `a${i}.org`, to: 'api' })))).toThrow('at most 20')
    expect(() => parseDomains('x', [])).toThrow('must be a list')
  })
})

describe('whose domain it is', () => {
  const zones = [{ name: 'shop.com', active: true }, { name: 'eu.shop.com', active: false }, { name: 'new.org', active: false }]
  test('the closest domain in the account decides, and it has to be active', () => {
    expect(ownershipProblem('convex.shop.com', zones)).toBeNull()
    expect(ownershipProblem('shop.com', zones)).toBeNull()
    expect(ownershipProblem('a.eu.shop.com', zones)).toContain('eu.shop.com is in your Cloudflare account but not active yet')
    expect(ownershipProblem('convex.new.org', zones)).toContain('not active yet')
    expect(ownershipProblem('notshop.com', zones)).toBe('notshop.com is not in your Cloudflare account')
  })
})

describe('testing a domain', () => {
  let mode = 'api'
  const server = Bun.serve({
    port: 0,
    fetch(req, server) {
      const { pathname } = new URL(req.url)
      if (mode === 'edge') return new Response('x', { status: 522 })
      if (mode === 'unrouted') return new Response('404 page not found\n', { status: 404 })
      if (mode === 'login') return Response.redirect('https://login.example.com/', 302)
      if (mode === 'site') return new Response('This Convex deployment does not have HTTP actions enabled.', { status: 404 })
      if (pathname === '/api/sync') return mode === 'api' && server.upgrade(req) ? undefined : new Response('no', { status: 400 })
      return new Response(pathname === '/instance_name' ? 'convex-self-hosted' : '')
    },
    websocket: { message() {} },
  })
  afterAll(() => void server.stop(true))
  const run = async (as: string, to: 'api' | 'site', over = {}) => {
    mode = as
    const { ok, steps } = await testDomain({ host: 'a.shop.com', to }, { ownership: async () => null, dns: async () => null, origin: () => `http://127.0.0.1:${server.port}`, ...over })
    return { ok, failed: steps.filter((step) => step.state === 'fail').map((step) => `${step.name}: ${step.detail}`), names: steps.map((step) => step.name) }
  }
  test('passes when an app could use it', async () => {
    expect(await run('api', 'api')).toEqual({ ok: true, failed: [], names: ['In your Cloudflare', 'DNS', 'Connection', 'Backend', 'Live updates'] })
    expect(await run('site', 'site')).toMatchObject({ ok: true, failed: [] })
  })
  test('says what is wrong', async () => {
    const wrong = async (...args: Parameters<typeof run>) => (await run(...args)).failed.join()
    expect(await wrong('api', 'site')).toContain('It leads to the API')
    expect(await wrong('site', 'api')).toContain('does not lead to the Convex API')
    expect(await wrong('no-sockets', 'api')).toContain('Turn on WebSockets')
    expect(await wrong('edge', 'api')).toContain('Cloudflare cannot reach the server (522)')
    expect(await wrong('unrouted', 'site')).toContain('does not know this domain')
    expect(await wrong('login', 'api')).toContain('redirects to https://login.example.com/')
    expect(await wrong('api', 'api', { origin: () => 'http://127.0.0.1:1' })).toContain('Connection:')
    expect(await wrong('api', 'api', { dns: async () => 'a.shop.com points at 1.2.3.4' })).toBe('DNS: a.shop.com points at 1.2.3.4.')
  })
  test('what cannot be seen is neither good nor bad', async () => {
    expect(await run('api', 'api', { ownership: async () => undefined, dns: async () => Promise.reject(new Error('rate limit')) })).toEqual({ ok: true, failed: [], names: ['DNS', 'Connection', 'Backend', 'Live updates'] })
    expect(await run('api', 'api', { ownership: async () => 'a.shop.com is not in your Cloudflare account', dns: async () => undefined })).toMatchObject({ ok: true, failed: [] })
  })
})

describe('an instance with more domains', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  const extra = [{ host: 'site.velo.invalid', to: 'site' }, { host: 'cloud.velo.invalid', to: 'api' }]
  beforeAll(async () => {
    world.addService('svc1', 'shop', { CONVEX_CLOUD_ORIGIN: 'https://cloud.shop.invalid', CONVEX_SITE_ORIGIN: 'https://site.shop.invalid' })
    world.addService('svc2', 'blog', { CONVEX_CLOUD_ORIGIN: 'https://cloud.blog.invalid', CONVEX_SITE_ORIGIN: 'https://site.blog.invalid' })
    world.services[0].applications = [{ name: 'backend', image: 'ghcr.io/convex/convex-backend:latest', fqdn: 'https://cloud.shop.invalid,https://site.shop.invalid,https://site.velo.invalid,https://cloud.velo.invalid', url: 'https://cloud.shop.invalid:3210,https://site.shop.invalid:3211,https://site.velo.invalid:3211,https://cloud.velo.invalid:3210' }]
    Object.assign(world.zones, { 'shop.invalid': 'z3', 'velo.invalid': 'z4', 'third.invalid': 'z5', 'blog.invalid': 'z6', 'waiting.invalid': 'pending' })
    panel = await startPanel(world, { CREATE_WAIT_SECONDS: '1', CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: '203.0.113.7' })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))
  const main = { apiHost: 'cloud.shop.invalid', siteHost: 'site.shop.invalid' }
  const set = (uuid: string, body: unknown) => panel.api('POST', `/instances/${uuid}/domains`, body)

  test('shows those that were added in Coolify', async () => {
    const { instances } = (await panel.api('GET', '/state')).body
    expect(instances.find((inst: any) => inst.uuid === 'svc1').domains).toEqual(extra)
    expect(instances.find((inst: any) => inst.uuid === 'svc2').domains).toEqual([])
  })
  test('a new domain goes beside the others, and a failure puts back what was there', async () => {
    const { status, body } = await set('svc1', { ...main, domains: [...extra, { host: 'third.invalid', to: 'api' }] })
    expect(status).toBe(202)
    const job = await jobById(panel, body.job)
    const before = 'https://cloud.shop.invalid:3210,https://site.shop.invalid:3211,https://site.velo.invalid:3211,https://cloud.velo.invalid:3210'
    expect(world.routed).toEqual([`${before},https://third.invalid:3210`, before])
    expect(job.status).toBe('failed')
    expect(world.dns.filter((record: any) => record.name === 'third.invalid')).toMatchObject([{ type: 'A', content: '203.0.113.7' }])
    // The main addresses did not change, so neither did what Convex reports as its own.
    expect(world.envWrites.filter((write: any) => 'CONVEX_CLOUD_ORIGIN' in write.data)).toEqual([])
  }, 40_000)
  test('a caller that does not name them keeps them', async () => {
    world.routed.length = 0
    const { body } = await set('svc1', { ...main, apiHost: 'cloud.velo.invalid' })
    await jobById(panel, body.job)
    expect(world.routed[0]).toBe('https://cloud.velo.invalid:3210,https://site.shop.invalid:3211,https://site.velo.invalid:3211')
  }, 40_000)
  test('a new domain has to be active in the Cloudflare account', async () => {
    const calls = world.routed.length
    const add = async (host: string) => (await set('svc1', { ...main, domains: [...extra, { host, to: 'api' }] })).body.error
    expect(await add('convex.stranger.invalid')).toBe('convex.stranger.invalid is not in your Cloudflare account.')
    expect(await add('convex.waiting.invalid')).toContain('not active yet')
    expect((await set('svc1', { apiHost: 'cloud.stranger.invalid', siteHost: main.siteHost })).body.error).toContain('not in your Cloudflare account')
    expect(world.routed.length).toBe(calls)
    expect((await panel.api('GET', '/instances/svc1/domains')).body).toMatchObject({ managed: true, zones: expect.arrayContaining([{ name: 'waiting.invalid', active: false }]) })
  })
  test('the test covers every domain and reports, without changing anything', async () => {
    const calls = world.routed.length
    const { status, body } = await panel.api('POST', '/instances/svc1/domains/test')
    expect(status).toBe(200)
    expect(body.map((entry: any) => entry.host)).toEqual(['cloud.shop.invalid', 'site.shop.invalid', 'site.velo.invalid', 'cloud.velo.invalid'])
    expect(body[0].steps.map((step: any) => [step.name, step.state])).toEqual([['In your Cloudflare', 'ok'], ['DNS', expect.any(String)], ['Connection', 'fail']])
    expect(world.routed.length).toBe(calls)
  }, 20_000)
  test('a domain of another instance is refused', async () => {
    expect((await set('svc2', { apiHost: 'cloud.blog.invalid', siteHost: 'site.blog.invalid', domains: [{ host: 'cloud.velo.invalid', to: 'api' }] })).body.error).toBe('shop already uses one of those addresses')
    expect((await set('svc1', { ...main, domains: [{ host: 'site.blog.invalid', to: 'api' }] })).body.error).toBe('blog already uses one of those addresses')
    expect((await set('svc1', { ...main, domains: [{ host: 'x y', to: 'api' }] })).status).toBe(400)
  })
})

test('without Cloudflare any domain is taken, and the job says what is left to do', async () => {
  const world = fakeWorld()
  world.addService('svc1', 'shop', { CONVEX_CLOUD_ORIGIN: 'https://cloud.shop.invalid', CONVEX_SITE_ORIGIN: 'https://site.shop.invalid' })
  const panel = await startPanel(world, { CREATE_WAIT_SECONDS: '1', SERVER_IP: '203.0.113.7' })
  try {
    expect((await panel.api('GET', '/instances/svc1/domains')).body).toEqual({ managed: false, zones: [] })
    const { status, body } = await panel.api('POST', '/instances/svc1/domains', { apiHost: 'cloud.shop.invalid', siteHost: 'site.shop.invalid', domains: [{ host: 'anything.invalid', to: 'api' }] })
    expect(status).toBe(202)
    const job = await jobById(panel, body.job)
    expect(job.log.join()).toContain('Point new addresses at 203.0.113.7 yourself')
    expect(world.routed[0]).toEndWith(',https://anything.invalid:3210')
    expect(world.dnsCalls).toBe(0)
    world.services[0].applications = [{ name: 'backend', image: 'ghcr.io/convex/convex-backend:latest', url: world.routed[0] }]
    const tested = (await panel.api('POST', '/instances/svc1/domains/test')).body
    expect(tested[2].steps[0]).toEqual({ name: 'DNS', state: 'fail', detail: 'anything.invalid has no DNS record. Point it at 203.0.113.7.' })
  } finally {
    await panel.stop()
    world.server.stop(true)
  }
}, 40_000)

describe('DNS records of what is given up', () => {
  const world = fakeWorld()
  const IP = '203.0.113.7'
  let panel: Awaited<ReturnType<typeof startPanel>>
  const record = (name: string, zone: string, over = {}) => world.dns.push({ id: `r-${name}-${world.dns.length}`, zone, type: 'A', name, content: IP, proxied: true, comment: 'renamed since on Coolify (Camberdock)', ...over })
  const names = () => world.dns.map((entry: any) => entry.name).filter((name: string) => name.endsWith('.shop.invalid'))
  const add = (uuid: string, name: string, more: string[] = []) => {
    world.addService(uuid, name, { CONVEX_CLOUD_ORIGIN: `https://cloud.${name}.shop.invalid`, CONVEX_SITE_ORIGIN: `https://site.${name}.shop.invalid` })
    world.services.at(-1)!.applications = [{ name: 'backend', image: 'ghcr.io/convex/convex-backend:latest', url: [`https://cloud.${name}.shop.invalid:3210`, `https://site.${name}.shop.invalid:3211`, ...more.map((host) => `https://${host}:3210`)].join(',') }]
  }
  beforeAll(async () => {
    Object.assign(world.zones, { 'shop.invalid': 'z3' })
    world.dns.length = 0
    add('svc1', 'one', ['hand.shop.invalid', 'moved.shop.invalid', 'both.shop.invalid', 'shared.shop.invalid', 'none.shop.invalid', 'like.shop.invalid'])
    add('svc2', 'two')
    add('svc3', 'three')
    // Something else in Coolify that the fleet does not know.
    world.services.push({ uuid: 'web1', name: 'website', docker_compose_raw: 'services: {}', env: {}, applications: [{ name: 'web', image: 'nginx', fqdn: 'https://shared.shop.invalid' }] } as any)
    for (const host of ['cloud.one', 'site.one', 'cloud.two', 'site.two', 'cloud.three', 'site.three', 'shared']) record(`${host}.shop.invalid`, 'z3')
    world.dns.find((entry: any) => entry.name === 'site.one.shop.invalid')!.comment = 'one on Coolify'
    world.dns.find((entry: any) => entry.name === 'cloud.one.shop.invalid')!.comment = 'renamed since on Coolify (Stackberth)'
    record('like.shop.invalid', 'z3', { comment: 'Hosted one on Coolify' })
    record('*.shop.invalid', 'z3')
    record('hand.shop.invalid', 'z3', { comment: 'made by me' })
    record('moved.shop.invalid', 'z3', { content: '198.51.100.9' })
    record('both.shop.invalid', 'z3')
    record('both.shop.invalid', 'z3', { type: 'TXT', content: 'x', comment: null })
    panel = await startPanel(world, { CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_API_URL: `${world.base}/cf`, SERVER_IP: IP })
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('lists what would go and why the rest stays, and removes nothing', async () => {
    const count = world.dns.length
    const { body } = await panel.api('GET', '/instances/svc1/domains/records')
    const fate = Object.fromEntries(body.map((entry: any) => [entry.host.replace('.shop.invalid', ''), entry.removable || entry.why]))
    expect(fate).toEqual({ 'cloud.one': true, 'site.one': true, shared: true, hand: 'has a record the panel did not make', moved: 'points at 198.51.100.9, not at this server', both: 'has records the panel did not make', none: 'has no DNS record of its own', like: 'has a record the panel did not make' })
    expect(world.dns.length).toBe(count)
  })
  test('without a yes, deleting an instance leaves its records', async () => {
    expect((await panel.api('DELETE', '/instances/svc2', { confirm: 'two' })).body).toEqual({ ok: true, dns: [] })
    expect(names()).toContain('cloud.two.shop.invalid')
  })
  test('with one, only those it made and nobody else uses are removed', async () => {
    const { body } = await panel.api('DELETE', '/instances/svc1', { confirm: 'one', removeDns: true })
    expect(body.dns.slice(0, 2)).toEqual(['Removed the DNS record of cloud.one.shop.invalid.', 'Removed the DNS record of site.one.shop.invalid.'])
    expect(body.dns.join(' ')).toContain('The DNS record of shared.shop.invalid stays, because another service in Coolify uses it.')
    expect(names().sort()).toEqual(['*.shop.invalid', 'both.shop.invalid', 'both.shop.invalid', 'cloud.three.shop.invalid', 'cloud.two.shop.invalid', 'hand.shop.invalid', 'like.shop.invalid', 'moved.shop.invalid', 'shared.shop.invalid', 'site.three.shop.invalid', 'site.two.shop.invalid'])
  })
  test('a refusal from Cloudflare does not stop the delete, and says what is left', async () => {
    world.refuseDnsDelete = true
    const { status, body } = await panel.api('DELETE', '/instances/svc3', { confirm: 'three', removeDns: true })
    expect(status).toBe(200)
    expect(body.dns[0]).toContain('The DNS record of cloud.three.shop.invalid stays: Cloudflare answered 403')
    expect(world.services.some((service: any) => service.uuid === 'svc3')).toBe(false)
  })
})
