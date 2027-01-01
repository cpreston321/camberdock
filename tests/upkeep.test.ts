import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpkeep } from '../server/upkeep'
import { createCleanup, planCleanup, templatePattern, type CleanupDeps, type DockerContainer, type DockerImage, type Protection } from '../server/upkeep/cleanup'
import { categorize, commonCommit, ReleaseLog, riskOf, summarize } from '../server/upkeep/releases'
import { hourOfWeek, loadOf, pickWindows, recommendWindows, type Reading } from '../server/upkeep/windows'
import { requiredRole } from '../server/access/roles'

const REPO = 'ghcr.io/get-convex/convex-backend'
const DAY = 86_400_000
const NOW = Date.parse('2026-12-19T12:00:00Z')
const old = (days: number) => Math.floor((NOW - days * DAY) / 1000)

describe('release summaries', () => {
  test('commit titles fall into the first matching category', () => {
    expect(categorize('Migrate persistence to the new index format')).toBe('migration')
    expect(categorize('BREAKING: remove support for node 18')).toBe('breaking')
    expect(categorize('Fix panic in the scheduler')).toBe('reliability')
    expect(categorize('Sanitize the export path')).toBe('security')
    expect(categorize('dashboard: new logs page')).toBe('dashboard')
    expect(categorize('Bump rust toolchain')).toBe('other')
  })

  test('risk follows the most serious category', () => {
    expect(riskOf({ migration: 1, feature: 3 })).toBe('high')
    expect(riskOf({ storage: 1 })).toBe('medium')
    expect(riskOf({ reliability: 2, feature: 1 })).toBe('low')
  })

  test('the summary leads with the serious changes and leaves out the dashboard', () => {
    const summary = summarize({
      from: 'aaaaaaa',
      to: 'bbbbbbb',
      total: 300,
      url: 'https://github.com/x/compare',
      commits: [
        { sha: '1', title: 'Add vector search filters' },
        { sha: '2', title: 'dashboard: dark mode' },
        { sha: '3', title: 'Fix crash on empty table\n\nlong body' },
        { sha: '4', title: 'Migrate the documents table to v12' },
        { sha: '5', title: 'Bump deps' },
      ],
    })
    expect(summary.total).toBe(300)
    expect(summary.read).toBe(5)
    expect(summary.risk).toBe('high')
    expect(summary.headline).toBe('300 commits: 1 migration, 1 storage change, 1 fix.')
    expect(summary.highlights.map((item) => item.sha)).toEqual(['4', '1', '3'])
    expect(summary.highlights[2].title).toBe('Fix crash on empty table')
  })

  test('the commit most instances run is the comparison base', () => {
    expect(commonCommit(['abc1234', null, 'def5678', 'abc1234', 'not a commit'])).toBe('abc1234')
    expect(commonCommit([null, undefined])).toBeNull()
  })

  describe('release log', () => {
    let dir = ''
    beforeAll(async () => (dir = await mkdtemp(join(tmpdir(), 'upkeep-'))))
    afterAll(() => rm(dir, { recursive: true, force: true }))

    test('a commit is detected once, newest first, and survives a reload', async () => {
      const log = await new ReleaseLog(join(dir, 'releases.json'), 2).load()
      expect((await log.detect('1111111aaaa', '2026-12-01', 1))?.previous).toBeNull()
      expect(await log.detect('1111111', '2026-12-01', 2)).toBeNull()
      expect((await log.detect('2222222bbbb', '2026-12-10', 3))?.previous?.commit).toBe('1111111aaaa')
      await log.detect('3333333cccc', '2026-12-18', 4)
      await log.describe('3333333cccc', { summary: null, summaryError: 'GitHub answered 500' })
      const again = await new ReleaseLog(join(dir, 'releases.json')).load()
      expect(again.all().map((entry) => entry.commit)).toEqual(['3333333cccc', '2222222bbbb'])
      expect(again.all()[0].summaryError).toBe('GitHub answered 500')
    })
  })
})

test('an instance whose commit is not known is not called older', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'upkeep-'))
  const upkeep = await createUpkeep({ dataDir: dir, latest: () => ({ commit: 'bbbbbbb', built: '2026-12-19T00:00:00Z', checkedAt: NOW }), checkError: () => null, fleet: () => [{ uuid: 'a', name: 'alpha', commit: null }, { uuid: 'b', name: 'beta', commit: 'aaaaaaa' }], cleanup: {} as any } as any)
  expect(upkeep.releasesView()).toMatchObject({ behind: [{ name: 'beta' }], unknown: ['alpha'] })
  await rm(dir, { recursive: true, force: true })
})

describe('upgrade windows', () => {
  // A week of 5-minute readings: busy 08:00 to 20:00 UTC, quiet 02:00 to 05:00 UTC.
  const week = (scale = 1, days = 7): Reading[] => {
    const readings: Reading[] = []
    const start = Date.parse('2026-12-12T00:00:00Z')
    for (let time = start; time < start + days * DAY; time += 300_000) {
      const hour = new Date(time).getUTCHours()
      const busy = hour >= 8 && hour < 20 ? 1 : hour >= 2 && hour < 5 ? 0.05 : 0.4
      readings.push({ time, backendCpu: busy * 80 * scale, postgresCpu: busy * 30 * scale, latency: 40 + busy * 60 })
    }
    return readings
  }

  test('hour of the week counts from Sunday 00:00 UTC', () => {
    expect(hourOfWeek(Date.parse('2026-12-20T00:30:00Z'))).toBe(0)
    expect(hourOfWeek(Date.parse('2026-12-19T23:00:00Z'))).toBe(167)
  })

  test('readings are scaled per instance, and a flat signal is ignored', () => {
    const points = loadOf([
      { time: 1, backendCpu: 0, postgresCpu: 5, latency: null },
      { time: 2, backendCpu: 100, postgresCpu: 5, latency: null },
    ])
    expect(points.map((point) => point.load)).toEqual([0, 1])
  })

  test('the quietest stretch is picked, without overlapping picks', () => {
    const view = recommendWindows([{ uuid: 'a', name: 'A', readings: week() }, { uuid: 'b', name: 'B', readings: week(10) }], { hours: 2, quietHour: 12 })
    expect(view.basis).toBe('proxy')
    expect(view.proxyNote).toContain('not request counts')
    expect(view.confidence).toBe('high')
    expect(view.picks).toHaveLength(3)
    for (const pick of view.picks) expect([2, 3]).toContain(pick.startHour % 24)
    const starts = view.picks.map((pick) => pick.startHour)
    expect(new Set(starts).size).toBe(3)
    expect(view.quietHour.rank).toBeGreaterThan(12)
    expect(view.instances.every((inst) => inst.pick && [2, 3].includes(inst.pick.startHour % 24))).toBe(true)
  })

  test('little history gives low confidence, and none gives no picks', () => {
    expect(recommendWindows([{ uuid: 'a', name: 'A', readings: week(1, 1) }], { quietHour: 4 }).confidence).toBe('low')
    const empty = recommendWindows([{ uuid: 'a', name: 'A', readings: [] }], { quietHour: 4 })
    expect(empty.confidence).toBe('none')
    expect(empty.picks).toEqual([])
    expect(empty.quietHour.rank).toBeNull()
  })

  test('a stretch needs readings for half its hours', () => {
    const byHour = new Array(168).fill(null)
    byHour[10] = 0
    expect(pickWindows(byHour, 2, 3).map((pick) => pick.startHour)).toEqual([9])
    expect(pickWindows(byHour, 3, 1)).toEqual([])
  })
})

describe('docker cleanup plan', () => {
  const protection = (change: Partial<Protection> = {}): Protection => ({ uuids: new Map([['live1234', 'Instance live']]), imageIds: new Map(), tags: new Map([[`${REPO}:latest`, 'Tag new instances start from']]), latestCommit: 'feedbeef00', ...change })
  const image = (id: string, change: Partial<DockerImage> = {}): DockerImage => ({ Id: `sha256:${id}`, RepoTags: [`${REPO}:${id}`], RepoDigests: [], Created: old(30), Size: 1e9, Labels: { 'org.opencontainers.image.revision': `rev${id}` }, ...change })
  const container = (name: string, change: Partial<DockerContainer> = {}): DockerContainer => ({ Id: `c-${name}`, Names: [`/${name}`], Image: `${REPO}:x`, ImageID: 'sha256:used', State: 'exited', Created: old(30), ...change })
  const plan = (images: DockerImage[], containers: DockerContainer[], change: Partial<Protection> = {}) =>
    planCleanup({ images, containers, repos: [REPO], containerTemplate: 'backend-{uuid}', protection: protection(change), minAgeDays: 14, now: NOW })

  test('only names built from the template match', () => {
    const pattern = templatePattern('backend-{uuid}')
    expect('backend-abc12345'.match(pattern)?.[1]).toBe('abc12345')
    expect(pattern.test('postgres-abc12345')).toBe(false)
    expect(pattern.test('my-backend-abc12345')).toBe(false)
    expect(() => templatePattern('backend')).toThrow()
  })

  test('an unused old Convex image is offered and everything protected is kept with its reason', () => {
    const { candidates, kept } = plan(
      [
        image('unused'),
        image('used'),
        image('rollback'),
        image('young', { Created: old(2) }),
        image('newest', { Labels: { 'org.opencontainers.image.revision': 'feedbeef00aa' } }),
        image('latest', { RepoTags: [`${REPO}:latest`] }),
        image('shared', { RepoTags: [`${REPO}:shared`, 'example/other:1'] }),
        image('foreign', { RepoTags: ['postgres:16'] }),
        image('dangling', { RepoTags: ['<none>:<none>'], RepoDigests: [`${REPO}@sha256:abc`] }),
        image('untagged', { RepoTags: [], RepoDigests: [] }),
      ],
      [container('backend-live1234', { State: 'running' })],
      { imageIds: new Map([['sha256:rollback', 'Rollback image for A']]) },
    )
    expect(candidates.map((item) => item.ref).sort()).toEqual([`${REPO}:unused`, `${REPO}@sha256:abc`])
    const why = Object.fromEntries(kept.map((item) => [item.id, item.protectedBy]))
    expect(why['sha256:used']).toContain('Used by container backend-live1234')
    expect(why['sha256:rollback']).toBe('Rollback image for A')
    expect(why['sha256:young']).toContain('less than 14 days')
    expect(why['sha256:newest']).toContain('Newest Convex release')
    expect(why['sha256:latest']).toBe('Tag new instances start from')
    expect(why['sha256:shared']).toBe('Also known as example/other:1')
    expect(why['sha256:foreign']).toBeUndefined()
    expect(why['sha256:untagged']).toBeUndefined()
  })

  test('only stopped backend containers nobody owns are offered', () => {
    const { candidates, kept } = plan(
      [image('used')],
      [
        container('backend-gone0001'),
        container('backend-live1234'),
        container('backend-moving01'),
        container('backend-running1', { State: 'running' }),
        container('backend-paused01', { State: 'paused' }),
        container('backend-young001', { Created: old(1) }),
        container('backend-other001', { Image: 'nginx:1', ImageID: 'sha256:nginx' }),
        container('backend-byid0001', { Image: 'sha256:used', ImageID: 'sha256:used' }),
        container('postgres-gone0001'),
      ],
      { uuids: new Map([['live1234', 'Instance live'], ['moving01', 'Part of the move of M']]) },
    )
    expect(candidates.map((item) => item.ref).sort()).toEqual(['backend-byid0001', 'backend-gone0001'])
    const why = Object.fromEntries(kept.map((item) => [item.ref, item.protectedBy]))
    expect(why['backend-live1234']).toBe('Instance live')
    expect(why['backend-moving01']).toBe('Part of the move of M')
    expect(why['backend-running1']).toBe('It is running')
    expect(why['backend-paused01']).toBe('It is paused')
    expect(why['backend-young001']).toContain('less than 14 days')
    expect(why['backend-other001']).toContain('not a Convex backend image')
    expect(why['postgres-gone0001']).toBeUndefined()
  })
})

describe('docker cleanup execution', () => {
  function harness(change: Partial<CleanupDeps> = {}) {
    let images: DockerImage[] = [
      { Id: 'sha256:a', RepoTags: [`${REPO}:a`, `${REPO}:fleet-a`], RepoDigests: [], Created: old(30), Size: 5e8 },
      { Id: 'sha256:b', RepoTags: [`${REPO}:b`], RepoDigests: [], Created: old(30), Size: 5e8 },
    ]
    let containers: DockerContainer[] = [{ Id: 'c1', Names: ['/backend-gone0001'], Image: `${REPO}:z`, ImageID: 'sha256:z', State: 'exited', Created: old(30) }]
    const removed: string[] = []
    const state = { blocked: null as string | null, running: false, protect: new Map<string, string>() }
    const deps: CleanupDeps = {
      snapshot: async () => ({ images, containers }),
      protection: async () => ({ uuids: new Map(), imageIds: state.protect, tags: new Map(), latestCommit: null }),
      blocked: () => state.blocked,
      repos: () => [REPO],
      containerTemplate: 'backend-{uuid}',
      minAgeDays: 14,
      executeEnabled: true,
      imageId: async (ref) => images.find(image => image.RepoTags?.includes(ref) || image.Id === ref)?.Id ?? null,
      removeImageRef: async (ref) => void removed.push(ref),
      removeContainer: async (id) => void removed.push(id),
      inspectContainer: async () => ({ State: { Status: state.running ? 'running' : 'exited', Running: state.running } }),
      now: () => NOW,
      ...change,
    }
    return { cleanup: createCleanup(deps), removed, state, setImages: (next: DockerImage[]) => (images = next), setContainers: (next: DockerContainer[]) => (containers = next) }
  }

  test('preview only by default refuses removal', async () => {
    const { cleanup, removed } = harness({ executeEnabled: false })
    const plan = await cleanup.preview()
    expect(plan.executeEnabled).toBe(false)
    expect(plan.candidates).toHaveLength(3)
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:a'], confirm: 'remove 1' })).rejects.toThrow('preview only')
    expect(removed).toEqual([])
  })

  test('removal needs a known plan, chosen items from it and the exact phrase', async () => {
    const { cleanup, removed } = harness()
    const plan = await cleanup.preview()
    await expect(cleanup.execute({ planId: 'nope', ids: ['sha256:a'], confirm: 'remove 1' })).rejects.toThrow('unknown')
    await expect(cleanup.execute({ planId: plan.planId, ids: [], confirm: 'remove 0' })).rejects.toThrow('at least one')
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:other'], confirm: 'remove 1' })).rejects.toThrow('not in the preview')
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:a'], confirm: 'yes' })).rejects.toThrow('Type "remove 1"')
    const result = await cleanup.execute({ planId: plan.planId, ids: ['sha256:a', 'c1'], confirm: 'remove 2' })
    expect(result.removed).toEqual(['c1', 'sha256:a'])
    expect(removed).toEqual(['c1', `${REPO}:a`, `${REPO}:fleet-a`])
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:b'], confirm: 'remove 1' })).rejects.toThrow('unknown')
  })

  test('a tag moved after the second inventory cannot remove the new image', async () => {
    const { cleanup, removed } = harness({ imageId: async () => 'sha256:new' })
    const plan = await cleanup.preview()
    const result = await cleanup.execute({ planId: plan.planId, ids: ['sha256:a'], confirm: 'remove 1' })
    expect(removed).toEqual([])
    expect(result.skipped).toHaveLength(1)
  })

  test('a plan expires', async () => {
    let clock = NOW
    const { cleanup } = harness({ now: () => clock, planTtlMs: 1000 })
    const plan = await cleanup.preview()
    clock += 2000
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:a'], confirm: 'remove 1' })).rejects.toThrow('too old')
  })

  test('everything is checked again before removal', async () => {
    const { cleanup, removed, state, setImages } = harness()
    const plan = await cleanup.preview()
    // After the preview: image a became a rollback target, image b was retagged, the container started.
    state.protect.set('sha256:a', 'Rollback image for A')
    setImages([
      { Id: 'sha256:a', RepoTags: [`${REPO}:a`, `${REPO}:fleet-a`], RepoDigests: [], Created: old(30) },
      { Id: 'sha256:b', RepoTags: [`${REPO}:b`, `${REPO}:b2`], RepoDigests: [], Created: old(30) },
    ])
    state.running = true
    const result = await cleanup.execute({ planId: plan.planId, ids: ['sha256:a', 'sha256:b', 'c1'], confirm: 'remove 3' })
    expect(result.removed).toEqual([])
    expect(Object.fromEntries(result.skipped.map((item) => [item.id, item.reason]))).toEqual({ c1: 'It is running now', 'sha256:a': 'Rollback image for A', 'sha256:b': 'It changed since the preview' })
    expect(removed).toEqual([])
  })

  test('a running job blocks removal', async () => {
    const { cleanup, state } = harness()
    const plan = await cleanup.preview()
    state.blocked = 'Upgrade on A is running'
    await expect(cleanup.execute({ planId: plan.planId, ids: ['sha256:a'], confirm: 'remove 1' })).rejects.toThrow('Upgrade on A is running')
  })

  test('a Docker refusal keeps the item and reports it', async () => {
    const { cleanup } = harness({ removeImageRef: async () => Promise.reject(new Error('conflict: image is being used')) })
    const plan = await cleanup.preview()
    const result = await cleanup.execute({ planId: plan.planId, ids: ['sha256:b'], confirm: 'remove 1' })
    expect(result.skipped[0].reason).toContain('Docker refused')
  })
})

describe('upkeep access', () => {
  test('viewers read releases and windows, operators preview, only owners remove', () => {
    expect(requiredRole('GET', '/api/upkeep')).toBe('viewer')
    expect(requiredRole('GET', '/api/upkeep/cleanup')).toBe('operator')
    expect(requiredRole('POST', '/api/upkeep/cleanup')).toBe('owner')
  })
})
