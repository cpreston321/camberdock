import { randomBytes } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Limits } from '../../shared/contracts'
import {
  type Application,
  bad,
  builtInTemplates,
  canDelete,
  checkSnapshot,
  DEPLOY_ATTEMPTS,
  compareSides,
  type CopyRequest,
  driftOf,
  type Environment,
  looksSecret,
  environmentName,
  expiryOf,
  type DevCode,
  newRun,
  NO_GITHUB_POSTS,
  parseApplication,
  parseCopy,
  parsePreviews,
  parseServers,
  parseTemplate,
  planDevelopmentFrom,
  planPreviews,
  planStages,
  type PlanStage,
  type PullRequest,
  type PullSnapshot,
  retryDelay,
  type Run,
  type Side,
  type Stage,
  SECRET_OMITTED,
  STAGES,
  stageFor,
  type StageSpec,
  type Step,
  type Store,
  type Template,
} from './model'
import {
  type ActivityEvidence,
  builtInPresets,
  DEFAULT_REFRESH,
  DEFAULT_SLEEP,
  idleVerdict,
  looksPersonal,
  parsePreset,
  parseRefresh,
  type RefreshSettings,
  parseSleep,
  presetFits,
  type RefreshPair,
  refreshDue,
  refreshSettingsProblem,
  sanitizeDocument,
  savingsOf,
  strayFields,
} from './lifecycle'
import { commentBody, type GithubSend, type PreviewEvent, statusPayload } from './github'
import { type AutoWakeConfig, autoWakeConfig, createAutoWake, hostOf } from './autowake'

export type SourceLink = { repo: string; branch: string; path: string; autoDeploy: boolean }
export type InstanceView = {
  uuid: string
  name: string
  url: string | null
  siteUrl: string | null
  tag: string | null
  healthy: boolean
  version: string | null
  limits: Limits | null
  source: SourceLink | null
  liveCommit: string | null
  deployedCommits: string[]
  // From Coolify's status. null when it does not say; sleeping and waking act only on a definite answer.
  stopped?: boolean | null
}
export type Check = { name: string; ok: boolean; detail: string }
type Log = (line: string) => void

// Everything the application layer needs from the panel. server.ts supplies the real one; tests a fake.
export interface Host {
  dataDir: string
  features(): { git: boolean; dns: boolean; githubWrite?: boolean }
  instance(uuid: string): InstanceView | null
  addressOwner(host: string): string | null
  actor(): string | null
  startJob(kind: string, target: string, work: (log: Log) => Promise<void>): { id: number }
  busy(): boolean
  validate(input: ProvisionInput): Promise<void>
  // created runs as soon as the service exists, before it is started, so the UUID is never lost.
  provision(input: ProvisionInput, log: Log, created: (uuid: string, serverUuid?: string) => Promise<void>): Promise<string>
  // Finishes starting a service an earlier run created, keeping any secrets it already has.
  resume(uuid: string, input: ProvisionInput, log: Log): Promise<void>
  // missing only when Coolify says the service is gone; any other failure to look throws.
  ownership(uuid: string, owner: string): Promise<{ state: 'owned' } | { state: 'missing' } | { state: 'foreign'; detail: string }>
  findOwned(owner: string): Promise<string[]>
  linkSource(uuid: string, source: SourceLink): Promise<void>
  branchHead(repo: string, branch: string): Promise<{ sha: string; message: string }>
  deploy(uuid: string, sha: string, options: { allowIndexDeletes: boolean }, log: Log): Promise<void>
  backup(uuid: string, log: Log): Promise<void>
  lastBackup(uuid: string): Promise<number | null>
  verify(uuid: string): Promise<Check[]>
  envList(uuid: string): Promise<Record<string, string>>
  envSet(uuid: string, values: Record<string, string>): Promise<void>
  envRemove(uuid: string, names: string[]): Promise<void>
  tables(uuid: string): Promise<string[]>
  // A data-only export, read back in full, with the document count of every table in it.
  exportData(uuid: string, log: Log): Promise<{ file: string; tables: Record<string, number> }>
  discardExport(file: string): Promise<void>
  // A full backup taken and read back before anything is replaced. Throws rather than return an unchecked one.
  safetyBackup(uuid: string, log: Log): Promise<string>
  importTable(uuid: string, file: string, table: string, log: Log): Promise<void>
  applyLimits(uuid: string, limits: Limits, log: Log): Promise<void>
  remove(uuid: string, log: Log): Promise<void>
  // Every open pull request (all pages) plus a direct read of each number in `tracked`. Throws rather than
  // return a partial answer.
  pulls(repo: string, tracked: number[]): Promise<PullSnapshot>
  inMaintenance(uuid: string): boolean
  // Why the service may not be started or stopped now (a maintenance window, a move, a rebuild), or null.
  // Unlike inMaintenance it ignores the panel's own sleep hold, so it can gate a wake.
  powerBlocked(uuid: string): string | null
  record(level: 'info' | 'warn' | 'error', instance: string, text: string): void
  // Backend CPU samples and the last code deploy. null when the panel measures nothing for it.
  activity(uuid: string): ActivityEvidence | null
  // Stops the service in Coolify. Throws unless Coolify accepted the stop.
  sleep(uuid: string, log: Log): Promise<void>
  // Starts the service and waits until it answers. Throws if it does not.
  wake(uuid: string, log: Log): Promise<void>
  // One table's documents.jsonl out of an export, as a file the caller removes with cleanup.
  extractTable(archive: string, table: string): Promise<{ file: string; cleanup: () => Promise<void> }>
  // Replaces a table with the documents in a JSON lines file.
  importDocuments(uuid: string, table: string, file: string, log: Log): Promise<void>
  // Writes a commit status or a pull request comment. Absent when the panel has no GitHub token.
  githubSend?: GithubSend
}
// serverUuid: for a new service the server asked for (empty is best fit); for a resumed one where it was created.
export type ProvisionInput = { name: string; projectUuid: string; apiHost: string; siteHost: string; tag: string; limits: Limits; owner?: string; serverUuid?: string }
// Written on the Coolify service so a retry can prove a service is the one this environment created.
export const ownerTag = (app: Pick<Application, 'id'>, stage: Stage, pr?: number) => `${app.id}/${stage}${pr === undefined ? '' : `/${pr}`}`

const notFound = (what: string) => Object.assign(new Error(`No such ${what}`), { status: 404 })
const conflict = (message: string) => Object.assign(new Error(message), { status: 409 })

export async function createApplications(host: Host, clock: () => number = Date.now, options: { autoWake?: AutoWakeConfig } = {}) {
  const file = join(host.dataDir, 'applications.json')
  // Only a missing file is an empty store: the next save replaces whatever could not be read.
  const saved = JSON.parse(await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return 'null'; throw error })) as Partial<Store> | null
  const builtIns = builtInTemplates(clock())
  const store: Store = {
    applications: saved?.applications ?? [],
    // Built-ins that were never edited follow the code; an edited one keeps its saved copy.
    templates: [...builtIns.filter((template) => !saved?.templates?.some((own) => own.id === template.id)), ...(saved?.templates ?? [])],
    presets: [...builtInPresets(clock()).filter((preset) => !saved?.presets?.some((own) => own.id === preset.id)), ...(saved?.presets ?? [])],
  }
  // Jobs do not survive a restart, so a wake that was running is no longer running.
  for (const env of store.applications.flatMap((app) => app.environments))
    if (env.power?.state === 'waking') env.power = { ...env.power, state: 'asleep', reason: 'the panel restarted while waking it. Wake it again' }
  const presets = () => store.presets!
  const sleepStatus = new Map<string, { at: number; text: string; ready: boolean }>()
  const previewStatus = new Map<string, { at: number; error: string | null; notes: string[] }>()
  let saving = Promise.resolve()
  const save = () =>
    (saving = saving.catch(() => {}).then(async () => {
      const temp = `${file}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify(store, null, 2), { mode: 0o600 })
      await rename(temp, file)
    }))

  const appOr404 = (id: string) => store.applications.find((app) => app.id === id) ?? (() => { throw notFound('application') })()
  const envOr404 = (app: Application, uuid: string) => app.environments.find((env) => env.uuid === uuid) ?? (() => { throw notFound('environment in this application') })()
  const templateOf = (app: Application) => store.templates.find((template) => template.id === app.templateId) ?? builtIns[0]
  const ownerOf = (uuid: string) => store.applications.find((app) => app.environments.some((env) => env.uuid === uuid))

  function setStep(run: Run, stage: Stage, id: Step['id'], state: Step['state'], detail?: string) {
    const step = run.steps.find((candidate) => candidate.stage === stage && candidate.id === id)
    if (step) Object.assign(step, { state, detail })
  }
  function addRun(app: Application, run: Run) {
    app.runs = [run, ...app.runs].slice(0, 15)
  }

  async function step<T>(app: Application, run: Run, stage: Stage, id: Step['id'], log: Log, work: () => Promise<T>): Promise<T> {
    const current = run.steps.find((candidate) => candidate.stage === stage && candidate.id === id)
    if (current?.state === 'skipped') return undefined as T
    setStep(run, stage, id, 'running')
    await save()
    try {
      const result = await work()
      if (current?.state === 'running') setStep(run, stage, id, 'done', typeof result === 'string' ? result : current.detail)
      return result
    } catch (error) {
      setStep(run, stage, id, 'failed', (error as Error).message.slice(0, 300))
      log(`${stage}: ${current?.label ?? id} failed.`)
      throw error
    } finally {
      await save()
    }
  }

  // Runs every step of every stage in order. Steps already satisfied finish at once, so a failed
  // run can be started again and picks up where it stopped.
  async function provisionStage(app: Application, run: Run, plan: PlanStage, log: Log, pr?: PullRequest, options: { sha?: string; env?: Record<string, string> } = {}) {
    const { stage, spec } = plan
    let env = app.environments.find((candidate) => candidate.stage === stage && candidate.pr === pr?.number)
    if (env && !env.starting && !host.instance(env.uuid)) throw new Error(`${env.name} is recorded for ${stage} but its instance is gone. Detach it first.`)
    const owner = ownerTag(app, stage, pr?.number)
    const input: ProvisionInput = { name: plan.name, projectUuid: app.projectUuid, apiHost: spec.apiHost, siteHost: spec.siteHost, tag: spec.tag, limits: spec.limits, owner, ...(plan.serverUuid ? { serverUuid: plan.serverUuid } : {}) }
    const record = async (uuid: string, serverUuid?: string) => {
      env = { uuid, stage, name: plan.name, createdAt: clock(), createdBy: run.by, baseline: spec, starting: true, ...(serverUuid ? { serverUuid } : {}), ...(pr ? { pr: pr.number, lastPushAt: clock() } : {}) }
      app.environments.push(env)
      await save()
    }
    const resume = async (current: Environment, how: string) => {
      log(`${how} Finishing its start instead of creating another.`)
      await host.resume(current.uuid, { ...input, ...(current.serverUuid ? { serverUuid: current.serverUuid } : {}) }, log)
      delete current.starting
      return `Started ${current.name} (${current.uuid}), created by an earlier run`
    }
    await step(app, run, stage, 'create', log, async () => {
      if (env && !env.starting) return `Already exists as ${env.name}`
      if (env) {
        const found = await host.ownership(env.uuid, owner)
        if (found.state === 'foreign')
          throw new Error(`${env.name} is recorded as Coolify service ${env.uuid}, but ${found.detail}. Nothing was changed. Check that service in Coolify, then detach this environment and provision again.`)
        if (found.state === 'owned') return resume(env, `${env.name} was created as ${env.uuid} by an earlier run that stopped before it answered.`)
        log(`${env.name} was recorded as ${env.uuid}, but Coolify no longer has that service. Creating it again.`)
        app.environments = app.environments.filter((candidate) => candidate !== env)
        env = undefined
        await save()
      }
      // A run that stopped between Coolify creating the service and this panel saving its UUID leaves a tagged service behind.
      const orphans = await host.findOwned(owner)
      if (orphans.length > 1) throw new Error(`Coolify has ${orphans.length} services created for ${plan.name} (${orphans.join(', ')}). Delete the extra ones in Coolify, then provision again. Nothing was changed.`)
      if (orphans.length === 1) {
        await record(orphans[0])
        return resume(env!, `Found Coolify service ${orphans[0]}, created for ${plan.name} by an earlier run that stopped before it was recorded.`)
      }
      await host.provision(input, log, record)
      // record() assigns env from inside the callback, which narrowing cannot see.
      const made = env as Environment | undefined
      if (!made) throw new Error(`Coolify did not report the service it created for ${plan.name}. Look for it in Coolify before provisioning again.`)
      delete made.starting
      return `Created ${plan.name}`
    })
    const uuid = env!.uuid
    const branch = pr ? pr.headRef : spec.branch
    await step(app, run, stage, 'source', log, () => host.linkSource(uuid, { repo: app.repo, branch, path: app.path, autoDeploy: spec.autoDeploy }))
    await step(app, run, stage, 'env', log, () => host.envSet(uuid, options.env ?? templateOf(app).env))
    const sha = await step(app, run, stage, 'deploy', log, async () => {
      const target = pr ? pr.headSha : (options.sha ?? (await host.branchHead(app.repo, branch)).sha)
      if (host.instance(uuid)?.liveCommit === target) return target
      // A preview's database is disposable, and a retry may drop an index an earlier commit added.
      await host.deploy(uuid, target, { allowIndexDeletes: Boolean(pr) }, log)
      return target
    })
    if (typeof sha === 'string') setStep(run, stage, 'deploy', 'done', `Deployed ${sha.slice(0, 7)}`)
    await step(app, run, stage, 'backup', log, () => host.backup(uuid, log))
    await step(app, run, stage, 'verify', log, async () => {
      const checks = await host.verify(uuid)
      const view = host.instance(uuid)
      if (typeof sha === 'string') checks.push({ name: 'Deployed commit', ok: view?.liveCommit === sha, detail: view?.liveCommit ? `runs ${view.liveCommit.slice(0, 7)}` : 'no deploy recorded' })
      const failed = checks.filter((check) => !check.ok)
      for (const check of checks) log(`${check.ok ? 'OK' : 'FAILED'} ${check.name}: ${check.detail}`)
      if (failed.length) throw new Error(`${failed.map((check) => `${check.name}: ${check.detail}`).join('; ')}`)
      return `${checks.length} checks passed`
    })
    if (pr && env) {
      env.headSha = pr.headSha
      delete env.pendingDeploy
      await save()
    }
  }

  function startRun(app: Application, kind: Run['kind'], plan: PlanStage[], label: string, work: (run: Run, log: Log) => Promise<void>) {
    const run = newRun(kind, plan, host.actor(), clock())
    const job = host.startJob(label, app.name, async (log) => {
      addRun(app, run)
      await save()
      try {
        await work(run, log)
        run.ok = true
      } catch (error) {
        run.ok = false
        throw error
      } finally {
        run.finishedAt = clock()
        for (const pending of run.steps.filter((candidate) => candidate.state === 'pending')) pending.state = 'skipped'
        await save()
      }
    })
    return { job: job.id, run: run.id }
  }

  async function planFor(app: Pick<Application, 'name' | 'slug' | 'domain' | 'repo' | 'projectUuid'> & { id?: string }, template: Template, stages: Stage[], existing: Environment[] = [], servers: Partial<Record<Stage, string>> = {}, prepared?: PlanStage[]) {
    const plan = prepared ?? planStages(app, template, stages, host.features())
    const problems: string[] = []
    for (const stage of plan) {
      if (existing.some((env) => env.stage === stage.stage)) continue
      if (servers[stage.stage]) stage.serverUuid = servers[stage.stage]
      for (const address of [stage.spec.apiHost, stage.spec.siteHost]) {
        // On a retry, validate checks the fleet itself and lets through a service this environment created earlier.
        const owner = app.id ? null : host.addressOwner(address)
        if (owner) problems.push(`${address} is already used by ${owner}`)
        // A service still starting is not in the fleet yet, so only the recorded environments know its addresses.
        for (const other of store.applications)
          for (const env of other.environments)
            if (env.starting && (env.baseline.apiHost === address || env.baseline.siteHost === address))
              problems.push(`${address} is taken by ${env.name}, which an earlier run created and has not finished starting`)
      }
      await host
        .validate({ name: stage.name, projectUuid: app.projectUuid, apiHost: stage.spec.apiHost, siteHost: stage.spec.siteHost, tag: stage.spec.tag, limits: stage.spec.limits, ...(app.id ? { owner: ownerTag({ id: app.id }, stage.stage) } : {}), ...(stage.serverUuid ? { serverUuid: stage.serverUuid } : {}) })
        .catch((error: Error) => problems.push(`${stage.stage}: ${error.message}`))
    }
    return { plan, problems: [...new Set(problems)] }
  }

  function observed(env: Environment) {
    const view = host.instance(env.uuid)
    if (!view) return null
    return { view, seen: { limits: view.limits, tag: view.tag, url: view.url, siteUrl: view.siteUrl, source: view.source } }
  }

  function environmentView(app: Application, env: Environment) {
    const found = observed(env)
    const template = stageFor(templateOf(app), app, env.stage, env.pr)
    const templateDrift = driftOf(app, { ...env, baseline: { ...env.baseline, apiOrigin: undefined, siteOrigin: undefined } }, {
      limits: template.limits,
      tag: template.tag,
      url: `https://${template.apiHost}`,
      siteUrl: `https://${template.siteHost}`,
      source: app.repo ? { repo: app.repo, branch: env.stage === 'preview' ? env.baseline.branch : template.branch, path: app.path, autoDeploy: template.autoDeploy } : null,
    })
    const expiresAt = env.stage === 'preview' ? expiryOf(env, app.previews.ttlHours) : undefined
    return {
      ...env,
      expiresAt,
      missing: !found,
      instance: found ? { name: found.view.name, url: found.view.url, healthy: found.view.healthy, version: found.view.version, tag: found.view.tag, liveCommit: found.view.liveCommit, branch: found.view.source?.branch ?? null, autoDeploy: found.view.source?.autoDeploy ?? false } : null,
      drift: found ? driftOf(app, env, found.seen) : [],
      // The template was edited after this environment was provisioned.
      templateChanges: templateDrift.map(({ field, expected, actual }) => ({ field, provisioned: expected, template: actual })),
      sleepStatus: env.stage === 'development' ? (sleepStatus.get(env.uuid) ?? null) : null,
      savings: env.sleeps?.length ? savingsOf(env.sleeps, app.sleep ?? DEFAULT_SLEEP, clock()) : null,
    }
  }

  const applicationView = (app: Application) => ({
    ...app,
    previews: { ...app.previews, github: app.previews.github ?? NO_GITHUB_POSTS },
    template: templateOf(app).name,
    environments: [...app.environments].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || (a.pr ?? 0) - (b.pr ?? 0)).map((env) => environmentView(app, env)),
    previewStatus: previewStatus.get(app.id) ?? null,
    sleep: app.sleep ?? DEFAULT_SLEEP,
    refresh: app.refresh ?? DEFAULT_REFRESH,
    savings: savingsOf(app.environments.flatMap((env) => env.sleeps ?? []), app.sleep ?? DEFAULT_SLEEP, clock()),
  })

  async function sideOf(app: Application, env: Environment, withEnv: boolean): Promise<Side> {
    const view = host.instance(env.uuid)
    return {
      uuid: env.uuid,
      name: env.name,
      stage: env.stage,
      healthy: Boolean(view?.healthy),
      version: view?.version ?? null,
      tag: view?.tag ?? null,
      limits: view?.limits ?? null,
      commit: view?.liveCommit ?? null,
      branch: view?.source?.branch ?? null,
      lastBackup: await host.lastBackup(env.uuid).catch(() => null),
      env: withEnv && view?.healthy ? await host.envList(env.uuid).catch(() => null) : null,
    }
  }

  async function promote(app: Application, input: any) {
    if (!host.features().git) throw bad('Promotion deploys code, so it needs ALLOW_GIT_DEPLOYS=true')
    const from = envOr404(app, String(input?.from ?? ''))
    const to = envOr404(app, String(input?.to ?? ''))
    if (from === to) throw bad('Pick two different environments')
    if (to.stage === 'preview') throw bad('Promote into development or production. Previews follow their pull request.')
    const source = host.instance(from.uuid)
    const target = host.instance(to.uuid)
    if (!source || !target) throw bad('Both environments must still exist')
    const sha = String(input?.sha ?? source.liveCommit ?? '')
    if (!/^[0-9a-f]{40}$/.test(sha)) throw bad(`${from.name} has no successful deploy to promote`)
    // Only a commit the source environment actually ran is promoted, so production gets exactly what was tried.
    if (!source.deployedCommits.includes(sha)) throw bad(`${sha.slice(0, 7)} never deployed successfully to ${from.name}`)
    if (!target.source || target.source.repo !== app.repo || target.source.path !== app.path) throw bad(`${to.name} is not linked to ${app.repo}${app.path ? `/${app.path}` : ''}. Reconcile its source first.`)
    if (target.liveCommit === sha) throw bad(`${to.name} already runs ${sha.slice(0, 7)}`)
    // The branch poller would replace the promoted commit with the branch head on its next round.
    if (target.source.autoDeploy) throw bad(`${to.name} auto-deploys ${target.source.branch}, which would undo the promotion. Turn auto-deploy off for it first.`)
    const backup = input?.backup === undefined ? to.stage === 'production' : input.backup === true
    const allowIndexDeletes = input?.allowIndexDeletes === true
    const steps: PlanStage = {
      stage: to.stage,
      name: to.name,
      spec: to.baseline,
      steps: [
        { id: 'backup', label: `Back up ${to.name}`, skip: backup ? undefined : 'Not asked for' },
        { id: 'deploy', label: `Deploy ${sha.slice(0, 7)} from ${from.name}` },
        { id: 'verify', label: `Verify ${to.name} runs ${sha.slice(0, 7)} and answers` },
      ],
    }
    const previous = target.liveCommit
    return startRun(app, 'promote', [steps], 'Promote', async (run, log) => {
      log(`Promoting ${sha.slice(0, 7)} from ${from.name} to ${to.name}${previous ? `, which runs ${previous.slice(0, 7)}` : ''}.`)
      const remember = async (ok: boolean, note?: string) => {
        app.promotions = [{ at: clock(), by: run.by, from: from.uuid, to: to.uuid, sha, ok, note }, ...app.promotions].slice(0, 30)
        await save()
      }
      try {
        await step(app, run, to.stage, 'backup', log, () => host.backup(to.uuid, log))
        await step(app, run, to.stage, 'deploy', log, () => host.deploy(to.uuid, sha, { allowIndexDeletes }, log))
        await step(app, run, to.stage, 'verify', log, async () => {
          const checks = await host.verify(to.uuid)
          const now = host.instance(to.uuid)
          checks.push({ name: 'Deployed commit', ok: now?.liveCommit === sha, detail: `runs ${now?.liveCommit?.slice(0, 7) ?? 'nothing'}` })
          const failed = checks.filter((check) => !check.ok)
          if (failed.length) throw new Error(failed.map((check) => `${check.name}: ${check.detail}`).join('; ') + (previous ? `. Promote ${previous.slice(0, 7)} to go back.` : ''))
        })
        await remember(true)
        host.record('info', to.name, `Promoted ${sha.slice(0, 7)} from ${from.name}${run.by ? ` by ${run.by}` : ''}.`)
      } catch (error) {
        await remember(false, (error as Error).message.slice(0, 300))
        throw error
      }
    })
  }

  async function copy(app: Application, input: any) {
    const from = envOr404(app, String(input?.from ?? ''))
    const to = envOr404(app, String(input?.to ?? ''))
    if (from === to) throw bad('Pick two different environments')
    if (to.stage === 'production') throw bad('Copies only go into development or preview environments, never into production')
    const request: CopyRequest = parseCopy(input, from.stage)
    if (!request.tables.length && !request.env.length) throw bad('Choose at least one table or variable. Nothing is copied by default.')
    if (!host.instance(from.uuid)?.healthy || !host.instance(to.uuid)?.healthy) throw bad('Both environments must be answering')
    const absent = (names: string[], have: Iterable<string>) => {
      const set = new Set(have)
      return names.filter((name) => !set.has(name))
    }
    const [listed, listedEnv] = await Promise.all([request.tables.length ? host.tables(from.uuid) : [], request.env.length ? host.envList(from.uuid) : {}])
    const unknown = [...absent(request.tables, listed).map((table) => `table ${table}`), ...absent(request.env, Object.keys(listedEnv)).map((name) => `variable ${name}`)]
    if (unknown.length) throw bad(`${from.name} has no ${unknown.join(', ')}. Nothing was copied.`)
    const tables = request.tables.length
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
    const plan: PlanStage = {
      stage: to.stage,
      name: to.name,
      spec: to.baseline,
      steps: [
        { id: 'preflight', label: `Export ${from.name} and check every chosen table and variable is there` },
        { id: 'backup', label: `Back up ${to.name} and read the backup back`, skip: tables ? undefined : 'No tables chosen, so no data is replaced' },
        { id: 'deploy', label: `Replace ${plural(tables, 'table')}`, skip: tables ? undefined : 'None chosen' },
        { id: 'verify', label: `Check ${to.name} holds the copied documents`, skip: tables ? undefined : 'No tables chosen' },
        { id: 'env', label: `Copy ${plural(request.env.length, 'variable')}`, skip: request.env.length ? undefined : 'None chosen' },
      ],
    }
    return startRun(app, 'copy', [plan], 'Copy to development', async (run, log) => {
      log(`Copying from ${from.name} to ${to.name}. Only what was named is copied; file storage is not.`)
      let archive: { file: string; tables: Record<string, number> } | null = null
      let values: Record<string, string> = {}
      let before: Record<string, string> = {}
      let safety: string | null = null
      const replaced: string[] = []
      const undo = () => (safety ? ` To undo, restore safety backup ${safety} on ${to.name}.` : '')
      const fail = (message: string) => {
        host.record('error', to.name, `Copy from ${from.name} stopped: ${message}`)
        return new Error(message)
      }
      try {
        await step(app, run, to.stage, 'preflight', log, async () => {
          if (request.env.length) {
            values = await host.envList(from.uuid)
            const missing = absent(request.env, Object.keys(values))
            if (missing.length) throw new Error(`${from.name} no longer has ${missing.join(', ')}. Nothing was changed.`)
            before = await host.envList(to.uuid)
            const hidden = request.env.filter((name) => values[name] === SECRET_OMITTED || before[name] === SECRET_OMITTED)
            if (hidden.length) throw new Error(`Convex keeps ${hidden.join(', ')} secret on ${from.name} or ${to.name}, so the value cannot be read, copied or put back. Nothing was changed.`)
          }
          if (tables) {
            archive = await host.exportData(from.uuid, log)
            const missing = absent(request.tables, Object.keys(archive.tables))
            if (missing.length) throw new Error(`The export of ${from.name} has no ${missing.join(', ')}. Nothing was changed.`)
          }
          return `${plural(tables, 'table')} and ${plural(request.env.length, 'variable')} found on ${from.name}`
        })
        await step(app, run, to.stage, 'backup', log, async () => {
          safety = await host.safetyBackup(to.uuid, log)
          return `Safety backup ${safety}`
        })
        await step(app, run, to.stage, 'deploy', log, async () => {
          for (const table of request.tables) {
            try {
              await host.importTable(to.uuid, archive!.file, table, log)
            } catch (error) {
              const untouched = request.tables.slice(replaced.length + 1)
              throw fail(
                `Replacing ${table} on ${to.name} failed: ${(error as Error).message.slice(0, 200)}. ` +
                  `${replaced.length ? `Already replaced: ${replaced.join(', ')}.` : 'No table was replaced.'}` +
                  `${untouched.length ? ` Not touched: ${untouched.join(', ')}.` : ''} Variables were not changed.${undo()}`,
              )
            }
            replaced.push(table)
            log(`Replaced ${table} on ${to.name}.`)
          }
          return `Replaced ${replaced.join(', ')}`
        })
        await step(app, run, to.stage, 'verify', log, async () => {
          const after = await host.exportData(to.uuid, log)
          await host.discardExport(after.file)
          const wrong = request.tables.filter((table) => after.tables[table] !== archive!.tables[table])
          if (wrong.length)
            throw fail(
              `${to.name} does not hold what was copied: ${wrong.map((table) => `${table} has ${after.tables[table] ?? 0} documents, expected ${archive!.tables[table]}`).join('; ')}. Variables were not changed.${undo()}`,
            )
          return `${plural(replaced.length, 'table')} match ${from.name}`
        })
        await step(app, run, to.stage, 'env', log, async () => {
          try {
            await host.envSet(to.uuid, Object.fromEntries(request.env.map((name) => [name, values[name]])))
          } catch (error) {
            const restore = Object.fromEntries(request.env.filter((name) => name in before).map((name) => [name, before[name]]))
            const added = request.env.filter((name) => !(name in before))
            const rolledBack = await host.envSet(to.uuid, restore).then(() => host.envRemove(to.uuid, added)).then(() => true, () => false)
            throw fail(
              `Setting variables on ${to.name} failed: ${(error as Error).message.slice(0, 200)}. ` +
                (rolledBack ? `${request.env.join(', ')} were put back as they were.` : `Putting them back failed too: check ${request.env.join(', ')} on ${to.name} by hand.`) +
                `${replaced.length ? ` The tables ${replaced.join(', ')} were replaced and checked.${undo()}` : ''}`,
            )
          }
          log(`Set ${request.env.join(', ')} on ${to.name}.${request.includeSecrets ? ' Secrets were included as confirmed.' : ''}`)
        })
      } finally {
        if (archive) await host.discardExport((archive as { file: string }).file).catch(() => {})
      }
      host.record(from.stage === 'production' ? 'warn' : 'info', to.name, `Copied ${plural(tables, 'table')} and ${plural(request.env.length, 'variable')} from ${from.name}${run.by ? ` by ${run.by}` : ''}.${safety ? ` Safety backup ${safety} holds what was there before.` : ''}`)
    })
  }

  function suppress(app: Application, pr: number, headSha: string | undefined, reason: string) {
    if (!headSha) return
    const rest = (app.previewSuppressions ?? []).filter((entry) => entry.pr !== pr)
    app.previewSuppressions = [...rest, { pr, headSha, at: clock(), reason }].slice(-100)
  }

  // Never throws: GitHub refusing a status or comment is recorded on the preview, and the deploy goes on.
  async function tellGithub(app: Application, pr: number, sha: string | null, event: PreviewEvent, env: Environment | undefined, log: Log, detail?: string) {
    // Deployment output can contain secrets or user-controlled text. Keep it inside the panel.
    if (event === 'failed') detail = 'See Camberdock for details.'
    const want = app.previews.github ?? NO_GITHUB_POSTS
    const send = host.githubSend
    if (!send || !app.repo || (!want.status && !want.comment)) return
    const problems: string[] = []
    const siteUrl = env ? `https://${env.baseline.siteHost}` : null
    if (want.status && sha && event !== 'removed')
      await send('POST', `/repos/${app.repo}/statuses/${sha}`, statusPayload(event, sha, siteUrl, detail?.slice(0, 100))).catch((error: Error) => problems.push(`status: ${error.message}`))
    if (want.comment && env) {
      const body = commentBody({ app: app.name, pr, event, apiUrl: `https://${env.baseline.apiHost}`, siteUrl: siteUrl!, sha, expiresAt: event === 'removed' ? null : expiryOf(env, app.previews.ttlHours), detail: detail?.slice(0, 300) })
      const id = env.github?.commentId
      const post = () => send('POST', `/repos/${app.repo}/issues/${pr}/comments`, { body }).then((made) => {
        if (Number.isInteger(made?.id)) env.github = { ...env.github, commentId: made.id }
      })
      await (id ? send('PATCH', `/repos/${app.repo}/issues/comments/${id}`, { body }).catch((error: Error & { githubStatus?: number }) => (error.githubStatus === 404 ? post() : Promise.reject(error))) : post()).catch((error: Error) =>
        problems.push(`comment: ${error.message}`),
      )
    }
    if (env) {
      env.github = { ...(env.github?.commentId ? { commentId: env.github.commentId } : {}), ...(problems.length ? { problem: problems.join('; ').slice(0, 300), at: clock() } : {}) }
      if (app.environments.includes(env)) await save()
    }
    if (problems.length) {
      log(`GitHub refused an update for #${pr}: ${problems.join('; ')}. The preview itself is unaffected.`)
      host.record('warn', env?.name ?? app.name, `GitHub refused an update for #${pr}: ${problems.join('; ').slice(0, 300)}`)
    }
  }

  async function removePreview(app: Application, uuid: string, reason: string, log: Log, suppressHead?: string) {
    const refusal = canDelete(app, uuid)
    if (refusal) throw new Error(`Not removing it: ${refusal}`)
    const env = envOr404(app, uuid)
    if (!host.instance(uuid)) throw new Error('Cannot confirm the preview service in the fleet. Its record was kept. Check Coolify and refresh the fleet before retrying.')
    await host.remove(uuid, log)
    app.environments = app.environments.filter((candidate) => candidate !== env)
    if (env.pr !== undefined) suppress(app, env.pr, suppressHead, reason)
    await save()
    host.record('info', env.name, `Preview removed: ${reason}.`)
    if (env.pr !== undefined) await tellGithub(app, env.pr, null, 'removed', env, log, `Removed: ${reason}.`)
  }

  async function readPulls(app: Application): Promise<PullSnapshot> {
    const tracked = [...new Set(app.environments.flatMap((env) => (env.stage === 'preview' && env.pr !== undefined ? [env.pr] : [])))]
    const snapshot = await host.pulls(app.repo, tracked)
    const problem = checkSnapshot(snapshot)
    if (problem) throw new Error(problem)
    return snapshot
  }

  // The decision was made from an earlier read. Read the pull request again and act only if that read still
  // says the same thing: the operator may have extended it, the label may be back, a commit may have landed.
  async function expireConfirmed(app: Application, uuid: string, log: Log) {
    const env = app.environments.find((candidate) => candidate.uuid === uuid)
    if (!env) return log('The preview is already gone.')
    const decision = planPreviews(app, await readPulls(app), clock(), host.inMaintenance).find((candidate) => 'env' in candidate && candidate.env === env)
    if (decision?.kind !== 'expire') return log(`Kept ${env.name}: ${decision?.kind === 'hold' ? decision.reason : 'a fresh read of GitHub no longer calls for removing it'}.`)
    log(`GitHub confirms ${decision.reason}.`)
    await removePreview(app, uuid, decision.reason, log, decision.idle ? decision.headSha : undefined)
  }

  // headSha moves only after the commit is deployed and verified. A failure is retried a few times with a
  // growing delay, then left until the next commit.
  async function redeployPreview(app: Application, env: Environment, pr: PullRequest, log: Log) {
    const sha = pr.headSha
    if (env.pendingDeploy?.sha !== sha) {
      env.pendingDeploy = { sha, attempts: 0, nextAt: 0, error: null }
      env.lastPushAt = clock()
    }
    const pending = env.pendingDeploy
    let deployed = false
    pending.attempts++
    await save()
    await tellGithub(app, pr.number, sha, 'deploying', env, log)
    try {
      log(`Deploying ${sha.slice(0, 7)} from #${pr.number}, attempt ${pending.attempts} of ${DEPLOY_ATTEMPTS}.`)
      await host.deploy(env.uuid, sha, { allowIndexDeletes: true }, log)
      const checks = await host.verify(env.uuid)
      const live = host.instance(env.uuid)?.liveCommit ?? null
      checks.push({ name: 'Deployed commit', ok: live === sha, detail: live ? `runs ${live.slice(0, 7)}` : 'no deploy recorded' })
      for (const check of checks) log(`${check.ok ? 'OK' : 'FAILED'} ${check.name}: ${check.detail}`)
      const failed = checks.filter((check) => !check.ok)
      if (failed.length) throw new Error(failed.map((check) => `${check.name}: ${check.detail}`).join('; '))
      env.headSha = sha
      delete env.pendingDeploy
      deployed = true
    } catch (error) {
      pending.error = (error as Error).message.slice(0, 300)
      pending.nextAt = clock() + retryDelay(pending.attempts)
      if (pending.attempts >= DEPLOY_ATTEMPTS) host.record('warn', env.name, `Gave up deploying ${sha.slice(0, 7)} after ${pending.attempts} attempts. A new commit tries again.`)
      await tellGithub(app, pr.number, sha, 'failed', env, log, pending.error)
      throw error
    } finally {
      await save()
    }
    if (deployed) await tellGithub(app, pr.number, sha, 'ready', env, log)
  }

  // One job per round at most, because the panel runs one job at a time. Expiry goes first, to free room.
  async function pollPreviews(only?: Application) {
    for (const app of only ? [only] : store.applications) {
      const previews = app.environments.filter((env) => env.stage === 'preview')
      if (!app.repo || (!app.previews.enabled && !previews.length)) continue
      const status = { at: clock(), error: null as string | null, notes: [] as string[] }
      previewStatus.set(app.id, status)
      let snapshot: PullSnapshot
      try {
        snapshot = await readPulls(app)
      } catch (error) {
        status.error = `${(error as Error).message}. Nothing was created, redeployed or removed.`
        continue
      }
      const heads = new Map([...snapshot.open, ...Object.values(snapshot.tracked)].map((pr) => [pr.number, pr.headSha]))
      const before = app.previewSuppressions?.length ?? 0
      app.previewSuppressions = (app.previewSuppressions ?? []).filter((entry) => !heads.has(entry.pr) || heads.get(entry.pr) === entry.headSha)
      if (app.previewSuppressions.length !== before) await save()
      const decisions = planPreviews(app, snapshot, clock(), host.inMaintenance)
      status.notes = decisions.flatMap((decision) => (decision.kind === 'skip' ? [`#${decision.pr.number}: ${decision.reason}`] : decision.kind === 'hold' ? [`${decision.env.name}: ${decision.reason}`] : []))
      const next = decisions.find((d) => d.kind === 'expire') ?? decisions.find((d) => d.kind === 'redeploy') ?? decisions.find((d) => d.kind === 'create')
      if (!next || host.busy() || !host.features().git) continue
      if (next.kind === 'expire') {
        const uuid = next.env.uuid
        host.startJob('Expire preview', next.env.name, (log) => expireConfirmed(app, uuid, log))
      } else if (next.kind === 'redeploy' && next.env.headSha) {
        host.startJob('Deploy preview', next.env.name, (log) => redeployPreview(app, next.env, next.pr, log))
      } else if (next.kind === 'create' || next.kind === 'redeploy') {
        // A preview never verified may lack its repository link or variables, so it runs every step again.
        const unfinished = next.kind === 'redeploy' ? next.env : null
        const template = templateOf(app)
        const plan = planStages(app, template, ['preview'], host.features()).map((stage) => ({
          ...stage,
          name: environmentName(app, 'preview', next.pr.number),
          spec: unfinished?.baseline ?? { ...stageFor(template, app, 'preview', next.pr.number), branch: next.pr.headRef },
          steps: stage.steps.map((s) => (s.id === 'deploy' ? { ...s, label: `Deploy ${next.pr.headSha.slice(0, 7)} from #${next.pr.number}`, skip: undefined } : s)),
        }))
        startRun(app, 'preview', plan, unfinished ? 'Deploy preview' : 'Create preview', async (run, log) => {
          const made = () => app.environments.find((candidate) => candidate.stage === 'preview' && candidate.pr === next.pr.number)
          const sha = next.pr.headSha
          const previous = made()?.pendingDeploy
          const attempts = (previous?.sha === sha ? previous.attempts : 0) + 1
          if (unfinished) {
            if (previous?.sha !== sha) unfinished.lastPushAt = clock()
            unfinished.pendingDeploy = { sha, attempts, nextAt: 0, error: null }
            await save()
          }
          await tellGithub(app, next.pr.number, sha, 'deploying', made(), log)
          try {
            await provisionStage(app, run, plan[0], log, next.pr)
          } catch (error) {
            const env = made()
            const message = (error as Error).message.slice(0, 300)
            if (env && env.headSha !== sha) {
              env.pendingDeploy = { sha, attempts, nextAt: clock() + retryDelay(attempts), error: message }
              if (attempts >= DEPLOY_ATTEMPTS) host.record('warn', env.name, `Gave up deploying ${sha.slice(0, 7)} after ${attempts} attempts. A new commit tries again.`)
            }
            await tellGithub(app, next.pr.number, sha, 'failed', env, log, message)
            throw error
          }
          await tellGithub(app, next.pr.number, sha, 'ready', made(), log)
        })
      }
      return
    }
  }

  async function attach(app: Application, input: any) {
    const uuid = String(input?.uuid ?? '')
    const stage = input?.stage as Stage
    if (!['production', 'development'].includes(stage)) throw bad('Attach an instance as production or development. Previews are created from pull requests.')
    const view = host.instance(uuid)
    if (!view) throw notFound('instance')
    const owner = ownerOf(uuid)
    if (owner) throw bad(`${view.name} already belongs to ${owner.name}`)
    if (app.environments.some((env) => env.stage === stage)) throw bad(`${app.name} already has a ${stage} environment`)
    const fallback = stageFor(templateOf(app), app, stage)
    // An existing instance starts with no drift: its baseline is what it runs today.
    const baseline: StageSpec = {
      ...fallback,
      limits: view.limits ?? fallback.limits,
      tag: view.tag ?? fallback.tag,
      apiHost: view.url?.replace(/^https?:\/\//, '') ?? fallback.apiHost,
      siteHost: view.siteUrl?.replace(/^https?:\/\//, '') ?? fallback.siteHost,
      apiOrigin: view.url ?? undefined,
      siteOrigin: view.siteUrl ?? undefined,
      branch: view.source?.branch ?? fallback.branch,
      autoDeploy: view.source?.autoDeploy ?? fallback.autoDeploy,
    }
    app.environments.push({ uuid, stage, name: view.name, createdAt: clock(), createdBy: host.actor(), baseline })
    await save()
    await checkRefreshConsent(app)
    return applicationView(app)
  }

  async function reconcile(app: Application, env: Environment, fix: string) {
    if (fix === 'limits') return { job: host.startJob('Reconcile limits', env.name, (log) => host.applyLimits(env.uuid, env.baseline.limits, log)).id }
    if (fix === 'source') {
      if (!app.repo) throw bad(`${app.name} has no repository`)
      const branch = env.baseline.branch
      await host.linkSource(env.uuid, { repo: app.repo, branch, path: app.path, autoDeploy: env.baseline.autoDeploy })
      host.record('info', env.name, `Repository link reset to ${app.repo} on ${branch}${host.actor() ? ` by ${host.actor()}` : ''}.`)
      return { ok: true }
    }
    throw bad('Reconcile limits or source. Change addresses and image tags from the instance page.')
  }

  async function adopt(app: Application, env: Environment, what: string) {
    if (what === 'template') env.baseline = env.stage === 'preview' ? { ...stageFor(templateOf(app), app, 'preview', env.pr), branch: env.baseline.branch } : stageFor(templateOf(app), app, env.stage)
    else if (what === 'observed') {
      const view = host.instance(env.uuid)
      if (!view) throw bad('The instance is gone')
      env.baseline = {
        ...env.baseline,
        limits: view.limits ?? env.baseline.limits,
        tag: view.tag ?? env.baseline.tag,
        apiHost: view.url?.replace(/^https?:\/\//, '') ?? env.baseline.apiHost,
        siteHost: view.siteUrl?.replace(/^https?:\/\//, '') ?? env.baseline.siteHost,
        apiOrigin: view.url ?? env.baseline.apiOrigin,
        siteOrigin: view.siteUrl ?? env.baseline.siteOrigin,
        branch: env.stage === 'preview' ? env.baseline.branch : (view.source?.branch ?? env.baseline.branch),
        autoDeploy: view.source?.autoDeploy ?? env.baseline.autoDeploy,
      }
    } else throw bad('Adopt the template or what runs now')
    await save()
    host.record('info', env.name, `Baseline set to ${what === 'template' ? `the ${templateOf(app).name} template` : 'what it runs now'}${host.actor() ? ` by ${host.actor()}` : ''}.`)
    return environmentView(app, env)
  }

  // ---- Sleeping idle development environments, and waking them on request.
  const powerHeld = (uuid: string) => store.applications.some((app) => app.environments.some((env) => env.uuid === uuid && env.power))

  // Fails closed: the instance must be recorded once, never as production, and carry this environment's mark in Coolify.
  async function ownershipProblem(app: Application, env: Environment): Promise<string | null> {
    if (env.stage !== 'development') return `it is the ${env.stage} environment`
    const records = store.applications.flatMap((other) => other.environments.filter((candidate) => candidate.uuid === env.uuid))
    if (records.length !== 1) return 'the instance is recorded in more than one place'
    let found: Awaited<ReturnType<Host['ownership']>>
    try {
      found = await host.ownership(env.uuid, ownerTag(app, 'development'))
    } catch (error) {
      return `Coolify could not confirm who owns it (${(error as Error).message.slice(0, 200)})`
    }
    if (found.state === 'missing') return 'Coolify no longer has the service'
    if (found.state === 'foreign') return `${found.detail}, so the panel cannot prove it is this development environment`
    return null
  }

  function instanceState(uuid: string) {
    const view = host.instance(uuid)
    return { exists: Boolean(view), stopped: view ? (view.stopped ?? null) : null, healthy: Boolean(view?.healthy) }
  }

  function closeSpan(env: Environment, at: number) {
    const open = env.sleeps?.find((span) => span.to === null)
    if (open) open.to = at
  }

  async function sleepEnvironment(app: Application, env: Environment, reason: string, log: Log) {
    const problem = env.stage !== 'development' ? `it is the ${env.stage} environment` : await ownershipProblem(app, env)
    if (problem) throw new Error(`Not sleeping ${env.name}: ${problem}. Nothing was changed.`)
    if (env.power) return log(`${env.name} is already ${env.power.state}.`)
    const state = instanceState(env.uuid)
    if (state.stopped !== false || !state.healthy) throw new Error(`Not sleeping ${env.name}: it is ${state.stopped ? 'already stopped' : !state.exists ? 'not in the fleet' : 'not answering or its state is unknown'}. Nothing was changed.`)
    if (host.inMaintenance(env.uuid)) throw new Error(`Not sleeping ${env.name}: it is in a maintenance window or a move.`)
    const at = clock()
    // The hold goes on before the stop, so automatic restarts never see a sleeping instance as down.
    env.power = { state: 'asleep', since: at, by: host.actor(), reason }
    env.sleeps = [...(env.sleeps ?? []).filter((span) => span.to === null || span.to > at - 90 * 86_400_000), { from: at, to: null, limits: host.instance(env.uuid)?.limits ?? env.baseline.limits }].slice(-200)
    await save()
    try {
      await host.sleep(env.uuid, log)
    } catch (error) {
      delete env.power
      env.sleeps = env.sleeps.filter((span) => span.from !== at)
      await save()
      host.record('error', env.name, `Could not put it to sleep: ${(error as Error).message.slice(0, 200)}`)
      throw error
    }
    log(`${env.name} is asleep: ${reason}.`)
    host.record('info', env.name, `Asleep: ${reason}${host.actor() ? `. By ${host.actor()}` : ''}.`)
  }

  // Checked when Wake is pressed and again inside the job, right before Coolify is asked to start anything.
  async function wakeProblem(app: Application, env: Environment): Promise<string | null> {
    if (!app.environments.includes(env) || !store.applications.includes(app)) return 'it was detached from the application'
    if (env.stage !== 'development') return `it is the ${env.stage} environment, which the panel never puts to sleep`
    const blocked = host.powerBlocked(env.uuid)
    if (blocked) return blocked.replace(/\.+$/, '')
    return ownershipProblem(app, env)
  }

  async function wakeEnvironment(app: Application, env: Environment, log: Log) {
    if (!env.power) return log(`${env.name} is already awake.`)
    const problem = await wakeProblem(app, env)
    if (problem) {
      host.record('warn', env.name, `Not woken: ${problem}. It stays asleep.`)
      throw new Error(`Not waking ${env.name}: ${problem}. Nothing was started and it stays asleep. Fix that, then press Wake again.`)
    }
    if (!env.power || env.power.state === 'waking') return log(`${env.name} is already ${env.power ? 'waking' : 'awake'}.`)
    const asleepSince = env.power.since
    env.power = { state: 'waking', since: clock(), by: host.actor(), reason: 'woken on request' }
    await save()
    try {
      await host.wake(env.uuid, log)
    } catch (error) {
      // Still held, so an automatic restart does not fight a start that is slow or failed. Wake again or start it by hand.
      env.power = { state: 'asleep', since: asleepSince, by: host.actor(), reason: `waking failed: ${(error as Error).message.slice(0, 200)}` }
      await save()
      host.record('error', env.name, `Waking failed: ${(error as Error).message.slice(0, 200)}`)
      throw error
    }
    delete env.power
    closeSpan(env, clock())
    env.lastWakeAt = clock()
    await save()
    log(`${env.name} is awake and answering.`)
    host.record('info', env.name, `Woken${host.actor() ? ` by ${host.actor()}` : ''}.`)
  }

  // A sleeping instance started outside the panel (the instance page, Coolify) is awake: drop the hold once it answers.
  async function reconcilePower() {
    let changed = false
    for (const app of store.applications)
      for (const env of app.environments) {
        if (!env.power) continue
        const state = instanceState(env.uuid)
        const settled = clock() - env.power.since > 10 * 60_000
        if (settled && state.stopped === false && state.healthy) {
          host.record('info', env.name, `Started outside the panel while ${env.power.state}. Treated as awake.`)
          delete env.power
          closeSpan(env, clock())
          env.lastWakeAt = clock()
          changed = true
        }
      }
    if (changed) await save()
  }

  // ---- Refreshing development from production through the field allowlist.
  function pairOf(app: Application): RefreshPair | null {
    const production = app.environments.find((env) => env.stage === 'production')
    const development = app.environments.find((env) => env.stage === 'development')
    if (!production || !development) return null
    return { production: { uuid: production.uuid, createdAt: production.createdAt }, development: { uuid: development.uuid, createdAt: development.createdAt } }
  }

  // Consent (the schedule and the personal-data confirmation) holds only for the exact records it was given for.
  function consentProblem(app: Application): string | null {
    const bound = app.refresh?.bound
    if (!bound) return 'the settings were not saved for the current production and development'
    const now = pairOf(app)
    if (!now) return 'production or development was detached'
    for (const stage of ['production', 'development'] as const)
      if (!bound[stage] || bound[stage].uuid !== now[stage].uuid || bound[stage].createdAt !== now[stage].createdAt) return `${stage} is no longer the instance the settings were saved for`
    return null
  }

  async function checkRefreshConsent(app: Application) {
    const settings = app.refresh
    if (!settings) return null
    const problem = consentProblem(app)
    if (!problem || (!settings.enabled && !settings.allowPersonal && !settings.bound)) return problem
    const note = `Scheduled refresh turned off and the personal-data confirmation cleared: ${problem}. Check the tables and fields on the Refresh tab, then save them again to confirm them for the current production and development.`
    // In place, so a caller holding the settings object sees the change.
    Object.assign(settings, { enabled: false, allowPersonal: false, nextAt: null, bound: null, last: { at: clock(), ok: false, note, safety: null } })
    await save()
    host.record('warn', app.name, note)
    return problem
  }

  async function refresh(app: Application, trigger: 'schedule' | 'manual') {
    const settings = app.refresh
    if (!settings || !Object.keys(settings.tables).length) throw bad('Choose the tables and fields to refresh first')
    const from = app.environments.find((env) => env.stage === 'production')
    const to = app.environments.find((env) => env.stage === 'development')
    if (!from || !to) throw bad('A refresh needs production and development')
    const consent = await checkRefreshConsent(app)
    if (consent) throw bad(`Not refreshing: ${consent}. Save the settings on the Refresh tab again to confirm ${from.name} → ${to.name}.`)
    const invalid = refreshSettingsProblem(settings)
    if (invalid) throw bad(`Not refreshing: the saved settings no longer pass the checks (${invalid}). Correct them on the Refresh tab and save.`)
    if (from.uuid === to.uuid) throw bad('Production and development are the same instance')
    if (to.power) throw bad(`${to.name} is ${to.power.state}. Wake it first.`)
    if (!host.instance(from.uuid)?.healthy || !host.instance(to.uuid)?.healthy) throw bad('Both environments must be answering')
    if (host.inMaintenance(from.uuid) || host.inMaintenance(to.uuid)) throw bad('One of them is in a maintenance window or a move')
    const problem = await ownershipProblem(app, to)
    if (problem) throw bad(`Not refreshing ${to.name}: ${problem}`)
    if (host.busy()) throw conflict('Another job is running. Try again when it finishes.')
    const tables = Object.keys(settings.tables).sort()
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`
    const plan: PlanStage = {
      stage: 'development',
      name: to.name,
      spec: to.baseline,
      steps: [
        { id: 'preflight', label: `Export ${from.name} and keep only the allowed fields of ${plural(tables.length, 'table')}` },
        { id: 'backup', label: `Back up ${to.name} and read the backup back` },
        { id: 'deploy', label: `Replace ${plural(tables.length, 'table')} with the sanitized copies` },
        { id: 'verify', label: `Check ${to.name} holds the same documents and no other fields` },
      ],
    }
    const scratch = join(host.dataDir, 'recovery')
    return startRun(app, 'refresh', [plan], 'Refresh development', async (run, log) => {
      log(`Refreshing ${to.name} from ${from.name} (${trigger}). Only ${tables.map((table) => `${table}: ${settings.tables[table].join(', ')}`).join('; ')} and system fields are kept.`)
      let archive: { file: string; tables: Record<string, number> } | null = null
      let after: { file: string; tables: Record<string, number> } | null = null
      const sanitized = new Map<string, { file: string; count: number }>()
      let safety: string | null = null
      const replaced: string[] = []
      const finish = async (ok: boolean, note: string) => {
        if (app.refresh) app.refresh.last = { at: clock(), ok, note: note.slice(0, 400), safety }
        await save()
      }
      try {
        await step(app, run, 'development', 'preflight', log, async () => {
          if (to.stage !== 'development' || from.stage !== 'production') throw new Error('The environments changed stage. Nothing was changed.')
          const pair = pairOf(app)
          if (app.refresh !== settings || pair?.production.uuid !== from.uuid || pair?.development.uuid !== to.uuid || consentProblem(app))
            throw new Error(`The refresh settings, production or development changed after this refresh was started. Nothing was changed. Check the Refresh tab and start it again.`)
          await mkdir(scratch, { recursive: true, mode: 0o700 })
          const again = await ownershipProblem(app, to)
          if (again) throw new Error(`Not refreshing ${to.name}: ${again}. Nothing was changed.`)
          archive = await host.exportData(from.uuid, log)
          const missing = tables.filter((table) => !(table in archive!.tables))
          if (missing.length) throw new Error(`The export of ${from.name} has no ${missing.join(', ')}. Nothing was changed.`)
          for (const table of tables) {
            const raw = await host.extractTable(archive.file, table)
            const file = join(scratch, `refresh-${randomBytes(6).toString('hex')}.jsonl`)
            try {
              sanitized.set(table, { file, count: 0 })
              const result = await rewriteLines(raw.file, file, (line) => sanitizeDocument(line, settings.tables[table]))
              if ('problem' in result) throw new Error(`${table} in the export of ${from.name}, line ${result.line}: ${result.problem}. Nothing was changed.`)
              const count = result.count
              if (count !== archive.tables[table]) throw new Error(`${table}: the export lists ${archive.tables[table]} documents but holds ${count}. Nothing was changed.`)
              sanitized.get(table)!.count = count
            } finally {
              await raw.cleanup()
            }
          }
          // The unsanitized export is not needed past this point.
          await host.discardExport(archive.file)
          archive = null
          return `${plural(tables.length, 'table')} sanitized: ${tables.map((table) => `${table} ${sanitized.get(table)!.count}`).join(', ')}`
        })
        await step(app, run, 'development', 'backup', log, async () => {
          safety = await host.safetyBackup(to.uuid, log)
          return `Safety backup ${safety}`
        })
        const undo = () => (safety ? ` To undo, restore safety backup ${safety} on ${to.name}.` : '')
        await step(app, run, 'development', 'deploy', log, async () => {
          for (const table of tables) {
            try {
              await host.importDocuments(to.uuid, table, sanitized.get(table)!.file, log)
            } catch (error) {
              throw new Error(`Replacing ${table} on ${to.name} failed: ${(error as Error).message.slice(0, 200)}. ${replaced.length ? `Already replaced: ${replaced.join(', ')}.` : 'No table was replaced.'}${undo()}`)
            }
            replaced.push(table)
          }
          return `Replaced ${replaced.join(', ')}`
        })
        await step(app, run, 'development', 'verify', log, async () => {
          after = await host.exportData(to.uuid, log)
          const wrong = tables.filter((table) => after!.tables[table] !== sanitized.get(table)!.count)
          if (wrong.length) throw new Error(`${to.name} does not hold what was refreshed: ${wrong.map((table) => `${table} has ${after!.tables[table] ?? 0}, expected ${sanitized.get(table)!.count}`).join('; ')}.${undo()}`)
          for (const table of tables) {
            const extracted = await host.extractTable(after.file, table)
            try {
              const stray = new Set<string>()
              let unreadable = false
              let unsafe: string | null = null
              await eachLine(extracted.file, (line) => {
                const extra = strayFields(line, settings.tables[table])
                if (extra === null) unreadable = true
                else for (const field of extra) stray.add(field)
                const checked = sanitizeDocument(line, settings.tables[table])
                if (!checked.ok) unsafe ??= checked.problem
              })
              if (unreadable || stray.size) throw new Error(`${table} on ${to.name} ${unreadable ? 'could not be read back' : `holds fields that were not allowed: ${[...stray].sort().join(', ')}`}.${undo()}`)
              if (unsafe) throw new Error(`${table} on ${to.name} does not hold what was refreshed: ${unsafe}.${undo()}`)
            } finally {
              await extracted.cleanup()
            }
          }
          return `${plural(tables.length, 'table')} match, with only allowed fields`
        })
        await finish(true, `Refreshed ${tables.join(', ')} from ${from.name}`)
        host.record('warn', to.name, `Refreshed ${tables.join(', ')} from ${from.name} (sanitized, ${trigger})${run.by ? ` by ${run.by}` : ''}. Safety backup ${safety} holds what was there before.`)
      } catch (error) {
        await finish(false, (error as Error).message)
        host.record('error', to.name, `Refresh from ${from.name} stopped: ${(error as Error).message.slice(0, 300)}`)
        throw error
      } finally {
        const leftovers = [archive, after] as ({ file: string } | null)[]
        for (const entry of leftovers) if (entry) await host.discardExport(entry.file).catch(() => {})
        for (const { file } of sanitized.values()) await unlink(file).catch(() => {})
      }
    })
  }

  // ---- One click from production to a new development environment. Nothing that lives in production is copied.
  async function developmentPlan(app: Application, input: any) {
    const production = app.environments.find((env) => env.stage === 'production')
    if (!production) throw bad(`${app.name} has no production environment to start from`)
    const current = app.environments.find((env) => env.stage === 'development')
    if (current && !current.starting) throw bad(`${app.name} already has ${current.name}. Detach it first to create another.`)
    if (input?.code !== undefined && input.code !== 'production' && input.code !== 'branch') throw bad('code is production or branch')
    const code: DevCode = input?.code === 'branch' ? 'branch' : 'production'
    const view = host.instance(production.uuid)
    if (!view) throw bad(`${production.name} is not in the fleet. Refresh the fleet, then try again.`)
    const result = planDevelopmentFrom(app, templateOf(app), { baseline: production.baseline, liveLimits: view.limits, liveTag: view.tag, liveCommit: app.repo ? view.liveCommit : null, name: production.name }, host.features(), code)
    // A start an earlier run left unfinished resumes with what it recorded.
    if (current) result.plan.spec = current.baseline
    const deploys = result.plan.steps.some((s) => s.id === 'deploy' && !s.skip)
    const servers = parseServers(input?.serverUuid ? { development: input.serverUuid } : undefined)
    const { plan, problems } = await planFor(app, templateOf(app), ['development'], app.environments, servers, [result.plan])
    // Provisioning resumes a service carrying this mark. A detached development still has it, and its data.
    const leftover = await host.findOwned(ownerTag(app, 'development')).then(
      (found) => found.filter((uuid) => uuid !== current?.uuid),
      (error: Error) => (problems.push(`Coolify could not list its services, so a leftover development cannot be ruled out (${error.message.slice(0, 120)})`), []),
    )
    if (leftover.length) problems.push(`Coolify still has ${leftover.join(', ')}, created earlier as ${app.name}'s development, which a new one would take over with its data. Delete it in Coolify, or group it again from Add an environment`)
    // Names only, to say what to set by hand. Values are read by the CLI and dropped here.
    const variables = view.healthy ? await host.envList(production.uuid).then((env) => Object.keys(env).sort().map((name) => ({ name, secret: looksSecret(name) })), () => null) : null
    return { production: { uuid: production.uuid, name: production.name }, plan: plan[0], commit: deploys ? result.commit : null, notInherited: result.notInherited, variables, resuming: Boolean(current), problems }
  }

  async function createDevelopment(app: Application, input: any) {
    const planned = await developmentPlan(app, input)
    if (planned.problems.length) throw bad(planned.problems.join('. '))
    if (host.busy()) throw conflict('Another job is running. Try again when it finishes.')
    const stage = planned.plan
    const env = Object.fromEntries(Object.entries(templateOf(app).env).filter(([name]) => !looksSecret(name)))
    const { limits } = stage.spec
    return startRun(app, 'provision', [stage], 'Create development', async (run, log) => {
      log(`Creating ${stage.name} from ${planned.production.name}. No data, variables or keys are copied from it.`)
      await provisionStage(app, run, stage, log, undefined, { sha: planned.commit?.sha, env })
      host.record('info', stage.name, `Created from ${planned.production.name}${run.by ? ` by ${run.by}` : ''}: backend ${limits.backendCpus} CPU ${limits.backendMemory}, Postgres ${limits.postgresCpus} CPU ${limits.postgresMemory}${planned.commit ? `, at ${planned.commit.sha.slice(0, 7)}` : ''}. No data or secrets were copied.`)
    })
  }

  // ---- One click from production to development through the saved field allowlist.
  function syncReadiness(app: Application) {
    const settings: RefreshSettings = app.refresh ?? DEFAULT_REFRESH
    const from = app.environments.find((env) => env.stage === 'production')
    const to = app.environments.find((env) => env.stage === 'development')
    const tables = settings.tables
    const problems: string[] = []
    if (!from || !to) problems.push('A sync needs production and development')
    if (!Object.keys(tables).length) problems.push('Choose the tables and fields to keep first')
    else {
      // Personal fields are confirmed by the sync itself, so only the other checks count here.
      const invalid = refreshSettingsProblem({ ...settings, allowPersonal: true })
      if (invalid) problems.push(`The saved settings no longer pass the checks (${invalid})`)
    }
    if (from && to) {
      if (from.uuid === to.uuid) problems.push('Production and development are the same instance')
      if (to.power) problems.push(`${to.name} is ${to.power.state}. Wake it first`)
      else if (!host.instance(to.uuid)?.healthy) problems.push(`${to.name} is not answering`)
      if (!host.instance(from.uuid)?.healthy) problems.push(`${from.name} is not answering`)
      if (!to.power && (host.inMaintenance(from.uuid) || host.inMaintenance(to.uuid))) problems.push('One of them is in a maintenance window or a move')
    }
    const consent = consentProblem(app)
    return {
      ready: !problems.length,
      problems,
      pair: from && to ? { production: { uuid: from.uuid, name: from.name, createdAt: from.createdAt }, development: { uuid: to.uuid, name: to.name, createdAt: to.createdAt } } : null,
      tables,
      personal: Object.entries(tables).flatMap(([table, fields]) => fields.filter(looksPersonal).map((field) => `${table}.${field}`)),
      confirmed: !consent && settings === app.refresh,
      allowPersonal: settings.allowPersonal,
      schedule: { enabled: settings.enabled, everyHours: settings.everyHours, nextAt: settings.nextAt },
      last: settings.last,
      busy: host.busy(),
    }
  }

  // Confirming here is the same consent as saving the Refresh tab: for the pair the operator was shown, and no other.
  async function sync(app: Application, input: any) {
    const ready = syncReadiness(app)
    if (!ready.pair) throw bad(ready.problems[0])
    for (const stage of ['production', 'development'] as const) {
      const expected = input?.expectedPair?.[stage]
      if (!expected || expected.uuid !== ready.pair[stage].uuid || expected.createdAt !== ready.pair[stage].createdAt) throw conflict('The environments changed. Reload and confirm the new pair.')
    }
    if (ready.problems.length) throw bad(`Not syncing: ${ready.problems.join('. ')}.`)
    if (host.busy()) throw conflict('Another job is running. Try again when it finishes.')
    if (!ready.confirmed) {
      if (ready.personal.length && input?.allowPersonal !== true)
        throw bad(`${ready.personal.join(', ')} look${ready.personal.length === 1 ? 's' : ''} like personal data. Confirm that ${ready.pair.development.name} may hold personal data, or remove ${ready.personal.length === 1 ? 'it' : 'them'} from the list.`)
      await checkRefreshConsent(app)
      const settings = app.refresh!
      const confirmed = parseRefresh({ tables: settings.tables, allowPersonal: ready.personal.length > 0 || settings.allowPersonal }, settings, clock())
      confirmed.bound = { production: { uuid: ready.pair.production.uuid, createdAt: ready.pair.production.createdAt }, development: { uuid: ready.pair.development.uuid, createdAt: ready.pair.development.createdAt } }
      app.refresh = confirmed
      await save()
      host.record('warn', app.name, `Sync ${ready.pair.production.name} → ${ready.pair.development.name} confirmed for ${Object.keys(confirmed.tables).join(', ')}${confirmed.allowPersonal ? ', personal data included' : ''}${host.actor() ? ` by ${host.actor()}` : ''}.`)
    }
    return refresh(app, 'manual')
  }

  // ---- One round of the opt-in automation: reconcile holds, then at most one refresh or one sleep.
  let ticking = false
  const ownershipSeen = new Map<string, { at: number; problem: string | null }>()
  async function tick() {
    if (ticking) return
    ticking = true
    try {
      await round()
    } finally {
      ticking = false
    }
  }
  async function round() {
    await reconcilePower()
    if (await autoWake.drain()) return
    const now = clock()
    for (const app of store.applications) await checkRefreshConsent(app)
    for (const app of store.applications) {
      if (!refreshDue(app.refresh, now)) continue
      if (host.busy()) return
      const settings = app.refresh!
      settings.nextAt = now + settings.everyHours * 3_600_000
      await save()
      try {
        await refresh(app, 'schedule')
        return
      } catch (error) {
        settings.last = { at: now, ok: false, note: `Scheduled refresh skipped: ${(error as Error).message.slice(0, 300)}`, safety: null }
        await save()
        host.record('warn', app.name, settings.last.note)
      }
    }
    for (const app of store.applications) {
      let settings = app.sleep
      let invalidSleep: string | null = null
      if (settings?.enabled)
        try {
          settings = parseSleep(settings, DEFAULT_SLEEP)
        } catch (error) {
          invalidSleep = (error as Error).message
        }
      for (const env of app.environments) {
        if (env.stage !== 'development') continue
        if (!settings?.enabled) {
          sleepStatus.delete(env.uuid)
          continue
        }
        if (invalidSleep) {
          sleepStatus.set(env.uuid, { at: now, ready: false, text: `Awake: the saved sleep settings no longer pass the checks (${invalidSleep}). Correct them on this tab and save` })
          continue
        }
        let verdict = idleVerdict(env, instanceState(env.uuid), host.activity(env.uuid), settings, now)
        if (verdict.sleep && host.inMaintenance(env.uuid)) verdict = { sleep: false, reason: 'it is in a maintenance window or a move' }
        if (verdict.sleep) {
          // Coolify is asked at most every 10 minutes per environment here. Sleeping itself always asks afresh.
          const seen = ownershipSeen.get(env.uuid)
          const fresh = seen && now - seen.at < 10 * 60_000
          const problem = fresh ? seen.problem : await ownershipProblem(app, env)
          if (!fresh) ownershipSeen.set(env.uuid, { at: now, problem })
          if (problem) verdict = { sleep: false, reason: problem }
        }
        sleepStatus.set(env.uuid, { at: now, ready: verdict.sleep, text: verdict.sleep ? verdict.detail : env.power ? `${env.power.state} since ${new Date(env.power.since).toISOString().slice(0, 16)} UTC` : `Awake: ${verdict.reason}` })
        if (!verdict.sleep || host.busy()) continue
        const reason = `idle, ${verdict.detail}`
        host.startJob('Sleep development', env.name, (log) => sleepEnvironment(app, env, reason, log))
        return
      }
    }
  }

  function applyPreset(app: Application, env: Environment, input: any) {
    const preset = presets().find((candidate) => candidate.id === String(input?.presetId ?? ''))
    if (!preset) throw bad('No such preset')
    const misfit = presetFits(preset, env.stage)
    if (misfit) throw bad(misfit)
    if (env.power) throw bad(`${env.name} is ${env.power.state}. Wake it first: new limits restart the instance.`)
    if (!host.instance(env.uuid)) throw bad('The instance is gone')
    if (env.stage === 'production' && input?.confirm !== env.name) throw bad(`Applying a preset restarts production. Type ${env.name} to confirm.`)
    const limits = { ...preset.limits }
    return host.startJob(`Apply ${preset.name}`, env.name, async (log) => {
      await host.applyLimits(env.uuid, limits, log)
      env.baseline = { ...env.baseline, limits }
      await save()
      host.record('info', env.name, `Resources set to the ${preset.name} preset${host.actor() ? ` by ${host.actor()}` : ''}.`)
    })
  }

  async function presetRoutes(method: string, id: string | undefined, body: any) {
    const list = presets()
    if (method === 'GET' && !id) return { data: list }
    if (method === 'POST' && !id) {
      const preset = parsePreset(body, `p${clock().toString(36)}`, clock())
      if (list.length >= 50) throw bad('Keep at most 50 presets')
      list.push(preset)
      await save()
      return { status: 201, data: preset }
    }
    const index = list.findIndex((preset) => preset.id === id)
    if (index < 0) throw notFound('preset')
    if (method === 'PUT') {
      const next = { ...parsePreset(body, id!, clock()), builtIn: list[index].builtIn }
      list[index] = next
      await save()
      return { data: next }
    }
    if (method === 'DELETE') {
      if (list[index].builtIn) throw bad('Built-in presets cannot be deleted. Edit them instead.')
      list.splice(index, 1)
      await save()
      return { data: { ok: true } }
    }
    throw notFound('route')
  }

  async function handle(method: string, parts: string[], body: any, query: URLSearchParams): Promise<{ status?: number; data: unknown }> {
    const [resource, id, sub, target, action] = parts
    if (resource === 'app-presets') return presetRoutes(method, id, body)
    if (resource === 'app-templates') {
      if (method === 'GET' && !id) return { data: store.templates }
      if (method === 'POST' && !id) {
        const template = parseTemplate(body, `t${clock().toString(36)}`, clock())
        store.templates.push(template)
        await save()
        return { status: 201, data: template }
      }
      const index = store.templates.findIndex((template) => template.id === id)
      if (index < 0) throw notFound('template')
      if (method === 'PUT') {
        const next = { ...parseTemplate(body, id, clock()), builtIn: store.templates[index].builtIn }
        store.templates[index] = next
        await save()
        return { data: next }
      }
      if (method === 'DELETE') {
        if (store.templates[index].builtIn) throw bad('Built-in templates cannot be deleted. Edit them instead.')
        const user = store.applications.find((app) => app.templateId === id)
        if (user) throw bad(`${user.name} uses this template`)
        store.templates.splice(index, 1)
        await save()
        return { data: { ok: true } }
      }
    }
    if (resource !== 'applications') throw notFound('route')
    if (!id && method === 'GET') return { data: { applications: store.applications.map(applicationView), templates: store.templates, presets: presets(), features: host.features() } }
    if (id === 'plan' && method === 'POST') {
      const input = parseApplication(body, store.templates, store.applications)
      return { data: await planFor(input, input.template, input.stages, [], parseServers(body?.servers)) }
    }
    if (!id && method === 'POST') {
      const input = parseApplication(body, store.templates, store.applications)
      if (input.repo && !host.features().git) throw bad('Deploying from a repository needs ALLOW_GIT_DEPLOYS=true. Leave the repository empty to provision without code.')
      const { plan, problems } = await planFor(input, input.template, input.stages, [], parseServers(body?.servers))
      if (problems.length) throw bad(problems.join('. '))
      if (host.busy()) throw conflict('Another job is running. Try again when it finishes.')
      const app: Application = {
        id: `a${clock().toString(36)}`,
        name: input.name,
        slug: input.slug,
        domain: input.domain,
        projectUuid: input.projectUuid,
        templateId: input.template.id,
        repo: input.repo,
        path: input.path,
        previews: parsePreviews(body?.previews),
        environments: [],
        runs: [],
        promotions: [],
        createdAt: clock(),
      }
      store.applications.push(app)
      await save()
      const started = startRun(app, 'provision', plan, 'Provision application', async (run, log) => {
        for (const stage of plan) await provisionStage(app, run, stage, log)
      })
      return { status: 202, data: { application: applicationView(app), ...started } }
    }
    const app = appOr404(id)
    if (sub === 'auto-wake' && !target) return autoWake.handle(app, method, body, host.actor())
    if (!sub && method === 'GET') return { data: applicationView(app) }
    if (!sub && method === 'PATCH') {
      // Everything is checked before anything is changed, so a refused request leaves the application as it was.
      const previews = body?.previews !== undefined ? parsePreviews(body.previews, app.previews) : undefined
      let announce: string | null = null
      if (previews) {
        if (previews.enabled && !app.repo) throw bad('Previews need a repository')
        if (previews.enabled && !host.features().git) throw bad('Previews deploy pull request code, so they need ALLOW_GIT_DEPLOYS=true')
        const was = app.previews.github ?? NO_GITHUB_POSTS
        const turnedOn = (['status', 'comment'] as const).filter((key) => previews.github?.[key] && !was[key])
        if (turnedOn.length && (!host.features().githubWrite || !host.githubSend)) throw bad('Posting to pull requests needs GITHUB_TOKEN with permission to write commit statuses and pull request comments')
        if (turnedOn.length || (['status', 'comment'] as const).some((key) => was[key] && !previews.github?.[key]))
          announce = `Preview posts to GitHub: status checks ${previews.github?.status ? 'on' : 'off'}, link comments ${previews.github?.comment ? 'on' : 'off'}${host.actor() ? `, by ${host.actor()}` : ''}.`
      }
      if (body?.templateId !== undefined && !store.templates.some((template) => template.id === body.templateId)) throw bad('No such template')
      const sleep = body?.sleep !== undefined ? parseSleep(body.sleep, app.sleep) : undefined
      if (body?.refresh !== undefined) {
        if (body.expectedPair !== undefined) {
          const current = pairOf(app)
          for (const stage of ['production', 'development'] as const) {
            const expected = body.expectedPair?.[stage]
            if (!current || !expected || expected.uuid !== current[stage].uuid || expected.createdAt !== current[stage].createdAt)
              throw conflict('The environments changed. Reload the Refresh tab and confirm the new pair.')
          }
        }
        const confirmedFor = app.refresh?.bound
        const changed = await checkRefreshConsent(app)
        if (changed && confirmedFor) throw conflict(`Not saved: ${changed}. The schedule was turned off. Reload the Refresh tab, check which production and development it now shows, and save again.`)
      }
      const refreshing = body?.refresh !== undefined ? parseRefresh(body.refresh, app.refresh, clock()) : undefined
      // Saving is the confirmation, for the production and development shown when it was saved.
      if (refreshing) refreshing.bound = pairOf(app)
      if (refreshing?.enabled && !(app.environments.some((env) => env.stage === 'production') && app.environments.some((env) => env.stage === 'development')))
        throw bad('Scheduled refreshes need production and development')
      if (announce) host.record('info', app.name, announce)
      if (previews) app.previews = previews
      if (body?.templateId !== undefined) app.templateId = body.templateId
      if (sleep) {
        if (sleep.enabled !== (app.sleep?.enabled ?? false)) host.record('info', app.name, `Sleeping idle development ${sleep.enabled ? 'turned on' : 'turned off'}${host.actor() ? ` by ${host.actor()}` : ''}.`)
        app.sleep = sleep
      }
      if (refreshing) {
        if (refreshing.enabled !== (app.refresh?.enabled ?? false)) host.record('warn', app.name, `Scheduled refresh from production ${refreshing.enabled ? `turned on for ${Object.keys(refreshing.tables).join(', ')}` : 'turned off'}${host.actor() ? ` by ${host.actor()}` : ''}.`)
        app.refresh = refreshing
      }
      await save()
      return { data: applicationView(app) }
    }
    if (!sub && method === 'DELETE') {
      if (body?.confirm !== app.name) throw bad('Type the application name to confirm')
      if (app.environments.some((env) => env.stage === 'preview')) throw bad('Remove its previews first')
      if (app.environments.some((env) => env.power)) throw bad('Wake its sleeping environments first')
      store.applications = store.applications.filter((candidate) => candidate !== app)
      await save()
      host.record('info', app.name, `Application removed; its instances were kept${host.actor() ? `. By ${host.actor()}` : ''}.`)
      return { data: { ok: true } }
    }
    if (sub === 'provision' && method === 'POST') {
      const stages = (Array.isArray(body?.stages) ? body.stages : app.environments.filter((env) => env.stage !== 'preview').map((env) => env.stage)).filter((stage: unknown) => stage === 'production' || stage === 'development') as Stage[]
      if (!stages.length) throw bad('Name production, development or both')
      const { plan, problems } = await planFor(app, templateOf(app), stages, app.environments, parseServers(body?.servers))
      if (problems.length) throw bad(problems.join('. '))
      // A stage that already exists keeps its recorded spec; only missing ones use the template today.
      for (const stage of plan) {
        const env = app.environments.find((candidate) => candidate.stage === stage.stage && candidate.pr === undefined)
        if (env) stage.spec = env.baseline
      }
      return { status: 202, data: startRun(app, 'provision', plan, 'Provision application', async (run, log) => { for (const stage of plan) await provisionStage(app, run, stage, log) }) }
    }
    if (sub === 'promote' && method === 'POST') return { status: 202, data: await promote(app, body) }
    if (sub === 'copy' && method === 'POST') return { status: 202, data: await copy(app, body) }
    if (sub === 'refresh' && !target && method === 'POST') return { status: 202, data: await refresh(app, 'manual') }
    if (sub === 'refresh' && target === 'plan' && method === 'GET') return { data: syncReadiness(app) }
    if (sub === 'refresh' && target === 'sync' && method === 'POST') return { status: 202, data: await sync(app, body) }
    if (sub === 'development' && target === 'plan' && method === 'POST') return { data: await developmentPlan(app, body) }
    if (sub === 'development' && !target && method === 'POST') return { status: 202, data: await createDevelopment(app, body) }
    if (sub === 'compare' && method === 'GET') {
      const left = envOr404(app, query.get('left') ?? '')
      const right = envOr404(app, query.get('right') ?? '')
      const withEnv = query.get('env') === '1'
      return { data: { left: left.name, right: right.name, ...compareSides(await sideOf(app, left, withEnv), await sideOf(app, right, withEnv)) } }
    }
    if (sub === 'environments' && !target && method === 'POST') return { data: await attach(app, body) }
    if (sub === 'environments' && target) {
      const env = envOr404(app, target)
      if (!action && method === 'DELETE') {
        if (env.stage === 'preview') throw bad('Remove previews from the Previews section')
        if (env.power) throw bad(`${env.name} is ${env.power.state}. Wake it first.`)
        app.environments = app.environments.filter((candidate) => candidate !== env)
        await save()
        await checkRefreshConsent(app)
        return { data: { ok: true } }
      }
      if (action === 'reconcile' && method === 'POST') {
        if (env.power) throw bad(`${env.name} is ${env.power.state}. Wake it first.`)
        return { data: await reconcile(app, env, String(body?.fix ?? '')) }
      }
      if (action === 'preset' && method === 'POST') return { status: 202, data: { job: applyPreset(app, env, body).id } }
      if (action === 'sleep' && method === 'POST') {
        if (env.stage !== 'development') throw bad(`${env.name} is ${env.stage}. Only development sleeps.`)
        if (env.power) throw bad(`${env.name} is already ${env.power.state}`)
        const problem = await ownershipProblem(app, env)
        if (problem) throw bad(`Not sleeping ${env.name}: ${problem}`)
        const state = instanceState(env.uuid)
        if (state.stopped !== false || !state.healthy) throw bad(`${env.name} must be running and answering to be put to sleep`)
        const by = host.actor()
        return { status: 202, data: { job: host.startJob('Sleep development', env.name, (log) => sleepEnvironment(app, env, `put to sleep by ${by || 'an operator'}`, log)).id } }
      }
      if (action === 'wake' && method === 'POST') {
        if (!env.power) throw bad(`${env.name} is not asleep. Start stopped instances from the instance page.`)
        if (env.power.state === 'waking') throw bad(`${env.name} is already waking`)
        const problem = await wakeProblem(app, env)
        if (problem) throw bad(`Not waking ${env.name}: ${problem}. Nothing was started and it stays asleep.`)
        return { status: 202, data: { job: host.startJob('Wake development', env.name, (log) => wakeEnvironment(app, env, log)).id } }
      }
      if (action === 'adopt' && method === 'POST') return { data: await adopt(app, env, String(body?.what ?? '')) }
      if (action === 'tables' && method === 'GET') return { data: { tables: await host.tables(env.uuid) } }
    }
    if (sub === 'previews') {
      if (target === 'poll' && method === 'POST') {
        await pollPreviews(app)
        return { data: applicationView(app) }
      }
      if (target === 'resume' && method === 'POST') {
        const pr = Number(body?.pr)
        if (!(app.previewSuppressions ?? []).some((entry) => entry.pr === pr)) throw bad(`#${body?.pr} is not held back`)
        app.previewSuppressions = app.previewSuppressions!.filter((entry) => entry.pr !== pr)
        await save()
        host.record('info', app.name, `Previews resumed for #${pr}${host.actor() ? ` by ${host.actor()}` : ''}.`)
        return { data: applicationView(app) }
      }
      const env = target ? envOr404(app, target) : null
      if (env && action === 'extend' && method === 'POST') {
        const hours = Number(body?.hours)
        if (!Number.isInteger(hours) || hours < 1 || hours > 336) throw bad('Extend by 1 to 336 hours')
        if (env.stage !== 'preview') throw bad('Only previews expire')
        env.keepUntil = Math.max(expiryOf(env, app.previews.ttlHours), clock()) + hours * 3_600_000
        await save()
        return { data: environmentView(app, env) }
      }
      if (env && !action && method === 'DELETE') {
        if (body?.confirm !== env.name) throw bad('Type the preview name to confirm')
        const refusal = canDelete(app, env.uuid)
        if (refusal) throw bad(`Not removing it: ${refusal}`)
        const head = env.pendingDeploy?.sha ?? env.headSha
        return { status: 202, data: { job: host.startJob('Remove preview', env.name, (log) => removePreview(app, env.uuid, `removed by ${host.actor() || 'an operator'}`, log, head)).id } }
      }
    }
    throw notFound('route')
  }

  async function transferInstance(from: string, to: string) {
    const env = ownerOf(from)?.environments.find(entry => entry.uuid === from)
    // Already moved in memory: save again, in case the first save failed.
    if (!env) return ownerOf(to) ? save() : undefined
    if (ownerOf(to)) throw new Error('The move target already belongs to an application.')
    env.uuid = to
    // A move keeps the same environment record, so the refresh consent follows it to the new UUID.
    for (const stage of ['production', 'development'] as const) {
      const target = ownerOf(to)?.refresh?.bound?.[stage]
      if (target?.uuid === from) target.uuid = to
    }
    await save()
  }

  const autoWake = await createAutoWake({
    dataDir: host.dataDir,
    clock,
    config: options.autoWake ?? autoWakeConfig(process.env),
    applications: () => store.applications,
    hostsOf: (uuid) => {
      const view = host.instance(uuid)
      return view ? [view.url, view.siteUrl].map(hostOf).filter((name): name is string => Boolean(name)) : []
    },
    wakeProblem,
    startWake: (app, env) => void host.startJob('Wake development', env.name, (log) => wakeEnvironment(app, env, log)),
    busy: () => host.busy(),
    record: (level, instance, text) => host.record(level, instance, text),
  })

  return { handle, pollPreviews, store, ownerOf, transferInstance, tick, powerHeld, wakeIngress: autoWake.ingress }
}

async function eachLine(file: string, each: (line: string) => void) {
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })
  for await (const line of lines) if (line.trim()) each(line)
}

// Writes each transformed line to `to`. Stops at the first line the transform refuses and says which.
async function rewriteLines(from: string, to: string, transform: (line: string) => { ok: true; line: string } | { ok: false; problem: string }): Promise<{ count: number } | { line: number; problem: string }> {
  const out = createWriteStream(to, { mode: 0o600 })
  const closed = new Promise<void>((resolve, reject) => (out.on('finish', resolve), out.on('error', reject)))
  closed.catch(() => {})
  let count = 0
  let number = 0
  let refused: { line: number; problem: string } | null = null
  try {
    const lines = createInterface({ input: createReadStream(from, 'utf8'), crlfDelay: Infinity })
    for await (const line of lines) {
      number++
      if (!line.trim()) continue
      const next = transform(line)
      if (!next.ok) {
        refused = { line: number, problem: next.problem }
        break
      }
      if (!out.write(`${next.line}\n`)) await Promise.race([new Promise((resolve) => out.once('drain', resolve)), closed])
      count++
    }
  } finally {
    out.end()
    await closed
  }
  return refused ?? { count }
}
