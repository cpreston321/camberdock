import { startServer } from './spawn'
import { afterAll, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Limits } from '../shared/contracts'
import {
  builtInTemplates,
  canDelete,
  compareSides,
  driftOf,
  type Environment,
  expandHost,
  capLimits,
  looksSecret,
  parseCopy,
  parseTemplate,
  planPreviews,
  planStages,
  type PullRequest,
  stageFor,
  type Application,
} from '../server/applications/model'
import { createApplications, type Host, type InstanceView, type ProvisionInput } from '../server/applications/service'
import {
  type ActivityEvidence,
  builtInPresets,
  DEFAULT_SLEEP,
  idleVerdict,
  looksPersonal,
  parsePreset,
  parseRefresh,
  parseSleep,
  presetFits,
  refreshSettingsProblem,
  sanitizeDocument,
  savingsOf,
  strayFields,
} from '../server/applications/lifecycle'

const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))
const SHA = (n: number) => String(n).repeat(40).slice(0, 40)

const template = builtInTemplates()[0]
const app = { name: 'Shop', slug: 'shop', domain: 'example.com', repo: 'acme/shop', path: '' }

describe('templates', () => {
  test('expand addresses per stage and pull request', () => {
    expect(stageFor(template, app, 'production').apiHost).toBe('shop.example.com')
    expect(stageFor(template, app, 'development').siteHost).toBe('shop-dev-site.example.com')
    expect(stageFor(template, app, 'preview', 42).apiHost).toBe('shop-pr-42.example.com')
    expect(expandHost('{app}-{stage}.{domain}', { app: 'a', domain: 'b.io', stage: 'development' })).toBe('a-dev.b.io')
  })

  test('refuse secrets, unknown placeholders and previews without {pr}', () => {
    const base = { name: 'Mine', stages: template.stages }
    expect(parseTemplate(base, 't1', 1).stages.production.limits.backendMemory).toBe('4G')
    expect(() => parseTemplate({ ...base, env: { STRIPE_SECRET_KEY: 'x' } }, 't1', 1)).toThrow('looks like a secret')
    expect(() => parseTemplate({ ...base, stages: { ...template.stages, production: { ...template.stages.production, apiHost: '{user}.example.com' } } }, 't1', 1)).toThrow('{user}')
    expect(() => parseTemplate({ ...base, stages: { ...template.stages, preview: { ...template.stages.preview, apiHost: 'pr.example.com' } } }, 't1', 1)).toThrow('{pr}')
    expect(parseTemplate({ ...base, env: { LOG_LEVEL: 'debug' } }, 't1', 1).env).toEqual({ LOG_LEVEL: 'debug' })
  })

  test('names ending in _KEY and well known key names are secrets, a camelCase Key field is not', () => {
    for (const name of ['STRIPE_KEY', 'ENCRYPTION_KEY', 'DEPLOY_KEY', 'JWT_KEY', 'CONVEX_SELF_HOSTED_ADMIN_KEY', 'SERVICE_KEY_BASE64', 'stripeKey', 'encryptionKey']) expect([name, looksSecret(name)]).toEqual([name, true])
    for (const name of ['sortKey', 'key', 'KEYBOARD_LAYOUT', 'monkey']) expect([name, looksSecret(name)]).toEqual([name, false])
  })

  test('the plan says why a step is skipped', () => {
    const [prod] = planStages({ ...app, repo: '' }, template, ['production'], { git: true, dns: false })
    expect(prod.steps.find((step) => step.id === 'deploy')?.skip).toBe('No repository given')
    expect(prod.steps.find((step) => step.id === 'backup')?.skip).toBeUndefined()
    const [dev] = planStages(app, template, ['development'], { git: false, dns: true })
    expect(dev.steps.find((step) => step.id === 'deploy')?.skip).toContain('ALLOW_GIT_DEPLOYS')
    expect(dev.steps.find((step) => step.id === 'backup')?.skip).toBeDefined()
  })
})

const env = (stage: Environment['stage'], extra: Partial<Environment> = {}): Environment => ({
  uuid: `${stage}-uuid`,
  stage,
  name: stage,
  createdAt: 0,
  createdBy: null,
  baseline: stageFor(template, app, stage, extra.pr),
  ...extra,
})

test('a fractional production memory limit caps development in whole megabytes', () => {
  const want = { backendCpus: '1', backendMemory: '2G', postgresCpus: '1', postgresMemory: '2G' }
  expect(capLimits(want, { ...want, backendMemory: '1.5G', postgresMemory: '512.5m' })).toEqual({ ...want, backendMemory: '1536M', postgresMemory: '512M' })
})

describe('drift', () => {
  test('equal limits written differently are not drift', () => {
    const prod = env('production')
    const seen = { limits: { ...prod.baseline.limits, backendMemory: '4096M' }, tag: 'latest', url: 'https://shop.example.com', siteUrl: 'https://shop-site.example.com', source: { repo: 'acme/shop', branch: 'main', path: '', autoDeploy: false } }
    expect(driftOf(app, prod, seen)).toEqual([])
  })

  test('reports limits, tag, address and source changes with how to fix them', () => {
    const prod = env('production')
    const drift = driftOf(app, prod, { limits: { ...prod.baseline.limits, backendCpus: '4' }, tag: 'abc', url: 'https://other.example.com', siteUrl: 'https://shop-site.example.com', source: { repo: 'acme/shop', branch: 'hotfix', path: '', autoDeploy: true } })
    expect(drift.map((d) => [d.field, d.fix])).toEqual([
      ['limits.backendCpus', 'limits'],
      ['image tag', 'manual'],
      ['API address', 'manual'],
      ['branch', 'source'],
      ['auto-deploy', 'source'],
    ])
    expect(driftOf(app, prod, { limits: null, tag: null, url: 'https://shop.example.com', siteUrl: 'https://shop-site.example.com', source: null })[0].actual).toBe('not linked')
  })
})

test('comparison never returns variable values', () => {
  const side = (name: string, vars: Record<string, string>) => ({ uuid: name, name, stage: 'production' as const, healthy: true, version: '1', tag: 'latest', limits: null, commit: SHA(1), branch: 'main', lastBackup: null, env: vars })
  const result = compareSides(side('a', { API_TOKEN: 'value-left-secret', MODE: 'x', ONLY_A: '1' }), side('b', { API_TOKEN: 'value-right-secret', MODE: 'x', ONLY_B: '1' }))
  expect(result.env).toEqual([
    { name: 'API_TOKEN', secret: true, state: 'different' },
    { name: 'MODE', secret: false, state: 'same' },
    { name: 'ONLY_A', secret: false, state: 'only-left' },
    { name: 'ONLY_B', secret: false, state: 'only-right' },
  ])
  expect(JSON.stringify(result)).not.toContain('value-left')
  expect(JSON.stringify(result)).not.toContain('value-right')
  expect(result.rows.find((row) => row.field === 'Deployed commit')?.same).toBe(true)
  // Two secrets Convex will not show are not known to be equal.
  const hidden = { KEY: '[Secret omitted]' }
  expect(compareSides(side('a', hidden), side('b', hidden)).env).toEqual([{ name: 'KEY', secret: expect.any(Boolean), state: 'unknown' }])
})

test('copies take nothing by default and secrets only when confirmed', () => {
  expect(parseCopy({}, 'production')).toEqual({ tables: [], env: [], includeSecrets: false })
  expect(() => parseCopy({ tables: ['_storage'] }, 'production')).toThrow('System tables')
  expect(() => parseCopy({ env: ['OPENAI_API_KEY', 'MODE'] }, 'production')).toThrow('OPENAI_API_KEY looks like a secret')
  expect(parseCopy({ env: ['OPENAI_API_KEY'], includeSecrets: true }, 'production').env).toEqual(['OPENAI_API_KEY'])
})

describe('previews', () => {
  const pr = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({ number, state: 'open', headSha: SHA(number), headRef: `feature-${number}`, headRepo: 'acme/shop', labels: ['preview'], updatedAt: 0, title: `PR ${number}`, ...extra })
  const base = { repo: 'acme/shop', previews: { enabled: true, label: 'preview', ttlHours: 24, maxActive: 2 }, environments: [] as Environment[] }
  // GitHub as the host reports it: the open list, and a direct read of every pull request given.
  const snap = (prs: PullRequest[]) => ({ open: prs.filter((p) => p.state === 'open'), tracked: Object.fromEntries(prs.map((p) => [p.number, p])) })

  test('only labelled pull requests from the repository itself, up to the limit', () => {
    const decisions = planPreviews(base, snap([pr(1), pr(2, { labels: [] }), pr(3, { headRepo: 'stranger/shop' }), pr(4), pr(5)]), 0)
    expect(decisions.map((d) => `${d.kind}:${'pr' in d ? d.pr.number : d.env.pr}`)).toEqual(['create:1', 'skip:3', 'create:4', 'skip:5'])
  })

  test('expire closed, unlabelled, forked and idle previews, redeploy new commits and hold unconfirmed ones', () => {
    const hour = 3_600_000
    const environments = [
      env('preview', { uuid: 'p1', pr: 1, headSha: SHA(1), createdAt: 0 }),
      env('preview', { uuid: 'p2', pr: 2, headSha: SHA(2), createdAt: 0 }),
      env('preview', { uuid: 'p3', pr: 3, headSha: 'old', createdAt: 0 }),
      env('preview', { uuid: 'p4', pr: 4, headSha: SHA(4), createdAt: 0, keepUntil: 100 * hour }),
      env('preview', { uuid: 'p5', pr: 5, headSha: SHA(5), createdAt: 0 }),
      env('preview', { uuid: 'p6', pr: 6, headSha: SHA(6), createdAt: 0 }),
    ]
    const decisions = planPreviews({ ...base, environments }, snap([pr(1, { state: 'closed' }), pr(2), pr(3), pr(4), pr(5, { labels: [] })]), 30 * hour)
    expect(decisions.map((d) => `${d.kind}:${'env' in d ? d.env.pr : d.pr.number}`)).toEqual(['expire:1', 'expire:2', 'redeploy:3', 'expire:5', 'hold:6'])
  })

  test('the repository name matches whatever its casing, and another owner is still a fork', () => {
    const typed = { ...base, repo: 'Acme/Shop' }
    expect(planPreviews(typed, snap([pr(1)]), 0).map((d) => d.kind)).toEqual(['create'])
    expect(planPreviews({ ...typed, environments: [env('preview', { uuid: 'p1', pr: 1, headSha: SHA(1) })] }, snap([pr(1)]), 0)).toEqual([])
    expect(planPreviews(typed, snap([pr(2, { headRepo: 'stranger/Shop' })]), 0).map((d) => d.kind)).toEqual(['skip'])
  })

  test('turning previews off never removes or redeploys', () => {
    const environments = [env('preview', { uuid: 'p1', pr: 1, headSha: SHA(1) })]
    const off = { ...base, previews: { ...base.previews, enabled: false }, environments }
    expect(planPreviews(off, snap([pr(1), pr(2)]), 0)).toEqual([])
    expect(planPreviews(off, snap([pr(1, { state: 'closed' })]), 0).map((d) => d.kind)).toEqual(['hold'])
  })

  test('nothing but a recorded preview can be deleted', () => {
    const application = { environments: [env('production', { uuid: 'prod' }), env('preview', { uuid: 'p1', pr: 1 })] } as Application
    expect(canDelete(application, 'prod')).toContain('production')
    expect(canDelete(application, 'unknown')).toContain('not part')
    expect(canDelete(application, 'p1')).toBeNull()
  })
})

// ---- The service against a fake panel.
function fakeHost(dataDir: string) {
  const instances = new Map<string, InstanceView>()
  const calls: string[] = []
  const jobs: Promise<void>[] = []
  const branchHeads: Record<string, string> = { main: SHA(7), develop: SHA(8) }
  let pulls: PullRequest[] = []
  let failVerify = false
  let n = 0
  const limitsOf = (input: Limits) => ({ ...input })
  // What Coolify holds, whether or not it has started and joined the fleet.
  const services = new Map<string, { owner?: string }>()
  let failStart = false
  let crashBeforeRecord = false
  const start = (uuid: string, input: ProvisionInput) => {
    if (failStart) throw new Error(`The backend did not come up within 7 minutes. Look at service ${uuid} in Coolify.`)
    instances.set(uuid, { uuid, name: input.name, url: `https://${input.apiHost}`, siteUrl: `https://${input.siteHost}`, tag: input.tag, healthy: true, version: '1.0', limits: limitsOf(input.limits), source: null, liveCommit: null, deployedCommits: [], stopped: false })
  }
  // Documents per table, for refreshes that read and write real JSON lines.
  const docs: Record<string, Record<string, Record<string, unknown>[]>> = {}
  const exportedDocs = new Map<string, Record<string, Record<string, unknown>[]>>()
  const activity = new Map<string, ActivityEvidence>()
  let failSleep = false
  let exportCount = 0
  const records: string[] = []
  let leakyImport = false
  // Documents per table on each instance, and the exports taken from them.
  const data: Record<string, Record<string, number>> = { svc1: { messages: 3, users: 2 } }
  const exports = new Map<string, Record<string, number>>()
  let failImport: string | null = null
  let failEnvSet = false
  // Variables both environments hold that Convex marks as secret.
  const secretEnv: Record<string, string> = {}
  let lossyImport = false
  const powerBlocks = new Map<string, string>()
  const host: Host = {
    dataDir,
    features: () => ({ git: true, dns: true }),
    instance: (uuid) => instances.get(uuid) ?? null,
    addressOwner: (address) => [...instances.values()].find((inst) => inst.url === `https://${address}`)?.name ?? null,
    actor: () => 'operator',
    startJob(kind, target, work) {
      calls.push(`job ${kind} ${target}`)
      jobs.push(work((line) => calls.push(`log ${line}`)).catch((error) => void calls.push(`failed ${error.message}`)))
      return { id: jobs.length }
    },
    busy: () => false,
    validate: async (input) => {
      if (input.apiHost.includes('taken')) throw new Error('taken')
    },
    async provision(input, _log, created) {
      const uuid = `svc${++n}`
      calls.push(`provision ${input.name} ${input.apiHost}`)
      services.set(uuid, { owner: input.owner })
      if (crashBeforeRecord) throw new Error('Coolify POST /services timed out')
      await created(uuid)
      start(uuid, input)
      return uuid
    },
    async resume(uuid, input) {
      calls.push(`resume ${uuid}`)
      start(uuid, input)
    },
    ownership: async (uuid, owner) => {
      const service = services.get(uuid)
      if (!service) return { state: 'missing' }
      return service.owner === owner ? { state: 'owned' } : { state: 'foreign', detail: `that service is marked as created for ${service.owner ?? 'nothing'}` }
    },
    findOwned: async (owner) => [...services].filter(([, service]) => service.owner === owner).map(([uuid]) => uuid),
    async linkSource(uuid, source) {
      calls.push(`link ${uuid} ${source.branch}`)
      instances.get(uuid)!.source = source
    },
    branchHead: async (_repo, branch) => ({ sha: branchHeads[branch] ?? SHA(9), message: 'head' }),
    async deploy(uuid, sha) {
      calls.push(`deploy ${uuid} ${sha.slice(0, 3)}`)
      const inst = instances.get(uuid)!
      inst.liveCommit = sha
      inst.deployedCommits.push(sha)
    },
    backup: async (uuid) => void calls.push(`backup ${uuid}`),
    lastBackup: async () => null,
    verify: async () => [{ name: 'Answering', ok: !failVerify, detail: failVerify ? 'no answer' : 'version 1.0' }],
    envList: async (uuid) => (uuid === 'svc1' ? { MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_x', ...secretEnv } : { MODE: 'dev', ...secretEnv }),
    async envSet(uuid, values) {
      if (failEnvSet && Object.values(values).includes('live')) throw new Error('convex env set failed')
      calls.push(`env ${uuid} ${Object.keys(values).join(',')}`)
    },
    envRemove: async (uuid, names) => void calls.push(`env-remove ${uuid} ${names.join(',')}`),
    tables: async (uuid) => Object.keys(data[uuid] ?? {}),
    async exportData(uuid) {
      const file = `export-${++exportCount}-${uuid}.zip`
      const counts = { ...data[uuid], ...Object.fromEntries(Object.entries(docs[uuid] ?? {}).map(([table, list]) => [table, list.length])) }
      exports.set(file, counts)
      exportedDocs.set(file, structuredClone(docs[uuid] ?? {}))
      calls.push(`export ${uuid}`)
      return { file, tables: counts }
    },
    discardExport: async (file) => void exports.delete(file),
    async safetyBackup(uuid) {
      calls.push(`safety ${uuid}`)
      return `safety-${uuid}.zip`
    },
    async importTable(uuid, file, table) {
      if (failImport === table) throw new Error('convex import failed')
      calls.push(`import ${uuid} ${table}`)
      data[uuid] = { ...data[uuid], [table]: lossyImport ? 0 : exports.get(file)![table] }
    },
    applyLimits: async (uuid, limits) => void (instances.get(uuid)!.limits = limits),
    async remove(uuid) {
      calls.push(`remove ${uuid}`)
      instances.delete(uuid)
    },
    pulls: async (_repo, tracked) => ({ open: pulls.filter((p) => p.state === 'open'), tracked: Object.fromEntries(pulls.filter((p) => tracked.includes(p.number)).map((p) => [p.number, p])) }),
    inMaintenance: () => false,
    powerBlocked: (uuid) => powerBlocks.get(uuid) ?? null,
    record: (level, instance, text) => void records.push(`${level} ${instance}: ${text}`),
    activity: (uuid) => activity.get(uuid) ?? null,
    async sleep(uuid) {
      if (failSleep) throw new Error('Coolify refused the stop')
      calls.push(`sleep ${uuid}`)
      Object.assign(instances.get(uuid)!, { stopped: true, healthy: false })
    },
    async wake(uuid) {
      calls.push(`wake ${uuid}`)
      Object.assign(instances.get(uuid)!, { stopped: false, healthy: true })
    },
    async extractTable(archive, table) {
      const list = exportedDocs.get(archive)?.[table]
      if (!list) throw new Error(`the export has no ${table}/documents.jsonl`)
      const file = join(dataDir, `extract-${archive}-${table}.jsonl`)
      await writeFile(file, list.map((doc) => JSON.stringify(doc)).join('\n') + '\n')
      return { file, cleanup: () => rm(file, { force: true }) }
    },
    async importDocuments(uuid, table, file) {
      calls.push(`import-docs ${uuid} ${table}`)
      const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line))
      docs[uuid] = { ...docs[uuid], [table]: leakyImport ? lines.map((doc) => ({ ...doc, leaked: true })) : lines }
    },
  }
  return {
    host,
    calls,
    instances,
    settle: () => Promise.all(jobs),
    setPulls: (next: PullRequest[]) => (pulls = next),
    failVerify: (value: boolean) => (failVerify = value),
    services,
    exports,
    data,
    failStart: (value: boolean) => (failStart = value),
    crashBeforeRecord: (value: boolean) => (crashBeforeRecord = value),
    failImport: (table: string | null) => (failImport = table),
    failEnvSet: (value: boolean) => (failEnvSet = value),
    secretEnv,
    lossyImport: (value: boolean) => (lossyImport = value),
    docs,
    activity,
    records,
    failSleep: (value: boolean) => (failSleep = value),
    leakyImport: (value: boolean) => (leakyImport = value),
    powerBlocks,
  }
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'apps-test-'))
  dirs.push(dir)
  const fake = fakeHost(dir)
  const time = { now: 1_000_000 }
  const service = await createApplications(fake.host, () => time.now++)
  const call = (method: string, path: string, body: any = {}) => service.handle(method, path.split('/').filter(Boolean), body, new URL(`http://x/${path}`).searchParams)
  return { ...fake, service, call, dir, time, advance: (ms: number) => void (time.now += ms) }
}

describe('applications', () => {
  test('a moved environment retains its application across a restart', async () => {
    const t = await setup()
    await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard' })
    await t.settle()
    const owner = t.service.ownerOf('svc1')!
    await expect(t.service.transferInstance('svc1', 'svc2')).rejects.toThrow('already belongs')
    await t.service.transferInstance('svc1', 'moved')
    const again = await createApplications(t.host)
    expect(again.ownerOf('svc1')).toBeUndefined()
    expect(again.ownerOf('moved')?.id).toBe(owner.id)
  })

  test('one click provisions production and development, then a second run resumes', async () => {
    const t = await setup()
    t.failVerify(true)
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard' })) as any
    expect(created.status).toBe(202)
    await t.settle()
    const id = created.data.application.id
    let view = (await t.call('GET', `applications/${id}`)).data as any
    // Verification failed on production, so the run stopped before development.
    expect(view.environments.map((e: any) => [e.stage, e.instance.url])).toEqual([['production', 'https://shop.example.com']])
    expect(view.runs[0].ok).toBe(false)
    expect(view.runs[0].steps.find((s: any) => s.id === 'verify').state).toBe('failed')
    expect(t.calls).toContain('backup svc1')

    t.failVerify(false)
    await t.call('POST', `applications/${id}/provision`, { stages: ['production', 'development'] })
    await t.settle()
    view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.runs[0].ok).toBe(true)
    expect(t.calls.filter((line) => line.startsWith('provision'))).toEqual(['provision Shop shop.example.com', 'provision Shop dev shop-dev.example.com'])
    expect(t.calls.filter((line) => line.startsWith('deploy'))).toEqual([`deploy svc1 ${SHA(7).slice(0, 3)}`, `deploy svc2 ${SHA(8).slice(0, 3)}`])
    // Development's template turns backups off.
    expect(t.calls).not.toContain('backup svc2')
    expect(view.environments.every((e: any) => e.drift.length === 0)).toBe(true)
  })

  test('the plan reports problems and nothing is created while any remain', async () => {
    const t = await setup()
    const body = { name: 'Taken', domain: 'example.com', projectUuid: 'p1', templateId: 'standard' }
    const plan = (await t.call('POST', 'applications/plan', body)).data as any
    expect(plan.problems.join(' ')).toContain('production: taken')
    expect(plan.plan.map((stage: any) => stage.spec.apiHost)).toEqual(['taken.example.com', 'taken-dev.example.com'])
    await expect(t.call('POST', 'applications', body)).rejects.toThrow('taken')
    expect(t.service.store.applications).toEqual([])
    expect(t.calls.filter((line) => line.startsWith('provision'))).toEqual([])
  })

  test('promotes exactly the commit development ran, after a production backup', async () => {
    const t = await setup()
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop' })) as any
    await t.settle()
    const id = data.application.id
    await expect(t.call('POST', `applications/${id}/promote`, { from: 'svc2', to: 'svc1', sha: SHA(3) })).rejects.toThrow('never deployed')
    await expect(t.call('POST', `applications/${id}/promote`, { from: 'svc1', to: 'svc1' })).rejects.toThrow('two different')
    t.calls.length = 0
    await t.call('POST', `applications/${id}/promote`, { from: 'svc2', to: 'svc1' })
    await t.settle()
    expect(t.calls.filter((line) => /^(backup|deploy)/.test(line))).toEqual(['backup svc1', `deploy svc1 ${SHA(8).slice(0, 3)}`])
    const view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.promotions[0]).toMatchObject({ from: 'svc2', to: 'svc1', sha: SHA(8), ok: true, by: 'operator' })
    await expect(t.call('POST', `applications/${id}/promote`, { from: 'svc2', to: 'svc1' })).rejects.toThrow('already runs')
    // Development auto-deploys develop, so a promotion into it would be undone.
    await expect(t.call('POST', `applications/${id}/promote`, { from: 'svc1', to: 'svc2', sha: SHA(7) })).rejects.toThrow('auto-deploys develop')
  })

  test('development copies are selective and never go into production', async () => {
    const t = await setup()
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop' })) as any
    await t.settle()
    const id = data.application.id
    await expect(t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2' })).rejects.toThrow('Nothing is copied by default')
    await expect(t.call('POST', `applications/${id}/copy`, { from: 'svc2', to: 'svc1', tables: ['users'] })).rejects.toThrow('never into production')
    await expect(t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2', env: ['STRIPE_SECRET_KEY'] })).rejects.toThrow('looks like a secret')
    await expect(t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2', tables: ['users', 'orders'], env: ['MODE', 'MISSING'] })).rejects.toThrow('Shop has no table orders, variable MISSING. Nothing was copied.')
    t.calls.length = 0
    await t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2', tables: ['users'], env: ['MODE'] })
    await t.settle()
    // Everything is checked and the destination backed up before anything changes; variables go last.
    expect(t.calls.filter((line) => !line.startsWith('log') && !line.startsWith('job'))).toEqual(['export svc1', 'safety svc2', 'import svc2 users', 'export svc2', 'env svc2 MODE'])
    expect(t.data.svc2).toEqual({ users: 2 })
    expect(t.exports.size).toBe(0)
    const view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.runs[0]).toMatchObject({ kind: 'copy', ok: true })

    // A secret Convex keeps cannot be read, so it is neither copied nor overwritten.
    t.secretEnv.HIDDEN = '[Secret omitted]'
    t.calls.length = 0
    await t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2', tables: ['users'], env: ['HIDDEN'] })
    await t.settle()
    expect(t.calls.find((line) => line.startsWith('failed'))).toContain('Convex keeps HIDDEN secret')
    expect(t.calls.some((line) => /^(env|import|safety) /.test(line))).toBe(false)
  })

  test('a copy that stops part way says what changed and how to undo it', async () => {
    const t = await setup()
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop' })) as any
    await t.settle()
    const id = data.application.id
    const copy = async (body: any) => {
      t.calls.length = 0
      await t.call('POST', `applications/${id}/copy`, { from: 'svc1', to: 'svc2', ...body })
      await t.settle()
      return t.calls.find((line) => line.startsWith('failed')) ?? null
    }

    // The second table fails: the first stays replaced, the third is untouched, variables are not set.
    t.failImport('users')
    t.data.svc1.orders = 4
    let failure = await copy({ tables: ['messages', 'users', 'orders'], env: ['MODE'] })
    expect(failure).toBe('failed Replacing users on Shop dev failed: convex import failed. Already replaced: messages. Not touched: orders. Variables were not changed. To undo, restore safety backup safety-svc2.zip on Shop dev.')
    expect(t.calls.some((line) => line.startsWith('env svc2'))).toBe(false)
    expect(t.exports.size).toBe(0)

    // The destination does not hold what was exported: reported, with the safety backup to go back to.
    t.failImport(null)
    t.lossyImport(true)
    failure = await copy({ tables: ['users'] })
    expect(failure).toContain('users has 0 documents, expected 2')
    expect(failure).toContain('restore safety backup safety-svc2.zip')

    // Setting variables fails after the tables landed: the old values are put back and the new one removed.
    t.lossyImport(false)
    t.failEnvSet(true)
    failure = await copy({ env: ['MODE', 'STRIPE_SECRET_KEY'], includeSecrets: true })
    expect(failure).toBe('failed Setting variables on Shop dev failed: convex env set failed. MODE, STRIPE_SECRET_KEY were put back as they were.')
    expect(t.calls).toContain('env svc2 MODE')
    expect(t.calls).toContain('env-remove svc2 STRIPE_SECRET_KEY')
    // With no tables chosen, no data is replaced, so no safety backup is taken.
    expect(t.calls.some((line) => line.startsWith('safety'))).toBe(false)
  })

  test('a start that is interrupted is resumed, never created twice', async () => {
    const t = await setup()
    t.failStart(true)
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['production'] })) as any
    await t.settle()
    const id = data.application.id
    // The UUID was saved the moment Coolify created the service, before it was asked to start.
    let view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.environments[0]).toMatchObject({ uuid: 'svc1', starting: true, missing: true })
    expect(view.runs[0].steps.find((s: any) => s.id === 'create').state).toBe('failed')

    // After a restart of the panel, the retry finishes the same service.
    const again = await createApplications(t.host)
    t.failStart(false)
    await again.handle('POST', ['applications', id, 'provision'], { stages: ['production'] }, new URLSearchParams())
    await t.settle()
    expect(t.calls.filter((line) => /^(provision|resume)/.test(line))).toEqual(['provision Shop shop.example.com', 'resume svc1'])
    view = (await again.handle('GET', ['applications', id], {}, new URLSearchParams())).data as any
    expect(view.environments).toHaveLength(1)
    expect(view.environments[0].starting).toBeUndefined()
    expect(view.runs[0].ok).toBe(true)
  })

  test('a service created but never recorded is found by its mark and resumed', async () => {
    const t = await setup()
    t.crashBeforeRecord(true)
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['production'] })) as any
    await t.settle()
    const id = data.application.id
    expect(t.service.store.applications[0].environments).toEqual([])
    t.crashBeforeRecord(false)
    await t.call('POST', `applications/${id}/provision`, { stages: ['production'] })
    await t.settle()
    expect(t.calls.filter((line) => /^(provision|resume)/.test(line))).toEqual(['provision Shop shop.example.com', 'resume svc1'])
    expect(t.service.store.applications[0].environments.map((env) => env.uuid)).toEqual(['svc1'])

    // Two services carrying the same mark: nothing is guessed.
    t.services.set('svc9', { owner: t.services.get('svc1')!.owner })
    t.service.store.applications[0].environments = []
    t.calls.length = 0
    await t.call('POST', `applications/${id}/provision`, { stages: ['production'] })
    await t.settle()
    expect(t.calls.find((line) => line.startsWith('failed'))).toContain('Coolify has 2 services created for Shop (svc1, svc9)')
    expect(t.calls.filter((line) => /^(provision|resume)/.test(line))).toEqual([])
  })

  test('a recorded service that is gone is created again, one that is not ours is left alone', async () => {
    const t = await setup()
    t.failStart(true)
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['production'] })) as any
    await t.settle()
    const id = data.application.id
    t.failStart(false)

    // Someone else's service now sits under the recorded UUID: refuse, change nothing.
    t.services.set('svc1', { owner: 'another-app/production' })
    t.calls.length = 0
    await t.call('POST', `applications/${id}/provision`, { stages: ['production'] })
    await t.settle()
    expect(t.calls.find((line) => line.startsWith('failed'))).toContain('that service is marked as created for another-app/production. Nothing was changed.')
    expect(t.calls.filter((line) => /^(provision|resume)/.test(line))).toEqual([])

    // Deleted in Coolify: the stale record goes and the environment is created once.
    t.services.delete('svc1')
    t.calls.length = 0
    await t.call('POST', `applications/${id}/provision`, { stages: ['production'] })
    await t.settle()
    expect(t.calls.filter((line) => /^(provision|resume)/.test(line))).toEqual(['provision Shop shop.example.com'])
    expect(t.service.store.applications[0].environments.map((env) => [env.uuid, env.starting])).toEqual([['svc2', undefined]])
  })

  test('another application cannot take an address a starting service holds', async () => {
    const t = await setup()
    t.failStart(true)
    await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['development'] })
    await t.settle()
    t.failStart(false)
    // Its production address is the one Shop's development environment holds.
    await expect(t.call('POST', 'applications', { name: 'Shop dev', domain: 'example.com', projectUuid: 'p1', stages: ['production'] })).rejects.toThrow(
      'shop-dev.example.com is taken by Shop dev, which an earlier run created and has not finished starting',
    )
    expect(t.calls.filter((line) => line.startsWith('provision'))).toEqual(['provision Shop dev shop-dev.example.com'])
  })

  test('pull request previews are created, redeployed and expired, and production is never removed', async () => {
    const t = await setup()
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', stages: ['production'] })) as any
    await t.settle()
    const id = data.application.id
    await t.call('PATCH', `applications/${id}`, { previews: { enabled: true, label: 'preview' } })
    const pr = { number: 12, state: 'open' as const, headSha: SHA(4), headRef: 'feature', headRepo: 'acme/shop', labels: ['preview'], updatedAt: 0, title: 'Feature' }
    t.setPulls([pr, { ...pr, number: 13, headRepo: 'stranger/shop' }])
    await t.service.pollPreviews()
    await t.settle()
    let view = (await t.call('GET', `applications/${id}`)).data as any
    const preview = view.environments.find((e: any) => e.stage === 'preview')
    expect(preview).toMatchObject({ pr: 12, name: 'Shop pr-12', headSha: SHA(4) })
    expect(preview.instance.url).toBe('https://shop-pr-12.example.com')
    expect(view.previewStatus.notes).toEqual(['#13: pull requests from forks never get previews'])
    expect(t.calls).toContain(`link ${preview.uuid} feature`)

    t.setPulls([{ ...pr, headSha: SHA(5) }])
    await t.service.pollPreviews()
    await t.settle()
    expect(t.calls).toContain(`deploy ${preview.uuid} ${SHA(5).slice(0, 3)}`)

    await expect(t.call('DELETE', `applications/${id}/previews/svc1`, { confirm: 'Shop' })).rejects.toThrow('Only previews')
    t.setPulls([{ ...pr, headSha: SHA(5), state: 'closed' }])
    await t.service.pollPreviews()
    await t.settle()
    view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.environments.map((e: any) => e.stage)).toEqual(['production'])
    expect(t.calls.filter((line) => line.startsWith('remove'))).toEqual([`remove ${preview.uuid}`])
  })

  test('templates are editable, built-ins cannot be deleted and everything survives a restart', async () => {
    const t = await setup()
    const own = (await t.call('POST', 'app-templates', { name: 'Tiny', stages: template.stages, env: { LOG_LEVEL: 'info' } })).data as any
    await t.call('PUT', `app-templates/standard`, { name: 'Standard', stages: { ...template.stages, production: { ...template.stages.production, limits: { ...template.stages.production.limits, backendCpus: '3' } } } })
    await expect(t.call('DELETE', 'app-templates/standard')).rejects.toThrow('Built-in')
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', templateId: own.id, stages: ['development'] })) as any
    await t.settle()
    await expect(t.call('DELETE', `app-templates/${own.id}`)).rejects.toThrow('Shop uses')
    expect(t.calls).toContain('env svc1 LOG_LEVEL')

    const again = await createApplications(fakeHost(t.dir).host)
    const templates = (await again.handle('GET', ['app-templates'], {}, new URLSearchParams())).data as any[]
    expect(templates.find((tpl) => tpl.id === 'standard').stages.production.limits.backendCpus).toBe('3')
    expect(again.store.applications.map((a) => a.id)).toEqual([data.application.id])
  })

  test('drift can be reconciled or adopted, and a template edit shows as a pending change', async () => {
    const t = await setup()
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['production'] })) as any
    await t.settle()
    const id = data.application.id
    t.instances.get('svc1')!.limits = { ...t.instances.get('svc1')!.limits!, backendMemory: '8G' }
    let view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.environments[0].drift).toEqual([{ field: 'limits.backendMemory', expected: '4G', actual: '8G', fix: 'limits' }])
    await t.call('POST', `applications/${id}/environments/svc1/reconcile`, { fix: 'limits' })
    await t.settle()
    expect(t.instances.get('svc1')!.limits!.backendMemory).toBe('4G')

    await t.call('PUT', 'app-templates/standard', { ...template, stages: { ...template.stages, production: { ...template.stages.production, tag: 'pinned' } } })
    view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.environments[0].templateChanges).toEqual([{ field: 'image tag', provisioned: 'latest', template: 'pinned' }])
    await t.call('POST', `applications/${id}/environments/svc1/adopt`, { what: 'template' })
    view = (await t.call('GET', `applications/${id}`)).data as any
    expect(view.environments[0].drift.map((d: any) => d.field)).toEqual(['image tag'])
  })

  test('existing instances can be grouped without changing them', async () => {
    const t = await setup()
    t.instances.set('old', { uuid: 'old', name: 'Legacy', url: 'https://legacy.example.com', siteUrl: 'https://legacy-site.example.com', tag: 'latest', healthy: true, version: '1', limits: { backendCpus: '1', backendMemory: '1G', postgresCpus: '1', postgresMemory: '1G' }, source: null, liveCommit: null, deployedCommits: [] })
    const { data } = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', stages: ['development'] })) as any
    await t.settle()
    const id = data.application.id
    const view = (await t.call('POST', `applications/${id}/environments`, { uuid: 'old', stage: 'production' })).data as any
    expect(view.environments.find((e: any) => e.uuid === 'old').drift).toEqual([])
    await expect(t.call('POST', `applications/${id}/environments`, { uuid: 'old', stage: 'production' })).rejects.toThrow('already belongs')
    await t.call('DELETE', `applications/${id}/environments/old`)
    expect(t.instances.has('old')).toBe(true)
  })
})

describe('the application store and requests', () => {
  async function withApp() {
    const t = await setup()
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard' })) as any
    await t.settle()
    return { ...t, id: created.data.application.id as string }
  }

  test('an instance attached on http has no address drift, and keeping what runs clears a real one', async () => {
    const t = await setup()
    const view = { uuid: 'old', name: 'Old', url: 'http://api.old.example.com', siteUrl: 'http://site.old.example.com', tag: 'latest', healthy: true, version: '1', limits: null, source: null, liveCommit: null, deployedCommits: [] }
    t.instances.set('old', view)
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', templateId: 'standard', stages: ['development'] })) as any
    await t.settle()
    const id = created.data.application.id
    const attached = (await t.call('POST', `applications/${id}/environments`, { uuid: 'old', stage: 'production' })).data as any
    const production = (data: any) => data.environments.find((e: any) => e.uuid === 'old')
    expect(production(attached).drift).toEqual([])
    view.url = 'https://api.old.example.com'
    const moved = (await t.call('GET', `applications/${id}`)).data as any
    expect(production(moved).drift.map((d: any) => d.field)).toEqual(['API address'])
    expect(((await t.call('POST', `applications/${id}/environments/old/adopt`, { what: 'observed' })).data as any).drift).toEqual([])
  })

  test('a store that cannot be read stops the start instead of loading as empty', async () => {
    for (const name of ['applications.json', 'auto-wake.json']) {
      const dir = await mkdtemp(join(tmpdir(), 'apps-unreadable-'))
      dirs.push(dir)
      await mkdir(join(dir, name))
      await expect(createApplications(fakeHost(dir).host)).rejects.toThrow('EISDIR')
    }
  })

  test('one failed write does not stop later saves', async () => {
    const t = await setup()
    const template = (name: string) => t.call('POST', 'app-templates', { name, stages: builtInTemplates()[0].stages })
    const temp = join(t.dir, `applications.json.${process.pid}.tmp`)
    await mkdir(temp)
    await expect(template('First')).rejects.toThrow('EISDIR')
    await rm(temp, { recursive: true })
    t.advance(1)
    await template('Second')
    expect(await readFile(join(t.dir, 'applications.json'), 'utf8')).toContain('Second')
  })

  test('a refused change to an application changes nothing', async () => {
    const t = await withApp()
    const before = (await t.call('GET', `applications/${t.id}`)).data as any
    await expect(t.call('PATCH', `applications/${t.id}`, { previews: { enabled: true, ttlHours: 5 }, templateId: 'nope' })).rejects.toThrow('No such template')
    await expect(t.call('PATCH', `applications/${t.id}`, { previews: { enabled: true }, templateId: 'small', sleep: { enabled: true, idleHours: -1 } })).rejects.toThrow()
    const after = (await t.call('GET', `applications/${t.id}`)).data as any
    expect([after.previews, after.templateId]).toEqual([before.previews, before.templateId])
  })

  test('a refresh whose sanitized file cannot be written fails instead of hanging', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: Array.from({ length: 200 }, (_, i) => ({ _id: `u${i}`, _creationTime: 1, plan: 'x'.repeat(1000) })) }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan'] } } })
    const scratch = join(t.dir, 'recovery')
    await mkdir(scratch, { mode: 0o500 })
    await t.call('POST', `applications/${t.id}/refresh`)
    await t.settle()
    await chmod(scratch, 0o700)
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.last).toMatchObject({ ok: false })
    expect(view.refresh.last.note).toContain('EACCES')
    expect(t.exports.size).toBe(0)
  })
})

test('the panel serves applications behind sign-in and refuses unsafe input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'apps-panel-'))
  dirs.push(dir)
  const coolify = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname
      if (path.endsWith('/projects')) return Response.json([{ uuid: 'p1', name: 'Main' }])
      return Response.json([])
    },
  })
  const password = 'test-password-123456'
  const { url: base, proc } = await startServer({ DATA_DIR: dir, PANEL_PASSWORD: password, COOLIFY_API_URL: `http://127.0.0.1:${coolify.port}`, COOLIFY_TOKEN: 'tok', DOCKER_SOCKET: '/nonexistent', BACKUP_HOUR: 'off', DASHBOARD_PORT: '0', GITHUB_API_URL: `http://127.0.0.1:${coolify.port}/github` }, 'ignore')
  try {
    const api = async (method: string, path: string, body?: unknown, auth = true) => {
      const res = await fetch(`${base}/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${password}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
      return { status: res.status, body: (await res.json().catch(() => ({}))) as any }
    }
    expect((await api('GET', '/applications', undefined, false)).status).toBe(401)
    const listing = await api('GET', '/applications')
    expect(listing.status).toBe(200)
    expect(listing.body.templates.map((t: any) => t.id)).toEqual(['standard', 'small'])
    expect(listing.body.features).toEqual({ git: false, dns: false, githubWrite: false })
    const refused = await api('POST', '/applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop' })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toContain('ALLOW_GIT_DEPLOYS')
    expect((await api('POST', '/app-templates', { name: 'Bad', stages: builtInTemplates()[0].stages, env: { DB_PASSWORD: 'x' } })).status).toBe(400)
    expect((await api('GET', '/applications/nope')).status).toBe(404)
  } finally {
    proc.kill()
    await proc.exited
    coolify.stop(true)
  }
}, 30_000)

describe('server placement', () => {
  const body = { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard', stages: ['production'] }

  test('a chosen server is checked in the plan, recorded when created, and followed when the start is resumed', async () => {
    const t = await setup()
    const seen: string[] = []
    const validate = t.host.validate
    t.host.validate = async (input) => {
      if (input.serverUuid === 'full') throw new Error('full cannot take this instance')
      return validate(input)
    }
    const plan = (await t.call('POST', 'applications/plan', { ...body, servers: { production: 'full' } })) as any
    expect(plan.data.problems.join(' ')).toContain('full cannot take this instance')
    await expect(t.call('POST', 'applications', { ...body, servers: { preview: 'edge' } })).rejects.toThrow('not production or development')
    await expect(t.call('POST', 'applications', { ...body, servers: { production: '../x' } })).rejects.toThrow('not a Coolify server UUID')

    t.host.provision = async (input, _log, created) => {
      seen.push(`provision ${input.serverUuid}`)
      t.services.set('svc9', { owner: input.owner })
      await created('svc9', 'edge')
      throw new Error('The backend did not come up within 7 minutes')
    }
    t.host.resume = async (uuid, input) => {
      seen.push(`resume ${uuid} ${input.serverUuid}`)
      t.instances.set(uuid, { uuid, name: input.name, url: `https://${input.apiHost}`, siteUrl: `https://${input.siteHost}`, tag: input.tag, healthy: true, version: '1.0', limits: input.limits, source: null, liveCommit: null, deployedCommits: [] })
    }
    const created = (await t.call('POST', 'applications', { ...body, servers: { production: 'edge' } })) as any
    await t.settle()
    const id = created.data.application.id
    const first = (await t.call('GET', `applications/${id}`)) as any
    expect(first.data.environments[0]).toMatchObject({ uuid: 'svc9', serverUuid: 'edge', starting: true })

    // A different choice on the retry does not move a service that already exists.
    await t.call('POST', `applications/${id}/provision`, { stages: ['production'], servers: { production: 'other' } })
    await t.settle()
    expect(seen).toEqual(['provision edge', 'resume svc9 edge'])
  })
})

// ---- Sleeping idle development, presets and sanitized refreshes.

const HOUR = 3_600_000
// Metric samples every 5 minutes across `hours`, ending at `now`.
const evidence = (now: number, hours: number, cpu: number | null = 1, extra: Partial<ActivityEvidence> = {}): ActivityEvidence => ({
  samples: Array.from({ length: (hours * 3_600) / 300 + 2 }, (_, i) => ({ at: now - hours * HOUR - 300_000 + i * 300_000, cpu })),
  everySeconds: 300,
  lastDeployAt: null,
  ...extra,
})

describe('sleep rules', () => {
  const settings = { ...DEFAULT_SLEEP, enabled: true, idleHours: 4, cpuPercent: 5 }
  const now = 100 * HOUR
  const up = { exists: true, stopped: false, healthy: true }
  const dev = { stage: 'development' as const }

  test('idle development with complete evidence sleeps', () => {
    const verdict = idleVerdict(dev, up, evidence(now, 4), settings, now)
    expect(verdict.sleep).toBe(true)
  })

  test('production and previews never sleep, whatever the evidence', () => {
    expect(idleVerdict({ stage: 'production' }, up, evidence(now, 4), settings, now)).toEqual({ sleep: false, reason: 'it is production, which never sleeps' })
    expect(idleVerdict({ stage: 'preview' }, up, evidence(now, 4), settings, now).sleep).toBe(false)
  })

  test('missing, partial or unreadable evidence keeps it awake', () => {
    const reason = (verdict: ReturnType<typeof idleVerdict>) => ('reason' in verdict ? verdict.reason : 'slept')
    expect(reason(idleVerdict(dev, up, null, settings, now))).toBe('no activity was measured')
    expect(reason(idleVerdict(dev, up, evidence(now, 2), settings, now))).toContain('measured only for the last')
    expect(reason(idleVerdict(dev, up, evidence(now, 4, null), settings, now))).toContain('no CPU reading')
    const gappy = evidence(now, 4)
    gappy.samples.splice(10, 4)
    expect(reason(idleVerdict(dev, up, gappy, settings, now))).toContain('gap')
    const stale = evidence(now - HOUR, 4)
    expect(reason(idleVerdict(dev, up, stale, settings, now))).toContain('too old')
    expect(reason(idleVerdict(dev, { ...up, stopped: null }, evidence(now, 4), settings, now))).toContain('does not say')
    expect(reason(idleVerdict(dev, { ...up, healthy: false }, evidence(now, 4), settings, now))).toContain('automatic restarts own it')
    expect(reason(idleVerdict({ ...dev, starting: true }, up, evidence(now, 4), settings, now))).toContain('provisioning')
  })

  test('recent use, a deploy or a wake keeps it awake', () => {
    const busy = evidence(now, 4)
    busy.samples[20].cpu = 40
    expect(idleVerdict(dev, up, busy, settings, now)).toMatchObject({ sleep: false, reason: expect.stringContaining('40% of a core') })
    expect(idleVerdict(dev, up, evidence(now, 4, 1, { lastDeployAt: now - HOUR }), settings, now)).toMatchObject({ sleep: false, reason: expect.stringContaining('deployed') })
    expect(idleVerdict({ ...dev, lastWakeAt: now - 2 * HOUR }, up, evidence(now, 4), settings, now)).toMatchObject({ sleep: false, reason: expect.stringContaining('woken') })
  })

  test('settings are bounded and savings follow the reserved limits', () => {
    expect(() => parseSleep({ idleHours: 0 })).toThrow('1 to 168')
    expect(() => parseSleep({ cpuPercent: 0 })).toThrow('above 0')
    expect(parseSleep({ enabled: true, pricePerCpuHour: '0.02' })).toMatchObject({ enabled: true, idleHours: 4, pricePerCpuHour: 0.02, pricePerGbHour: null })
    const limits = { backendCpus: '1', backendMemory: '2G', postgresCpus: '0.5', postgresMemory: '512M' }
    const saved = savingsOf([{ from: now - 10 * HOUR, to: now - 4 * HOUR, limits }, { from: now - 2 * HOUR, to: null, limits }], { pricePerCpuHour: 0.1, pricePerGbHour: 0.01 }, now)
    expect(saved).toEqual({ days: 30, hoursAsleep: 8, cpuHours: 12, gbHours: 20, cost: 1.4 })
    // Only the last 30 days count, and without prices there is no cost.
    expect(savingsOf([{ from: now - 40 * 24 * HOUR, to: now - 29 * 24 * HOUR, limits }], { pricePerCpuHour: null, pricePerGbHour: null }, now)).toMatchObject({ hoursAsleep: 24, cost: null })
  })
})

describe('presets and refresh rules', () => {
  test('presets are checked and fit only their stage', () => {
    const [devTiny] = builtInPresets()
    expect(presetFits(devTiny, 'production')).toContain('Production uses production presets only')
    expect(presetFits(devTiny, 'preview')).toBeNull()
    expect(presetFits(builtInPresets().find((p) => p.id === 'prod-large')!, 'development')).toContain('production preset')
    expect(() => parsePreset({ name: 'X1', stage: 'staging', limits: devTiny.limits }, 'p', 0)).toThrow('production, or for development')
    expect(() => parsePreset({ name: 'X1', stage: 'development', limits: { ...devTiny.limits, backendMemory: '64M' } }, 'p', 0)).toThrow('between 128M')
    expect(parsePreset({ name: 'Big dev', stage: 'development', limits: { ...devTiny.limits, backendMemory: '4g' } }, 'p', 0).limits.backendMemory).toBe('4G')
  })

  test('a refresh keeps nothing unless named, never credentials, and personal data only when confirmed', () => {
    expect(() => parseRefresh({ enabled: true })).toThrow('Name at least one table')
    expect(() => parseRefresh({ tables: { users: [] } })).toThrow('name at least one field')
    expect(() => parseRefresh({ tables: { _storage: ['x'] } })).toThrow('System tables')
    expect(() => parseRefresh({ tables: { users: ['_id'] } })).toThrow('always kept')
    expect(() => parseRefresh({ tables: { users: ['apiToken'] } })).toThrow('credential')
    expect(parseRefresh({ tables: { posts: ['authorId', 'author'] } }).tables).toEqual({ posts: ['author', 'authorId'] })
    for (const field of ['authorization', 'authority', 'oauthToken', 'basicAuth', 'sessionId', 'encryptionKey']) expect(() => parseRefresh({ tables: { posts: [field] } })).toThrow('credential')
    expect(() => parseRefresh({ tables: { users: ['plan', 'email'] } })).toThrow('users.email looks like personal data')
    expect(parseRefresh({ tables: { users: ['plan', 'email'] }, allowPersonal: true }).tables).toEqual({ users: ['email', 'plan'] })
    expect(['email', 'phoneNumber', 'firstName', 'ipAddress', 'dateOfBirth'].every(looksPersonal)).toBe(true)
    expect(['plan', 'status', 'createdBy', 'count'].some(looksPersonal)).toBe(false)
    const on = parseRefresh({ enabled: true, everyHours: 12, tables: { orders: ['total', 'status'] } }, undefined, 1_000)
    expect(on.nextAt).toBe(1_000 + 12 * HOUR)
    expect(parseRefresh({ everyHours: 12 }, { ...on, nextAt: 5 }, 2_000).nextAt).toBe(5)
    expect(() => parseRefresh({ everyHours: 1 })).toThrow('6 to 720')
  })

  test('sanitizing keeps system and allowed scalar fields only, and refuses what is not a document', () => {
    const line = JSON.stringify({ _id: 'k1', _creationTime: 5, total: 3, flag: false, note: null, email: 'a@b.c', nested: { secret: 1 } })
    const kept = sanitizeDocument(line, ['total', 'flag', 'note', 'missing'])
    expect(kept.ok && JSON.parse(kept.line)).toEqual({ _id: 'k1', _creationTime: 5, total: 3, flag: false, note: null })
    const problem = (value: string, fields = ['total']) => {
      const result = sanitizeDocument(value, fields)
      return result.ok ? null : result.problem
    }
    expect(problem('not json')).toContain('not JSON')
    expect(problem('[1]')).toContain('not a document')
    expect(problem('{"total":1}')).toContain('_id')
    expect(problem('{"_id":"a b","_creationTime":1}')).toContain('_id')
    expect(problem('{"_id":"k1","total":1}')).toContain('_creationTime')
    expect(problem('{"_id":"k1","_creationTime":"5"}')).toContain('_creationTime')
    expect(strayFields(line, ['total'])).toEqual(['flag', 'note', 'email', 'nested'])
  })

  test('a kept field holding an object or list fails closed instead of copying what is nested in it', () => {
    const profile = JSON.stringify({ _id: 'u1', _creationTime: 1, plan: 'pro', profile: { email: 'a@shop.example', apiToken: 'sk_live' } })
    const result = sanitizeDocument(profile, ['plan', 'profile'])
    expect(result.ok).toBe(false)
    expect(!result.ok && result.problem).toContain('profile in document u1 holds an object')
    expect(!result.ok && result.problem).toContain('Remove profile from the list')
    expect(JSON.stringify(result)).not.toContain('sk_live')
    const tags = sanitizeDocument(JSON.stringify({ _id: 'u1', _creationTime: 1, tags: ['a'] }), ['tags'])
    expect(!tags.ok && tags.problem).toContain('holds a list')
    // Not kept, so never inspected or copied.
    expect(sanitizeDocument(profile, ['plan']).ok).toBe(true)
  })

  test('saved refresh settings are checked again before they are used', () => {
    const good = parseRefresh({ tables: { orders: ['total'] } })
    expect(refreshSettingsProblem(good)).toBeNull()
    expect(refreshSettingsProblem({ ...good, tables: { orders: ['apiToken'] } })).toContain('credential')
    expect(refreshSettingsProblem({ ...good, tables: { users: ['email'] } })).toContain('personal data')
    expect(refreshSettingsProblem({ ...good, tables: { users: ['email'] }, allowPersonal: true })).toBeNull()
    expect(refreshSettingsProblem({ ...good, tables: { _storage: ['x'] } })).toContain('System tables')
    expect(refreshSettingsProblem({ ...good, tables: { orders: [' total'] } })).toContain('not in the form')
    expect(refreshSettingsProblem({ ...good, tables: [] as any })).toContain('tables maps')
  })
})

describe('sleep, wake, presets and refresh in the service', () => {
  async function withApp() {
    const t = await setup()
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard' })) as any
    await t.settle()
    return { ...t, id: created.data.application.id as string }
  }

  test('only idle development sleeps, nothing restarts it while asleep, and waking needs a request', async () => {
    const t = await withApp()
    await t.call('PATCH', `applications/${t.id}`, { sleep: { enabled: true, idleHours: 4, pricePerCpuHour: 0.05 } })
    // Production is idle too, but never sleeps.
    t.activity.set('svc1', evidence(t.time.now, 4))
    t.activity.set('svc2', evidence(t.time.now, 4))
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => /^(sleep|wake)/.test(line))).toEqual(['sleep svc2'])
    expect(t.service.powerHeld('svc2')).toBe(true)
    expect(t.service.powerHeld('svc1')).toBe(false)
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('sleep'))).toEqual(['sleep svc2'])
    // Asleep, it cannot be restarted through limits or presets, or detached.
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/reconcile`, { fix: 'limits' })).rejects.toThrow('Wake it first')
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/preset`, { presetId: 'dev-small' })).rejects.toThrow('Wake it first')
    await expect(t.call('DELETE', `applications/${t.id}/environments/svc2`)).rejects.toThrow('Wake it first')
    await expect(t.call('POST', `applications/${t.id}/environments/svc1/wake`)).rejects.toThrow('not asleep')

    t.advance(10 * HOUR)
    await t.call('POST', `applications/${t.id}/environments/svc2/wake`)
    await t.settle()
    expect(t.calls.filter((line) => /^(sleep|wake)/.test(line))).toEqual(['sleep svc2', 'wake svc2'])
    expect(t.service.powerHeld('svc2')).toBe(false)
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    const dev = view.environments.find((env: any) => env.stage === 'development')
    expect(dev.power).toBeUndefined()
    expect(dev.savings.hoursAsleep).toBeCloseTo(10, 1)
    // Dev template: 1 + 0.5 CPUs for 10 hours.
    expect(dev.savings.cpuHours).toBeCloseTo(15, 1)
    expect(view.savings.cost).toBeCloseTo(0.75, 2)
    // Woken on request, it is not put back to sleep until a full idle window passes again.
    t.activity.set('svc2', evidence(t.time.now, 4))
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('sleep'))).toEqual(['sleep svc2'])
  })

  test('sleep fails closed without evidence, with unproven ownership, or when the stop fails', async () => {
    const t = await withApp()
    await t.call('PATCH', `applications/${t.id}`, { sleep: { enabled: true } })
    await t.service.tick()
    let view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.environments[1].sleepStatus.text).toBe('Awake: no activity was measured')

    // The service no longer carries this environment's mark.
    t.activity.set('svc2', evidence(t.time.now, 4))
    t.services.set('svc2', { owner: 'someone-else' })
    await t.service.tick()
    await t.settle()
    view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.environments[1].sleepStatus.text).toContain('cannot prove')
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/sleep`)).rejects.toThrow('cannot prove')
    t.host.ownership = async () => {
      throw new Error('Coolify timed out')
    }
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/sleep`)).rejects.toThrow('could not confirm')
    expect(t.calls.filter((line) => line.startsWith('sleep'))).toEqual([])

    const fresh = await withApp()
    fresh.failSleep(true)
    await fresh.call('POST', `applications/${fresh.id}/environments/svc2/sleep`)
    await fresh.settle()
    expect(fresh.service.powerHeld('svc2')).toBe(false)
    expect(fresh.records.join('\n')).toContain('Could not put it to sleep')
    await expect(fresh.call('POST', `applications/${fresh.id}/environments/svc1/sleep`)).rejects.toThrow('Only development sleeps')
  })

  test('an instance started outside the panel is treated as awake', async () => {
    const t = await withApp()
    await t.call('POST', `applications/${t.id}/environments/svc2/sleep`)
    await t.settle()
    expect(t.service.powerHeld('svc2')).toBe(true)
    Object.assign(t.instances.get('svc2')!, { stopped: false, healthy: true })
    await t.service.tick()
    // Too soon after the stop: the fleet may not have seen it yet.
    expect(t.service.powerHeld('svc2')).toBe(true)
    t.advance(11 * 60_000)
    await t.service.tick()
    expect(t.service.powerHeld('svc2')).toBe(false)
    expect(t.records.join('\n')).toContain('Started outside the panel')
  })

  test('a wake cut short by a panel restart can be pressed again', async () => {
    const t = await withApp()
    await t.call('POST', `applications/${t.id}/environments/svc2/sleep`)
    await t.settle()
    t.host.wake = () => new Promise(() => {})
    await t.call('POST', `applications/${t.id}/environments/svc2/wake`)
    await Bun.sleep(5)
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/wake`)).rejects.toThrow('already waking')
    const restarted = await createApplications(t.host)
    const dev = restarted.store.applications[0].environments.find((env) => env.uuid === 'svc2')!
    expect(dev.power).toMatchObject({ state: 'asleep', reason: expect.stringContaining('restarted while waking') })
    expect(restarted.powerHeld('svc2')).toBe(true)
  })

  test('presets are managed, fit their stage, and production needs its name typed', async () => {
    const t = await withApp()
    const listing = (await t.call('GET', 'applications')).data as any
    expect(listing.presets.map((p: any) => p.id)).toContain('dev-tiny')
    const made = (await t.call('POST', 'app-presets', { name: 'Dev roomy', stage: 'development', limits: { backendCpus: '2', backendMemory: '3G', postgresCpus: '1', postgresMemory: '1G' } })) as any
    await expect(t.call('DELETE', 'app-presets/dev-tiny')).rejects.toThrow('Built-in')
    await t.call('POST', `applications/${t.id}/environments/svc2/preset`, { presetId: made.data.id })
    await t.settle()
    expect(t.instances.get('svc2')!.limits?.backendMemory).toBe('3G')
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.environments[1].baseline.limits.backendMemory).toBe('3G')
    expect(view.environments[1].drift).toEqual([])
    await expect(t.call('POST', `applications/${t.id}/environments/svc1/preset`, { presetId: made.data.id })).rejects.toThrow('development preset')
    await expect(t.call('POST', `applications/${t.id}/environments/svc1/preset`, { presetId: 'prod-large' })).rejects.toThrow('Type Shop to confirm')
    await t.call('POST', `applications/${t.id}/environments/svc1/preset`, { presetId: 'prod-large', confirm: 'Shop' })
    await t.settle()
    expect(t.instances.get('svc1')!.limits?.backendCpus).toBe('4')
    await t.call('DELETE', `app-presets/${made.data.id}`)
    const again = await createApplications(t.host)
    expect((await again.handle('GET', ['app-presets'], {}, new URLSearchParams())).data).toHaveLength(6)
  })

  test('a refresh copies only allowed fields, after a safety backup, and checks what landed', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro', email: 'a@shop.example', apiToken: 'secret' }, { _id: 'u2', _creationTime: 2, plan: 'free', email: 'b@shop.example' }], orders: [{ _id: 'o1', _creationTime: 3, total: 9, card: '4242' }] }
    t.docs.svc2 = { users: [{ _id: 'old', _creationTime: 0, plan: 'x' }] }
    await expect(t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, tables: { users: ['plan', 'email'] } } })).rejects.toThrow('personal data')
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 24, tables: { users: ['plan'], orders: ['total'] } } })
    await t.call('POST', `applications/${t.id}/refresh`)
    await t.settle()
    expect(t.docs.svc2.users).toEqual([{ _id: 'u1', _creationTime: 1, plan: 'pro' }, { _id: 'u2', _creationTime: 2, plan: 'free' }])
    expect(t.docs.svc2.orders).toEqual([{ _id: 'o1', _creationTime: 3, total: 9 }])
    expect(JSON.stringify(t.docs.svc2)).not.toContain('shop.example')
    // Production is only read.
    expect(t.docs.svc1.users[0].email).toBe('a@shop.example')
    const order = t.calls.filter((line) => /^(export|safety|import-docs)/.test(line))
    expect(order).toEqual(['export svc1', 'safety svc2', 'import-docs svc2 orders', 'import-docs svc2 users', 'export svc2'])
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.last).toMatchObject({ ok: true, safety: 'safety-svc2.zip' })
    expect(view.runs[0]).toMatchObject({ kind: 'refresh', ok: true })
    expect(t.exports.size).toBe(0)
  })

  test('a refresh that lands unexpected fields fails and names the safety backup', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro' }] }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan'] } } })
    t.leakyImport(true)
    await t.call('POST', `applications/${t.id}/refresh`)
    await t.settle()
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.last.ok).toBe(false)
    expect(view.refresh.last.note).toContain('fields that were not allowed: leaked')
    expect(view.refresh.last.note).toContain('restore safety backup safety-svc2.zip')
  })

  test('a refresh stops before any backup or replacement when a kept field holds nested data', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro' }, { _id: 'u2', _creationTime: 2, plan: 'free', profile: { email: 'b@shop.example', apiToken: 'sk_live_x' } }] }
    t.docs.svc2 = { users: [{ _id: 'old', _creationTime: 1, plan: 'x' }] }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan', 'profile'] } } })
    await t.call('POST', `applications/${t.id}/refresh`)
    await t.settle()
    expect(t.calls.filter((line) => /^(safety|import)/.test(line))).toEqual([])
    expect(t.docs.svc2.users).toEqual([{ _id: 'old', _creationTime: 1, plan: 'x' }])
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.last.ok).toBe(false)
    expect(view.refresh.last.note).toContain('users in the export of Shop, line 2: profile in document u2 holds an object')
    expect(view.refresh.last.note).toContain('Nothing was changed')
    expect(JSON.stringify(view)).not.toContain('sk_live_x')
    expect(t.exports.size).toBe(0)
  })

  test('saved refresh settings that no longer pass the checks never run', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro' }] }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan'] } } })
    t.service.store.applications[0].refresh!.tables = { users: ['plan', 'sessionToken'] }
    await expect(t.call('POST', `applications/${t.id}/refresh`)).rejects.toThrow('no longer pass the checks (users.sessionToken looks like a credential')
    expect(t.calls.some((line) => line.startsWith('export'))).toBe(false)
  })

  test('detaching and relinking development withdraws refresh consent instead of following the new instance', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro', email: 'a@shop.example' }] }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 6, tables: { users: ['plan', 'email'] }, allowPersonal: true } })
    await t.call('DELETE', `applications/${t.id}/environments/svc2`)
    let view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh).toMatchObject({ enabled: false, allowPersonal: false, nextAt: null, bound: null })
    expect(view.refresh.last.note).toContain('production or development was detached')
    // The same instance attached again is a new record: consent is not restored by relinking.
    await t.call('POST', `applications/${t.id}/environments`, { uuid: 'svc2', stage: 'development' })
    t.advance(7 * HOUR)
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => /^(export|safety|import)/.test(line))).toEqual([])
    await expect(t.call('POST', `applications/${t.id}/refresh`)).rejects.toThrow('Save the settings on the Refresh tab again')
    await expect(t.call('PATCH', `applications/${t.id}`, { expectedPair: { production: { uuid: 'svc1', createdAt: -1 } }, refresh: { enabled: true, allowPersonal: true } })).rejects.toThrow('environments changed')
    // Saving again with the personal-data confirmation is a fresh confirmation for the pair shown now.
    await expect(t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true } })).rejects.toThrow('personal data')
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, allowPersonal: true } })
    view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.enabled).toBe(true)
    expect(view.refresh.bound.development.uuid).toBe('svc2')
  })

  test('a replaced production turns the schedule off, and a save from the stale page is refused', async () => {
    const t = await withApp()
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 6, tables: { users: ['plan'] } } })
    const app = t.service.store.applications[0]
    const production = app.environments.find((env) => env.stage === 'production')!
    // Swapped outside the routes, for example by editing applications.json.
    production.uuid = 'svc-new'
    production.createdAt += 1
    await expect(t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 6, tables: { users: ['plan'] } } })).rejects.toThrow('production is no longer the instance')
    expect(app.refresh).toMatchObject({ enabled: false, bound: null })
    expect(t.records.join('\n')).toContain('Scheduled refresh turned off')
  })

  test('a move keeps refresh consent, because it is the same environment', async () => {
    const t = await withApp()
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 6, tables: { users: ['plan'] } } })
    await t.service.transferInstance('svc2', 'svc2-moved')
    await t.service.tick()
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.enabled).toBe(true)
    expect(view.refresh.bound.development.uuid).toBe('svc2-moved')
  })

  test('waking rechecks ownership and refuses during a move, rebuild or maintenance, but not because of its own sleep hold', async () => {
    const t = await withApp()
    // As in the panel: the sleep hold pauses automation, which must not stop the owner from waking it.
    t.host.inMaintenance = (uuid) => t.service.powerHeld(uuid)
    await t.call('POST', `applications/${t.id}/environments/svc2/sleep`)
    await t.settle()
    expect(t.service.powerHeld('svc2')).toBe(true)

    t.powerBlocks.set('svc2', 'development is part of a move to edge-2. Finish, roll back or abort it on the Servers page first.')
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/wake`)).rejects.toThrow('Not waking Shop dev: development is part of a move to edge-2. Finish, roll back or abort it on the Servers page first. Nothing was started')
    t.powerBlocks.set('svc2', 'development has a rebuild waiting')
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/wake`)).rejects.toThrow('rebuild waiting')
    t.powerBlocks.delete('svc2')

    const app = t.service.store.applications[0]
    t.services.set('svc2', { owner: 'someone-else' })
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/wake`)).rejects.toThrow('cannot prove')
    t.host.ownership = async () => {
      throw new Error('Coolify timed out')
    }
    await expect(t.call('POST', `applications/${t.id}/environments/svc2/wake`)).rejects.toThrow('could not confirm')
    expect(t.calls.filter((line) => line.startsWith('wake'))).toEqual([])
    expect(t.service.powerHeld('svc2')).toBe(true)

    // Ownership lost between pressing Wake and the job starting: the job checks again and starts nothing.
    let answers = 0
    t.host.ownership = async (_uuid, owner) => (++answers === 1 ? { state: 'owned' } : { state: 'foreign', detail: `that service is marked as created for ${owner}x` })
    await t.call('POST', `applications/${t.id}/environments/svc2/wake`)
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('wake'))).toEqual([])
    expect(app.environments.find((env) => env.uuid === 'svc2')!.power?.state).toBe('asleep')
    expect(t.records.join('\n')).toContain('Not woken')

    t.host.ownership = async () => ({ state: 'owned' })
    await t.call('POST', `applications/${t.id}/environments/svc2/wake`)
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('wake'))).toEqual(['wake svc2'])
    expect(t.service.powerHeld('svc2')).toBe(false)
  })

  test('scheduled refreshes run when due, never into a sleeping development, and production is never the target', async () => {
    const t = await withApp()
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro' }] }
    await t.call('PATCH', `applications/${t.id}`, { refresh: { enabled: true, everyHours: 6, tables: { users: ['plan'] } } })
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('import-docs'))).toEqual([])
    t.advance(6 * HOUR + 1)
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('import-docs'))).toEqual(['import-docs svc2 users'])
    let view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.nextAt).toBeGreaterThan(t.time.now + 5 * HOUR)

    await t.call('POST', `applications/${t.id}/environments/svc2/sleep`)
    await t.settle()
    t.advance(7 * HOUR)
    await t.service.tick()
    await t.settle()
    expect(t.calls.filter((line) => line.startsWith('import-docs'))).toHaveLength(1)
    view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.refresh.last.note).toContain('asleep. Wake it first')
    expect(t.calls.some((line) => /^(import|safety)\S* svc1/.test(line))).toBe(false)
  })
})

describe('development from production', () => {
  async function productionOnly() {
    const t = await setup()
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard', stages: ['production'] })) as any
    await t.settle()
    return { ...t, id: created.data.application.id as string }
  }

  test('the plan is development-sized, never larger than production, and copies nothing', async () => {
    const t = await productionOnly()
    // Production runs smaller than the template's development stage in places.
    t.instances.get('svc1')!.limits = { backendCpus: '0.5', backendMemory: '1G', postgresCpus: '1', postgresMemory: '512M' }
    t.instances.get('svc1')!.tag = 'v1.2.3'
    const plan = (await t.call('POST', `applications/${t.id}/development/plan`)).data as any
    expect(plan.problems).toEqual([])
    expect(plan.plan.spec).toMatchObject({ limits: { backendCpus: '0.5', backendMemory: '1G', postgresCpus: '0.5', postgresMemory: '512M' }, tag: 'v1.2.3', apiHost: 'shop-dev.example.com', branch: 'develop', backup: false })
    expect(plan.commit).toEqual({ sha: SHA(7), from: 'production' })
    expect(plan.plan.steps.find((s: any) => s.id === 'deploy').label).toBe(`Deploy ${SHA(7).slice(0, 7)}, the commit Shop runs`)
    expect(plan.plan.steps.find((s: any) => s.id === 'backup').skip).toContain('no production data')
    // Production's variable names are listed so they can be set by hand; values never leave.
    expect(plan.variables).toEqual([{ name: 'MODE', secret: false }, { name: 'STRIPE_SECRET_KEY', secret: true }])
    expect(JSON.stringify(plan)).not.toMatch(/sk_live_x|"live"/)
    expect(plan.notInherited.join(' ')).toMatch(/empty tables.*none of production.*own.*File storage/s)

    const branch = (await t.call('POST', `applications/${t.id}/development/plan`, { code: 'branch' })).data as any
    expect(branch.commit).toBeNull()
    expect(branch.plan.steps.find((s: any) => s.id === 'deploy').label).toBe('Deploy the head of develop')
    await expect(t.call('POST', `applications/${t.id}/development/plan`, { code: 'everything' })).rejects.toThrow('production or branch')
  })

  test('one click creates it at production’s commit with no data, secrets or production variables', async () => {
    const t = await productionOnly()
    // A template edited on disk to hold a credential still never sends it.
    t.service.store.templates.find((template) => template.id === 'standard')!.env = { FEATURE_FLAGS: 'beta', PAYMENT_API_KEY: 'sk_test' }
    const started = (await t.call('POST', `applications/${t.id}/development`)) as any
    expect(started.status).toBe(202)
    await t.settle()
    const view = (await t.call('GET', `applications/${t.id}`)).data as any
    expect(view.runs[0]).toMatchObject({ kind: 'provision', ok: true })
    expect(view.environments.map((env: any) => [env.stage, env.uuid])).toEqual([['production', 'svc1'], ['development', 'svc2']])
    expect(t.calls).toContain('provision Shop dev shop-dev.example.com')
    expect(t.calls).toContain(`deploy svc2 ${SHA(7).slice(0, 3)}`)
    expect(t.calls).toContain('env svc2 FEATURE_FLAGS')
    expect(t.calls.filter((line) => /^(env svc2|export|import|safety|backup svc2)/.test(line))).toEqual(['env svc2 FEATURE_FLAGS'])
    expect(t.services.get('svc2')!.owner).toBe(`${t.id}/development`)
    expect(t.records.some((line) => line.includes('Created from Shop') && line.includes('No data or secrets were copied'))).toBe(true)
    await expect(t.call('POST', `applications/${t.id}/development`)).rejects.toThrow('already has Shop dev')
  })

  test('it needs production, and an address problem stops it before anything is created', async () => {
    const t = await setup()
    const created = (await t.call('POST', 'applications', { name: 'Lonely', domain: 'example.com', projectUuid: 'p1', templateId: 'standard', stages: ['development'] })) as any
    await t.settle()
    await expect(t.call('POST', `applications/${created.data.application.id}/development`)).rejects.toThrow('no production environment')
    const p = await productionOnly()
    p.service.store.templates.find((template) => template.id === 'standard')!.stages.development.apiHost = 'taken-{app}.{domain}'
    await expect(p.call('POST', `applications/${p.id}/development`)).rejects.toThrow('development: taken')
    expect(p.calls.filter((line) => line.startsWith('provision'))).toEqual(['provision Shop shop.example.com'])
  })
})

describe('one-click sync from production', () => {
  async function pair() {
    const t = await setup()
    const created = (await t.call('POST', 'applications', { name: 'Shop', domain: 'example.com', projectUuid: 'p1', repo: 'acme/shop', templateId: 'standard' })) as any
    await t.settle()
    const id = created.data.application.id as string
    t.docs.svc1 = { users: [{ _id: 'u1', _creationTime: 1, plan: 'pro', email: 'a@shop.example', apiToken: 'secret' }] }
    const plan = async () => (await t.call('GET', `applications/${id}/refresh/plan`)).data as any
    const expectedPair = (p: any) => ({ production: { uuid: p.pair.production.uuid, createdAt: p.pair.production.createdAt }, development: { uuid: p.pair.development.uuid, createdAt: p.pair.development.createdAt } })
    return { ...t, id, plan, expectedPair }
  }

  test('saved settings sync in one click once confirmed for the pair shown, and never turn a schedule on', async () => {
    const t = await pair()
    expect((await t.plan()).problems).toEqual(['Choose the tables and fields to keep first'])
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan', 'email'] }, allowPersonal: true } })
    // A new development replaces the old one: the field lists stay, the confirmation does not.
    await t.call('DELETE', `applications/${t.id}/environments/svc2`)
    // The detached one still carries the mark, and its data: it must go before another is created.
    await expect(t.call('POST', `applications/${t.id}/development`)).rejects.toThrow('Coolify still has svc2')
    t.services.delete('svc2')
    await t.call('POST', `applications/${t.id}/development`)
    await t.settle()
    let plan = await t.plan()
    expect(plan).toMatchObject({ ready: true, confirmed: false, personal: ['users.email'], tables: { users: ['email', 'plan'] }, pair: { development: { uuid: 'svc3' } }, schedule: { enabled: false } })

    await expect(t.call('POST', `applications/${t.id}/refresh/sync`, {})).rejects.toThrow('environments changed')
    await expect(t.call('POST', `applications/${t.id}/refresh/sync`, { expectedPair: { ...t.expectedPair(plan), development: { uuid: 'svc2', createdAt: 0 } } })).rejects.toThrow('environments changed')
    await expect(t.call('POST', `applications/${t.id}/refresh/sync`, { expectedPair: t.expectedPair(plan) })).rejects.toThrow('users.email looks like personal data')
    expect(t.calls.some((line) => line.startsWith('export'))).toBe(false)

    const started = (await t.call('POST', `applications/${t.id}/refresh/sync`, { expectedPair: t.expectedPair(plan), allowPersonal: true })) as any
    expect(started.status).toBe(202)
    await t.settle()
    expect(t.docs.svc3.users).toEqual([{ _id: 'u1', _creationTime: 1, email: 'a@shop.example', plan: 'pro' }])
    expect(JSON.stringify(t.docs.svc3)).not.toContain('secret')
    plan = await t.plan()
    expect(plan).toMatchObject({ confirmed: true, allowPersonal: true, schedule: { enabled: false }, last: { ok: true } })
    expect(t.records.some((line) => line.includes('Sync Shop → Shop dev confirmed for users, personal data included'))).toBe(true)

    // Confirmed: the next sync is one click with no further questions.
    t.docs.svc1.users[0].plan = 'team'
    await t.call('POST', `applications/${t.id}/refresh/sync`, { expectedPair: t.expectedPair(plan) })
    await t.settle()
    expect(t.docs.svc3.users[0].plan).toBe('team')
  })

  test('a sleeping development is reported and never synced', async () => {
    const t = await pair()
    await t.call('PATCH', `applications/${t.id}`, { refresh: { tables: { users: ['plan'] } } })
    t.service.store.applications[0].environments.find((env) => env.stage === 'development')!.power = { state: 'asleep', since: 0, by: null, reason: 'idle' }
    const plan = await t.plan()
    expect(plan).toMatchObject({ ready: false, problems: ['Shop dev is asleep. Wake it first'] })
    await expect(t.call('POST', `applications/${t.id}/refresh/sync`, { expectedPair: t.expectedPair(plan) })).rejects.toThrow('Not syncing: Shop dev is asleep')
    expect(t.calls.some((line) => line.startsWith('export'))).toBe(false)
  })
})
