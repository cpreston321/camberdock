// Pure application logic: no config, network or disk, so every rule here is unit tested.
import type { Limits } from '../../shared/contracts'
import type { Power, Preset, RefreshSettings, SleepSettings, SleepSpan } from './lifecycle'

export const STAGES = ['production', 'development', 'preview'] as const
export type Stage = (typeof STAGES)[number]

export type StageSpec = {
  limits: Limits
  tag: string
  apiHost: string
  siteHost: string
  // The full address an existing instance was seen at. Without it https is expected.
  apiOrigin?: string
  siteOrigin?: string
  branch: string
  autoDeploy: boolean
  backup: boolean
}

export type Template = {
  id: string
  name: string
  description: string
  builtIn: boolean
  stages: Record<Stage, StageSpec>
  env: Record<string, string>
  updatedAt: number
}

// Both off unless the operator turns them on: the panel writes to GitHub only when asked to.
export type GithubPosts = { status: boolean; comment: boolean }
export type PreviewSettings = { enabled: boolean; label: string; ttlHours: number; maxActive: number; github?: GithubPosts }
export const NO_GITHUB_POSTS: GithubPosts = { status: false, comment: false }

export type Environment = {
  uuid: string
  stage: Stage
  name: string
  createdAt: number
  createdBy: string | null
  pr?: number
  headSha?: string
  lastPushAt?: number
  expiresAt?: number
  keepUntil?: number
  // headSha is the last commit deployed and verified. A newer commit being tried is pendingDeploy.
  pendingDeploy?: { sha: string; attempts: number; nextAt: number; error: string | null }
  // What was asked for when this environment was provisioned. Drift is measured against it.
  baseline: StageSpec
  // The Coolify service exists but has not finished starting. A retry resumes it instead of creating another.
  starting?: boolean
  // The server the service was created on, so a resumed start points DNS there and not at a new best fit.
  serverUuid?: string
  // Set before the panel stops the service and cleared once it answers again. While set, nothing restarts it.
  power?: Power
  lastWakeAt?: number
  sleeps?: SleepSpan[]
  // The pull request comment the panel keeps up to date, and the last thing GitHub refused, if anything.
  github?: { commentId?: number; problem?: string; at?: number }
}

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export type Step = { id: StepId; stage: Stage; label: string; state: StepState; detail?: string }
export type StepId = 'create' | 'source' | 'env' | 'deploy' | 'backup' | 'verify' | 'preflight'
export type Run = { id: number; kind: 'provision' | 'preview' | 'promote' | 'copy' | 'refresh'; startedAt: number; finishedAt?: number; by: string | null; steps: Step[]; ok?: boolean }
export type Promotion = { at: number; by: string | null; from: string; to: string; sha: string; ok: boolean; note?: string }

export type Application = {
  id: string
  name: string
  slug: string
  domain: string
  projectUuid: string
  templateId: string
  repo: string
  path: string
  previews: PreviewSettings
  environments: Environment[]
  runs: Run[]
  promotions: Promotion[]
  // Pull requests whose preview was removed while open. They get no new preview until a new commit or a resume.
  previewSuppressions?: Suppression[]
  sleep?: SleepSettings
  refresh?: RefreshSettings
  createdAt: number
}
export type Suppression = { pr: number; headSha: string; at: number; reason: string }

export type Store = { applications: Application[]; templates: Template[]; presets?: Preset[] }

export const bad = (message: string) => Object.assign(new Error(message), { status: 400 })

const MEMORY = /^\d+[MG]$/i
const CPUS = /^\d+(\.\d+)?$/
const TAG = /^[\w.-]{1,128}$/
const BRANCH = /^[\w./-]{1,200}$/
const HOST_PATTERN = /^[a-z0-9{}.-]{4,253}$/
const PLACEHOLDERS = new Set(['app', 'stage', 'domain', 'pr'])
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
export const TABLE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
// What stands for the value of a variable Convex marks as secret: it cannot be read back.
export const SECRET_OMITTED = '[Secret omitted]'
// Names that usually hold a credential. Such values never go in a template and are never copied unless asked for by name.
// authorId and author are not credentials. A bare camelCase "Key" (sortKey) is not one either.
const SECRET_NAME = /(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|ACCESS_?KEY|(ENCRYPTION|DEPLOY|ADMIN|JWT|STRIPE|MASTER)_?KEY|_KEY(_BASE64|_PEM)?$|AUTH(?!OR(?!I[TZS]))|DSN|WEBHOOK|SIGNING|SALT|COOKIE|SESSION)/i
export const looksSecret = (name: string) => SECRET_NAME.test(name)

const spec = (cpus: string, memory: string, pgCpus: string, pgMemory: string, rest: Omit<StageSpec, 'limits'>): StageSpec => ({
  limits: { backendCpus: cpus, backendMemory: memory, postgresCpus: pgCpus, postgresMemory: pgMemory },
  ...rest,
})

export function builtInTemplates(now = 0): Template[] {
  return [
    {
      id: 'standard',
      name: 'Standard',
      description: 'Production on main with a backup before every promotion, development on develop, small previews.',
      builtIn: true,
      env: {},
      updatedAt: now,
      stages: {
        production: spec('2', '4G', '1', '2G', { tag: 'latest', apiHost: '{app}.{domain}', siteHost: '{app}-site.{domain}', branch: 'main', autoDeploy: false, backup: true }),
        development: spec('1', '2G', '0.5', '1G', { tag: 'latest', apiHost: '{app}-dev.{domain}', siteHost: '{app}-dev-site.{domain}', branch: 'develop', autoDeploy: true, backup: false }),
        preview: spec('0.5', '1G', '0.5', '512M', { tag: 'latest', apiHost: '{app}-pr-{pr}.{domain}', siteHost: '{app}-pr-{pr}-site.{domain}', branch: 'main', autoDeploy: false, backup: false }),
      },
    },
    {
      id: 'small',
      name: 'Small',
      description: 'For side projects: half the resources and development follows main.',
      builtIn: true,
      env: {},
      updatedAt: now,
      stages: {
        production: spec('1', '2G', '0.5', '1G', { tag: 'latest', apiHost: '{app}.{domain}', siteHost: '{app}-site.{domain}', branch: 'main', autoDeploy: false, backup: true }),
        development: spec('0.5', '1G', '0.5', '512M', { tag: 'latest', apiHost: '{app}-dev.{domain}', siteHost: '{app}-dev-site.{domain}', branch: 'main', autoDeploy: true, backup: false }),
        preview: spec('0.5', '1G', '0.5', '512M', { tag: 'latest', apiHost: '{app}-pr-{pr}.{domain}', siteHost: '{app}-pr-{pr}-site.{domain}', branch: 'main', autoDeploy: false, backup: false }),
      },
    },
  ]
}

export const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)

function checkHostPattern(pattern: string, stage: Stage, field: string) {
  if (!HOST_PATTERN.test(pattern)) throw bad(`${stage} ${field}: use lowercase letters, digits, dots, dashes and {app}, {domain}, {stage} or {pr}`)
  for (const [, name] of pattern.matchAll(/\{([^}]*)\}/g)) if (!PLACEHOLDERS.has(name)) throw bad(`${stage} ${field}: {${name}} is not a placeholder. Use {app}, {domain}, {stage} or {pr}`)
  if (stage === 'preview' && !pattern.includes('{pr}')) throw bad(`preview ${field} must contain {pr}, so every pull request gets its own address`)
}

export function parseStageSpec(input: any, stage: Stage): StageSpec {
  const limits = input?.limits ?? {}
  const out: StageSpec = {
    limits: {
      backendCpus: String(limits.backendCpus ?? '').trim(),
      backendMemory: String(limits.backendMemory ?? '').trim().toUpperCase(),
      postgresCpus: String(limits.postgresCpus ?? '').trim(),
      postgresMemory: String(limits.postgresMemory ?? '').trim().toUpperCase(),
    },
    tag: String(input?.tag ?? 'latest').trim() || 'latest',
    apiHost: String(input?.apiHost ?? '').trim().toLowerCase(),
    siteHost: String(input?.siteHost ?? '').trim().toLowerCase(),
    branch: String(input?.branch ?? 'main').trim() || 'main',
    autoDeploy: input?.autoDeploy === true,
    backup: input?.backup === true,
  }
  if (![out.limits.backendCpus, out.limits.postgresCpus].every((value) => CPUS.test(value) && Number(value) > 0)) throw bad(`${stage}: CPUs must be a number above zero`)
  if (![out.limits.backendMemory, out.limits.postgresMemory].every((value) => MEMORY.test(value))) throw bad(`${stage}: memory looks like 2G or 512M`)
  if (!TAG.test(out.tag)) throw bad(`${stage}: that is not an image tag`)
  if (!BRANCH.test(out.branch) || out.branch.includes('..')) throw bad(`${stage}: that is not a branch name`)
  checkHostPattern(out.apiHost, stage, 'API address')
  checkHostPattern(out.siteHost, stage, 'site address')
  if (out.apiHost === out.siteHost) throw bad(`${stage}: the API and site addresses must differ`)
  if (stage === 'preview' && out.autoDeploy) out.autoDeploy = false
  return out
}

export function parseTemplate(input: any, id: string, now: number): Template {
  const name = String(input?.name ?? '').trim()
  if (!/^[\w .-]{2,40}$/.test(name)) throw bad('Template name: 2 to 40 letters, digits, spaces, dots or dashes')
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(input?.env ?? {})) {
    if (!ENV_NAME.test(key)) throw bad(`${key} is not a variable name`)
    if (looksSecret(key)) throw bad(`${key} looks like a secret. Templates are stored in plain text, so set secrets on each environment instead.`)
    env[key] = String(value).slice(0, 4000)
  }
  if (Object.keys(env).length > 50) throw bad('A template holds at most 50 variables')
  return {
    id,
    name,
    description: String(input?.description ?? '').trim().slice(0, 300),
    builtIn: false,
    env,
    updatedAt: now,
    stages: Object.fromEntries(STAGES.map((stage) => [stage, parseStageSpec(input?.stages?.[stage], stage)])) as Record<Stage, StageSpec>,
  }
}

export function parsePreviews(input: any, current?: PreviewSettings): PreviewSettings {
  const base = current ?? { enabled: false, label: 'preview', ttlHours: 72, maxActive: 3 }
  const posts = base.github ?? NO_GITHUB_POSTS
  if (input?.github !== undefined && (!input.github || typeof input.github !== 'object' || Array.isArray(input.github))) throw bad('github holds status and comment, each true or false')
  const out: PreviewSettings = {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : base.enabled,
    label: input?.label === undefined ? base.label : String(input.label).trim(),
    ttlHours: input?.ttlHours === undefined ? base.ttlHours : Number(input.ttlHours),
    maxActive: input?.maxActive === undefined ? base.maxActive : Number(input.maxActive),
    github: {
      status: typeof input?.github?.status === 'boolean' ? input.github.status : posts.status,
      comment: typeof input?.github?.comment === 'boolean' ? input.github.comment : posts.comment,
    },
  }
  if (out.label && !/^[\w .:/-]{1,50}$/.test(out.label)) throw bad('That is not a GitHub label')
  if (!Number.isInteger(out.ttlHours) || out.ttlHours < 1 || out.ttlHours > 336) throw bad('Previews last 1 to 336 hours')
  if (!Number.isInteger(out.maxActive) || out.maxActive < 1 || out.maxActive > 10) throw bad('Keep 1 to 10 previews at once')
  return out
}

export function expandHost(pattern: string, vars: { app: string; domain: string; stage: Stage; pr?: number }) {
  const short = { production: 'prod', development: 'dev', preview: 'pr' }[vars.stage]
  const host = pattern
    .replaceAll('{app}', vars.app)
    .replaceAll('{domain}', vars.domain)
    .replaceAll('{stage}', short)
    .replaceAll('{pr}', vars.pr === undefined ? '' : String(vars.pr))
  return host.replace(/\.{2,}/g, '.').replace(/^-+|-+$/g, '')
}

export function stageFor(template: Template, app: Pick<Application, 'slug' | 'domain'>, stage: Stage, pr?: number): StageSpec {
  const base = template.stages[stage]
  const vars = { app: app.slug, domain: app.domain, stage, pr }
  return { ...base, limits: { ...base.limits }, apiHost: expandHost(base.apiHost, vars), siteHost: expandHost(base.siteHost, vars) }
}

export const environmentName = (app: Pick<Application, 'name'>, stage: Stage, pr?: number) =>
  stage === 'production' ? `${app.name}` : stage === 'development' ? `${app.name} dev` : `${app.name} pr-${pr}`

// The guided plan: every step a provisioning run takes, in order, with what blocks it.
export type PlanStage = { stage: Stage; name: string; spec: StageSpec; steps: { id: StepId; label: string; skip?: string }[]; serverUuid?: string }
export function planStages(app: Pick<Application, 'name' | 'slug' | 'domain' | 'repo'>, template: Template, stages: Stage[], features: { git: boolean; dns: boolean }): PlanStage[] {
  return stages.map((stage) => {
    const spec = stageFor(template, app, stage)
    const noRepo = !app.repo ? 'No repository given' : !features.git ? 'Repository execution is off (ALLOW_GIT_DEPLOYS)' : undefined
    return {
      stage,
      name: environmentName(app, stage),
      spec,
      steps: [
        { id: 'create', label: `Create the instance at ${spec.apiHost}${features.dns ? ', with DNS records' : ' (point DNS yourself)'}` },
        { id: 'source', label: `Link ${app.repo || 'a repository'} on ${spec.branch}${spec.autoDeploy ? ' with auto-deploy' : ''}`, skip: app.repo ? undefined : 'No repository given' },
        { id: 'env', label: `Set ${Object.keys(template.env).length} template variable${Object.keys(template.env).length === 1 ? '' : 's'}`, skip: Object.keys(template.env).length ? undefined : 'The template has no variables' },
        { id: 'deploy', label: `Deploy the head of ${spec.branch}`, skip: noRepo },
        { id: 'backup', label: 'Take a first backup', skip: spec.backup ? undefined : 'The template turns backups off for this stage' },
        { id: 'verify', label: 'Verify health, admin key, addresses and the deployed commit' },
      ],
    }
  })
}

// ---- Development from production: the template's development stage, never larger than production, running
// production's image tag and (by default) production's commit. Nothing that lives in production is carried over.
const cpuValue = (value: string) => Number(value)
const memoryMb = (value: string) => {
  const match = String(value).trim().toUpperCase().match(/^(\d+(?:\.\d+)?)([MG])$/)
  return match ? Number(match[1]) * (match[2] === 'G' ? 1024 : 1) : Number.NaN
}
const smaller = (want: string, cap: string, measure: (value: string) => number) => {
  const a = measure(want)
  const b = measure(cap)
  return Number.isFinite(b) && (!Number.isFinite(a) || b < a) ? cap : want
}
export function capLimits(want: Limits, cap: Limits): Limits {
  // A hand-written compose limit can be 1.5G, which provisioning refuses.
  const whole = (value: string) => (MEMORY.test(value) || Number.isNaN(memoryMb(value)) ? value : `${Math.floor(memoryMb(value))}M`)
  return {
    backendCpus: smaller(want.backendCpus, cap.backendCpus, cpuValue),
    backendMemory: whole(smaller(want.backendMemory, cap.backendMemory, memoryMb)),
    postgresCpus: smaller(want.postgresCpus, cap.postgresCpus, cpuValue),
    postgresMemory: whole(smaller(want.postgresMemory, cap.postgresMemory, memoryMb)),
  }
}

export const NOT_INHERITED = [
  'Data: development starts with empty tables. Sync from production afterwards through the saved field allowlist.',
  'Environment variables: none of production’s are copied, secret or not. Only the template’s variables are set.',
  'Admin key: development gets its own. Production’s is never read for it.',
  'File storage and backups: nothing is copied, and development takes no backups unless its template asks.',
]

export type DevCode = 'production' | 'branch'
export type DevPlan = { plan: PlanStage; commit: { sha: string; from: 'production' | 'branch' } | null; notInherited: string[] }

export function planDevelopmentFrom(
  app: Pick<Application, 'name' | 'slug' | 'domain' | 'repo'>,
  template: Template,
  production: { baseline: StageSpec; liveLimits: Limits | null; liveTag: string | null; liveCommit: string | null; name: string },
  features: { git: boolean; dns: boolean },
  code: DevCode,
): DevPlan {
  const [stage] = planStages(app, template, ['development'], features)
  const want = stageFor(template, app, 'development')
  const spec: StageSpec = {
    ...want,
    limits: capLimits(want.limits, production.liveLimits ?? production.baseline.limits),
    tag: production.liveTag ?? production.baseline.tag,
    backup: false,
  }
  const commit = code === 'production' && production.liveCommit ? { sha: production.liveCommit, from: 'production' as const } : null
  const variables = Object.keys(template.env).filter((name) => !looksSecret(name))
  const steps = stage.steps.map((step) => {
    if (step.id === 'env') return { ...step, label: `Set ${variables.length} template variable${variables.length === 1 ? '' : 's'}. None come from ${production.name}`, skip: variables.length ? undefined : 'The template has no variables, and none are taken from production' }
    if (step.id === 'deploy' && !step.skip && commit) return { ...step, label: `Deploy ${commit.sha.slice(0, 7)}, the commit ${production.name} runs` }
    if (step.id === 'backup') return { ...step, skip: 'Development holds no production data, so no first backup' }
    return step
  })
  return { plan: { ...stage, spec, steps }, commit, notInherited: NOT_INHERITED }
}

export function newRun(kind: Run['kind'], plan: PlanStage[], by: string | null, now: number): Run {
  return { id: now, kind, startedAt: now, by, steps: plan.flatMap((stage) => stage.steps.map((step) => ({ id: step.id, stage: stage.stage, label: step.label, state: step.skip ? ('skipped' as const) : ('pending' as const), detail: step.skip }))) }
}

// ---- Drift: what an environment runs now against what it was provisioned with.
export type Observed = {
  limits: Limits | null
  tag: string | null
  url: string | null
  siteUrl: string | null
  source: { repo: string; branch: string; path: string; autoDeploy: boolean } | null
}
export type Drift = { field: string; expected: string; actual: string; fix: 'limits' | 'source' | 'manual' }

export function driftOf(app: Pick<Application, 'repo' | 'path'>, env: Environment, seen: Observed): Drift[] {
  const out: Drift[] = []
  const want = env.baseline
  if (seen.limits)
    for (const key of Object.keys(want.limits) as (keyof Limits)[])
      if (normalizeLimit(seen.limits[key]) !== normalizeLimit(want.limits[key])) out.push({ field: `limits.${key}`, expected: want.limits[key], actual: seen.limits[key] || 'unset', fix: 'limits' })
  if (seen.tag !== null && seen.tag !== want.tag) out.push({ field: 'image tag', expected: want.tag, actual: seen.tag, fix: 'manual' })
  if ((want.apiOrigin ?? `https://${want.apiHost}`) !== seen.url) out.push({ field: 'API address', expected: want.apiOrigin?.replace(/^https:\/\//, '') ?? want.apiHost, actual: seen.url?.replace(/^https:\/\//, '') ?? 'none', fix: 'manual' })
  if ((want.siteOrigin ?? `https://${want.siteHost}`) !== seen.siteUrl) out.push({ field: 'site address', expected: want.siteOrigin?.replace(/^https:\/\//, '') ?? want.siteHost, actual: seen.siteUrl?.replace(/^https:\/\//, '') ?? 'none', fix: 'manual' })
  if (app.repo) {
    const source = seen.source
    if (!source) out.push({ field: 'repository', expected: `${app.repo} on ${want.branch}`, actual: 'not linked', fix: 'source' })
    else {
      if (!sameRepo(source.repo, app.repo)) out.push({ field: 'repository', expected: app.repo, actual: source.repo, fix: 'source' })
      if (source.branch !== want.branch && env.stage !== 'preview') out.push({ field: 'branch', expected: want.branch, actual: source.branch, fix: 'source' })
      if (source.path !== app.path) out.push({ field: 'folder', expected: app.path || '(root)', actual: source.path || '(root)', fix: 'source' })
      if (source.autoDeploy !== want.autoDeploy) out.push({ field: 'auto-deploy', expected: String(want.autoDeploy), actual: String(source.autoDeploy), fix: 'source' })
    }
  }
  return out
}

const normalizeLimit = (value: string | undefined) => {
  const text = String(value ?? '').trim().toUpperCase()
  const memory = text.match(/^(\d+(?:\.\d+)?)([MG])$/)
  if (memory) return String(Number(memory[1]) * (memory[2] === 'G' ? 1024 : 1))
  return CPUS.test(text) ? String(Number(text)) : text
}

// ---- Comparing two environments. Variable values are compared by hash and never returned.
export type Side = {
  uuid: string
  name: string
  stage: Stage
  healthy: boolean
  version: string | null
  tag: string | null
  limits: Limits | null
  commit: string | null
  branch: string | null
  lastBackup: number | null
  env: Record<string, string> | null
}
export type Row = { field: string; left: string; right: string; same: boolean; note?: string }

export function compareSides(left: Side, right: Side): { rows: Row[]; env: { name: string; state: 'same' | 'different' | 'unknown' | 'only-left' | 'only-right'; secret: boolean }[] | null } {
  const show = (value: unknown) => (value === null || value === undefined || value === '' ? 'none' : String(value))
  const row = (field: string, a: unknown, b: unknown, note?: string): Row => ({ field, left: show(a), right: show(b), same: show(a) === show(b), note })
  const rows = [
    row('Health', left.healthy ? 'answering' : 'down', right.healthy ? 'answering' : 'down'),
    row('Backend version', left.version, right.version),
    row('Image tag', left.tag, right.tag),
    row('Deployed commit', left.commit?.slice(0, 12), right.commit?.slice(0, 12), left.commit && right.commit && left.commit !== right.commit ? 'Promote to make them match' : undefined),
    row('Branch', left.branch, right.branch),
    ...(['backendCpus', 'backendMemory', 'postgresCpus', 'postgresMemory'] as const).map((key) => row(key, left.limits?.[key], right.limits?.[key])),
    row('Last backup', left.lastBackup ? new Date(left.lastBackup).toISOString().slice(0, 16) : null, right.lastBackup ? new Date(right.lastBackup).toISOString().slice(0, 16) : null),
  ]
  rows.find((r) => r.field === 'Last backup')!.same = true
  if (!left.env || !right.env) return { rows, env: null }
  const names = [...new Set([...Object.keys(left.env), ...Object.keys(right.env)])].sort()
  return {
    rows,
    env: names.map((name) => ({
      name,
      secret: looksSecret(name),
      state: !(name in right.env!) ? 'only-left' : !(name in left.env!) ? 'only-right' : left.env![name] === SECRET_OMITTED || right.env![name] === SECRET_OMITTED ? 'unknown' : left.env![name] === right.env![name] ? 'same' : 'different',
    })),
  }
}

// ---- Selective development copies: nothing is copied unless named.
export type CopyRequest = { tables: string[]; env: string[]; includeSecrets: boolean }
export function parseCopy(input: any, sourceStage: Stage): CopyRequest {
  const list = (value: unknown) => (Array.isArray(value) ? [...new Set(value.map((item) => String(item).trim()).filter(Boolean))] : [])
  const tables = list(input?.tables)
  const env = list(input?.env)
  for (const table of tables) if (!TABLE_NAME.test(table)) throw bad(`${table} is not a table name. System tables (starting with _) are never copied.`)
  for (const name of env) if (!ENV_NAME.test(name)) throw bad(`${name} is not a variable name`)
  if (tables.length > 100 || env.length > 100) throw bad('Copy at most 100 tables and 100 variables at once')
  const includeSecrets = input?.includeSecrets === true
  const secrets = env.filter(looksSecret)
  if (secrets.length && !includeSecrets) throw bad(`${secrets.join(', ')} look${secrets.length === 1 ? 's' : ''} like ${secrets.length === 1 ? 'a secret' : 'secrets'}. Leave ${secrets.length === 1 ? 'it' : 'them'} out, or confirm copying secrets${sourceStage === 'production' ? ' from production' : ''}.`)
  return { tables, env, includeSecrets }
}

// ---- Pull request previews.
export type PullRequest = { number: number; state: 'open' | 'closed'; headSha: string; headRef: string; headRepo: string | null; labels: string[]; updatedAt: number; title: string }
// What the host read from GitHub. `open` is every open pull request, all pages. `tracked` holds a direct read of
// each pull request that has a preview. Only `tracked` can justify touching an existing preview.
export type PullSnapshot = { open: PullRequest[]; tracked: Record<number, PullRequest> }
export type PreviewDecision =
  | { kind: 'create'; pr: PullRequest }
  | { kind: 'redeploy'; env: Environment; pr: PullRequest }
  | { kind: 'expire'; env: Environment; reason: string; idle: boolean; headSha: string }
  | { kind: 'hold'; env: Environment; reason: string }
  | { kind: 'skip'; pr: PullRequest; reason: string }

export const DEPLOY_ATTEMPTS = 3
export const RETRY_DELAY_MS = 5 * 60_000
export const retryDelay = (attempts: number) => RETRY_DELAY_MS * 2 ** Math.max(0, attempts - 1)

export function expiryOf(env: Environment, ttlHours: number) {
  const base = Math.max(env.lastPushAt ?? 0, env.createdAt)
  return Math.max(base + ttlHours * 3_600_000, env.keepUntil ?? 0)
}

const SHA = /^[0-9a-f]{40}$/
export function pullProblem(pr: PullRequest): string | null {
  if (!Number.isInteger(pr?.number) || pr.number < 1) return 'a pull request without a number'
  if (pr.state !== 'open' && pr.state !== 'closed') return `#${pr.number} has no open or closed state`
  if (typeof pr.headSha !== 'string' || !SHA.test(pr.headSha)) return `#${pr.number} has no head commit`
  if (typeof pr.headRef !== 'string' || !pr.headRef) return `#${pr.number} has no head branch`
  if (pr.headRepo !== null && typeof pr.headRepo !== 'string') return `#${pr.number} has an unreadable head repository`
  if (!Array.isArray(pr.labels) || pr.labels.some((label) => typeof label !== 'string')) return `#${pr.number} has unreadable labels`
  return null
}

// Refuses a snapshot it cannot trust as a whole, so no decision is ever made from a partial read.
export function checkSnapshot(snapshot: PullSnapshot): string | null {
  if (!snapshot || !Array.isArray(snapshot.open) || !snapshot.tracked || typeof snapshot.tracked !== 'object') return 'GitHub returned no usable pull request list'
  for (const pr of snapshot.open) {
    const problem = pullProblem(pr)
    if (problem) return `GitHub returned incomplete data: ${problem}`
    if (pr.state !== 'open') return `GitHub listed #${pr.number} as open but it is ${pr.state}`
  }
  for (const [key, pr] of Object.entries(snapshot.tracked)) {
    const problem = pullProblem(pr)
    if (problem) return `GitHub returned incomplete data: ${problem}`
    if (pr.number !== Number(key)) return `GitHub answered #${pr.number} when asked for #${key}`
  }
  return null
}

// GitHub names are case-insensitive, and the typed repository may differ in case from what GitHub reports.
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

export const isSuppressed = (app: Pick<Application, 'previewSuppressions'>, pr: Pick<PullRequest, 'number' | 'headSha'>) =>
  (app.previewSuppressions ?? []).find((entry) => entry.pr === pr.number && entry.headSha === pr.headSha) ?? null

// Previews are created only for labelled pull requests from the repository itself: a fork's code would
// run on this server with the preview's admin key. An existing preview is only removed when a direct read of
// its own pull request says why; a missing, unreadable or ambiguous answer holds it. Nothing automatic happens
// to an instance in a maintenance window, or to any preview while previews are off.
export function planPreviews(
  app: Pick<Application, 'repo' | 'previews' | 'environments' | 'previewSuppressions'>,
  snapshot: PullSnapshot,
  now: number,
  inMaintenance: (uuid: string) => boolean = () => false,
): PreviewDecision[] {
  const out: PreviewDecision[] = []
  const previews = app.environments.filter((env) => env.stage === 'preview' && env.pr !== undefined)
  const labelled = (pr: PullRequest) => !app.previews.label || pr.labels.includes(app.previews.label)
  let expiring = 0
  for (const env of previews) {
    const decision = previewDecision(app, env, snapshot.tracked[env.pr!], now)
    if (!decision) continue
    if (decision.kind === 'hold') out.push(decision)
    else if (env.starting && decision.kind === 'expire') out.push({ kind: 'hold', env, reason: 'Provisioning is incomplete. Check the service in Coolify before removing it.' })
    else if (!app.previews.enabled) out.push({ kind: 'hold', env, reason: `previews are off, so it was not ${decision.kind === 'expire' ? `removed (${decision.reason})` : 'redeployed'}. Remove it by hand or turn previews on` })
    else if (inMaintenance(env.uuid)) out.push({ kind: 'hold', env, reason: `it is in a maintenance window, so it was not ${decision.kind === 'expire' ? `removed (${decision.reason})` : 'redeployed'}` })
    else {
      if (decision.kind === 'expire') expiring++
      out.push(decision)
    }
  }
  if (!app.previews.enabled) return out
  let active = previews.length - expiring
  const tracked = new Set(previews.map((env) => env.pr))
  const seen = new Set<number>()
  for (const pr of [...snapshot.open].sort((a, b) => a.number - b.number)) {
    if (tracked.has(pr.number) || seen.has(pr.number) || pr.state !== 'open') continue
    seen.add(pr.number)
    if (!labelled(pr)) continue
    if (pr.headRepo === null) {
      out.push({ kind: 'skip', pr, reason: 'GitHub does not say which repository its branch is in' })
      continue
    }
    if (!sameRepo(pr.headRepo, app.repo)) {
      out.push({ kind: 'skip', pr, reason: 'pull requests from forks never get previews' })
      continue
    }
    const suppressed = isSuppressed(app, pr)
    if (suppressed) {
      out.push({ kind: 'skip', pr, reason: `${suppressed.reason}. Push a commit or resume it to get a preview again` })
      continue
    }
    if (active >= app.previews.maxActive) {
      out.push({ kind: 'skip', pr, reason: `already ${app.previews.maxActive} preview${app.previews.maxActive === 1 ? '' : 's'}` })
      continue
    }
    active++
    out.push({ kind: 'create', pr })
  }
  return out
}

function previewDecision(app: Pick<Application, 'repo' | 'previews'>, env: Environment, pr: PullRequest | undefined, now: number): PreviewDecision | null {
  if (!pr || pr.number !== env.pr) return { kind: 'hold', env, reason: `GitHub did not confirm the state of #${env.pr}` }
  if (pr.state === 'closed') return { kind: 'expire', env, reason: `pull request #${pr.number} is closed`, idle: false, headSha: pr.headSha }
  if (pr.headRepo === null) return { kind: 'hold', env, reason: `GitHub does not say which repository #${pr.number}'s branch is in` }
  if (!sameRepo(pr.headRepo, app.repo)) return { kind: 'expire', env, reason: `pull request #${pr.number} now comes from a fork`, idle: false, headSha: pr.headSha }
  if (app.previews.label && !pr.labels.includes(app.previews.label)) return { kind: 'expire', env, reason: `pull request #${pr.number} lost the ${app.previews.label} label`, idle: false, headSha: pr.headSha }
  const pending = env.pendingDeploy?.sha === pr.headSha ? env.pendingDeploy : null
  const exhausted = Boolean(pending && pending.attempts >= DEPLOY_ATTEMPTS)
  if (now > expiryOf(env, app.previews.ttlHours) && (pr.headSha === env.headSha || exhausted))
    return { kind: 'expire', env, reason: `no new commits for ${app.previews.ttlHours} hours`, idle: true, headSha: pr.headSha }
  if (pr.headSha === env.headSha) return null
  if (exhausted) return { kind: 'hold', env, reason: `deploying ${pr.headSha.slice(0, 7)} failed ${pending!.attempts} times (${pending!.error ?? 'no detail'}). Push a new commit to try again` }
  if (pending && now < pending.nextAt) return { kind: 'hold', env, reason: `deploying ${pr.headSha.slice(0, 7)} failed, trying again after ${new Date(pending.nextAt).toISOString().slice(11, 16)} UTC` }
  return { kind: 'redeploy', env, pr }
}

// The last guard before anything is deleted: the environment must be a recorded preview of this application.
export function canDelete(app: Application, uuid: string): string | null {
  const env = app.environments.find((candidate) => candidate.uuid === uuid)
  if (!env) return 'it is not part of this application'
  if (env.stage !== 'preview' || env.pr === undefined) return `it is the ${env.stage} environment. Only previews are removed automatically.`
  const others = app.environments.filter((candidate) => candidate !== env && candidate.uuid === uuid)
  if (others.length) return 'another environment points at the same instance'
  return null
}

export function parseApplication(input: any, templates: Template[], existing: Application[]) {
  const name = String(input?.name ?? '').trim()
  if (!/^[\w .-]{2,40}$/.test(name)) throw bad('Name: 2 to 40 letters, digits, spaces, dots or dashes')
  const slug = slugify(String(input?.slug ?? '') || name)
  if (!/^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]?$/.test(slug)) throw bad('The short name needs letters or digits')
  if (existing.some((app) => app.slug === slug)) throw bad(`An application called ${slug} already exists`)
  const domain = String(input?.domain ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '')
  if (!/^(?=.{3,200}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(domain)) throw bad('Give the domain the addresses go under, like example.com')
  const template = templates.find((candidate) => candidate.id === String(input?.templateId ?? 'standard'))
  if (!template) throw bad('Pick a template')
  const projectUuid = String(input?.projectUuid ?? '').trim()
  if (!projectUuid) throw bad('Pick a Coolify project')
  const repo = String(input?.repo ?? '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '')
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad('Give the repository as owner/name, like example/my-app')
  const path = String(input?.path ?? '').trim().replace(/^\.?\/+/, '').replace(/\/+$/, '')
  if (path.split('/').includes('..') || !/^[\w./-]{0,200}$/.test(path)) throw bad('The folder must be a path inside the repository')
  const stages = (Array.isArray(input?.stages) ? input.stages : ['production', 'development']).filter((stage: unknown) => stage === 'production' || stage === 'development') as Stage[]
  if (!stages.length) throw bad('Provision production, development or both. Previews come from pull requests.')
  return { name, slug, domain, template, projectUuid, repo, path, stages: [...new Set(stages)] }
}

// Which Coolify server each stage is created on. A stage left out goes to the best fit at creation time.
export function parseServers(input: unknown): Partial<Record<Stage, string>> {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) throw bad('servers maps production or development to a Coolify server UUID')
  const out: Partial<Record<Stage, string>> = {}
  for (const [stage, uuid] of Object.entries(input)) {
    if (stage !== 'production' && stage !== 'development') throw bad(`servers: ${stage} is not production or development`)
    if (uuid === '' || uuid === null || uuid === undefined) continue
    if (typeof uuid !== 'string' || !/^[\w-]{1,64}$/.test(uuid)) throw bad(`servers.${stage} is not a Coolify server UUID`)
    out[stage] = uuid
  }
  return out
}
