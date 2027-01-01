import { describe, expect, test } from 'bun:test'
import { type Answer, createHandler, type Env, looksDown } from '../integrations/cloudflare-auto-wake/src/index'

const ENV: Env = { PANEL_WAKE_URL: 'https://panel.example.com/api/wake/v1', WAKE_SECRET: 's'.repeat(40), ALLOWED_HOSTS: 'shop-dev.example.com, shop-dev-site.example.com', HOLD_SECONDS: '20' }
const traefik404 = () => new Response('404 page not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })

// A fake origin that is down until `up` is set, and a panel that answers from a script.
function rig(answers: Answer[], options: { originUpAfterAwake?: boolean } = {}) {
  const time = { now: Date.UTC(2026, 11, 19) }
  const originCalls: { method: string; url: string; body: string }[] = []
  const panelBodies: any[] = []
  const state = { up: false }
  const handler = createHandler({
    async origin(request) {
      originCalls.push({ method: request.method, url: request.url, body: request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text() })
      return state.up ? new Response('ok', { status: 200 }) : traefik404()
    },
    async panel(request) {
      panelBodies.push({ body: JSON.parse(await request.text()), signature: request.headers.get('x-camberdock-wake'), access: request.headers.get('cf-access-client-id') })
      const answer = answers.shift() ?? { state: 'unavailable' }
      if (answer.state === 'awake' && options.originUpAfterAwake !== false) state.up = true
      return Response.json(answer)
    },
    now: () => time.now,
    async wait(ms) {
      time.now += ms
    },
  })
  return { handler, originCalls, panelBodies, state, time }
}

describe('the auto-wake Worker', () => {
  test('recognizes a stopped origin, and leaves real answers alone', async () => {
    expect(await looksDown(null)).toBe(true)
    expect(await looksDown(new Response('', { status: 502 }))).toBe(true)
    expect(await looksDown(new Response('', { status: 530 }))).toBe(true)
    expect(await looksDown(traefik404())).toBe(true)
    expect(await looksDown(new Response('No matching routes found', { status: 404, headers: { 'content-type': 'text/plain' } }))).toBe(false)
    expect(await looksDown(new Response('{}', { status: 500 }))).toBe(false)
    expect(await looksDown(new Response('{}', { status: 200 }))).toBe(false)
  })

  test('passes other hosts and healthy responses straight through, without asking the panel', async () => {
    const r = rig([])
    expect((await r.handler(new Request('https://shop.example.com/api/query'), ENV)).status).toBe(404)
    r.state.up = true
    expect((await r.handler(new Request('https://shop-dev.example.com/api/query'), ENV)).status).toBe(200)
    expect(r.panelBodies).toEqual([])
    // Without a configured secret it never asks the panel.
    r.state.up = false
    expect((await r.handler(new Request('https://shop-dev.example.com/'), { ...ENV, WAKE_SECRET: 'short' })).status).toBe(404)
    expect(r.panelBodies).toEqual([])
  })

  test('a mutation is sent to the origin once, and gets 503 with Retry-After while it wakes', async () => {
    const r = rig([{ state: 'starting', retryAfter: 15 }, { state: 'awake' }])
    const body = JSON.stringify({ path: 'messages:send', args: { text: 'hi' }, format: 'json' })
    const res = await r.handler(new Request('https://shop-dev.example.com/api/mutation', { method: 'POST', body, headers: { 'content-type': 'application/json' } }), ENV)
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('15')
    expect(await res.json()).toMatchObject({ code: 'EnvironmentWaking', retryAfter: 15 })
    expect(r.originCalls).toEqual([{ method: 'POST', url: 'https://shop-dev.example.com/api/mutation', body }])
    expect(r.panelBodies.map((entry) => entry.body)).toEqual([{ host: 'shop-dev.example.com', kind: 'http' }])
    expect(r.panelBodies[0].signature).toMatch(/^t=\d{10},n=[0-9a-f]{32},s=[0-9a-f]{64}$/)
  })

  test('HTTP actions on the site address get the same treatment', async () => {
    const r = rig([{ state: 'waking', retryAfter: 10 }])
    const res = await r.handler(new Request('https://shop-dev-site.example.com/stripe/webhook', { method: 'POST', body: '{"id":"evt_1"}' }), ENV)
    expect(res.status).toBe(503)
    expect(r.originCalls.length).toBe(1)
  })

  test('a GET is held while it wakes and sent again once it answers', async () => {
    const r = rig([{ state: 'starting', retryAfter: 15 }, { state: 'waking', retryAfter: 10 }, { state: 'awake' }])
    const res = await r.handler(new Request('https://shop-dev.example.com/version'), ENV)
    expect(res.status).toBe(200)
    expect(r.originCalls.map((call) => call.method)).toEqual(['GET', 'GET'])
    expect(r.panelBodies.length).toBe(3)
  })

  test('a WebSocket handshake is held and forwarded, marked as websocket', async () => {
    const r = rig([{ state: 'starting', retryAfter: 15 }, { state: 'awake' }])
    const res = await r.handler(new Request('https://shop-dev.example.com/api/1.31.0/sync', { headers: { upgrade: 'websocket', connection: 'Upgrade' } }), { ...ENV, CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' })
    expect(res.status).toBe(200)
    expect(r.panelBodies[0]).toMatchObject({ body: { kind: 'websocket' }, access: 'id' })
  })

  test('a hold that runs out returns 503, and a browser gets a page that reloads', async () => {
    const r = rig(Array.from({ length: 20 }, () => ({ state: 'waking' as const, retryAfter: 12 })))
    const res = await r.handler(new Request('https://shop-dev-site.example.com/', { headers: { accept: 'text/html' } }), { ...ENV, HOLD_SECONDS: '9' })
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(await res.text()).toContain('http-equiv="refresh" content="12"')
    expect(r.originCalls.length).toBe(1)
  })

  test('when the panel refuses or cannot be reached, the origin answer is returned as is', async () => {
    for (const answer of [{ state: 'refused', code: 'not-enabled' }, { state: 'unavailable' }, { state: 'awake' }] as Answer[]) {
      const r = rig([answer], { originUpAfterAwake: false })
      const res = await r.handler(new Request('https://shop-dev.example.com/api/query', { method: 'POST', body: '{}' }), ENV)
      expect(res.status).toBe(404)
      expect(await res.text()).toBe('404 page not found\n')
    }
  })
})

describe('the Worker against the panel', () => {
  test('a sleeping development environment is woken by a page load', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { builtInTemplates } = await import('../server/applications/model')
    const { createApplications } = await import('../server/applications/service')
    const dir = await mkdtemp(join(tmpdir(), 'auto-wake-e2e-'))
    try {
      const template = builtInTemplates()[0]
      const dev = { uuid: 'svc2', stage: 'development', name: 'Shop dev', createdAt: 1, createdBy: null, baseline: template.stages.development, power: { state: 'asleep', since: 1, by: null, reason: 'idle' } }
      await writeFile(join(dir, 'applications.json'), JSON.stringify({ applications: [{ id: 'app1', name: 'Shop', slug: 'shop', domain: 'example.com', projectUuid: 'p1', templateId: template.id, repo: '', path: '', previews: {}, environments: [dev], runs: [], promotions: [], createdAt: 1 }], templates: [] }))
      await writeFile(join(dir, 'auto-wake.json'), JSON.stringify({ apps: { app1: { enabled: true, hosts: ['shop-dev.example.com'], bound: { uuid: 'svc2', createdAt: 1 }, updatedAt: 1, updatedBy: null } } }))
      const time = { now: Date.UTC(2026, 11, 19) }
      const instance = { uuid: 'svc2', name: 'Shop dev', url: 'https://shop-dev.example.com', siteUrl: 'https://shop-dev-site.example.com', tag: null, healthy: false, version: null, limits: null, source: null, liveCommit: null, deployedCommits: [], stopped: true as boolean | null }
      const jobs: Promise<void>[] = []
      const host: any = {
        dataDir: dir,
        instance: (uuid: string) => (uuid === 'svc2' ? instance : null),
        actor: () => null,
        busy: () => false,
        startJob: (_kind: string, _target: string, work: (log: (line: string) => void) => Promise<void>) => (jobs.push(work(() => {})), { id: 1 }),
        ownership: async () => ({ state: 'owned' }),
        powerBlocked: () => null,
        inMaintenance: () => false,
        record: () => {},
        activity: () => null,
        async wake() {
          Object.assign(instance, { stopped: false, healthy: true })
        },
      }
      const service = await createApplications(host, () => time.now, { autoWake: { enabled: true, secret: ENV.WAKE_SECRET! } })
      const handler = createHandler({
        origin: async () => (instance.healthy ? new Response('ok') : traefik404()),
        panel: async (request) => {
          const res = await service.wakeIngress(request)
          await Promise.all(jobs)
          return res
        },
        now: () => time.now,
        wait: async (ms) => void (time.now += ms),
      })
      const res = await handler(new Request('https://shop-dev.example.com/'), ENV)
      expect(res.status).toBe(200)
      expect(service.powerHeld('svc2')).toBe(false)
      // A mutation sent while it was asleep would have been answered 503 and not replayed; now it goes through.
      expect((await handler(new Request('https://shop-dev.example.com/api/mutation', { method: 'POST', body: '{}' }), ENV)).status).toBe(200)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
