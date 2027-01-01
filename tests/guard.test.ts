import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { callerOf, createGuesses, fromOwnPage } from '../server/auth/guard'
import { fakeWorld, removeTempDirs, startPanel } from './panel-harness'

afterAll(removeTempDirs)
const post = (headers: Record<string, string>) => new Request('https://panel.example.com/api/x', { method: 'POST', headers: { host: 'panel.example.com', ...headers } })

test('writes are taken from the own page only, not from another site on the same domain', () => {
  expect(fromOwnPage(post({ 'sec-fetch-site': 'same-origin' }))).toBe(true)
  expect(fromOwnPage(post({ 'sec-fetch-site': 'same-site' }))).toBe(false)
  expect(fromOwnPage(post({ 'sec-fetch-site': 'cross-site' }))).toBe(false)
  expect(fromOwnPage(post({ origin: 'https://panel.example.com' }))).toBe(true)
  expect(fromOwnPage(post({ origin: 'https://app.example.com' }))).toBe(false)
  expect(fromOwnPage(post({ origin: 'null' }))).toBe(false)
  expect(fromOwnPage(post({}))).toBe(true)
  expect(fromOwnPage(new Request('https://panel.example.com/', { headers: { 'sec-fetch-site': 'cross-site' } }))).toBe(true)
})

test('a caller is who the proxy says, not who the caller says', () => {
  expect(callerOf(post({ 'x-forwarded-for': '1.1.1.1, 203.0.113.9' }), undefined)).toBe('203.0.113.9')
  expect(callerOf(post({}), { requestIP: () => ({ address: '10.0.0.2' }) })).toBe('10.0.0.2')
})

test('guesses lock out the one who guesses, for a minute, with a limit on all together', () => {
  let now = 0
  const guesses = createGuesses(3, 5, () => now)
  for (let i = 0; i < 3; i++) guesses.miss('a')
  expect([guesses.blocked('a'), guesses.blocked('b')]).toEqual([true, false])
  guesses.miss('c')
  guesses.miss('d')
  expect(guesses.blocked('b')).toBe(true)
  now = 60_001
  expect(guesses.blocked('a')).toBe(false)
})

describe('on the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    panel = await startPanel(world)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('a stranger who guesses does not lock the owner out', async () => {
    const stranger = { authorization: 'Bearer nope', 'x-forwarded-for': '198.51.100.4' }
    for (let i = 0; i < 10; i++) await panel.api('GET', '/state', undefined, stranger)
    expect((await panel.api('GET', '/state', undefined, stranger)).status).toBe(429)
    expect((await panel.api('GET', '/state')).status).toBe(200)
  })

  test('a page on a neighbouring site changes nothing, and cannot frame the panel', async () => {
    const before = world.calls.length
    const res = await fetch(`${panel.url}/api/instances/svc1/stop`, { method: 'POST', headers: { authorization: 'Bearer test-password-123456', 'sec-fetch-site': 'same-site', 'content-type': 'text/plain' }, body: '{}' })
    expect(res.status).toBe(403)
    expect(world.calls.length).toBe(before)
    const page = await fetch(panel.url)
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(page.headers.get('x-frame-options')).toBe('DENY')
  })
})
