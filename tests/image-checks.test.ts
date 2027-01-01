import { afterAll, expect, test } from 'bun:test'
import { createImageChecks, OFFICIAL_REPO } from '../server/upkeep/registry'

const OLD_REPO = 'ghcr.io/get-convex/convex-backend'
const build = (letter: string, day: number) => ({ commit: letter.repeat(40), built: `2026-12-${day}T00:00:00Z` })
const published: Record<string, ReturnType<typeof build> | null> = {}
const registry = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/token') return Response.json({ token: 't' })
    const found = published[url.pathname.split('/')[2]]
    if (!found) return new Response('{}', { status: 403 })
    return Response.json(url.pathname.includes('/manifests/') ? { config: { digest: 'sha256:c' } } : { created: found.built, config: { Labels: { 'org.opencontainers.image.revision': found.commit } } })
  },
})
afterAll(() => registry.stop(true))
const checks = () => createImageChecks(registry.url.origin)

test('an older build is behind, the newest and an unknown one are not', async () => {
  published.convex = build('b', 21)
  const images = checks()
  const { newest, error } = await images.run([OFFICIAL_REPO])
  expect({ newest, error }).toEqual({ newest: build('b', 21), error: null })
  expect(images.judge(OFFICIAL_REPO, build('a', 14), newest)).toEqual({ updateAvailable: true, updateProblem: null })
  expect(images.judge(OFFICIAL_REPO, build('b', 21), newest).updateAvailable).toBe(false)
  expect(images.judge(OFFICIAL_REPO, null, newest).updateAvailable).toBe(false)
})

test('an image name that stopped getting builds is not called up to date', async () => {
  published.convex = build('b', 21)
  published['get-convex'] = build('a', 14)
  const images = checks()
  const { newest } = await images.run([OLD_REPO])
  expect(newest).toEqual(build('b', 21))
  const verdict = images.judge(OLD_REPO, build('a', 14), newest)
  expect(verdict.updateAvailable).toBe(false)
  expect(verdict.updateProblem).toContain('no longer gets the newest builds')
})

test('a failed check keeps what was known before and says why', async () => {
  published.convex = build('b', 21)
  const images = checks()
  const { newest } = await images.run([])
  published.convex = null
  const failed = await images.run([])
  expect(failed.newest).toBeNull()
  expect(failed.error).toContain('403')
  expect(images.judge(OFFICIAL_REPO, build('a', 14), newest)).toMatchObject({ updateAvailable: true, updateProblem: expect.stringContaining('403') })
})
