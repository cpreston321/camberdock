import { expect, test } from 'bun:test'
import { eachLimit, singleFlight } from '../server/services/concurrency'
import { redactor } from '../server/services/redact'
import { oidcVerifier } from '../server/auth/oidc'

test('limits concurrency and drains workers after a failed probe', async () => {
  let active = 0, peak = 0
  await expect(eachLimit([1,2,3,4], 2, async index => {
    peak = Math.max(peak, ++active)
    await Bun.sleep(5)
    active--
    if (index === 1) throw Error('offline')
  })).rejects.toThrow('offline')
  expect(active).toBe(0)
  expect(peak).toBe(2)
})

test('overlapping checks share work and a failed check can retry', async () => {
  let count = 0
  const check = singleFlight(async () => {
    if (++count === 1) throw Error('offline')
    return count
  })
  const first = check()
  expect(check()).toBe(first)
  await expect(first).rejects.toThrow()
  expect(await check()).toBe(2)
})

test('redacts configured keys, connection strings and authorization tokens', () => {
  const scrub = redactor(['example-key'])
  expect(scrub('example-key postgres://user:pass@host Bearer value')).toBe('[redacted] postgres://user:[redacted]@host Bearer [redacted]')
})

test('OIDC refuses incomplete configuration and unsigned proxy identities', async () => {
  expect(() => oidcVerifier('http://issuer', '', '', [])).toThrow()
  const verify = oidcVerifier('https://example.org', 'app', 'https://example.org/keys', ['alice'])
  expect(await verify(new Request('https://example.org', { headers: { 'x-forwarded-user': 'alice' } }))).toBeNull()
})

test('OIDC validates the signature, subject, audience and expiry', async () => {
  const { generateKeyPair, SignJWT } = await import('jose')
  const { verifyIdentity } = await import('../server/auth/oidc')
  const issuer = 'https://issuer.example.com'
  const pair = await generateKeyPair('ES256')
  const verify = verifyIdentity(issuer, 'panel', ['operator'], async () => pair.publicKey)
  async function signed(sub: string, aud: string, exp: string, key = pair.privateKey) {
    const token = await new SignJWT({ sub, aud, iss: issuer }).setProtectedHeader({ alg:'ES256' }).setIssuedAt().setExpirationTime(exp).sign(key)
    return verify(new Request('https://panel.example.com', { headers: { 'x-camberdock-id-token': token } }))
  }
  expect(await signed('operator', 'panel', '1m')).toBe('operator')
  expect(await signed('visitor', 'panel', '1m')).toBeNull()
  expect(await signed('operator', 'other', '1m')).toBeNull()
  expect(await signed('operator', 'panel', '-1m')).toBeNull()
  expect(await signed('operator', 'panel', '1m', (await generateKeyPair('ES256')).privateKey)).toBeNull()
})
