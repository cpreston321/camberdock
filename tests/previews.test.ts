import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { COMMENT_MARK, commentBody, githubWriter, PULL_PAGE, readPullRequests, statusPayload } from '../server/applications/github'
import { type Application, builtInTemplates, checkSnapshot, DEPLOY_ATTEMPTS, type Environment, planPreviews, type PullRequest, type PullSnapshot, retryDelay, stageFor } from '../server/applications/model'
import { createApplications, type Host, type InstanceView } from '../server/applications/service'

const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))

const HOUR = 3_600_000
const sha = (n: number) => n.toString(16).padStart(40, 'a')
const template = builtInTemplates()[0]
const shop = { slug: 'shop', domain: 'example.com' }
const pr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({ number, state: 'open', headSha: sha(number), headRef: `feature-${number}`, headRepo: 'acme/shop', labels: ['preview'], updatedAt: 0, title: `PR ${number}`, ...extra })
const preview = (number: number, extra: Partial<Environment> = {}): Environment => ({
  uuid: `p${number}`,
  stage: 'preview',
  name: `Shop pr-${number}`,
  createdAt: 0,
  createdBy: null,
  pr: number,
  headSha: sha(number),
  lastPushAt: 0,
  baseline: { ...stageFor(template, shop, 'preview', number), branch: `feature-${number}` },
  ...extra,
})
const settings = { enabled: true, label: 'preview', ttlHours: 24, maxActive: 3 }
const plan = (environments: Environment[], snapshot: PullSnapshot, now = 0, extra: Partial<Application> = {}) =>
  planPreviews({ repo: 'acme/shop', previews: settings, environments, ...extra }, snapshot, now).map((d) => `${d.kind}:${'env' in d ? d.env.pr : d.pr.number}`)
const snap = (open: PullRequest[], tracked: PullRequest[] = []): PullSnapshot => ({ open, tracked: Object.fromEntries(tracked.map((p) => [p.number, p])) })

describe('reading GitHub', () => {
  const raw = (number: number) => ({ number, state: 'open', head: { sha: sha(number), ref: `f${number}`, repo: { full_name: 'acme/shop' } }, labels: [{ name: 'preview' }], updated_at: '2026-12-01T00:00:00Z', title: `PR ${number}` })

  test('reads every page, not just the first 50, and each previewed pull request directly', async () => {
    const all = Array.from({ length: 250 }, (_, i) => raw(i + 1))
    const paths: string[] = []
    const github = async (path: string) => {
      paths.push(path)
      const single = path.match(/\/pulls\/(\d+)$/)
      if (single) return { ...raw(Number(single[1])), state: 'closed' }
      const page = Number(new URL(`http://x${path}`).searchParams.get('page'))
      return all.slice((page - 1) * PULL_PAGE, page * PULL_PAGE)
    }
    const snapshot = await readPullRequests(github, 'acme/shop', [7, 260])
    expect(snapshot.open.map((p) => p.number)).toEqual(all.map((p) => p.number))
    expect(paths.filter((p) => p.includes('page=')).length).toBe(3)
    expect(snapshot.tracked[260].state).toBe('closed')
    expect(checkSnapshot(snapshot)).toBeNull()
  })

  test('a failed page or direct read fails the whole read', async () => {
    const failing = async (path: string) => {
      if (path.includes('page=2')) throw new Error('GitHub answered 502')
      return Array.from({ length: PULL_PAGE }, (_, i) => raw(i + 1))
    }
    await expect(readPullRequests(failing, 'acme/shop', [])).rejects.toThrow('502')
    await expect(readPullRequests(async (path) => (path.includes('/pulls/') ? Promise.reject(new Error('rate limited')) : []), 'acme/shop', [3])).rejects.toThrow('rate limited')
    await expect(readPullRequests(async () => ({ message: 'nope' }), 'acme/shop', [])).rejects.toThrow('not return a list')
  })

  test('stops rather than act on a list it could not finish', async () => {
    await expect(readPullRequests(async () => Array.from({ length: PULL_PAGE }, (_, i) => raw(i + 1)), 'acme/shop', [])).rejects.toThrow('more than')
  })

  test('incomplete entries are refused, a deleted head repository is kept as null', () => {
    expect(checkSnapshot(snap([pr(1, { headSha: undefined as any })]))).toContain('no head commit')
    expect(checkSnapshot(snap([pr(1, { labels: undefined as any })]))).toContain('labels')
    expect(checkSnapshot(snap([pr(1, { state: 'closed' })]))).toContain('listed #1 as open')
    expect(checkSnapshot({ open: [], tracked: { 4: pr(5) } })).toContain('asked for #4')
    expect(checkSnapshot(snap([pr(1, { headRepo: null })]))).toBeNull()
  })
})

describe('planning', () => {
  test('a preview past the first 50 open pull requests is kept, and one far down the list is created', () => {
    const open = Array.from({ length: 150 }, (_, i) => pr(i + 1, { labels: i + 1 === 140 ? ['preview'] : [] }))
    open[119] = pr(120)
    expect(plan([preview(120)], snap(open, [pr(120)]))).toEqual(['create:140'])
  })

  test('a preview missing from the open list is held until GitHub confirms it closed', () => {
    expect(plan([preview(3)], snap([]))).toEqual(['hold:3'])
    expect(plan([preview(3)], snap([], [pr(3, { state: 'closed' })]))).toEqual(['expire:3'])
  })

  test('an unknown head repository holds a preview and never creates one', () => {
    expect(plan([preview(3)], snap([pr(3, { headRepo: null })], [pr(3, { headRepo: null })]))).toEqual(['hold:3'])
    expect(plan([], snap([pr(4, { headRepo: null })]))).toEqual(['skip:4'])
  })

  test('maintenance windows and turned-off previews hold every automatic change', () => {
    const closed = snap([], [pr(3, { state: 'closed' })])
    const moved = snap([pr(3, { headSha: sha(99) })], [pr(3, { headSha: sha(99) })])
    expect(planPreviews({ repo: 'acme/shop', previews: settings, environments: [{ ...preview(3), starting: true }] }, closed, 0).map(d => d.kind)).toEqual(['hold'])
    const decisions = planPreviews({ repo: 'acme/shop', previews: settings, environments: [preview(3)] }, closed, 0, (uuid) => uuid === 'p3')
    expect(decisions.map((d) => d.kind)).toEqual(['hold'])
    expect(decisions[0].kind === 'hold' && decisions[0].reason).toContain('maintenance window')
    expect(planPreviews({ repo: 'acme/shop', previews: settings, environments: [preview(3)] }, moved, 0, () => true).map((d) => d.kind)).toEqual(['hold'])
    const off = planPreviews({ repo: 'acme/shop', previews: { ...settings, enabled: false }, environments: [preview(3)] }, closed, 0)
    expect(off.map((d) => d.kind)).toEqual(['hold'])
    expect(off[0].kind === 'hold' && off[0].reason).toContain('previews are off')
  })

  test('an expired head stays suppressed until a new commit', () => {
    const previewSuppressions = [{ pr: 3, headSha: sha(3), at: 0, reason: 'no new commits for 24 hours' }]
    expect(plan([], snap([pr(3)]), 0, { previewSuppressions })).toEqual(['skip:3'])
    expect(plan([], snap([pr(3, { headSha: sha(33) })]), 0, { previewSuppressions })).toEqual(['create:3'])
  })

  test('failed deploys wait, retry a bounded number of times, then expire when idle', () => {
    const moved = snap([pr(3, { headSha: sha(33) })], [pr(3, { headSha: sha(33) })])
    const pending = (attempts: number, nextAt: number) => preview(3, { lastPushAt: 10 * HOUR, pendingDeploy: { sha: sha(33), attempts, nextAt, error: 'verify failed' } })
    expect(plan([pending(1, 11 * HOUR)], moved, 10 * HOUR)).toEqual(['hold:3'])
    expect(plan([pending(1, 11 * HOUR)], moved, 11 * HOUR + 1)).toEqual(['redeploy:3'])
    expect(plan([pending(DEPLOY_ATTEMPTS, 0)], moved, 12 * HOUR)).toEqual(['hold:3'])
    expect(plan([pending(DEPLOY_ATTEMPTS, 0)], moved, 40 * HOUR)).toEqual(['expire:3'])
    // A failed deploy of a newer commit is not idleness.
    expect(plan([pending(1, 0)], moved, 40 * HOUR)).toEqual(['redeploy:3'])
  })
})

// ---- The service against a fake panel whose jobs run only when the test lets them.
async function setup(environments: Environment[], extra: Partial<Application> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'previews-test-'))
  dirs.push(dir)
  const app: Application = { id: 'a1', name: 'Shop', slug: 'shop', domain: 'example.com', projectUuid: 'p', templateId: 'standard', repo: 'acme/shop', path: '', previews: settings, environments, runs: [], promotions: [], createdAt: 0, ...extra }
  await writeFile(join(dir, 'applications.json'), JSON.stringify({ applications: [app], templates: [] }))
  const instances = new Map<string, InstanceView>()
  const view = (uuid: string, liveCommit: string | null): InstanceView => ({ uuid, name: uuid, url: `https://${uuid}.example.com`, siteUrl: `https://${uuid}-site.example.com`, tag: 'latest', healthy: true, version: '1', limits: null, source: null, liveCommit, deployedCommits: [] })
  for (const env of environments) instances.set(env.uuid, view(env.uuid, env.headSha ?? null))
  const calls: string[] = []
  const records: string[] = []
  const queue: (() => Promise<void>)[] = []
  const state = { prs: [] as PullRequest[], readError: null as string | null, failOnce: null as 'start' | 'link' | 'env' | null, deployFails: false, verifyFails: false, maintenance: new Set<string>(), now: 100 * HOUR, n: 0 }
  // GitHub writes are recorded here, never sent anywhere.
  const github = { write: true, posts: [] as { method: string; path: string; body: any }[], fail: null as number | null, gone: new Set<number>(), nextId: 100 }
  const failOnce = (at: 'start' | 'link' | 'env') => {
    if (state.failOnce !== at) return
    state.failOnce = null
    throw new Error(`${at} failed`)
  }
  const host: Host = {
    dataDir: dir,
    features: () => ({ git: true, dns: false, githubWrite: github.write }),
    async githubSend(method, path, body) {
      github.posts.push({ method, path, body })
      if (github.fail) throw Object.assign(new Error(`GitHub answered ${github.fail}`), { githubStatus: github.fail })
      const id = Number(path.match(/comments\/(\d+)$/)?.[1])
      if (method === 'PATCH' && github.gone.has(id)) throw Object.assign(new Error('GitHub answered 404'), { githubStatus: 404 })
      return path.endsWith('/comments') ? { id: ++github.nextId } : {}
    },
    instance: (uuid) => instances.get(uuid) ?? null,
    addressOwner: () => null,
    actor: () => 'operator',
    startJob(kind, target, work) {
      calls.push(`job ${kind} ${target}`)
      queue.push(() => work((line) => calls.push(`log ${line}`)).catch((error) => void calls.push(`failed ${error.message}`)))
      return { id: queue.length }
    },
    busy: () => queue.length > 0,
    validate: async () => {},
    async provision(input, _log, created) {
      const uuid = `svc${++state.n}`
      instances.set(uuid, view(uuid, null))
      calls.push(`provision ${input.name}`)
      await created(uuid)
      failOnce('start')
      return uuid
    },
    resume: async (uuid) => void calls.push(`resume ${uuid}`),
    ownership: async () => ({ state: 'owned' }),
    findOwned: async () => [],
    linkSource: async (uuid) => {
      failOnce('link')
      calls.push(`link ${uuid}`)
    },
    branchHead: async () => ({ sha: sha(1), message: '' }),
    async deploy(uuid, commit) {
      calls.push(`deploy ${uuid} ${commit.slice(-2)}`)
      if (state.deployFails) throw new Error('build failed')
      instances.get(uuid)!.liveCommit = commit
    },
    backup: async () => {},
    lastBackup: async () => null,
    verify: async () => [{ name: 'Answering', ok: !state.verifyFails, detail: state.verifyFails ? 'no answer' : 'ok' }],
    envList: async () => ({}),
    envSet: async (uuid) => {
      failOnce('env')
      calls.push(`env ${uuid}`)
    },
    envRemove: async () => {},
    tables: async () => [],
    exportData: async () => ({ file: '', tables: {} }),
    discardExport: async () => {},
    safetyBackup: async () => '',
    importTable: async () => {},
    applyLimits: async () => {},
    async remove(uuid) {
      calls.push(`remove ${uuid}`)
      instances.delete(uuid)
    },
    async pulls(_repo, tracked) {
      if (state.readError) throw new Error(state.readError)
      return { open: state.prs.filter((p) => p.state === 'open'), tracked: Object.fromEntries(state.prs.filter((p) => tracked.includes(p.number)).map((p) => [p.number, p])) }
    },
    inMaintenance: (uuid) => state.maintenance.has(uuid),
    powerBlocked: (uuid) => (state.maintenance.has(uuid) ? 'it is in a maintenance window' : null),
    record: (level, instance, text) => void records.push(`${level} ${instance}: ${text}`),
  }
  const service = await createApplications(host, () => state.now)
  const run = async () => {
    while (queue.length) await queue[0]().finally(() => queue.shift())
  }
  const poll = async () => {
    await service.pollPreviews()
    await run()
  }
  const current = () => service.store.applications[0]
  const status = async () => ((await service.handle('GET', ['applications', 'a1'], {}, new URLSearchParams())).data as any).previewStatus
  return { dir, state, calls, records, service, poll, run, current, status, instances, github }
}

describe('the preview loop', () => {
  test('a GitHub failure changes nothing and says so', async () => {
    const t = await setup([preview(3)])
    t.state.readError = 'GitHub answered 502'
    await t.poll()
    expect(t.calls).toEqual([])
    expect((await t.status()).error).toContain('Nothing was created, redeployed or removed')
    t.state.readError = null
    t.state.prs = [pr(3, { headSha: 'abc' })]
    await t.poll()
    expect(t.calls).toEqual([])
    expect((await t.status()).error).toContain('incomplete')
  })

  test('a preview GitHub does not confirm closed is never removed', async () => {
    const t = await setup([preview(3)])
    t.state.prs = []
    await t.poll()
    expect(t.calls).toEqual([])
    expect(t.current().environments.map((e) => e.uuid)).toEqual(['p3'])
    expect((await t.status()).notes).toEqual(['Shop pr-3: GitHub did not confirm the state of #3'])
  })

  test('a stale removal is re-checked and skipped when the pull request changed', async () => {
    const t = await setup([preview(3)])
    t.state.now = 1 * HOUR
    t.state.prs = [pr(3, { labels: [] })]
    await t.service.pollPreviews()
    // Between the decision and the job, someone puts the label back.
    t.state.prs = [pr(3)]
    await t.run()
    expect(t.calls).not.toContain('remove p3')
    expect(t.calls.some((line) => line.includes('Kept Shop pr-3'))).toBe(true)
    expect(t.current().environments).toHaveLength(1)

    t.state.prs = [pr(3, { state: 'closed' })]
    await t.service.pollPreviews()
    // The operator opened a maintenance window before the job ran.
    t.state.maintenance.add('p3')
    await t.run()
    expect(t.calls).not.toContain('remove p3')

    t.state.maintenance.clear()
    await t.poll()
    expect(t.calls).toContain('remove p3')
    expect(t.current().environments).toEqual([])
    // A closed pull request is not held back: if it reopens it gets a preview again.
    expect(t.current().previewSuppressions ?? []).toEqual([])
  })

  test('a failed redeploy keeps the old head, retries with a delay, and records success only after verification', async () => {
    const t = await setup([preview(3)])
    t.state.prs = [pr(3, { headSha: sha(33) })]
    t.state.deployFails = true
    await t.poll()
    let env = t.current().environments[0]
    expect(env.headSha).toBe(sha(3))
    expect(env.pendingDeploy).toMatchObject({ sha: sha(33), attempts: 1, nextAt: t.state.now + retryDelay(1), error: 'build failed' })

    // Too early: nothing runs.
    await t.poll()
    expect(t.calls.filter((line) => line.startsWith('deploy'))).toHaveLength(1)

    // The deploy works but verification does not: still not current.
    t.state.deployFails = false
    t.state.verifyFails = true
    t.state.now += retryDelay(1) + 1
    await t.poll()
    env = t.current().environments[0]
    expect(env.headSha).toBe(sha(3))
    expect(env.pendingDeploy?.attempts).toBe(2)

    t.state.verifyFails = false
    t.state.now += retryDelay(2) + 1
    await t.poll()
    env = t.current().environments[0]
    expect(env.headSha).toBe(sha(33))
    expect(env.pendingDeploy).toBeUndefined()
    expect(t.calls.filter((line) => line.startsWith('deploy'))).toEqual(['deploy p3 21', 'deploy p3 21', 'deploy p3 21'])
    // Nothing left to do.
    await t.poll()
    expect(t.calls.filter((line) => line.startsWith('deploy'))).toHaveLength(3)
  })

  test('retries stop after the limit and start again on a new commit', async () => {
    const t = await setup([preview(3)])
    t.state.prs = [pr(3, { headSha: sha(33) })]
    t.state.deployFails = true
    for (let i = 0; i < DEPLOY_ATTEMPTS + 2; i++) {
      await t.poll()
      t.state.now += retryDelay(DEPLOY_ATTEMPTS) + 1
    }
    expect(t.calls.filter((line) => line.startsWith('deploy'))).toHaveLength(DEPLOY_ATTEMPTS)
    expect(t.records.some((line) => line.startsWith('warn') && line.includes('Gave up'))).toBe(true)
    expect((await t.status()).notes[0]).toContain(`failed ${DEPLOY_ATTEMPTS} times`)

    t.state.deployFails = false
    t.state.prs = [pr(3, { headSha: sha(34) })]
    await t.poll()
    expect(t.current().environments[0].headSha).toBe(sha(34))
  })

  test('an idle preview is removed once and not recreated until a new commit or a resume, across restarts', async () => {
    const t = await setup([preview(3)])
    t.state.prs = [pr(3)]
    await t.poll()
    expect(t.calls).toContain('remove p3')
    expect(t.current().previewSuppressions).toMatchObject([{ pr: 3, headSha: sha(3) }])

    await t.poll()
    expect(t.calls.filter((line) => line.startsWith('provision'))).toEqual([])
    expect((await t.status()).notes[0]).toContain('#3: no new commits for 24 hours')

    const saved = JSON.parse(await readFile(join(t.dir, 'applications.json'), 'utf8'))
    expect(saved.applications[0].previewSuppressions).toMatchObject([{ pr: 3, headSha: sha(3) }])

    await t.service.handle('POST', ['applications', 'a1', 'previews', 'resume'], { pr: 3 }, new URLSearchParams())
    expect(t.current().previewSuppressions).toEqual([])
    await expect(t.service.handle('POST', ['applications', 'a1', 'previews', 'resume'], { pr: 3 }, new URLSearchParams())).rejects.toThrow('not held back')
  })

  test('a new commit lifts the suppression', async () => {
    const t = await setup([], { previewSuppressions: [{ pr: 3, headSha: sha(3), at: 0, reason: 'no new commits for 24 hours' }] })
    t.state.prs = [pr(3, { headSha: sha(33) })]
    await t.poll()
    expect(t.current().previewSuppressions).toEqual([])
    expect(t.calls).toContain('provision Shop pr-3')
    const env = t.current().environments[0]
    expect(env.headSha).toBe(sha(33))
  })

  test('a created preview whose deploy fails is not marked current and retries', async () => {
    const t = await setup([])
    t.state.prs = [pr(3)]
    t.state.verifyFails = true
    await t.poll()
    let env = t.current().environments[0]
    expect(env.headSha).toBeUndefined()
    expect(env.pendingDeploy).toMatchObject({ sha: sha(3), attempts: 1 })
    t.state.verifyFails = false
    t.state.now += retryDelay(1) + 1
    await t.poll()
    env = t.current().environments[0]
    expect(env.headSha).toBe(sha(3))
  })

  test('a preview that stopped before it was verified retries every step it still needs', async () => {
    for (const [at, redone] of [['start', ['resume svc1', 'link svc1', 'env svc1']], ['link', ['link svc1', 'env svc1']], ['env', ['link svc1', 'env svc1']]] as const) {
      const t = await setup([], { templateId: 'vars' })
      t.service.store.templates.push({ ...template, id: 'vars', env: { LOG_LEVEL: 'debug' } })
      t.state.prs = [pr(3)]
      t.state.failOnce = at
      await t.poll()
      expect(t.current().environments[0].pendingDeploy).toMatchObject({ sha: sha(3), attempts: 1, error: `${at} failed` })
      t.calls.length = 0
      t.state.now += retryDelay(1) + 1
      await t.poll()
      expect(t.calls.filter((line) => /^(provision|resume|link|env|deploy) /.test(line))).toEqual([...redone, `deploy svc1 ${sha(3).slice(-2)}`])
      const env = t.current().environments[0]
      expect([env.headSha, env.pendingDeploy, env.starting]).toEqual([sha(3), undefined, undefined])
    }
  })

  test('with previews off, nothing is removed and the reason is shown', async () => {
    const t = await setup([preview(3)], { previews: { ...settings, enabled: false } })
    t.state.prs = [pr(3, { state: 'closed' })]
    await t.poll()
    expect(t.calls).toEqual([])
    expect((await t.status()).notes[0]).toContain('previews are off')
  })

  test('a preview removed by hand is not recreated at the same commit', async () => {
    const t = await setup([preview(3)])
    t.state.prs = [pr(3)]
    t.state.now = 1 * HOUR
    await t.service.handle('DELETE', ['applications', 'a1', 'previews', 'p3'], { confirm: 'Shop pr-3' }, new URLSearchParams())
    await t.run()
    await t.poll()
    expect(t.calls.filter((line) => line.startsWith('provision'))).toEqual([])
    expect(t.current().previewSuppressions).toMatchObject([{ pr: 3, headSha: sha(3) }])
  })
})

describe('GitHub status checks and link comments', () => {
  const on = { ...settings, github: { status: true, comment: true } }
  const summary = (posts: { method: string; path: string; body: any }[]) =>
    posts.map(({ method, path, body }) => `${method} ${path.replace('/repos/acme/shop', '')}${body.state ? ` ${body.state}` : ''}`)

  test('nothing is posted unless an application turns it on', async () => {
    const t = await setup([])
    t.state.prs = [pr(5)]
    await t.poll()
    expect(t.current().environments).toHaveLength(1)
    expect(t.github.posts).toEqual([])
    expect((await t.service.handle('GET', ['applications', 'a1'], {}, new URLSearchParams())).data).toMatchObject({ previews: { github: { status: false, comment: false } } })
  })

  test('a new preview reports pending then success, and comments its addresses once', async () => {
    const t = await setup([], { previews: on })
    t.state.prs = [pr(5)]
    await t.poll()
    expect(summary(t.github.posts)).toEqual([`POST /statuses/${sha(5)} pending`, `POST /statuses/${sha(5)} success`, 'POST /issues/5/comments'])
    const success = t.github.posts[1].body
    expect(success).toMatchObject({ context: 'camberdock/preview', target_url: 'https://shop-pr-5-site.example.com' })
    const comment = t.github.posts[2].body.body as string
    expect(comment).toContain('https://shop-pr-5.example.com')
    expect(comment).toContain('https://shop-pr-5-site.example.com')
    expect(comment).toContain(sha(5).slice(0, 7))
    expect(comment).not.toMatch(/admin|key|—/i)
    expect(t.current().environments[0].github).toEqual({ commentId: 101 })
  })

  test('a new commit updates the same comment, and a deleted comment is posted again', async () => {
    const t = await setup([preview(3, { github: { commentId: 42 } })], { previews: on })
    t.state.prs = [pr(3, { headSha: sha(33) })]
    await t.poll()
    expect(summary(t.github.posts)).toEqual([`POST /statuses/${sha(33)} pending`, 'PATCH /issues/comments/42', `POST /statuses/${sha(33)} success`, 'PATCH /issues/comments/42'])
    expect(t.github.posts[3].body.body).toContain(`runs \`${sha(33).slice(0, 7)}\``)

    t.github.posts.length = 0
    t.github.gone.add(42)
    t.state.prs = [pr(3, { headSha: sha(34) })]
    await t.poll()
    expect(summary(t.github.posts)).toEqual([`POST /statuses/${sha(34)} pending`, 'PATCH /issues/comments/42', 'POST /issues/3/comments', `POST /statuses/${sha(34)} success`, 'PATCH /issues/comments/101'])
    expect(t.current().environments[0].github).toEqual({ commentId: 101 })
  })

  test('a failed deploy keeps diagnostics inside the panel', async () => {
    const t = await setup([preview(3)], { previews: on })
    t.state.prs = [pr(3, { headSha: sha(33) })]
    t.state.deployFails = true
    await t.poll()
    const failure = t.github.posts.find((post) => post.body.state === 'failure')!
    expect(failure.body.description).toBe('Preview deploy failed: See Camberdock for details.')
    expect(JSON.stringify(t.github.posts)).not.toContain('build failed')
  })

  test('GitHub refusing a post never stops the deploy, and the refusal is shown on the preview', async () => {
    const t = await setup([preview(3)], { previews: on })
    t.state.prs = [pr(3, { headSha: sha(33) })]
    t.github.fail = 403
    await t.poll()
    const env = t.current().environments[0]
    expect(env.headSha).toBe(sha(33))
    expect(env.github?.problem).toContain('GitHub answered 403')
    expect(t.records.some((line) => line.startsWith('warn') && line.includes('GitHub refused an update for #3'))).toBe(true)

    t.github.fail = null
    t.state.prs = [pr(3, { headSha: sha(34) })]
    await t.poll()
    expect(t.current().environments[0].github?.problem).toBeUndefined()
  })

  test('a removed preview updates its comment and posts no status', async () => {
    const t = await setup([preview(3, { github: { commentId: 42 } })], { previews: on })
    t.state.prs = [pr(3, { state: 'closed' })]
    await t.poll()
    expect(t.calls).toContain('remove p3')
    expect(summary(t.github.posts)).toEqual(['PATCH /issues/comments/42'])
    expect(t.github.posts[0].body.body).toContain('was removed')
    expect(t.github.posts[0].body.body).toContain('pull request #3 is closed')
  })

  test('turning posts on needs a GitHub token, and turning them off is always allowed', async () => {
    const t = await setup([])
    const patch = (github: object) => t.service.handle('PATCH', ['applications', 'a1'], { previews: { github } }, new URLSearchParams())
    t.github.write = false
    await expect(patch({ status: true })).rejects.toThrow('GITHUB_TOKEN')
    await expect(patch({ status: 'yes' as any })).resolves.toBeDefined()
    expect(t.current().previews.github).toEqual({ status: false, comment: false })
    await expect(t.service.handle('PATCH', ['applications', 'a1'], { previews: { github: 'on' } }, new URLSearchParams())).rejects.toThrow('status and comment')
    t.github.write = true
    await patch({ status: true, comment: true })
    expect(t.current().previews.github).toEqual({ status: true, comment: true })
    t.github.write = false
    await patch({ comment: false })
    expect(t.current().previews.github).toEqual({ status: true, comment: false })
    expect(t.records.filter((line) => line.includes('Preview posts to GitHub'))).toHaveLength(2)
  })
})

describe('writing to GitHub', () => {
  test('sends the token, JSON and the exact path, to statuses and comments only', async () => {
    const seen: { url: string; init: RequestInit }[] = []
    const fake = (async (url: string, init: RequestInit) => (seen.push({ url, init }), new Response(JSON.stringify({ id: 7 }), { status: 201 }))) as unknown as typeof fetch
    const send = githubWriter('https://api.github.test', 'ghp_test', fake)
    expect(await send('POST', `/repos/acme/shop/statuses/${sha(5)}`, { state: 'pending' })).toEqual({ id: 7 })
    await send('PATCH', '/repos/acme/shop/issues/comments/9', { body: 'x' })
    expect(seen.map(({ url, init }) => `${init.method} ${url}`)).toEqual([`POST https://api.github.test/repos/acme/shop/statuses/${sha(5)}`, 'PATCH https://api.github.test/repos/acme/shop/issues/comments/9'])
    expect((seen[0].init.headers as Record<string, string>).authorization).toBe('Bearer ghp_test')
    expect(JSON.parse(String(seen[0].init.body))).toEqual({ state: 'pending' })
    for (const path of ['/repos/acme/shop/pulls/5/merge', '/repos/acme/shop/contents/x', '/repos/acme/shop/statuses/main', '/user/repos'])
      await expect(send('POST', path, {})).rejects.toThrow('only statuses and pull request comments')
    expect(seen).toHaveLength(2)
  })

  test('a refusal carries the status and says what to check', async () => {
    const answer = (status: number) => githubWriter('https://api.github.test', 't', (async () => new Response('{}', { status })) as unknown as typeof fetch)
    await expect(answer(403)('POST', '/repos/acme/shop/issues/5/comments', {})).rejects.toMatchObject({ githubStatus: 403, message: expect.stringContaining('may write commit statuses') })
    await expect(answer(401)('POST', '/repos/acme/shop/issues/5/comments', {})).rejects.toThrow('GITHUB_TOKEN was refused')
  })

  test('statuses fit GitHub’s limits and comments carry addresses, never credentials', () => {
    expect(statusPayload('failed', sha(1), null, 'x'.repeat(300)).description).toHaveLength(140)
    expect(statusPayload('deploying', sha(1), 'https://s').target_url).toBeUndefined()
    const body = commentBody({ app: 'Shop', pr: 5, event: 'ready', apiUrl: 'https://a', siteUrl: 'https://s', sha: sha(5), expiresAt: Date.UTC(2026, 11, 20, 9, 30) })
    expect(body.startsWith(COMMENT_MARK)).toBe(true)
    expect(body).toContain('| Removed if idle after | 2026-12-20 09:30 UTC |')
    expect(body).not.toContain('—')
    expect(commentBody({ app: 'Shop', pr: 5, event: 'removed', apiUrl: 'https://a', siteUrl: 'https://s', sha: null, expiresAt: null })).not.toContain('https://a')
  })
})
