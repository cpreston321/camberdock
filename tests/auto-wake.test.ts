import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtInTemplates, type Application } from '../server/applications/model'
import { createApplications, type Host, type InstanceView } from '../server/applications/service'
import { autoWakeConfig, LIMITS, NonceCache, parseAutoWake, SIGNATURE_HEADER, signWake, verifyWake, Windows } from '../server/applications/autowake'
import { hmacHex } from '../integrations/cloudflare-auto-wake/src/index'

const SECRET = 'w'.repeat(40)
const START = Date.UTC(2026, 11, 19, 12)
const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

describe('configuration and signatures', () => {
  test('auto-wake is off unless turned on with a long secret', () => {
    expect(autoWakeConfig({})).toEqual({ enabled: false, secret: '' })
    expect(() => autoWakeConfig({ AUTO_WAKE: 'true', AUTO_WAKE_SECRET: 'short' })).toThrow('at least 32')
    expect(autoWakeConfig({ AUTO_WAKE: 'true', AUTO_WAKE_SECRET: SECRET }).enabled).toBe(true)
  })

  test('only a fresh, correctly signed, unused request passes', () => {
    const nonces = new NonceCache()
    const body = '{"host":"shop-dev.example.com"}'
    const t = Math.floor(START / 1000)
    const header = (n: string, secret = SECRET, at = t, text = body) => `t=${at},n=${n},s=${signWake(secret, at, n, text)}`
    expect(verifyWake(SECRET, null, body, START, nonces)).toBe('missing')
    expect(verifyWake(SECRET, 't=1,n=x,s=y', body, START, nonces)).toBe('malformed')
    expect(verifyWake(SECRET, header('a'.repeat(32), 'x'.repeat(40)), body, START, nonces)).toBe('bad')
    expect(verifyWake(SECRET, header('b'.repeat(32), SECRET, t, '{"host":"other"}'), body, START, nonces)).toBe('bad')
    expect(verifyWake(SECRET, header('c'.repeat(32), SECRET, t - 120), body, START, nonces)).toBe('stale')
    expect(verifyWake(SECRET, header('d'.repeat(32)), body, START, nonces)).toBe('ok')
    expect(verifyWake(SECRET, header('d'.repeat(32)), body, START, nonces)).toBe('replayed')
    // A forged request never takes a nonce, so the genuine one still passes afterwards.
    expect(verifyWake(SECRET, header('e'.repeat(32), 'x'.repeat(40)), body, START, nonces)).toBe('bad')
    expect(verifyWake(SECRET, header('e'.repeat(32)), body, START, nonces)).toBe('ok')
  })

  test('the Worker signs exactly what the panel verifies', async () => {
    const body = '{"host":"shop-dev.example.com","kind":"websocket"}'
    const t = Math.floor(START / 1000)
    const signature = await hmacHex(SECRET, `${t}.${'f'.repeat(32)}.${body}`)
    expect(signature).toBe(signWake(SECRET, t, 'f'.repeat(32), body))
    expect(verifyWake(SECRET, `t=${t},n=${'f'.repeat(32)},s=${signature}`, body, START, new NonceCache())).toBe('ok')
  })

  test('windows count hits and refuse past the limit', () => {
    const windows = new Windows(2)
    expect(windows.take('a', 2, 1000, 0)).toBe(true)
    expect(windows.take('a', 2, 1000, 1)).toBe(true)
    expect(windows.take('a', 2, 1000, 2)).toBe(false)
    expect(windows.take('a', 2, 1000, 1001)).toBe(true)
    expect(windows.take('b', 1, 1000, 0)).toBe(true)
    // Key cap reached: a new key is refused rather than growing memory.
    expect(windows.take('c', 1, 1000, 0)).toBe(false)
  })

  test('the allowlist holds only development addresses and binds to that record', () => {
    const dev = { uuid: 'svc2', createdAt: 5, hosts: ['shop-dev-site.example.com', 'shop-dev.example.com'] }
    const none = { enabled: false, hosts: [], bound: null, updatedAt: 0, updatedBy: null }
    expect(parseAutoWake({ enabled: true }, none, dev, 9, 'ann')).toEqual({ enabled: true, hosts: dev.hosts, bound: { uuid: 'svc2', createdAt: 5 }, updatedAt: 9, updatedBy: 'ann' })
    expect(parseAutoWake({ enabled: true, hosts: ['SHOP-DEV.example.com.'] }, none, dev, 9, null).hosts).toEqual(['shop-dev.example.com'])
    expect(() => parseAutoWake({ enabled: true, hosts: ['shop.example.com'] }, none, dev, 9, null)).toThrow('not an address of this development')
    expect(() => parseAutoWake({ enabled: true, hosts: ['https://x/y'] }, none, dev, 9, null)).toThrow('not a hostname')
    expect(() => parseAutoWake({ enabled: true }, none, null, 9, null)).toThrow('needs a development')
    expect(() => parseAutoWake({}, none, dev, 9, null)).toThrow('enabled is true or false')
    expect(parseAutoWake({ enabled: false }, parseAutoWake({ enabled: true }, none, dev, 9, null), dev, 10, null)).toMatchObject({ enabled: false, bound: null })
  })
})

// ---- The service with a fake panel: one application whose production and development already exist.
const PROD = 'https://shop.example.com'
const DEV = 'https://shop-dev.example.com'
const DEV_SITE = 'https://shop-dev-site.example.com'

async function setup(options: { enabled?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'auto-wake-'))
  dirs.push(dir)
  const template = builtInTemplates()[0]
  const env = (uuid: string, stage: 'production' | 'development', name: string) => ({ uuid, stage, name, createdAt: 1, createdBy: null, baseline: template.stages[stage] })
  const app: Application = {
    id: 'app1', name: 'Shop', slug: 'shop', domain: 'example.com', projectUuid: 'p1', templateId: template.id, repo: '', path: '',
    previews: { enabled: false, ttlHours: 72, maxOpen: 3, branches: [] } as any,
    environments: [env('svc1', 'production', 'Shop'), env('svc2', 'development', 'Shop dev')], runs: [], promotions: [], createdAt: 1,
  }
  await writeFile(join(dir, 'applications.json'), JSON.stringify({ applications: [app], templates: [] }))
  const view = (uuid: string, url: string, siteUrl: string): InstanceView => ({ uuid, name: uuid, url, siteUrl, tag: null, healthy: true, version: '1', limits: null, source: null, liveCommit: null, deployedCommits: [], stopped: false })
  const instances = new Map([['svc1', view('svc1', PROD, 'https://shop-site.example.com')], ['svc2', view('svc2', DEV, DEV_SITE)]])
  const calls: string[] = []
  const records: string[] = []
  const jobs: Promise<void>[] = []
  const powerBlocks = new Map<string, string>()
  const owners = new Map([['svc1', 'app1/production'], ['svc2', 'app1/development']])
  const state = { busy: false, failWake: false, time: START }
  const impl: Partial<Host> = {
    dataDir: dir,
    instance: (uuid) => instances.get(uuid) ?? null,
    actor: () => 'operator',
    busy: () => state.busy,
    startJob(kind, target, work) {
      if (state.busy) throw Object.assign(new Error('Busy with Backup of Shop'), { status: 409 })
      calls.push(`job ${kind} ${target}`)
      jobs.push(work(() => {}).catch((error) => void calls.push(`failed ${error.message}`)))
      return { id: jobs.length }
    },
    ownership: async (uuid, owner) => (owners.get(uuid) === owner ? { state: 'owned' } : { state: 'foreign', detail: 'that service is marked as created for someone else' }),
    inMaintenance: () => false,
    powerBlocked: (uuid) => powerBlocks.get(uuid) ?? null,
    record: (level, instance, text) => void records.push(`${level} ${instance}: ${text}`),
    activity: () => null,
    async sleep(uuid) {
      calls.push(`sleep ${uuid}`)
      Object.assign(instances.get(uuid)!, { stopped: true, healthy: false })
    },
    async wake(uuid) {
      if (state.failWake) throw new Error('did not answer')
      calls.push(`wake ${uuid}`)
      Object.assign(instances.get(uuid)!, { stopped: false, healthy: true })
    },
  }
  const host = new Proxy(impl, { get: (target, key) => (key in target ? (target as any)[key] : () => { throw new Error(`unexpected host.${String(key)}`) }) }) as Host
  const service = await createApplications(host, () => state.time, { autoWake: { enabled: options.enabled ?? true, secret: SECRET } })
  const call = (method: string, path: string, body: any = {}) => service.handle(method, path.split('/').filter(Boolean), body, new URLSearchParams())
  let counter = 0
  const wakeRequest = (host: string, sign = SECRET, header = SIGNATURE_HEADER) => {
    const body = JSON.stringify({ host, kind: 'http' })
    const t = Math.floor(state.time / 1000)
    const nonce = `nonce${String(++counter).padStart(16, '0')}`
    return new Request('http://panel/api/wake/v1', { method: 'POST', body, headers: { [header]: `t=${t},n=${nonce},s=${signWake(sign, t, nonce, body)}` } })
  }
  const ask = async (host: string, sign = SECRET) => {
    const res = await service.wakeIngress(wakeRequest(host, sign))
    return { status: res.status, body: (await res.json()) as any }
  }
  const putToSleep = async () => {
    await call('POST', 'applications/app1/environments/svc2/sleep')
    await Promise.all(jobs)
  }
  return { service, call, ask, wakeRequest, calls, records, instances, powerBlocks, owners, state, settle: () => Promise.all(jobs), putToSleep, advance: (ms: number) => void (state.time += ms) }
}

describe('the wake endpoint', () => {
  test('answers nothing while AUTO_WAKE is off', async () => {
    const t = await setup({ enabled: false })
    expect((await t.ask('shop-dev.example.com')).status).toBe(404)
    expect((await t.call('GET', 'applications/app1/auto-wake')).data).toMatchObject({ available: false, problem: expect.stringContaining('AUTO_WAKE is off') })
  })

  test('a worker from before the rename is still understood', async () => {
    const t = await setup()
    const asOld = async (sign: string) => (await t.service.wakeIngress(t.wakeRequest('shop-dev.example.com', sign, 'x-stackberth-wake'))).status
    expect(await asOld(SECRET)).toBe((await t.ask('shop-dev.example.com')).status)
    expect(await asOld('a different secret of enough length')).toBe(401)
  })

  test('refuses unsigned, wrongly signed and replayed requests', async () => {
    const t = await setup()
    expect((await t.ask('shop-dev.example.com', 'x'.repeat(40))).status).toBe(401)
    const res = await t.service.wakeIngress(new Request('http://panel/api/wake/v1', { method: 'POST', body: '{"host":"shop-dev.example.com"}' }))
    expect(res.status).toBe(401)
    expect((await t.service.wakeIngress(new Request('http://panel/api/wake/v1'))).status).toBe(405)
    expect(t.records.join('\n')).toContain('signature bad')
  })

  test('wakes only opted-in, asleep development at an allowed address', async () => {
    const t = await setup()
    await t.putToSleep()
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'refused', code: 'not-enabled' })
    expect((await t.ask('unknown.example.com')).body).toEqual({ state: 'refused', code: 'unknown-host' })

    await expect(t.call('PUT', 'applications/app1/auto-wake', { enabled: true, hosts: ['shop.example.com'] })).rejects.toThrow('not an address of this development')
    const view = (await t.call('PUT', 'applications/app1/auto-wake', { enabled: true, hosts: ['shop-dev.example.com'] })).data as any
    expect(view.settings).toMatchObject({ enabled: true, hosts: ['shop-dev.example.com'], bound: { uuid: 'svc2', createdAt: 1 }, updatedBy: 'operator' })
    expect(view.candidates).toEqual(['shop-dev.example.com', 'shop-dev-site.example.com'])
    expect(t.records.join('\n')).toContain('Auto-wake turned on for shop-dev.example.com by operator')

    // Production never, and the site address was left off the list.
    expect((await t.ask('shop.example.com')).body).toEqual({ state: 'refused', code: 'not-development' })
    expect((await t.ask('shop-dev-site.example.com')).body).toEqual({ state: 'refused', code: 'host-not-allowed' })

    expect((await t.ask('SHOP-DEV.example.com')).body).toEqual({ state: 'starting', retryAfter: 15 })
    await t.settle()
    expect(t.calls.filter((line) => /^(sleep|wake|job)/.test(line))).toEqual(['job Sleep development Shop dev', 'sleep svc2', 'job Wake development Shop dev', 'wake svc2'])
    expect(t.service.powerHeld('svc2')).toBe(false)
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'awake' })
    expect(t.records.join('\n')).toContain('Auto-wake: a request to shop-dev.example.com started a wake')
    expect(((await t.call('GET', 'applications/app1/auto-wake')).data as any).recent[0]).toMatchObject({ host: 'shop-dev.example.com', answer: 'awake' })
  })

  test('a move, a rebuild or lost ownership keeps it asleep', async () => {
    const t = await setup()
    await t.call('PUT', 'applications/app1/auto-wake', { enabled: true })
    await t.putToSleep()
    t.powerBlocks.set('svc2', 'development is part of a move to edge-2. Finish, roll back or abort it on the Servers page first.')
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'refused', code: 'blocked' })
    t.powerBlocks.delete('svc2')
    t.owners.set('svc2', 'someone/development')
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'refused', code: 'blocked' })
    expect(t.calls.some((line) => line.startsWith('wake'))).toBe(false)
    expect(t.records.join('\n')).toContain('move to edge-2')

    // A finished move gives development a new service: the opt-in does not follow it.
    t.owners.set('svc2', 'app1/development')
    t.instances.set('moved', { ...t.instances.get('svc2')!, uuid: 'moved' })
    t.instances.delete('svc2')
    await t.service.transferInstance('svc2', 'moved')
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'refused', code: 'consent-stale' })
    expect(((await t.call('GET', 'applications/app1/auto-wake')).data as any).problem).toContain('Turn it on again')

    // New addresses are not on the list either.
    t.instances.get('moved')!.url = 'https://shop-dev2.example.com'
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'refused', code: 'unknown-host' })
  })

  test('starts are spaced and capped, and a failed wake is not retried at once', async () => {
    const t = await setup()
    await t.call('PUT', 'applications/app1/auto-wake', { enabled: true })
    await t.putToSleep()
    t.state.failWake = true
    expect((await t.ask('shop-dev.example.com')).body.state).toBe('starting')
    await t.settle()
    expect(t.service.powerHeld('svc2')).toBe(true)
    expect((await t.ask('shop-dev.example.com')).body).toMatchObject({ state: 'limited' })
    for (let i = 1; i < LIMITS.startsPerHour; i++) {
      t.advance(LIMITS.startGapMs + 1000)
      expect((await t.ask('shop-dev.example.com')).body.state).toBe('starting')
      await t.settle()
    }
    t.advance(LIMITS.startGapMs + 1000)
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'limited', retryAfter: 300 })
    expect(t.records.join('\n')).toContain(`${LIMITS.startsPerHour} wakes in the last hour`)
  })

  test('a wake that meets another job waits for the automation round', async () => {
    const t = await setup()
    await t.call('PUT', 'applications/app1/auto-wake', { enabled: true })
    await t.putToSleep()
    t.state.busy = true
    expect((await t.ask('shop-dev.example.com')).body).toEqual({ state: 'queued', retryAfter: 15 })
    await t.service.tick()
    expect(t.calls.some((line) => line.startsWith('wake'))).toBe(false)
    t.state.busy = false
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('wake'))).toEqual(['wake svc2'])
  })

  test('polls per host are rate limited', async () => {
    const t = await setup()
    await t.call('PUT', 'applications/app1/auto-wake', { enabled: true })
    for (let i = 0; i < LIMITS.perHostPerMinute; i++) expect((await t.ask('shop-dev.example.com')).status).toBe(200)
    const limited = await t.ask('shop-dev.example.com')
    expect(limited.status).toBe(429)
    expect(limited.body.state).toBe('limited')
  })
})
