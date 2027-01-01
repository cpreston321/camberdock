import { auditLog, describeRequest } from './server/services/audit'
import { readTemplate, teamStorage } from './server/services/provisioning'
import { docker, dockerFetch, canPull, pullImage } from './server/providers/docker'
import type { SizingMode, Policy, Limits, BackupEntry, BackupKind, BackupSchedule, OffsiteFolder, ProtectionInstance, ProtectionView, RecoveryPlan } from './shared/contracts'
import { compareTables, inspectArchive, sha256File, sha256Stream, userTables } from './server/backup/archive'
import { followExport } from './server/backup/download'
import { manifestPath, readManifest, removeBackup, writeManifest, type Manifest } from './server/backup/manifest'
import { afterFailure, afterUpload, ageLimitHours, assessAge, dueRetries, dueUploads, isFullBackup, localToDelete, nextBackupAt, nextNightlyAt, offsiteToDelete, pendingToResume, resumeDecision, uploadFailed } from './server/backup/policy'
import { approvalProblem, RecoveryPlans } from './server/backup/recovery'
import { protection } from './server/backup/settings'
import { ProtectionStore, type NightlyRun } from './server/backup/store'
import { runtimeTargetProblem, staticTargetProblem, type KeyProbe, type KnownBackend } from './server/backup/target'
import { serverIp, zoneFor, dnsState, pointAtServer, dnsResumeAt, DnsRateLimit, listZones, recordFates, recordNote, removeRecord } from './server/providers/cloudflare'
import { choose, rank } from './server/fleet/capacity'
import { createMigrations } from './server/fleet/migration'
import { fleetApi, placementServers, type FleetRoutesContext } from './server/fleet/routes'
import { createInventory, type ManagedServer } from './server/fleet/servers'
import { provisioningApi } from './server/provisioning/routes'
import { createProvisioning } from './server/provisioning/service'
import { redactor } from './server/services/redact'
import { saveFile } from './server/services/save'
import { serveAsset } from './server/setup/static'
import { blockingJob, clashingJob } from './shared/jobs'
import { cfg, accessOn, ownAccess, useOwnAccess, verifyOidc } from './server/config'
import { asksToSignIn, cloudflareAccess, parseEmails } from './server/access/cloudflare'
import type { AccessStatus } from './shared/access'
import { type Build, createBuilder } from './server/builder'
import { createUpdates } from './server/updates'
import { canRoute, writeAccess, writeRoute } from './server/access/sign-in'
import { accessUser, forgetAccessKeys, guessed, passwordOk } from './server/auth'
import { callerOf, createGuesses, fromOwnPage, PAGE_HEADERS } from './server/auth/guard'
import { panelRole, rolesOn, panelRoutes, publicRoutes, tokenRoutes, tokens, type InternalFor } from './server/access/hook'
import type { Power } from './shared/power'
import { createPower } from './server/services/power'
import { coolify, lastCoolifyWrite, lifecycle, startedByPanel } from './server/providers/coolify'
import { eachLimit, singleFlight } from './server/services/concurrency'
import { combinedStorage, instanceStorage, STORAGE_VARS, type S3Config } from './storage'
import { S3Client } from 'bun'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomBytes } from 'node:crypto'
import { createReadStream, renameSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { basename, join, normalize } from 'node:path'
import { applyPlan, describeChange, describeMemory, parseMemory, type Part, type Plan, planSizing, type Reading } from './sizing'
import { transferPolicy } from './server/fleet/transfer'
import { activeWindow, addWindow, transferWindows, inMaintenance, listWindows, loadMaintenance, parseWindow, pruneWindows, removeWindow } from './server/services/maintenance'
import { createMonitoring, type Monitoring } from './server/monitoring'
import { attempt } from './server/monitoring/notify'
import { createMemoryWatch } from './server/memory'
import { configBackupSettings, createConfigBackups, s3Store } from './server/config-backup/scheduler'
import { assess, DEFAULT_GUARD, parseGuard } from './server/services/canary'
import { consume, dayOf, dueMoves, emptyOverrides, firstNightlyDay, keyOf, prune, regularDue, reschedule, skip, TASK_LABEL, TASKS, type TaskPlan, unskip, upcoming } from './server/services/schedule'
import { createQueue, type Handler } from './server/services/queue'
import { createUpkeep } from './server/upkeep'
import { type ConvexBuild, createImageChecks } from './server/upkeep/registry'
import { createCodeHistory, type CodeInstance } from './server/code'
import { createPushes } from './server/code/push'
import { createFunctions } from './server/functions'
import { setupSteps } from './server/setup/steps'
import { type AskedCheck, type Checkout, createRehearsals, type RehearsalInstance } from './server/rehearsal'
import { type Download, JobTimes } from './shared/work'
import { type Domain, HOST_RE, ownershipProblem, parseDomains, readRoutes, writeRoutes } from './shared/domains'
import { testDomain } from './server/fleet/domain-test'
import type { Protection } from './server/upkeep/cleanup'
import type { AutomationSettings, Overrides, QueueAction, QueueItem, Rollout, RolloutPacing, RolloutRollback, TaskId, Tested, Watch } from './shared/automation'

const DEFAULT_INSTANCE_NAME = 'convex-self-hosted'
const IMAGE_RE = /(ghcr\.io\/(?:get-)?convex\/convex-backend):[^'"\s]+/
const TAG_VAR = '${CONVEX_TAG:-latest}'

type Issue = { level: 'error' | 'warn'; text: string; fix?: string; action?: 'dns' | 'r2fix' | 'resize' }
type Health = { ok: boolean; version: string | null; latencyMs: number | null; checkedAt: number; fails: number }
type Instance = {
  uuid: string
  name: string
  instanceName: string
  url: string | null
  siteUrl: string | null
  // Further domains Coolify routes here. Only Coolify keeps them, so one added there shows up too.
  domains: Domain[]
  otherRoutes: string[]
  // Those that gave no answer on the last two looks.
  silentDomains: string[]
  tag: string
  usesTagVar: boolean
  secret: string | null
  status: string | null
  health: Health
  history: number[]
  adminKeyOk: boolean | null
  restarts: number[]
  issues: Issue[]
  env: Record<string, string>
  refs: Record<string, string>
  compose: string
  rebuild: { prefix: string; startedAt: number; bytes: number; objects: number } | null
  image: { commit: string; built: string } | null
  updateAvailable: boolean
  updateProblem: string | null
  usage: { cpu: number | null; memory: number; memoryLimit: number } | null
  parts: Record<Part, PartUse | null>
  sizing: SizingView | null
  rollbacks: number
  dnsProblem: string | null
  backendName: string
  logProblems: Issue[]
  logsCheckedAt: number
}
// One image an instance has run while answering. `ref` is a local tag the panel adds so the image
// stays on the server after a newer one is pulled under the same tag.
type Deploy = { imageId: string; repo: string; ref: string; commit: string; digest: string | null; built: string; since: number; backup?: string }
// A rebuild that has moved an instance to fresh storage and is waiting for the old copy to be removed.
type Rebuild = {
  name: string
  oldUuid: string
  newUuid: string
  prefix: string
  buckets: string[]
  stoppedAt: number
  startedAt: number
  bytes: number
  finishing?: boolean
  objects: number
}
type Job = {
  id: number
  kind: string
  target: string
  status: 'running' | 'done' | 'failed'
  log: string[]
  startedAt: number
  finishedAt?: number
  // The instances it touches. Without one it has the whole fleet to itself.
  scope?: string[]
  by?: string | null
  makes?: string
  usualMs?: number
  download?: Download
}
type FleetEvent = { t: number; level: 'info' | 'warn' | 'error'; instance: string; text: string }

const fleet = new Map<string, Instance>()
const jobs: Job[] = []
const events: FleetEvent[] = []
let rebuilds: Rebuild[] = []
let prefixes: Record<string, string> = {}
const savePrefixes = () => saveFile(join(cfg.dataDir, 'prefixes.json'), JSON.stringify(prefixes, null, 2))
let deploys: Record<string, Deploy[]> = {}
let lastDiscoveryError: string | null = null
let tick = 0

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const eventsFile = () => join(cfg.dataDir, 'events.jsonl')
// Loaded before anything can record. A line cut off by a full disk or a kill is skipped, and closed so the next one is not glued to it.
const savedEvents = await readFile(eventsFile(), 'utf8').catch(() => '')
if (savedEvents && !savedEvents.endsWith('\n')) await appendFile(eventsFile(), '\n').catch(() => {})
for (const line of savedEvents.split('\n').slice(-200))
  try {
    if (line) events.push(JSON.parse(line))
  } catch {}
const createWait = cfg.createWaitSeconds < 120 ? `${cfg.createWaitSeconds} seconds` : `${Math.round(cfg.createWaitSeconds / 60)} minutes`
const journalFile = () => join(cfg.dataDir, 'rebuild-in-progress.json')
const rebuildsFile = () => join(cfg.dataDir, 'rebuilds.json')
const deploysFile = () => join(cfg.dataDir, 'deploys.json')
const saveDeploys = () => saveFile(deploysFile(), JSON.stringify(deploys, null, 2))
// The health bar survives a panel restart instead of starting empty.
let savedHistory: Record<string, number[]> = {}
const historyFile = () => join(cfg.dataDir, 'history.json')
const saveHistory = () => saveFile(historyFile(), JSON.stringify(Object.fromEntries([...fleet.values()].map((inst) => [inst.uuid, inst.history]))))
const saveRebuilds = () => saveFile(rebuildsFile(), JSON.stringify(rebuilds, null, 2))
// A damaged or unreadable file stops the panel: starting empty would silently drop settings or a rebuild's state.
async function readState(file: string, missing: string) {
  const text = await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return missing; throw error })
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON. Repair or restore it, then start the panel again. ${(error as Error).message}`)
  }
}

const redact = redactor([cfg.password, cfg.coolifyToken, cfg.githubToken, cfg.cloudflareToken, cfg.backupSecret, protection.verifyAdminKey, cfg.alertWebhook, cfg.heartbeatUrl, process.env.CONFIG_BACKUP_KEY, process.env.AUTO_WAKE_SECRET, process.env.HOSTINGER_API_TOKEN, process.env.HETZNER_API_TOKEN, ...Object.values(cfg.instanceEnv)])
let monitoring: Monitoring | undefined
async function record(level: FleetEvent['level'], instance: string, text: string) {
  changed()
  text = redact(text)
  const event = { t: Date.now(), level, instance, text }
  events.push(event)
  if (events.length > 300) events.shift()
  await appendFile(eventsFile(), JSON.stringify(event) + '\n').catch(() => {})
  monitoring?.event(event)
  // Problems and recoveries go out; routine successes stay in the Activity tab.
  const quiet = [...fleet.values()].some((inst) => inst.name === instance && inMaintenance(inst.uuid))
  if (cfg.alertWebhook && !quiet && (level !== 'info' || text === 'Answering again.'))
    fetch(cfg.alertWebhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `${level === 'error' ? 'Problem' : level === 'warn' ? 'Warning' : 'Recovered'}: ${instance}. ${text}`, level, instance, time: new Date(event.t).toISOString() }),
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {})
}

async function run(cmd: string[], cwd?: string, env?: Record<string, string>, limit?: number) {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore', timeout: limit, killSignal: 'SIGKILL' })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out, err }
}

// Convex retries an export it cannot write to its storage for ever, and its CLI waits just as long.
async function runExport(args: string[], project: string, file: string, log?: (line: string) => void, expected?: number) {
  const limit = cfg.exportLimitMinutes * 60_000
  const started = Date.now()
  const job = jobStore.getStore()
  const follow = followExport({
    file, expected, log,
    show: (download) => {
      if (!job) return
      job.download = download
      changed()
    },
  })
  const result = await run([cfg.convexCli, 'export', ...args, '--path', file], project, undefined, limit).finally(follow.stop)
  if (result.code !== 0 && Date.now() - started >= limit) return { ...result, err: `${follow.downloading() ? 'The download of the export did not finish' : 'Convex did not finish the export'} within ${cfg.exportLimitMinutes} minutes. Look for storage errors in the log of this instance.` }
  return result
}

const unquote = (value: string) => value.replace(/^(['"])(.*)\1$/s, '$2')

// Coolify leaves out every value, and each service's compose file, for a token without "read:sensitive".
let sensitiveHidden = false

const SHARED_REF = /^\{\{\s*(team|project|environment|server)\.[^}]+\}\}$/

// env holds resolved values; refs keeps the {{team.X}} style references so copies refer to the same shared variable.
async function serviceEnv(uuid: string): Promise<{ env: Record<string, string>; refs: Record<string, string> }> {
  const rows = await coolify<any[]>('GET', `/services/${uuid}/envs`)
  const env: Record<string, string> = {}
  const refs: Record<string, string> = {}
  if (rows.length) sensitiveHidden = !rows.some((row) => 'value' in row || 'real_value' in row)
  for (const row of rows) {
    if (row.is_preview) continue
    const value = row.real_value ?? row.value
    if (typeof value === 'string' && value !== '') env[row.key] = unquote(value)
    if (typeof row.value === 'string' && SHARED_REF.test(row.value.trim())) refs[row.key] = row.value.trim()
  }
  return { env, refs }
}

const envToCopy = (inst: Instance) => ({ ...inst.env, ...inst.refs })

const setEnv = (uuid: string, values: Record<string, string>) =>
  coolify('PATCH', `/services/${uuid}/envs/bulk`, {
    data: Object.entries(values).map(([key, value]) => ({ key, value, is_preview: false })),
  })

const adminKeys = new Map<string, string>()
async function adminKey(inst: Instance): Promise<string> {
  if (!inst.secret) throw new Error(`${inst.name} has no INSTANCE_SECRET in Coolify, so its admin key cannot be derived`)
  return deriveAdminKey(inst.instanceName, inst.secret)
}

async function deriveAdminKey(instanceName: string, secret: string): Promise<string> {
  const cacheKey = `${instanceName}|${secret}`
  const cached = adminKeys.get(cacheKey)
  if (cached) return cached
  const { code, out, err } = await run([cfg.generateKeyBin, instanceName, secret])
  const key = out.trim().split('\n').pop()?.trim()
  if (code !== 0 || !key) throw new Error(`generate_key failed: ${err.slice(0, 200)}`)
  adminKeys.set(cacheKey, key)
  return key
}

async function probe(url: string): Promise<{ ok: boolean; version: string | null; latencyMs: number | null }> {
  const started = performance.now()
  try {
    const res = await fetch(`${url}/version`, { signal: AbortSignal.timeout(8000) })
    if (!res.ok) return { ok: false, version: null, latencyMs: null }
    return { ok: true, version: (await res.text()).trim().slice(0, 80), latencyMs: Math.round(performance.now() - started) }
  } catch {
    return { ok: false, version: null, latencyMs: null }
  }
}

async function checkAdminKey(inst: Instance): Promise<boolean | null> {
  if (!inst.url || !inst.secret) return null
  try {
    const res = await fetch(`${inst.url}/api/check_admin_key`, {
      headers: { authorization: `Convex ${await adminKey(inst)}` },
      signal: AbortSignal.timeout(8000),
    })
    return res.ok
  } catch {
    return null
  }
}

function issuesFor(inst: Instance): Issue[] {
  const issues: Issue[] = []
  if (!inst.url) issues.push({ level: 'error', text: 'CONVEX_CLOUD_ORIGIN is not set, so this instance cannot be checked.' })
  else if (/127\.0\.0\.1|localhost/.test(inst.url))
    issues.push({ level: 'error', text: 'CONVEX_CLOUD_ORIGIN points at localhost. Clients and file URLs will break.', fix: 'Give it real addresses in its Settings tab, under Domains.' })
  if (sensitiveHidden) issues.push({ level: 'error', text: 'Coolify is hiding this instance\'s settings from the panel.', fix: 'The Coolify API token needs the "read:sensitive" permission. Create a new token with it and set COOLIFY_TOKEN.' })
  else if (!inst.secret)
    issues.push({
      level: 'error',
      text: 'INSTANCE_SECRET is not set in Coolify. The admin key changes whenever the container is recreated.',
      fix: `Run on the server: docker exec backend-${inst.uuid} cat /convex/data/credentials/instance_secret, then save the output as INSTANCE_SECRET in Coolify.`,
    })
  if (inst.url && !inst.health.ok && inst.health.fails > 0 && !isStopped(inst) && !power.going(inst.uuid) && !beingMade(inst))
    issues.push({ level: 'error', text: `Not answering for ${inst.health.fails} check${inst.health.fails === 1 ? '' : 's'}.` })
  if (inst.adminKeyOk === false)
    issues.push({ level: 'error', text: 'The backend rejected the derived admin key. INSTANCE_NAME or INSTANCE_SECRET in Coolify does not match what is running.' })
  if (inst.dnsProblem?.startsWith('DNS could not be checked:')) issues.push({ level: 'warn', text: inst.dnsProblem })
  else if (inst.dnsProblem) issues.push({ level: 'error', text: inst.dnsProblem, fix: 'Fix DNS sets proxied records at the server address. The instance is not restarted.', action: 'dns' })
  if (inst.silentDomains.length && inst.health.ok) issues.push({ level: 'warn', text: `${inst.silentDomains.join(' and ')} ${inst.silentDomains.length === 1 ? 'does' : 'do'} not reach this instance.`, fix: 'Check the DNS record and the certificate, or remove the domain in Settings, under Domains.' })
  issues.push(...inst.logProblems.map((issue) => ({ ...issue })))
  if (onR2(inst) && !hasPartSize(inst) && !inst.logProblems.some((issue) => issue.action === 'r2fix'))
    issues.push({ level: 'warn', text: 'Cloudflare R2 will reject this instance\'s larger uploads.', fix: 'R2 needs every part of a multipart upload to be the same size, and Convex grows its parts. Backups and search index saves fail once they pass about 15 MB. The fix adds one setting and restarts the instance.', action: 'r2fix' })
  if (!inst.usesTagVar && !isStopped(inst))
    issues.push({ level: 'warn', text: 'Image tag is fixed in the compose file, so a restart can move it to a newer image.', fix: 'Set AUTO_PIN=true to pin detected images automatically.' })
  for (const issue of issues) if (issue.action === 'dns' || issue.action === 'r2fix') issue.fix = [issue.fix, fixNote(inst, issue.action)].filter(Boolean).join(' ')
  const plan = inst.sizing?.plan
  if (plan?.urgent && (inst.sizing!.mode !== 'auto' || inst.sizing!.blocked))
    issues.push({ level: 'warn', text: `Needs more room: ${plan.changes.map(describeChange).join(', ')}.`, fix: `${plan.changes.map((change) => change.why).join(' ')}${inst.sizing!.blocked ? ` ${inst.sizing!.blocked}` : ''} Applying it restarts the instance.`, action: 'resize' })
  return issues
}

// `routed` has the port of each address. Newer versions of Coolify leave it out of `fqdn`.
type Backend = { image: string; fqdn?: string | null; routed?: string; name?: string }
// The list has no compose file in it; the backend is recognised by the image of its sub-application.
function backendOf(service: any): Backend | null {
  const app = (service.applications ?? []).find((entry: any) => IMAGE_RE.test(`${entry.image ?? ''}`) || /convex-backend/.test(entry.image ?? ''))
  if (app) return { image: app.image, fqdn: app.fqdn, routed: app.url || app.fqdn || '', name: app.name }
  const inCompose = (service.docker_compose_raw ?? '').match(IMAGE_RE)
  return inCompose ? { image: inCompose[0] } : null
}

const composeCache = new Map<string, { stamp: string; compose: string }>()
async function composeOf(service: any, image: string): Promise<string> {
  if (service.docker_compose_raw) return service.docker_compose_raw
  const cached = composeCache.get(service.uuid)
  if (cached && cached.stamp === service.updated_at) return cached.compose
  const detail = await coolify('GET', `/services/${service.uuid}`).catch(() => null)
  // Without the compose file the image is still known, which is enough to watch the instance but not to change it.
  const compose: string = detail?.docker_compose_raw || `services:\n  backend:\n    image: '${image}'\n`
  if (detail?.docker_compose_raw) composeCache.set(service.uuid, { stamp: service.updated_at, compose })
  return compose
}

function onR2(inst: Instance) {
  try {
    return /r2\.cloudflarestorage\.com/.test(s3ConfigFor(inst).endpoint)
  } catch {
    return false
  }
}
const hasPartSize = (inst: Instance) => Boolean(inst.env.STORAGE_MAX_INTERMEDIATE_PART_SIZE) || /STORAGE_MAX_INTERMEDIATE_PART_SIZE/.test(inst.compose)

// Adds one variable to the backend service's environment, keeping the file's own layout and comments.
function addBackendEnv(compose: string, key: string, value: string): string | null {
  const lines = compose.split('\n')
  const start = lines.findIndex((line) => /^\s{2}backend:\s*$/.test(line))
  if (start < 0) return null
  const next = lines.findIndex((line, i) => i > start && /^\s{2}\S/.test(line))
  const end = next < 0 ? lines.length : next
  const env = lines.findIndex((line, i) => i > start && i < end && /^\s+environment:\s*$/.test(line))
  if (env < 0 || env + 1 >= end) return null
  const first = lines[env + 1]
  const listItem = first.match(/^(\s*)-\s/)
  const mapItem = first.match(/^(\s+)[A-Za-z_][\w]*:/)
  if (listItem) lines.splice(env + 1, 0, `${listItem[1]}- ${key}=${value}`)
  else if (mapItem) lines.splice(env + 1, 0, `${mapItem[1]}${key}: '${value}'`)
  else return null
  return lines.join('\n')
}

// ---- Reading each backend's log for failures that /version does not show.
type LogRule = { test: (text: string) => boolean; issue: (inst: Instance) => Issue }
const count = (text: string, pattern: RegExp) => (text.match(new RegExp(pattern.source, 'g' + pattern.flags.replace('g', ''))) ?? []).length
const LOG_RULES: LogRule[] = [
  {
    test: (text) => count(text, /SearchAndVectorBootstrapWorker died: [^\n]*out of [a-z ]*retention/) >= 3,
    issue: () => ({
      level: 'error',
      text: 'Search and vector indexes cannot load, so every search query fails.',
      fix: 'Their saved state is older than the history Convex keeps, so they cannot catch up. Rebuild them: remove the search and vector index definitions from the schema and deploy, put them back and deploy again, then restart the instance.',
    }),
  },
  {
    test: (text) => !/database::database: Bootstrapping indexes/.test(text) && !/out of [a-z ]*retention/.test(text) && count(text, /indexes (are )?bootstrapping and not yet available/) >= 20,
    issue: () => ({ level: 'warn', text: 'Search indexes have been loading for a long time and queries that use them fail meanwhile.', fix: 'Large indexes take a while after a restart. If this stays for an hour, check the instance\'s logs.' }),
  },
  {
    test: (text) => /InvalidPart[^\n]*non-trailing parts must have the same length/.test(text),
    issue: (inst) => ({
      level: 'error',
      text: 'Cloudflare R2 is rejecting this instance\'s uploads, so backups and search index saves fail.',
      fix: hasPartSize(inst) ? 'The equal-part setting is in the compose file but the running container predates it. Restart the instance.' : 'R2 needs every part of an upload to be the same size. The fix adds one setting and restarts the instance.',
      action: hasPartSize(inst) ? undefined : 'r2fix',
    }),
  },
  {
    test: (text) => !/InvalidPart/.test(text) && count(text, /exports::worker: Export failed/) >= 2,
    issue: () => ({ level: 'error', text: 'Backups (exports) keep failing inside Convex.', fix: 'Open the instance\'s logs and look for the error just before "Export failed".' }),
  },
  {
    test: (text) => /NoSuchKey|not found in storage|object [^\n]{0,80} does not exist/i.test(text),
    issue: () => ({ level: 'error', text: 'Files the instance needs are missing from storage.', fix: 'If storage cleanup ran recently, press Restore on the Storage tab to put the moved files back.' }),
  },
]

async function checkLogs(inst: Instance) {
  inst.logsCheckedAt = Date.now()
  const window = Math.max(2, Math.ceil((cfg.logCheckSeconds * 2) / 60))
  const { logs } = await coolify('GET', `/services/${inst.uuid}/logs?sub_service_name=${encodeURIComponent(inst.backendName)}&since=${window}m&lines=10000`)
  // Coolify may ignore `since`, so lines are also filtered by the timestamp Convex writes at their start.
  const cutoff = Date.now() - window * 60_000
  let keep = true
  const text = String(logs ?? '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((line) => {
      const stamp = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)/)
      if (stamp) keep = Date.parse(stamp[1]) >= cutoff
      return keep
    })
    .join('\n')
  const found = LOG_RULES.filter((rule) => rule.test(text)).map((rule) => rule.issue(inst))
  const before = new Set(inst.logProblems.map((issue) => issue.text))
  inst.logProblems = found
  for (const issue of found) if (!before.has(issue.text)) await record(issue.level === 'error' ? 'error' : 'warn', inst.name, issue.text)
  for (const text of before) if (!found.some((issue) => issue.text === text)) await record('info', inst.name, `Cleared: ${text}`)
}

// ---- Known fixes, applied without asking. Each is tried once a day at most, so a fix that does
// not hold is left for a person instead of being repeated.
type KnownFix = 'dns' | 'r2fix'
let fixAttempts: Record<string, number> = {}
const fixesFile = () => join(cfg.dataDir, 'fixes.json')
const FIX_RETRY_MS = 86_400_000

// 'now', 'quiet' (waits for the quiet hour because it restarts the instance), or null when it waits for you.
function fixWhen(inst: Instance, fix: KnownFix): 'now' | 'quiet' | null {
  if (!policy.fixes || isStopped(inst) || inst.rebuild) return null
  if (fix === 'dns') {
    // A record pointing elsewhere may be deliberate while the instance works, so only a missing
    // record, or one an instance that no longer answers depends on, is changed.
    const problem = inst.dnsProblem
    return cfg.cloudflareToken && problem && !problem.startsWith('DNS could not') && (!inst.health.ok || problem.includes('has no DNS record')) ? 'now' : null
  }
  // Uploads already failing cannot wait; the preventive fix restarts the instance, so it waits.
  return inst.logProblems.some((issue) => issue.action === 'r2fix') ? 'now' : 'quiet'
}

function fixNote(inst: Instance, fix: KnownFix): string | null {
  const when = fixWhen(inst, fix)
  if (!when) return null
  const tried = fixAttempts[`${inst.uuid}:${fix}`] ?? 0
  if (Date.now() - tried < FIX_RETRY_MS) return `The panel tried this fix ${Math.max(1, Math.round((Date.now() - tried) / 60_000))} minutes ago and the problem is still here, so it waits for you.`
  return when === 'now' ? 'The panel is applying this fix automatically.' : `The panel applies this fix automatically at ${String(policy.quietHour).padStart(2, '0')}:00 UTC.`
}

async function applyKnownFixes() {
  if (!policy.fixes) return
  const quiet = new Date().getUTCHours() === policy.quietHour
  for (const inst of fleet.values()) {
    if (migrations.involving(inst.uuid)) continue
    for (const fix of ['dns', 'r2fix'] as KnownFix[]) {
      if (!inst.issues.some((issue) => issue.action === fix)) continue
      const when = fixWhen(inst, fix)
      const key = `${inst.uuid}:${fix}`
      if (!when || (when === 'quiet' && !quiet) || Date.now() - (fixAttempts[key] ?? 0) < FIX_RETRY_MS) continue
      if (fix === 'r2fix' && (busyWith() || inMaintenance(inst.uuid))) continue
      fixAttempts[key] = Date.now()
      await saveFile(fixesFile(), JSON.stringify(fixAttempts))
      if (fix === 'r2fix') {
        startJob('Automatic R2 fix', inst.name, (log) => applyR2Fix(inst, log), [inst.uuid])
        continue
      }
      const lines: string[] = []
      try {
        const ip = await dnsTarget(inst)
        for (const host of publicHosts(inst)) await pointAtServer(host, recordNote(inst.name), (line) => lines.push(line), ip)
        await record('info', inst.name, `Fixed DNS automatically: ${lines.join(' ')}`)
      } catch (error) {
        await record('error', inst.name, `Could not fix DNS automatically: ${(error as Error).message} Left for you.`)
      } finally {
        await checkDns(inst)
        inst.issues = issuesFor(inst)
      }
    }
  }
}

async function applyR2Fix(inst: Instance, log: (line: string) => void) {
  const service = await coolify('GET', `/services/${inst.uuid}`)
  if (!service.docker_compose_raw) throw new Error('Coolify does not show this service\'s compose file. The API token needs the "read:sensitive" permission.')
  if (/STORAGE_MAX_INTERMEDIATE_PART_SIZE/.test(service.docker_compose_raw)) log('The compose file already has the equal-part setting.')
  else {
    const next = addBackendEnv(service.docker_compose_raw, 'STORAGE_MAX_INTERMEDIATE_PART_SIZE', '5242880')
    if (!next) throw new Error('Could not find the backend\'s environment list in the compose file. Add STORAGE_MAX_INTERMEDIATE_PART_SIZE=5242880 to it in Coolify, then restart.')
    await coolify('PATCH', `/services/${inst.uuid}`, { docker_compose_raw: Buffer.from(next).toString('base64') })
    log('Added STORAGE_MAX_INTERMEDIATE_PART_SIZE=5242880 to the backend.')
  }
  await restartPinned(inst, log)
  if (inst.url && !(await waitUntilUp(inst.url, cfg.upgradeWaitSeconds))) throw new Error(`${inst.name} did not come back after the restart. Check it in Coolify.`)
  inst.logProblems = inst.logProblems.filter((issue) => issue.action !== 'r2fix')
  log(`${inst.name} is answering. Uploads now use equal 5 MB parts.`)
}

// ---- Managed servers, placement and guided moves between servers. The rules live in server/fleet/.
const inventory = createInventory({
  coolify,
  file: join(cfg.dataDir, 'servers.json'),
  defaultServerUuid: cfg.serverUuid,
  defaultDestinationUuid: cfg.destinationUuid,
  detectLocal: () => (hostInfo.at ? { cpus: hostInfo.cpus, memory: hostInfo.memory } : null),
  localIp: serverIp,
})
const serverInfo = async (server: ManagedServer | null) => (server ? { uuid: server.uuid, name: server.name, destination: server.destination, ip: await inventory.ipOf(server) } : null)
const placedInstances = () => [...fleet.values()].map((inst) => ({ uuid: inst.uuid, name: inst.name, limits: readLimits(inst.compose), stopped: isStopped(inst), server: inventory.serverOf(inst.uuid)?.uuid ?? null }))
async function fleetMember(uuid: string, url?: string): Promise<Instance> {
  if (!fleet.has(uuid)) await discover()
  const inst = fleet.get(uuid)
  if (!inst) throw new Error(`Coolify does not list ${uuid} as an instance yet`)
  return url ? { ...inst, url } : inst
}
// Settings the panel keys by service UUID follow an instance to its new UUID when it moves.
async function adoptState(from: string, to: string) {
  if (sources[from]) (sources[to] = sources[from]), delete sources[from]
  if (codeHistory[from]) (codeHistory[to] = codeHistory[from]), delete codeHistory[from]
  if (sizingModes[from]) (sizingModes[to] = sizingModes[from]), delete sizingModes[from]
  if (sizingState[from]) (sizingState[to] = sizingState[from]), delete sizingState[from]
  if (held.delete(from)) held.add(to)
  await codeVersions.adopt(from, to)
  await tokens.rebind(from, to)
  transferPolicy(policy, protectionStore, from, to)
  await Promise.all([
    saveSources(), saveCode(), saveSizing(), saveHeld(), transferWindows(from, to),
    applications.transferInstance(from, to), monitoring?.transferInstance(from, to),
    protectionStore.save(), saveFile(policyFile(), JSON.stringify(policy, null, 2)),
  ])
}
const migrations = createMigrations(
  {
    now: Date.now,
    subject: (uuid) => {
      const inst = fleet.get(uuid)
      return inst ? { uuid, name: inst.name, url: inst.url, siteUrl: inst.siteUrl, extraHosts: [...inst.domains.map(({ host }) => host), ...inst.otherRoutes], answering: inst.health.ok, adminKeyOk: inst.adminKeyOk, stopped: isStopped(inst), rebuilding: Boolean(inst.rebuild), limits: readLimits(inst.compose), tag: inst.tag } : null
    },
    serverOf: (uuid) => serverInfo(inventory.serverOf(uuid)),
    // Only Coolify's own resource listing, read now. A guess from defaults could hide a clone placed elsewhere.
    locate: async (uuid) => {
      await inventory.refresh()
      if (inventory.status().error) throw new Error(`Coolify's server list could not be read: ${inventory.status().error}`)
      return serverInfo(inventory.list().find((server) => server.services?.includes(uuid)) ?? null)
    },
    server: (uuid) => serverInfo(inventory.get(uuid)),
    placement: (limits, exceptUuid) => rank(placementServers(inventory.list(), placedInstances(), exceptUuid), limits),
    usedHosts: (exceptUuid) => [...fleet.values()].filter((inst) => inst.uuid !== exceptUuid).flatMap((inst) => [...publicHosts(inst), ...inst.domains.map(({ host }) => host)]),
    pinnedTag: async (uuid) => {
      const inst = fleet.get(uuid)
      if (!inst) return null
      if (pinned(inst)) return inst.tag
      return inst.image?.commit && (await registryHasTag(repoOf(inst), inst.image.commit)) ? inst.image.commit : null
    },
    dns: Boolean(cfg.cloudflareToken),
    dnsProblem: async (host) => {
      const state = await dnsState(host)
      return state.records.length > 1 || (state.records[0] && state.records[0].type !== 'A') ? `${host} has ${state.records.map((entry) => entry.type).join(' and ')} records` : null
    },
    pointDns: (host, ip, comment, log) => pointAtServer(host, comment, log, ip),
    exportData: async (uuid, log, url) => {
      const inst = await fleetMember(uuid, url)
      const { file, project, manifest } = await backup(inst, true, log)
      return { file, env: await cli(inst, project, ['env', 'list', '--include-values']), tables: manifest.tables }
    },
    importData: async (uuid, url, data, log) => {
      const inst = await fleetMember(uuid, url)
      const project = await cliProject()
      await cli(inst, project, ['import', '--replace-all', '-y', data.file])
      log(`Data and files imported into ${url}.`)
      if (!data.env.trim()) return
      const envFile = join(cfg.dataDir, `move-env-${randomBytes(8).toString('hex')}`)
      await writeFile(envFile, data.env, { mode: 0o600 })
      await cli(inst, project, ['env', 'set', '--force', '--from-file', envFile]).finally(() => unlink(envFile).catch(() => {}))
      log(`${data.env.split('\n').filter(Boolean).length} Convex environment variables set.`)
      warnSecrets(data.env, log)
    },
    tables: async (uuid, url) => exportTables(url, await adminKey(await fleetMember(uuid, url)), (text) => text),
    cloneTo: async (uuid, destination, name) => (await coolify('POST', `/services/${uuid}/clone`, { destination_uuid: destination, name, clone_volumes: false })).uuid as string,
    copyEnv: (uuid) => envToCopy(fleet.get(uuid)!),
    configure: async (uuid, hosts, options) => {
      if (options.name) await coolify('PATCH', `/services/${uuid}`, { name: options.name })
      await coolify('PATCH', `/services/${uuid}`, { urls: [{ name: 'backend', url: `https://${hosts.api}:3210,https://${hosts.site}:3211` }], force_domain_override: true })
      await setEnv(uuid, { ...options.env, CONVEX_CLOUD_ORIGIN: `https://${hosts.api}`, CONVEX_SITE_ORIGIN: `https://${hosts.site}` })
    },
    origin: async (uuid) => (await serviceEnv(uuid).catch(() => null))?.env.CONVEX_CLOUD_ORIGIN?.replace(/\/$/, '') ?? null,
    start: (uuid) => coolify('POST', `/services/${uuid}/start`),
    stop: (uuid) => coolify('POST', `/services/${uuid}/stop`),
    restart: async (uuid) => {
      await coolify('POST', `/services/${uuid}/restart`)
      await sleep(cfg.settleSeconds * 1000)
    },
    remove: (uuid) => coolify('DELETE', `/services/${uuid}?delete_volumes=true&delete_configurations=true`),
    status: async (uuid) => {
      const service = await coolify('GET', `/services/${uuid}`).catch((error: Error) => (/ 404/.test(error.message) ? null : Promise.reject(error)))
      return service ? String(service.status ?? 'unknown') : null
    },
    answers: async (url) => (await probe(url)).ok,
    adminKeyWorks: async (uuid, url) => (await checkAdminKey(await fleetMember(uuid, url))) === true,
    adopt: adoptState,
    record,
    sleep,
    waits: { upSeconds: cfg.createWaitSeconds, downSeconds: 180, manualDnsSeconds: cfg.migrationDnsWaitSeconds, soakMinutes: cfg.migrationSoakMinutes },
  },
  join(cfg.dataDir, 'migrations.json'),
)
// Keep monitoring and backups active while neither copy is safe for automatic mutations.
// A development environment the applications layer put to sleep or is waking: nothing automatic may restart it.
let powerHeld: (uuid: string) => boolean = () => false
function automationPaused(uuid: string) {
  return inMaintenance(uuid) || Boolean(migrations.involving(uuid)) || powerHeld(uuid)
}
const fleetRoutes: FleetRoutesContext = { inventory, migrations, placed: placedInstances, startJob, record, actor: () => actorStore.getStore() || null, soakMinutes: cfg.migrationSoakMinutes }
// Ordering servers from a provider, and per-instance costs from measured use. The rules live in server/provisioning/.
const provisioning = createProvisioning({
  dataDir: cfg.dataDir,
  env: process.env,
  coolify,
  inventory,
  record,
  actor: () => actorStore.getStore() || null,
  instances: placedInstances,
  samples: (uuid) => (metrics.get(uuid) ?? []).map((sample) => ({ at: sample[0], memory: sample[2], cpu: sample[3] })),
  sampleSeconds: cfg.metricEverySeconds,
})
// Another job may not delete, rebuild or readdress an instance while it is part of a move.
const moveGuard = (inst: Instance) => {
  const move = migrations.involving(inst.uuid)
  return move ? `${inst.name} is part of a move to ${move.toServerName}. Finish, roll back or abort it on the Servers page first.` : null
}
// DNS records of an instance lead to the server it runs on, not necessarily the panel's.
async function dnsTarget(inst: Instance) {
  const ip = await inventory.ipFor(inst.uuid)
  if (!ip) throw new Error(`the public address of ${inventory.serverOf(inst.uuid)?.name ?? 'its server'} is unknown. Set it on the Servers page`)
  return ip
}

const discover = singleFlight(async () => {
  const services = await coolify<any[]>('GET', '/services')
  const seen = new Set<string>()
  await eachLimit(
    services
      // The stopped old copy of an instance being rebuilt is not part of the fleet: it must not be healed.
      .filter((service) => backendOf(service) && !rebuilds.some((r) => r.oldUuid === service.uuid) && !migrations.hidden().has(service.uuid)),
    cfg.concurrency, async (service) => {
        const { env, refs } = await serviceEnv(service.uuid)
        const backend = backendOf(service)!
        const compose = await composeOf(service, backend.image)
        // Coolify's own record of the two addresses, for services whose origins are not set as variables.
        const [routedApi, routedSite] = String(backend.fqdn ?? '').split(',').map((address) => address.trim().replace(/:321[01]$/, '').replace(/\/$/, '')).filter(Boolean)
        const image = compose.match(IMAGE_RE)!
        const fixedTag = image[0].slice(image[1].length + 1)
        const usesTagVar = fixedTag.includes('CONVEX_TAG')
        const previous = fleet.get(service.uuid)
        const url = env.CONVEX_CLOUD_ORIGIN?.replace(/\/$/, '') ?? routedApi ?? null
        const siteUrl = env.CONVEX_SITE_ORIGIN?.replace(/\/$/, '') ?? routedSite ?? null
        const routes = readRoutes(backend.routed ?? '', [url, siteUrl])
        const inst: Instance = {
          uuid: service.uuid,
          name: service.name,
          instanceName: env.INSTANCE_NAME ?? DEFAULT_INSTANCE_NAME,
          url,
          siteUrl,
          domains: routes.domains,
          otherRoutes: routes.other,
          silentDomains: (previous?.silentDomains ?? []).filter((host) => routes.domains.some((domain) => domain.host === host)),
          tag: usesTagVar ? (env.CONVEX_TAG ?? 'latest') : fixedTag,
          usesTagVar,
          secret: env.INSTANCE_SECRET ?? null,
          status: typeof service.status === 'string' ? service.status : null,
          health: previous?.health ?? { ok: false, version: null, latencyMs: null, checkedAt: 0, fails: 0 },
          history: previous?.history ?? savedHistory[service.uuid] ?? [],
          adminKeyOk: previous?.secret === (env.INSTANCE_SECRET ?? null) ? (previous?.adminKeyOk ?? null) : null,
          restarts: previous?.restarts ?? [],
          issues: [],
          env,
          refs,
          compose,
          rebuild: null,
          image: previous?.image ?? null,
          updateAvailable: previous?.updateAvailable ?? false,
          updateProblem: previous?.updateProblem ?? null,
          usage: previous?.usage ?? null,
          dnsProblem: previous?.url === url ? (previous?.dnsProblem ?? null) : null,
          rollbacks: previous?.rollbacks ?? 0,
          backendName: backend.name ?? 'backend',
          logProblems: previous?.logProblems ?? [],
          logsCheckedAt: previous?.logsCheckedAt ?? 0,
          parts: previous?.parts ?? { backend: null, postgres: null },
          sizing: previous?.sizing ?? null,
        }
        const pending = rebuilds.find((r) => r.newUuid === service.uuid)
        if (pending) inst.rebuild = { prefix: pending.prefix, startedAt: pending.startedAt, bytes: pending.bytes, objects: pending.objects }
        if (previous && isStopped(previous) !== isStopped(inst)) power.seen(service.uuid, isStopped(inst) ? 'stop' : 'start')
        fleet.set(service.uuid, inst)
        seen.add(service.uuid)
      },
  )
  for (const uuid of fleet.keys()) if (!seen.has(uuid)) fleet.delete(uuid)
})

const nextDnsCheck = new Map<string, number>()
// Stopped in Coolify on purpose. Such an instance is not down, and nothing here may start it.
const isStopped = (inst: Instance) => /^(exited|stopped)/.test(inst.status ?? '')
// Any running job. Automation that spans the fleet waits for a quiet moment; work on one instance asks blockingJob.
const busyWith = () => jobs.find((job) => job.status === 'running')

// The service list is several hundred KB, so a quiet fleet is read less often than it is probed. Anything that
// hints at a change reads it on the next check: a write to Coolify, a job, a failed read, or an instance whose
// answer does not fit its status.
let discoveredAt = 0
const discoveryDue = () =>
  lastDiscoveryError !== null ||
  Date.now() - discoveredAt >= cfg.coolifyRefreshSeconds * 1000 ||
  Date.now() - lastCoolifyWrite() < 120_000 ||
  Boolean(busyWith()) ||
  [...fleet.values()].some((inst) => inst.url && inst.health.ok === isStopped(inst))

async function monitor(readFleet = false) {
  tick++
  if (readFleet || discoveryDue()) {
    try {
      await discover()
      discoveredAt = Date.now()
      lastDiscoveryError = null
    } catch (error) {
      lastDiscoveryError = String((error as Error).message)
    }
  }
  if (Date.now() - inventory.status().attemptedAt > cfg.serverRefreshSeconds * 1000) await inventory.refresh()
  await eachLimit([...fleet.values()], cfg.concurrency, async (inst) => {
      if (inst.url) {
        const result = await probe(inst.url)
        const wasOk = inst.health.ok
        const seenBefore = inst.health.checkedAt > 0
        inst.health = { ...result, version: result.version ?? inst.health.version, checkedAt: Date.now(), fails: result.ok ? 0 : inst.health.fails + 1 }
        inst.history.push(result.ok ? (result.latencyMs ?? 0) : -1)
        if (inst.history.length > 60) inst.history.shift()
        if (result.ok && !wasOk && seenBefore && tick > 1) await record('info', inst.name, 'Answering again.')
        if (result.ok && (inst.adminKeyOk === null || tick % 20 === 0)) inst.adminKeyOk = await checkAdminKey(inst)
        if (result.ok) await trackImage(inst).catch(() => {})
        await sampleUsage(inst).catch(() => {})
        // Pinned as soon as the image is known, so a restart from Coolify itself cannot upgrade it either.
        if (cfg.autoPin && !automationPaused(inst.uuid) && result.ok && inst.image && !pinned(inst) && !isStopped(inst) && !clashingJob(jobs, [inst.uuid])) await pinCurrentImage(inst, (line) => void record('info', inst.name, line)).catch(() => {})
        if (result.ok) latencies.set(inst.uuid, [...(latencies.get(inst.uuid) ?? []), result.latencyMs ?? 0])
        if (!isStopped(inst) && Date.now() - inst.logsCheckedAt > cfg.logCheckSeconds * 1000) await checkLogs(inst).catch(() => {})
        if (inst.health.ok && inst.dnsProblem === 'DNS could not be checked: Cloudflare could not verify the CNAME target.') inst.dnsProblem = null
        if (isStopped(inst)) {
          inst.dnsProblem = null
          nextDnsCheck.delete(inst.uuid)
        } else if (cfg.cloudflareToken && Date.now() >= Math.max(dnsResumeAt(), nextDnsCheck.get(inst.uuid) ?? 0)) await checkDns(inst)
        if (!result.ok) await heal(inst)
        else if (inst.domains.length && Date.now() >= (nextDomainCheck.get(inst.uuid) ?? 0)) void checkDomains(inst)
      }
      judgeUpdate(inst)
      inst.issues = issuesFor(inst)
    },
  )
  await sampleHost().catch(() => {})
  if (await sampleMetrics().catch(() => false)) {
    await evaluateSizing().catch((error: Error) => console.error('sizing', error.message))
    await memoryWatch.tick().catch((error: Error) => console.error('memory', error.message))
  }
  await applyKnownFixes().catch((error: Error) => console.error('fixes', error.message))
  await saveHistory().catch(() => {})
  pollSources()
  changed()
  maybeNightlyBackup()
  automation()
  applications.tick().catch((error: Error) => console.error('applications', error.message))
  monitoring?.round().catch((error: Error) => console.error('monitoring', error.message))
  if (!lastDiscoveryError && cfg.heartbeatUrl) fetch(cfg.heartbeatUrl, { signal: AbortSignal.timeout(10_000) }).catch(() => {})
  const updateEvery = cfg.updateHours * 3_600_000
  if (Date.now() - lastUpdateAttempt > (updateError ? Math.min(UPDATE_RETRY_MS, updateEvery) : updateEvery)) checkForUpdate().catch(() => {})
  if (cfg.dashboardUpdates) autoUpdateDashboard().catch(() => {})
}

async function heal(inst: Instance) {
  if (isStopped(inst) || automationPaused(inst.uuid) || power.going(inst.uuid)) return
  if (!cfg.autofix || clashingJob(jobs, [inst.uuid]) || inst.health.fails < cfg.failsBeforeRestart) return
  // Restart once per failure streak window, not on every failed check.
  if ((inst.health.fails - cfg.failsBeforeRestart) % 10 !== 0) return
  const hourAgo = Date.now() - 3_600_000
  inst.restarts = inst.restarts.filter((t) => t > hourAgo)
  if (inst.restarts.length >= cfg.maxRestartsPerHour) {
    if (inst.health.fails === cfg.failsBeforeRestart + 10 * cfg.maxRestartsPerHour)
      await record('error', inst.name, `Still down after ${cfg.maxRestartsPerHour} automatic restarts this hour. Leaving it for you.`)
    return
  }
  try {
    // The status in memory can be minutes old. One stopped in Coolify since then must stay stopped. Coolify itself can
    // fall back to "running" for a moment, when a report from before the stop comes in after it, so it is asked twice.
    for (const wait of [0, cfg.settleSeconds * 600]) {
      await sleep(wait)
      const service = await coolify('GET', `/services/${inst.uuid}`)
      if (typeof service?.status === 'string') inst.status = service.status
      if (isStopped(inst) || power.going(inst.uuid)) return
    }
    // Coolify takes the container away when somebody stops it, while a crash leaves it. Without one, the first repair
    // is skipped. If it is still gone at the next, nobody stopped it and it is brought back.
    if (inst.health.fails < cfg.failsBeforeRestart + 10 && (await canPull()) && !(await docker('GET', `/containers/${cfg.containerTemplate.replace('{uuid}', inst.uuid)}/json`).catch(() => true))) return
  } catch (error) {
    await record('error', inst.name, `Automatic restart failed: ${(error as Error).message}`)
    return
  }
  inst.restarts.push(Date.now())
  try {
    await pinCurrentImage(inst, () => {}).catch(() => {})
    await power.onItsOwn(() => coolify('POST', `/services/${inst.uuid}/restart`))
    await record('warn', inst.name, `Not answering for ${inst.health.fails} checks. Restarted it automatically.`)
  } catch (error) {
    await record('error', inst.name, `Automatic restart failed: ${(error as Error).message}`)
  }
}

const actorStore = new AsyncLocalStorage<string>()
const jobStore = new AsyncLocalStorage<Job>()
const powerFile = () => join(cfg.dataDir, 'power.json')
const power = createPower(
  {
    known: (uuid) => fleet.has(uuid),
    actor: () => actorStore.getStore() || null,
    async answers(uuid) {
      const inst = fleet.get(uuid)
      if (!inst?.url) return false
      const wasOk = inst.health.ok
      const result = await probe(inst.url)
      const current = fleet.get(uuid)
      if (current) current.health = { ...result, version: result.version ?? current.health.version, checkedAt: Date.now(), fails: result.ok ? 0 : current.health.fails }
      if (result.ok && current && isStopped(current)) current.status = 'running'
      if (result.ok !== wasOk) changed()
      return result.ok
    },
    async stopped(uuid) {
      const { status } = await coolify('GET', `/services/${uuid}`)
      const inst = fleet.get(uuid)
      if (inst && typeof status === 'string') inst.status = status
      return Boolean(inst && isStopped(inst))
    },
    record: (uuid, text) => void record('info', fleet.get(uuid)?.name ?? uuid, text),
    save: (all) => void saveFile(powerFile(), JSON.stringify(all)).catch(() => {}),
    changed: () => changed(),
    settleMs: cfg.settleSeconds * 1000,
  },
  JSON.parse(await readFile(powerFile(), 'utf8').catch(() => '{}')),
)
// Coolify lists a new instance before it answers for the first time. Until its job ends it is starting, not down.
const beingMade = ({ name, health }: Pick<Instance, 'name' | 'health'>): Power | null => {
  const job = !health.version && jobs.find((entry) => entry.status === 'running' && entry.makes === name)
  return job ? { verb: 'start', going: true, at: Date.now(), by: job.by ?? null, via: 'panel' } : null
}
lifecycle.asked = (uuid, verb) => {
  const inst = fleet.get(uuid)
  power.asked(uuid, verb === 'restart' && inst && isStopped(inst) ? 'start' : verb)
}
const jobsFile = () => join(cfg.dataDir, 'jobs.json')
const jobTimesFile = () => join(cfg.dataDir, 'job-times.json')
const jobTimes = new JobTimes(JSON.parse(await readFile(jobTimesFile(), 'utf8').catch(() => '{}')))
let jobsSaveQueued = false
function saveJobs() {
  if (jobsSaveQueued) return
  jobsSaveQueued = true
  setTimeout(() => {
    jobsSaveQueued = false
    saveFile(jobsFile(), JSON.stringify(jobs)).catch(() => {})
  }, 500)
}

let lastJobId = 0
// One round at a time: two at once would count one outage twice and restart an instance early.
let round: Promise<unknown> = Promise.resolve()
const runMonitor = (readFleet = false) => (round = round.then(() => monitor(readFleet)).catch((error: Error) => console.error('Fleet check failed:', redact(error.stack ?? String(error)))))

// Give a scope only to work that touches nothing but those instances: everything else must run alone.
function startJob(kind: string, target: string, work: (log: (line: string) => void) => Promise<void>, scope?: string[], makes?: string): Job {
  if (updates.switching()) throw Object.assign(new Error('The panel is updating. Try again in a minute.'), { status: 409 })
  const running = blockingJob(jobs, scope)
  if (running) throw Object.assign(new Error(`Busy with ${running.kind} of ${running.target}`), { status: 409 })
  lastJobId = Math.max(Date.now(), lastJobId + 1)
  const job: Job = { id: lastJobId, kind, target, status: 'running', log: [], startedAt: Date.now(), scope, makes, usualMs: jobTimes.usual({ kind, target }) }
  const actor = actorStore.getStore()
  job.by = actor || null
  jobs.push(job)
  // A running job is the lock, so only finished ones are dropped.
  if (jobs.length > 20) jobs.splice(jobs.findIndex((entry) => entry.status !== 'running'), 1)
  const log = (line: string) => {
    job.log.push(`${new Date().toISOString().slice(11, 19)}  ${redact(line)}`)
    saveJobs()
    changed()
  }
  if (actor) log(`Started by ${actor}.`)
  jobStore.run(job, () => work(log))
    .then(() => {
      job.status = 'done'
      return record('info', target, `${kind} finished.`)
    })
    .catch((error: Error) => {
      job.status = 'failed'
      log(`Failed: ${error.message}`)
      return record('error', target, `${kind} failed: ${error.message}`)
    })
    .finally(() => {
      job.finishedAt = Date.now()
      if (job.status === 'done') {
        jobTimes.add(job, job.finishedAt - job.startedAt)
        void saveFile(jobTimesFile(), JSON.stringify(jobTimes.all)).catch(() => {})
      }
      saveJobs()
      changed()
      return runMonitor(true)
    })
  return job
}

async function waitUntilUp(url: string, seconds: number): Promise<string | null> {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const result = await probe(url)
    if (result.ok) return result.version
    await sleep(5000)
  }
  return null
}

// ---- Backups. Every backup is read back in full before it counts, and nothing replaces data without a checked safety backup first.
const backupDir = (uuid: string) => join(cfg.dataDir, 'backups', uuid)
const protectionStore = await new ProtectionStore(cfg.dataDir).load()
await mkdir(join(cfg.dataDir, 'recovery'), { recursive: true })
const recoveryPlans = new RecoveryPlans(cfg.dataDir)
await recoveryPlans.load()
// Exports and downloads cut off by a restart. Under their .part.zip name they never counted as backups.
for (const uuid of await readdir(join(cfg.dataDir, 'backups')).catch(() => [] as string[]))
  for (const name of await readdir(backupDir(uuid)).catch(() => [] as string[]))
    if (name.endsWith('.part.zip')) {
      await unlink(join(backupDir(uuid), name)).catch(() => {})
      const whole = join(backupDir(uuid), name.replace(/(\.[0-9a-f]+)?\.part\.zip$/, '.zip'))
      if (!(await Bun.file(whole).exists())) await unlink(manifestPath(whole)).catch(() => {})
    }
// Backups a running job is about to restore. Retention must not remove them underneath it.
const backupsInUse = new Set<string>()

const tableTotals = (tables: Record<string, number>) => {
  const user = userTables(tables)
  return { tables: Object.keys(user).length, documents: Object.values(user).reduce((sum, count) => sum + count, 0) }
}
const describeReport = (report: { tables: Record<string, number>; storageFiles: number }) => {
  const { tables, documents } = tableTotals(report.tables)
  return `${tables} table${tables === 1 ? '' : 's'}, ${documents} document${documents === 1 ? '' : 's'}, ${report.storageFiles} stored file${report.storageFiles === 1 ? '' : 's'}`
}

async function backup(inst: Instance, includeFiles: boolean, log: (line: string) => void, kind: BackupKind = 'manual') {
  const dir = backupDir(inst.uuid)
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.zip`)
  const part = file.replace(/\.zip$/, '.part.zip')
  const project = await cliProject()
  const last = (await localManifests(inst.uuid)).filter(({ manifest }) => manifest && !manifest.problem && manifest.includeFiles === includeFiles).sort((a, b) => b.manifest!.createdAt - a.manifest!.createdAt)[0]
  const exportStarted = Date.now()
  const args = ['--url', inst.url!, '--admin-key', await adminKey(inst)]
  if (includeFiles) args.push('--include-file-storage')
  const { code, out, err } = await runExport(args, project, part, log, last?.manifest?.bytes)
  if (code !== 0) {
    await removeBackup(part)
    throw new Error(`Backup failed, nothing was changed: ${(err || out).trim().slice(-300)}`)
  }
  const report = await inspectArchive(part)
  if (!report.ok) {
    await removeBackup(part)
    throw new Error(`Backup failed its check and was discarded: ${report.problems.join('; ')}`)
  }
  const manifest: Manifest = {
    version: 1, name: basename(file), uuid: inst.uuid, instance: inst.name, kind, createdAt: exportStarted, includeFiles,
    sha256: await sha256File(part), bytes: report.bytes, tables: report.tables, storageFiles: report.storageFiles, checkedAt: Date.now(),
  }
  await writeManifest(file, manifest)
  await rename(part, file)
  log(`Backup saved to ${file} and read back in full: ${describeReport(report)}.`)
  // The export just made identifies this instance's bucket folder. Once known it never changes.
  if (!prefixes[inst.uuid] && usesBuckets(inst))
    await Promise.resolve()
      .then(() => findPrefix(inst, s3ConfigFor(inst), file, exportStarted))
      .then((prefix) => ((prefixes[inst.uuid] = prefix), savePrefixes()))
      .catch(() => {})
  let offsiteError: OffsiteCopyError | null = null
  if (offsite) {
    let uploadError: string | null = null
    try {
      manifest.offsite = await copyOffsite(inst.uuid, file, manifest)
      await writeManifest(file, manifest)
      log(`Copied off the server to ${cfg.backupBucket} and read back: the checksum matches.`)
    } catch (error) {
      uploadError = (error as Error).message
    }
    const waiting = protectionStore.uploads[inst.uuid]
    const pending = waiting && { retry: waiting, full: isFullBackup(await readManifest(join(dir, waiting.name))) }
    const next = afterUpload(pending, { name: manifest.name, full: isFullBackup(manifest) }, Date.now(), uploadError)
    if (next !== waiting) {
      if (next) protectionStore.uploads[inst.uuid] = next
      else delete protectionStore.uploads[inst.uuid]
      await protectionStore.save()
    }
    const at = next && new Date(next.nextAt).toISOString().slice(11, 16)
    if (uploadError === null) {
      if (waiting && !next) await record('info', inst.name, 'Off-site copies work again.')
      await pruneOffsite(inst.uuid).catch((error) => log(`Older off-site copies could not be thinned out this time: ${(error as Error).message}. The new copy is uploaded and checked.`))
    } else {
      if (next === waiting) log(`The off-site copy failed: ${uploadError}. The backup is checked and kept on this server. Its upload is not tried again, because the full backup ${waiting!.name} is still waiting for its own upload at ${at} UTC.`)
      else log(`The off-site copy failed: ${uploadError}. The backup is checked and kept on this server, and its upload is tried again at ${at} UTC without a new export.`)
      if (!waiting) await record('warn', inst.name, `Off-site copy of ${manifest.name} failed: ${uploadError}. Trying the upload again every 15 minutes.`)
      // A safety backup only has to exist and be sound here; the off-site copy is not worth blocking a recovery for.
      if (kind !== 'safety') offsiteError = new OffsiteCopyError(`The backup is kept on this server, but the off-site copy failed: ${uploadError}`)
    }
  }
  // Retention runs after the backup is checked, so its failure must not turn a good backup into a failed one.
  await pruneLocal(inst.uuid).catch((error) => log(`Older backups on this server could not be removed this time: ${(error as Error).message}. The new backup is checked and kept.`))
  if (offsiteError) throw offsiteError
  return { file, project, manifest }
}

// The export succeeded and was checked; only the upload failed and is queued. Scheduled runs count it as backed up.
class OffsiteCopyError extends Error {}

async function retryUploads(uuids: string[], log: (line: string) => void) {
  for (const uuid of uuids) {
    const pending = protectionStore.uploads[uuid]
    if (!pending) continue
    const file = join(backupDir(uuid), pending.name)
    const manifest = await readManifest(file)
    const name = fleet.get(uuid)?.name ?? manifest?.instance ?? uuid
    if (!manifest || manifest.problem || !(await Bun.file(file).exists())) {
      log(`${name}: ${pending.name} is no longer on this server, so its upload is dropped.`)
      delete protectionStore.uploads[uuid]
    } else if (manifest.offsite) {
      delete protectionStore.uploads[uuid]
    } else {
      try {
        manifest.offsite = await copyOffsite(uuid, file, manifest)
        await writeManifest(file, manifest)
        delete protectionStore.uploads[uuid]
        log(`${name}: uploaded ${pending.name} to ${cfg.backupBucket} and read it back: the checksum matches.`)
        await record('info', name, `Off-site copy of ${pending.name} uploaded on retry ${pending.attempts}.`)
        await pruneOffsite(uuid).catch((error) => log(`${name}: older off-site copies could not be thinned out this time: ${(error as Error).message}.`))
      } catch (error) {
        const next = uploadFailed(pending, pending.name, Date.now(), (error as Error).message)
        protectionStore.uploads[uuid] = next
        log(`${name}: the upload of ${pending.name} failed again: ${next.lastError}. Trying again at ${new Date(next.nextAt).toISOString().slice(11, 16)} UTC.`)
      }
    }
    await protectionStore.save()
  }
}

function maybeUploadRetries() {
  if (!offsite || busyWith()) return
  const due = dueUploads(protectionStore.uploads, Date.now())
  if (!due.length) return
  const names = due.map((uuid) => fleet.get(uuid)?.name ?? uuid)
  startJob('Off-site copy retry', names.length === 1 ? names[0] : `${names.length} instances`, (log) => retryUploads(due, log))
}

const offsite = cfg.backupBucket && cfg.backupEndpoint && cfg.backupKeyId && cfg.backupSecret
  ? new S3Client({ endpoint: cfg.backupEndpoint, accessKeyId: cfg.backupKeyId, secretAccessKey: cfg.backupSecret, bucket: cfg.backupBucket, region: 'auto' })
  : null
const BACKUP_NAME = /^[0-9TZ-]{20,30}\.zip$/

// The copy is downloaded again and hashed: a write the bucket acknowledged is not yet proof it holds the same bytes.
async function copyOffsite(uuid: string, file: string, manifest: Manifest) {
  const key = `${uuid}/${manifest.name}`
  await offsite!.write(key, Bun.file(file))
  let bytes = 0
  const remote = await sha256Stream(
    (async function* () {
      for await (const chunk of offsite!.file(key).stream() as unknown as AsyncIterable<Uint8Array>) {
        bytes += chunk.length
        yield chunk
      }
    })(),
  )
  if (remote !== manifest.sha256 || bytes !== manifest.bytes) {
    await offsite!.delete(key).catch(() => {})
    throw new Error('the copy read back from the bucket does not match, so it was removed again')
  }
  const record = { sha256: remote, verifiedAt: Date.now() }
  await offsite!.write(`${key}.json`, JSON.stringify({ ...manifest, offsite: record }, null, 2))
  return record
}

// Backups that must outlive normal retention: the ones a rollback would restore, and any a job is using.
function protectedBackups(uuid: string) {
  const names = new Set<string>(backupsInUse)
  for (const deploy of deploys[uuid] ?? []) if (deploy.backup) names.add(basename(deploy.backup))
  const upload = protectionStore.uploads[uuid]
  if (upload) names.add(upload.name)
  return names
}

async function localManifests(uuid: string) {
  const dir = backupDir(uuid)
  const names = (await readdir(dir).catch(() => [] as string[])).filter((name) => BACKUP_NAME.test(name))
  return Promise.all(names.map(async (name) => ({ name, manifest: await readManifest(join(dir, name)) })))
}

async function pruneLocal(uuid: string) {
  const entries = (await localManifests(uuid)).map(({ name, manifest }) => ({ name, kind: manifest?.kind ?? null, verified: manifest ? !manifest.problem : null, full: manifest ? manifest.includeFiles !== false : null }))
  for (const name of localToDelete(entries, cfg.backupKeep, protectedBackups(uuid))) await removeBackup(join(backupDir(uuid), name))
}

async function pruneOffsite(uuid: string) {
  const objects: { name: string; modified: number; full?: boolean | null }[] = []
  for await (const object of listObjects(offsite!, `${uuid}/`)) if (BACKUP_NAME.test(basename(object.key))) objects.push({ name: basename(object.key), modified: object.modified })
  // Thinning must tell full copies from data-only ones. The local manifest answers that, else the one uploaded beside the copy.
  await eachLimit(objects, Math.min(4, cfg.concurrency), async (object) => {
    const manifest = (await readManifest(join(backupDir(uuid), object.name))) ?? (await offsite!.file(`${uuid}/${object.name}.json`).json().catch(() => null))
    // A missing or unreadable manifest proves neither completeness nor eligibility for deletion.
    object.full = manifest?.uuid === uuid && manifest.name === object.name && !manifest.problem && typeof manifest.includeFiles === 'boolean'
      ? manifest.includeFiles : null
  })
  for (const name of offsiteToDelete(objects, Date.now(), cfg.backupRetentionDays, protectedBackups(uuid))) {
    await offsite!.delete(`${uuid}/${name}`)
    await offsite!.delete(`${uuid}/${name}.json`).catch(() => {})
  }
}

async function listBackups(inst: Instance): Promise<BackupEntry[]> {
  const found = new Map<string, BackupEntry>()
  const dir = backupDir(inst.uuid)
  const local = await localManifests(inst.uuid)
  const kept = protectedBackups(inst.uuid)
  const newestChecked = local.filter(({ manifest }) => manifest && !manifest.problem).map(({ name }) => name).sort().pop()
  const newestSafety = local.filter(({ manifest }) => manifest?.kind === 'safety').map(({ name }) => name).sort().pop()
  for (const { name, manifest } of local) {
    const info = await stat(join(dir, name)).catch(() => null)
    if (!info) continue
    const totals = manifest ? tableTotals(manifest.tables) : null
    found.set(name, {
      name, time: manifest?.createdAt ?? info.mtimeMs, size: info.size, local: true, offsite: false,
      kind: manifest?.kind ?? null, verified: manifest ? !manifest.problem : null, offsiteVerified: Boolean(manifest?.offsite),
      problem: manifest?.problem ?? null, sha256: manifest?.sha256 ?? null, tables: totals?.tables, documents: totals?.documents,
      restoreTest: manifest?.restoreTest ?? null,
      protected: kept.has(name) ? 'Kept for rollback' : name === newestSafety ? 'Undoes the last restore' : name === newestChecked ? 'Newest checked backup' : null,
    })
  }
  if (offsite) {
    const manifests = new Set<string>()
    const objects: { name: string; size: number; modified: number }[] = []
    for await (const object of listObjects(offsite, `${inst.uuid}/`)) {
      const name = basename(object.key)
      if (name.endsWith('.zip.json')) manifests.add(name.slice(0, -5))
      else if (BACKUP_NAME.test(name)) objects.push({ name, size: object.size, modified: object.modified })
    }
    for (const object of objects) {
      const here = found.get(object.name)
      found.set(object.name, here
        ? { ...here, offsite: true, offsiteVerified: here.offsiteVerified || manifests.has(object.name) }
        : { name: object.name, time: object.modified, size: object.size, local: false, offsite: true, kind: null, verified: null, offsiteVerified: manifests.has(object.name), problem: null, sha256: null, restoreTest: null, protected: kept.has(object.name) ? 'Kept for rollback' : null })
    }
  }
  return [...found.values()].sort((a, b) => b.time - a.time)
}

// Brings a backup that only exists off-site onto this server, with its manifest, and checks it matches.
async function ensureLocal(uuid: string, name: string, log: (line: string) => void) {
  const dir = backupDir(uuid)
  const file = join(dir, name)
  if (await Bun.file(file).exists()) return file
  if (!offsite || !(await offsite.file(`${uuid}/${name}`).exists())) throw new Error('That backup is neither on this server nor off-site')
  await mkdir(dir, { recursive: true })
  // The zip gets its name last: once it has it, the checksum beside it is never fetched again.
  const remote = offsite.file(`${uuid}/${name}.json`)
  const manifest = (await remote.exists()) ? await remote.text() : null
  // A rehearsal holds no instance, so it can fetch the same backup as a job: each writes its own file.
  const part = file.replace(/\.zip$/, `.${randomBytes(4).toString('hex')}.part.zip`)
  try {
    await Bun.write(part, offsite.file(`${uuid}/${name}`))
    if (manifest !== null) await writeFile(manifestPath(file), manifest)
    await rename(part, file)
  } finally {
    await unlink(part).catch(() => {})
  }
  log('Fetched the backup from off-site storage.')
  return file
}

// Fails unless the file is a sound archive and, when a checksum was recorded, still has exactly those bytes.
async function checkBackup(file: string, log: (line: string) => void) {
  const manifest = await readManifest(file)
  if (manifest) {
    const sha = await sha256File(file)
    if (sha !== manifest.sha256) {
      await writeManifest(file, { ...manifest, problem: 'The file no longer matches the checksum recorded when it was made.' })
      throw new Error('This backup no longer matches the checksum recorded when it was made. Nothing was changed.')
    }
  }
  const report = await inspectArchive(file)
  if (!report.ok) {
    if (manifest) await writeManifest(file, { ...manifest, problem: report.problems.join('; ') })
    throw new Error(`This backup is damaged: ${report.problems.join('; ')}. Nothing was changed.`)
  }
  log(`${manifest ? 'Checksum matches and the' : 'No checksum was recorded for this older backup. The'} archive reads back in full: ${describeReport(report)}.`)
  return { manifest, report }
}

// Fail closed: without a checked copy of what is there now, nothing gets replaced.
async function safetyBackup(inst: Instance, log: (line: string) => void) {
  if (!inst.url || !inst.secret || !inst.health.ok) throw new Error(`${inst.name} is not answering, so no safety backup can be taken first. Nothing was changed.`)
  try {
    const { file } = await backup(inst, true, log, 'safety')
    log(`Safety backup ${basename(file)} taken and checked. Restore it to undo this.`)
    return file
  } catch (error) {
    throw new Error(`No safety backup could be taken, so nothing was changed: ${(error as Error).message}`)
  }
}

async function exportTables(url: string, key: string, scrub: (text: string) => string) {
  const project = await cliProject()
  const path = join(cfg.dataDir, 'recovery', `check-${randomBytes(6).toString('hex')}.zip`)
  try {
    const { code, out, err } = await runExport(['--url', url, '--admin-key', key], project, path)
    if (code !== 0) throw new Error(`convex export failed: ${scrub((err || out).trim().slice(-300))}`)
    const report = await inspectArchive(path)
    if (!report.ok) throw new Error(`the export read back damaged: ${report.problems.join('; ')}`)
    return report.tables
  } finally {
    await unlink(path).catch(() => {})
  }
}

// After a restore, the instance is exported again (without files) and every table must hold what the backup held.
async function verifyRestored(inst: Instance, expected: Record<string, number>, safety: string, log: (line: string) => void) {
  const differences = compareTables(expected, await exportTables(inst.url!, await adminKey(inst), (text) => text))
  if (differences.length) throw new Error(`The restore finished but the data does not match the backup (${differences.slice(0, 5).join('; ')}). Safety backup ${basename(safety)} holds what was there before.`)
  const { tables, documents } = tableTotals(expected)
  log(`Checked after the restore: all ${tables} tables hold the same ${documents} documents as the backup.`)
}

async function restoreBackup(inst: Instance, name: string, log: (line: string) => void) {
  backupsInUse.add(name)
  try {
    const file = await ensureLocal(inst.uuid, name, log)
    const { report } = await checkBackup(file, log)
    const safety = await safetyBackup(inst, log)
    await cli(inst, join(cfg.dataDir, 'cli-project'), ['import', '--replace-all', '-y', file])
    await verifyRestored(inst, report.tables, safety, log)
    log(`${inst.name} now has the data from ${name}. Functions and environment variables were not changed.`)
    await record('warn', inst.name, `Data replaced with backup ${name}${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}. Safety backup ${basename(safety)} holds what was there before.`)
  } finally {
    backupsInUse.delete(name)
  }
}

// A restore test only ever writes to the separate backend in BACKUP_VERIFY_URL, never to an instance of the fleet.
// This quick check needs no network; verifyTargetRuntimeProblem is the one that guards the import.
function verifyTargetProblem() {
  const known = [...fleet.values()].map((inst) => ({ name: inst.name, instanceName: inst.instanceName, addresses: [inst.url, inst.siteUrl, inst.env.CONVEX_CLOUD_ORIGIN, inst.env.CONVEX_SITE_ORIGIN, ...inst.domains.map(({ host }) => `https://${host}`)] }))
  return staticTargetProblem(protection.verifyUrl, protection.verifyAdminKey, known, new Set([DEFAULT_INSTANCE_NAME]))
}

async function keyProbe(url: string, key: string): Promise<KeyProbe> {
  try {
    const res = await fetch(`${url}/api/check_admin_key`, { headers: { authorization: `Convex ${key}` }, redirect: 'manual', signal: AbortSignal.timeout(8000) })
    if (res.status === 200) return 'accepted'
    return res.status === 401 || res.status === 403 ? 'rejected' : 'unknown'
  } catch {
    return 'unknown'
  }
}

// Every Convex backend Coolify runs, read fresh. Services discovery leaves out of the fleet (the stopped old
// copy of a rebuild, the source of a move) count too. Any read that fails makes the whole check fail.
async function knownBackends(): Promise<KnownBackend[]> {
  await discover()
  const services = await coolify<any[]>('GET', '/services')
  const backends: KnownBackend[] = []
  for (const service of services) {
    const backend = backendOf(service)
    if (!backend) continue
    const env = fleet.get(service.uuid)?.env ?? (await serviceEnv(service.uuid)).env
    const routed = String(backend.fqdn ?? '').split(',').map((address) => address.trim().replace(/\/$/, '')).filter(Boolean)
    const instanceName = env.INSTANCE_NAME ?? DEFAULT_INSTANCE_NAME
    const secret = env.INSTANCE_SECRET ?? null
    backends.push({
      name: service.name ?? service.uuid,
      instanceName,
      addresses: [env.CONVEX_CLOUD_ORIGIN, env.CONVEX_SITE_ORIGIN, ...routed, fleet.get(service.uuid)?.url, fleet.get(service.uuid)?.siteUrl],
      url: env.CONVEX_CLOUD_ORIGIN?.replace(/\/$/, '') ?? routed[0]?.replace(/:321[01]$/, '') ?? null,
      key: () => (secret ? deriveAdminKey(instanceName, secret) : Promise.resolve(null)),
    })
  }
  return backends
}

async function verifyTargetRuntimeProblem(): Promise<string | null> {
  let backends: KnownBackend[]
  try {
    backends = await knownBackends()
  } catch (error) {
    return `Restore test refused: the panel could not list every backend in Coolify (${(error as Error).message.slice(0, 200)}), so it cannot rule out that the test backend is one of them. Nothing was imported.`
  }
  return runtimeTargetProblem({ verifyUrl: protection.verifyUrl, verifyKey: protection.verifyAdminKey, backends, sharedNames: new Set([DEFAULT_INSTANCE_NAME]), probe: keyProbe })
}

async function verifyBackup(inst: Instance, name: string, log: (line: string) => void) {
  backupsInUse.add(name)
  try {
    const file = await ensureLocal(inst.uuid, name, log)
    const { manifest, report } = await checkBackup(file, log)
    const base: Manifest = manifest ?? {
      version: 1, name, uuid: inst.uuid, instance: inst.name, kind: null, createdAt: (await stat(file)).mtimeMs, includeFiles: true,
      sha256: await sha256File(file), bytes: report.bytes, tables: report.tables, storageFiles: report.storageFiles, checkedAt: Date.now(),
    }
    base.checkedAt = Date.now()
    delete base.problem
    if (!protection.verifyUrl) {
      await writeManifest(file, base)
      if (!rehearsals.available() || !inst.url || !inst.image?.commit) return log('Set BACKUP_VERIFY_URL to a disposable Convex backend to also test a full restore.')
      const report = await rehearsals.rehearse(rehearsalInstance(inst), { kind: 'restore', backup: name, by: actorStore.getStore() || null }, log)
      if (!report.ok) throw new Error(report.steps.find((step) => !step.ok)?.detail ?? 'The restore test failed')
      return
    }
    const refused = verifyTargetProblem()
    if (refused) throw new Error(refused)
    const scrub = (text: string) => text.replaceAll(protection.verifyAdminKey, '[redacted]')
    let restoreTest: NonNullable<Manifest['restoreTest']>
    try {
      // Runs right before every import, so a changed alias or a new instance is caught. Not a failed restore test:
      // the backup was never tried, so the manifest keeps its previous result.
      const unsafe = await verifyTargetRuntimeProblem()
      if (unsafe) {
        await writeManifest(file, base)
        throw Object.assign(new Error(scrub(unsafe)), { refused: true })
      }
      const project = await cliProject()
      const imported = await run([cfg.convexCli, 'import', '--replace-all', '-y', file, '--url', protection.verifyUrl, '--admin-key', protection.verifyAdminKey], project)
      if (imported.code !== 0) throw new Error(`convex import failed: ${scrub((imported.err || imported.out).trim().slice(-300))}`)
      const differences = compareTables(report.tables, await exportTables(protection.verifyUrl, protection.verifyAdminKey, scrub))
      if (differences.length) throw new Error(`the restored copy differs: ${differences.slice(0, 5).join('; ')}`)
      const { tables, documents } = tableTotals(report.tables)
      restoreTest = { at: Date.now(), ok: true, detail: `Restored into the test backend: all ${tables} tables hold the same ${documents} documents.` }
    } catch (error) {
      if ((error as { refused?: boolean }).refused) throw error
      restoreTest = { at: Date.now(), ok: false, detail: `Restore test failed: ${(error as Error).message}` }
    }
    await writeManifest(file, { ...base, restoreTest })
    log(restoreTest.detail)
    if (!restoreTest.ok) throw new Error(restoreTest.detail)
  } finally {
    backupsInUse.delete(name)
  }
}

async function backupFacts(inst: Instance) {
  const local = await localManifests(inst.uuid)
  const newest = (pick: (entry: (typeof local)[number]) => boolean) => local.filter(pick).sort((a, b) => b.name.localeCompare(a.name))[0] ?? null
  const good = newest(({ manifest }) => !manifest || isFullBackup(manifest))
  const remote = newest(({ manifest }) => Boolean(manifest?.offsite) && isFullBackup(manifest))
  const tested = local.map(({ manifest }) => manifest?.restoreTest).filter((test) => test).sort((a, b) => b!.at - a!.at)[0] ?? null
  const goodTime = good ? (good.manifest?.createdAt ?? (await stat(join(backupDir(inst.uuid), good.name)).catch(() => null))?.mtimeMs ?? null) : null
  return {
    lastGood: good && goodTime !== null ? { name: good.name, time: goodTime, verified: good.manifest ? true : null, offsite: Boolean(good.manifest?.offsite) } : null,
    lastOffsite: remote?.manifest?.createdAt ?? null,
    lastRestoreTest: tested,
    newestChecked: newest(({ manifest }) => isFullBackup(manifest)),
  }
}

// When the next backup of an instance is due: its own interval, a retry, or the nightly run as skipped or moved on the Schedule page.
function backupSchedule(inst: Instance, lastFull: number | null): BackupSchedule {
  const every = policy.backupEvery[inst.uuid] ?? null
  const nightlyHour = cfg.backupHour < 0 ? null : cfg.backupHour
  const now = Date.now()
  const nightlyAt = nextNightlyAt(nightlyHour, overrides, now, lastNightly === dayOf(now))
  return {
    every, nightlyHour,
    nextAt: nextBackupAt({ now, stopped: isStopped(inst), nightlyAt, every, lastFull, intervalTriedAt: intervalTried.get(inst.uuid) ?? null, retry: protectionStore.retries[inst.uuid] ?? null }),
  }
}

const backupSeen = new Map<string, { lastAt: number | null; schedule: BackupSchedule }>()

async function protectionFor(inst: Instance): Promise<ProtectionInstance> {
  const facts = await backupFacts(inst)
  const schedule = backupSchedule(inst, facts.newestChecked?.manifest?.createdAt ?? null)
  backupSeen.set(inst.uuid, { lastAt: facts.lastGood?.time ?? null, schedule })
  return {
    schedule,
    uuid: inst.uuid, name: inst.name, stopped: isStopped(inst), busy: blockingJob(jobs, [inst.uuid])?.kind ?? null,
    lastGood: facts.lastGood, lastOffsite: facts.lastOffsite, lastRestoreTest: facts.lastRestoreTest,
    retry: protectionStore.retries[inst.uuid] ?? null,
    upload: protectionStore.uploads[inst.uuid] ?? null,
    age: {
      ...assessAge({ lastGood: facts.lastGood?.time ?? null, lastOffsite: facts.lastOffsite, firstSeen: protectionStore.seen(inst.uuid), offsite: Boolean(offsite), stopped: isStopped(inst), now: Date.now(), maxAgeHours: protection.maxAgeHours, every: schedule.every }),
      limitHours: ageLimitHours(protection.maxAgeHours, schedule.every),
    },
  }
}

async function protectionView(): Promise<ProtectionView> {
  return {
    busy: busyWith()?.kind ?? null,
    settings: {
      nightlyHour: cfg.backupHour, retryMinutes: protection.retryDelays.map((ms) => ms / 60_000), maxAgeHours: protection.maxAgeHours, keep: cfg.backupKeep,
      offsite: Boolean(offsite), retentionDays: cfg.backupRetentionDays, verifyTarget: Boolean(protection.verifyUrl) || rehearsals.available(), verifyEveryDays: protection.verifyEveryDays,
    },
    instances: (await Promise.all([...fleet.values()].map(protectionFor))).sort((a, b) => a.name.localeCompare(b.name)),
  }
}

// Alerts once when an instance's newest good backup gets too old, and once when it is current again.
let checkingAges = false
async function checkBackupAges() {
  if (checkingAges || !fleet.size) return
  checkingAges = true
  try {
    let changedAlerts = false
    for (const inst of fleet.values()) {
      const { age } = await protectionFor(inst)
      const before = protectionStore.alerts[inst.uuid] ?? 'ok'
      if (age.level === before) continue
      protectionStore.alerts[inst.uuid] = age.level
      changedAlerts = true
      if (age.level !== 'ok') await record(age.level, inst.name, age.text)
      else await record('info', inst.name, 'Backups are current again.')
    }
    if (changedAlerts) await protectionStore.save()
  } finally {
    checkingAges = false
  }
}

// One pass over the given instances. A failure starts or advances that instance's own retry series.
async function protectInstances(targets: Instance[], kind: 'nightly' | 'retry', log: (line: string) => void, restoreTestTargets = targets) {
  const failed: string[] = []
  for (const inst of targets) {
    if (isStopped(inst)) {
      log(`${inst.name}: skipped because it is stopped in Coolify.`)
      delete protectionStore.retries[inst.uuid]
      if (kind === 'nightly') donePending(inst.uuid)
      await protectionStore.save()
      continue
    }
    const previous = protectionStore.retries[inst.uuid]
    try {
      if (!inst.url || !inst.secret || !inst.health.ok) throw new Error(`skipped because it ${!inst.secret ? 'has no INSTANCE_SECRET in Coolify' : 'is not answering'}`)
      await backup(inst, true, log, kind).catch((error) => {
        if (!(error instanceof OffsiteCopyError)) throw error
      })
      if (previous) await record('info', inst.name, kind === 'retry' ? `Backed up on retry ${previous.attempts + 1}.` : 'Backed up again after earlier failures.')
      delete protectionStore.retries[inst.uuid]
    } catch (error) {
      const message = (error as Error).message
      const next = afterFailure(previous, Date.now(), message, protection.retryDelays, kind === 'nightly')
      protectionStore.retries[inst.uuid] = next
      failed.push(inst.name)
      log(`${inst.name}: ${message}. ${next.gaveUp ? `Gave up after ${next.attempts} retries.` : `Trying again at ${new Date(next.nextAt!).toISOString().slice(11, 16)} UTC.`}`)
      if (next.gaveUp) await record('error', inst.name, `No backup after ${next.attempts} retries: ${message}. Back it up by hand once this is fixed.`)
    }
    if (kind === 'nightly') donePending(inst.uuid)
    await protectionStore.save()
  }
  if (kind === 'nightly') await scheduledRestoreTests(restoreTestTargets, log)
  if (failed.length) throw new Error(`No backup for ${failed.join(', ')}`)
}

function donePending(uuid: string) {
  const run = protectionStore.nightly
  if (!run) return
  run.pending = run.pending.filter((entry) => entry !== uuid)
  if (!run.pending.length) protectionStore.nightly = null
}

async function scheduledRestoreTests(targets: Instance[], log: (line: string) => void) {
  if ((!protection.verifyUrl && !rehearsals.available()) || !protection.verifyEveryDays) return
  for (const inst of targets) {
    if (isStopped(inst)) continue
    const { newestChecked, lastRestoreTest } = await backupFacts(inst)
    if (!newestChecked || (lastRestoreTest && Date.now() - lastRestoreTest.at < protection.verifyEveryDays * 86_400_000)) continue
    await verifyBackup(inst, newestChecked.name, log).catch((error: Error) => record('error', inst.name, `Scheduled restore test of ${newestChecked.name} failed: ${error.message}`))
  }
}

function maybeBackupRetries() {
  if (busyWith()) return
  // An instance still waiting in an interrupted nightly run gets its backup there, not twice.
  const waiting = new Set(protectionStore.nightly?.pending ?? [])
  const due = dueRetries(protectionStore.retries, Date.now()).filter((uuid) => !waiting.has(uuid)).map((uuid) => fleet.get(uuid)).filter((inst): inst is Instance => Boolean(inst))
  if (!due.length) return
  startJob('Backup retry', due.length === 1 ? due[0].name : `${due.length} instances`, (log) => protectInstances(due, 'retry', log))
}

let lastNightly = ''
// ---- Backups more often than nightly, per instance. A failed one is tried again 15 minutes later,
// apart from the nightly retry series, so the two never fight over one instance.
const BACKUP_EVERY = [1, 2, 3, 4, 6, 8, 12]
const intervalTried = new Map<string, number>()
let intervalChecking = false
async function maybeIntervalBackup() {
  if (intervalChecking || busyWith() || lastDiscoveryError) return
  intervalChecking = true
  try {
    for (const [uuid, hours] of Object.entries(policy.backupEvery)) {
      const inst = fleet.get(uuid)
      if (!inst || isStopped(inst) || !inst.health.ok || !inst.url || !inst.secret || automationPaused(uuid) || migrations.involving(uuid)) continue
      const every = hours * 3_600_000
      const newest = Math.max(0, ...(await localManifests(uuid)).map(({ manifest }) => (isFullBackup(manifest) ? manifest!.createdAt : 0)))
      if (Date.now() - Math.max(newest, intervalTried.get(uuid) ?? 0) < every || busyWith()) continue
      intervalTried.set(uuid, Date.now())
      startJob('Scheduled backup', inst.name, async (log) => {
        try {
          await backup(inst, true, log, 'interval')
        } catch (error) {
          // Only a failed export is tried again; a failed upload is retried on its own from the kept file.
          if (error instanceof OffsiteCopyError) return
          intervalTried.set(uuid, Date.now() - every + 15 * 60_000)
          throw error
        }
      }, [inst.uuid])
      return
    }
  } finally {
    intervalChecking = false
  }
}

function maybeNightlyBackup() {
  maybeIntervalBackup().catch((error: Error) => console.error('interval backup', error.message))
  checkBackupAges().catch((error: Error) => console.error('backup ages', error.message))
  maybeBackupRetries()
  maybeUploadRetries()
  // Listing marks expired recovery plans and removes their downloads.
  recoveryPlans.list()
  if (busyWith()) return
  const today = new Date().toISOString().slice(0, 10)
  const regularDueNow = lastNightly !== today && regularDue('backup', cfg.backupHour < 0 ? null : cfg.backupHour, overrides, Date.now(), true)
  if (protectionStore.nightly) {
    // Resuming needs a fleet discovery could read in full, or instances would be dropped as gone.
    if (!lastDiscoveryError && fleet.size) resumeNightly(protectionStore.nightly, regularDueNow).catch((error: Error) => console.error('nightly resume', error.message))
    return
  }
  if (!regularDueNow) return
  const plan = nightlyBackupPlan('regular', keyOf('backup', Date.now()))
  if (!plan) return
  lastNightly = today
  startJob(plan.kind, plan.target, plan.work)
}

let resuming = false
async function resumeNightly(run: NightlyRun, regularDueNow: boolean) {
  if (resuming) return
  resuming = true
  try {
    const decision = resumeDecision(run, {
      regularDueNow,
      nightlyOn: cfg.backupHour >= 0,
      skipped: (key) => overrides.skips.includes(key),
      movedLater: (key) => overrides.moves.some((move) => move.key === key),
    })
    const names = (uuids: string[]) => uuids.map((uuid) => fleet.get(uuid)?.name ?? uuid).join(', ')
    if (decision.action === 'drop') {
      protectionStore.nightly = null
      await protectionStore.save()
      if (!regularDueNow) await record('warn', 'Fleet', `A nightly backup cut off by a panel restart did not reach ${names(run.pending)}. It was not resumed because ${decision.reason}.`)
      return
    }
    const lastGood = new Map<string, number | null>()
    for (const uuid of run.pending) {
      const inst = fleet.get(uuid)
      // Only a backup with a checked manifest counts: a restart mid-export leaves a zip without one.
      if (inst) lastGood.set(uuid, (await backupFacts(inst)).newestChecked?.manifest?.createdAt ?? null)
    }
    const { resume, done, gone } = pendingToResume(run, (uuid) => ({ exists: fleet.has(uuid), lastGoodAt: lastGood.get(uuid) ?? null }))
    if (protectionStore.nightly !== run) return
    if (!resume.length) {
      protectionStore.nightly = null
      await protectionStore.save()
      return
    }
    run.pending = resume
    await protectionStore.save()
    const targets = resume.map((uuid) => fleet.get(uuid)!)
    // Restore tests are due by age, so passing every remaining target is safe: ones already tested are skipped.
    const tested = run.targets.flatMap((uuid) => fleet.get(uuid) ?? [])
    if (busyWith()) return
    startJob('Nightly backup', `${targets.length} instance${targets.length === 1 ? '' : 's'} (resumed)`, async (log) => {
      log(`Resuming the nightly backup a panel restart cut off: ${names(resume)}.${done.length ? ` Already backed up since it started: ${names(done)}.` : ''}${gone.length ? ` No longer in the fleet: ${gone.length}.` : ''}`)
      await protectInstances(targets, 'nightly', log, tested)
    })
  } finally {
    resuming = false
  }
}

function nightlyBackupPlan(source: NightlyRun['source'], key: string): Planned | null {
  const targets = [...fleet.values()]
  if (!targets.length) return null
  return {
    kind: 'Nightly backup',
    target: `${targets.length} instance${targets.length === 1 ? '' : 's'}`,
    work: async (log) => {
      // Saved before any work, so a restart part way through resumes the instances not yet handled.
      protectionStore.nightly = { key, source, startedAt: Date.now(), targets: targets.map((inst) => inst.uuid), pending: targets.map((inst) => inst.uuid) }
      await protectionStore.save()
      if (source === 'regular') await writeFile(join(cfg.dataDir, 'last-nightly.txt'), dayOf(Date.now())).catch(() => {})
      await protectInstances(targets, 'nightly', log)
    },
  }
}

// ---- Off-site recovery: rebuilds an instance's data from the bucket alone, for when this server lost its copies.
async function offsiteFolders(): Promise<OffsiteFolder[]> {
  if (!offsite) throw Object.assign(new Error('Off-site backups are not set up. Set BACKUP_S3_BUCKET first.'), { status: 400 })
  const folders = new Map<string, { zips: { name: string; size: number; modified: number }[]; manifests: Set<string> }>()
  for await (const object of listObjects(offsite, '')) {
    const [uuid, name, extra] = object.key.split('/')
    if (!uuid || !name || extra !== undefined || !/^[\w-]{1,64}$/.test(uuid)) continue
    const folder = folders.get(uuid) ?? { zips: [], manifests: new Set<string>() }
    folders.set(uuid, folder)
    if (name.endsWith('.zip.json')) folder.manifests.add(name.slice(0, -5))
    else if (BACKUP_NAME.test(name)) folder.zips.push({ name, size: object.size, modified: object.modified })
  }
  const result: OffsiteFolder[] = []
  for (const [uuid, folder] of folders) {
    if (!folder.zips.length) continue
    const manifests = new Map<string, Manifest>()
    await Promise.all(
      folder.zips.filter((zip) => folder.manifests.has(zip.name)).map(async (zip) => {
        const parsed = await offsite!.file(`${uuid}/${zip.name}.json`).json().catch(() => null)
        if (parsed?.version === 1) manifests.set(zip.name, parsed)
      }),
    )
    const newest = [...manifests.values()].sort((a, b) => b.createdAt - a.createdAt)[0]
    result.push({
      uuid,
      instance: fleet.get(uuid)?.name ?? newest?.instance ?? uuid,
      inFleet: fleet.has(uuid),
      backups: folder.zips
        .map((zip) => {
          const manifest = manifests.get(zip.name)
          const totals = manifest ? tableTotals(manifest.tables) : null
          return { name: zip.name, time: manifest?.createdAt ?? zip.modified, size: zip.size, checksum: Boolean(manifest), tables: totals?.tables ?? null, documents: totals?.documents ?? null }
        })
        .sort((a, b) => b.time - a.time),
    })
  }
  return result.sort((a, b) => a.instance.localeCompare(b.instance))
}

async function prepareRecovery(plan: RecoveryPlan, log: (line: string) => void) {
  const file = recoveryPlans.archive(plan)
  try {
    const key = `${plan.source}/${plan.name}`
    if (!(await offsite!.file(key).exists())) throw new Error('That backup is no longer in the bucket')
    log(`Downloading ${key} from ${cfg.backupBucket}.`)
    await Bun.write(file, offsite!.file(key))
    const manifestFile = offsite!.file(`${key}.json`)
    const manifest: Manifest | null = (await manifestFile.exists()) ? await manifestFile.json().catch(() => null) : null
    const sha256 = await sha256File(file)
    const checksum = !manifest ? 'missing' : manifest.sha256 === sha256 ? 'match' : 'mismatch'
    log(checksum === 'match' ? 'The checksum matches the one recorded when the backup was made.' : checksum === 'missing' ? 'No checksum was recorded for this backup. Approval has to accept that.' : 'The download does not match the checksum recorded when the backup was made.')
    const report = await inspectArchive(file)
    const problem = checksum === 'mismatch' ? 'The download does not match its recorded checksum.' : report.ok ? null : `The archive is damaged: ${report.problems.join('; ')}`
    await recoveryPlans.update(plan.id, {
      status: problem ? 'failed' : 'ready', checksum, sha256, bytes: report.bytes, tables: report.tables, storageFiles: report.storageFiles, problem,
      expiresAt: Date.now() + protection.planMinutes * 60_000,
    })
    if (problem) throw new Error(problem)
    log(`Ready for approval: ${describeReport(report)}. Nothing has been changed on ${plan.targetName}. This plan expires in ${protection.planMinutes} minutes.`)
  } catch (error) {
    const current = recoveryPlans.get(plan.id)
    if (current?.status === 'preparing') await recoveryPlans.update(plan.id, { status: 'failed', problem: (error as Error).message })
    await recoveryPlans.discard(plan)
    throw error
  }
}

async function runRecovery(plan: RecoveryPlan, inst: Instance, approvedBy: string | null, log: (line: string) => void) {
  await recoveryPlans.update(plan.id, { status: 'running', approvedBy })
  const file = recoveryPlans.archive(plan)
  try {
    if ((await sha256File(file)) !== plan.sha256) throw new Error('The downloaded backup changed since it was checked. Nothing was changed.')
    log(`Approved${approvedBy ? ` by ${approvedBy}` : ''}. The file still matches what was checked.`)
    const safety = await safetyBackup(inst, log)
    await cli(inst, join(cfg.dataDir, 'cli-project'), ['import', '--replace-all', '-y', file])
    await verifyRestored(inst, plan.tables, safety, log)
    await recoveryPlans.update(plan.id, { status: 'done' })
    await record('warn', inst.name, `Data recovered from off-site backup ${plan.name} of ${plan.sourceInstance}${approvedBy ? `, approved by ${approvedBy}` : ''}. Safety backup ${basename(safety)} holds what was there before.`)
    log(`${inst.name} now has the data from ${plan.name}. Deploy functions and set environment variables separately.`)
  } catch (error) {
    await recoveryPlans.update(plan.id, { status: 'failed', problem: (error as Error).message })
    throw error
  } finally {
    await recoveryPlans.discard(plan)
  }
}

async function protectionRoutes(method: string, parts: (string | undefined)[], body: any): Promise<Response | null> {
  const [section, id, step] = parts
  if (!section && method === 'GET') return json(await protectionView())
  if (section === 'offsite' && !id && method === 'GET') return json(await offsiteFolders())
  if (section !== 'recovery') return null
  if (!id && method === 'GET') return json(recoveryPlans.list())
  if (!id && method === 'POST') {
    if (!offsite) return json({ error: 'Off-site backups are not set up. Set BACKUP_S3_BUCKET first.' }, 400)
    const source = String(body.source ?? '')
    const name = String(body.name ?? '')
    if (!/^[\w-]{1,64}$/.test(source) || !BACKUP_NAME.test(name)) return json({ error: 'Pick an off-site backup' }, 400)
    const target = fleet.get(String(body.target ?? ''))
    if (!target) return json({ error: 'Pick the instance to recover into' }, 400)
    if (isStopped(target)) return json({ error: `${target.name} is stopped. Start it first.` }, 400)
    if (busyWith()) return json({ error: `Busy with ${busyWith()!.kind} of ${busyWith()!.target}` }, 409)
    const sourceInstance = fleet.get(source)?.name ?? (await offsite.file(`${source}/${name}.json`).json().catch(() => null))?.instance ?? source
    const plan = await recoveryPlans.create({ source, sourceInstance, name, target: target.uuid, targetName: target.name, by: actorStore.getStore() || null }, protection.planMinutes)
    let job: Job
    try {
      job = startJob('Prepare recovery', target.name, (log) => prepareRecovery(plan, log))
    } catch (error) {
      await recoveryPlans.update(plan.id, { status: 'failed', problem: (error as Error).message })
      throw error
    }
    return json({ plan: recoveryPlans.get(plan.id), job: job.id }, 202)
  }
  if (id && step === 'approve' && method === 'POST') {
    const plan = recoveryPlans.get(id)
    const refused = approvalProblem(plan, body)
    if (refused) return json({ error: refused }, 400)
    const inst = fleet.get(plan!.target)
    if (!inst) return json({ error: 'The target instance is no longer in the fleet' }, 400)
    const job = startJob('Off-site recovery', inst.name, (log) => runRecovery(plan!, inst, actorStore.getStore() || null, log))
    return json({ job: job.id }, 202)
  }
  if (id && !step && method === 'DELETE') {
    const plan = recoveryPlans.get(id)
    if (!plan) return json({ error: 'No such recovery plan' }, 404)
    if (plan.status === 'running' || plan.status === 'preparing') return json({ error: 'Wait for the running step to finish' }, 409)
    if (plan.status === 'ready') await recoveryPlans.update(id, { status: 'cancelled' })
    await recoveryPlans.discard(plan)
    return json({ ok: true })
  }
  return null
}

async function useTagVariable(inst: Instance, log: (line: string) => void) {
  const service = await coolify('GET', `/services/${inst.uuid}`)
  if (!service.docker_compose_raw) throw new Error('Coolify does not show this service\'s compose file. The API token needs the "read:sensitive" permission.')
  const compose = (service.docker_compose_raw as string).replace(IMAGE_RE, `$1:${TAG_VAR}`)
  await coolify('PATCH', `/services/${inst.uuid}`, { docker_compose_raw: Buffer.from(compose).toString('base64') })
  inst.usesTagVar = true
  log('Switched the compose file to the CONVEX_TAG variable.')
}

const repoOf = (inst: Instance) => inst.compose.match(IMAGE_RE)![1]

async function describeImage(ref: string, repo: string): Promise<Deploy | null> {
  const image = await docker('GET', `/images/${ref}/json`)
  if (!image) return null
  const commit: string = image.Config?.Labels?.['org.opencontainers.image.revision'] ?? ''
  return {
    imageId: image.Id,
    repo,
    ref: `fleet-${image.Id.replace('sha256:', '').slice(0, 12)}`,
    commit,
    digest: (image.RepoDigests as string[] | undefined)?.find((digest) => digest.startsWith(`${repo}@`)) ?? null,
    built: image.Created,
    since: Date.now(),
  }
}

const containerStarts = new Map<string, number>()
async function runningImage(inst: Instance): Promise<Deploy | null> {
  if (!(await canPull())) return null
  const container = await docker('GET', `/containers/${cfg.containerTemplate.replace('{uuid}', inst.uuid)}/json`)
  const started = Date.parse(container?.State?.StartedAt ?? '')
  if (started) {
    const before = containerStarts.get(inst.uuid)
    containerStarts.set(inst.uuid, started)
    if (before && started > before) power.seen(inst.uuid, 'restart', started)
  }
  return container ? describeImage(container.Image, repoOf(inst)) : null
}

const keepImage = (image: Deploy) => docker('POST', `/images/${image.imageId}/tag?repo=${encodeURIComponent(image.repo)}&tag=${image.ref}`)

// Called only while an instance answers, so every image in its history is one that worked there.
async function trackImage(inst: Instance) {
  const image = await runningImage(inst)
  if (!image) return
  const history = (deploys[inst.uuid] ??= [])
  inst.image = { commit: image.commit, built: image.built }
  inst.rollbacks = history.filter((entry) => entry.imageId !== image.imageId).length
  if (!cfg.autoPin || history[0]?.imageId === image.imageId) return
  await keepImage(image)
  const seenBefore = history.findIndex((entry) => entry.imageId === image.imageId)
  if (seenBefore >= 0) image.backup = history.splice(seenBefore, 1)[0].backup
  history.unshift(image)
  const dropped = history.splice(cfg.imagesKept + 1)
  await saveDeploys()
  inst.rollbacks = history.length - 1
  const stillUsed = new Set(Object.values(deploys).flat().map((entry) => entry.imageId))
  for (const entry of dropped) if (!stillUsed.has(entry.imageId)) await docker('DELETE', `/images/${entry.repo}:${entry.ref}`).catch(() => {})
  if (history.length > 1) await record('info', inst.name, `Now running commit ${image.commit.slice(0, 10) || 'unknown'}. The previous image is kept for rollback.`)
}

const label = (image: Deploy) => `commit ${image.commit.slice(0, 10) || 'unknown'} (built ${image.built.slice(0, 10)})`

// ---- Live updates: every change is pushed to open pages as a server-sent event.
const listeners = new Set<{ send: (data: string) => void; user: string | null }>()
let broadcastQueued = false
function changed() {
  if (broadcastQueued || !listeners.size) return
  broadcastQueued = true
  setTimeout(async () => {
    broadcastQueued = false
    const base = await snapshot().catch(() => null)
    if (base) for (const listener of listeners) listener.send(JSON.stringify(panelSnapshot(base, listener.user)))
  }, 400)
}

// ---- The panel's own updates. A switch restarts it, so it waits for anything a restart would cut off.
const updates = createUpdates({
  dataDir: cfg.dataDir, root: import.meta.dir, follow: cfg.updateFollow, inDir: cfg.updateIn, outDir: cfg.updateOut, registryUrl: cfg.registryUrl,
  quietHour: () => policy.quietHour,
  busy: () => {
    const job = busyWith()
    if (job) return `${job.kind} of ${job.target} is running.`
    return rolloutActive() || rollbackPending() ? 'An upgrade rollout is in progress.' : null
  },
  record: (level, text) => record(level, 'Camberdock', text),
  save: saveFile,
  changed,
})

const setupFile = () => join(cfg.dataDir, 'setup-steps.json')
const skippedSteps = new Set<string>(JSON.parse(await readFile(setupFile(), 'utf8').catch(() => '[]')))
const setupNow = () => {
  const running = [...fleet.values()].filter((inst) => !isStopped(inst))
  return setupSteps(
    {
      coolifyError: lastDiscoveryError,
      instances: fleet.size,
      running: running.length,
      unprotected: running.filter((inst) => backupSeen.get(inst.uuid)?.lastAt === null).map((inst) => inst.name),
      checkSeconds: cfg.checkSeconds,
      signIn: accessOn,
      offsite: Boolean(offsite),
      alerts: Boolean(cfg.alertWebhook || monitoring?.config().channels.some((channel) => channel.enabled)),
      watched: Boolean(cfg.heartbeatUrl),
      restoreTests: Boolean(protection.verifyUrl) || rehearsals.available(),
    },
    skippedSteps,
  )
}

async function snapshot() {
  return {
    instances: [...fleet.values()].map(publicInstance).sort((a, b) => a.name.localeCompare(b.name)),
    // Every running job is listed: the page works out from them what can start.
    jobs: jobs.filter((job, index) => job.status === 'running' || index >= jobs.length - 5).reverse(),
    events: events.slice(-60).reverse(),
    error: lastDiscoveryError,
    latest,
    updateError,
    host,
    setup: setupNow(),
    update: updates.view(),
    settings: { oidc: Boolean(verifyOidc), storage: cfg.storage, autoPin: cfg.autoPin, dashboardUpdates: cfg.dashboardUpdates, autofix: cfg.autofix, dns: Boolean(cfg.cloudflareToken), checkSeconds: cfg.checkSeconds, prepull: await canPull(), dashboard: Boolean(cfg.dashboardUrl), offsite: Boolean(offsite), git: Boolean(cfg.githubToken), rehearsals: rehearsals.available(), quietHour: policy.quietHour, sizing: policy.sizing, fixes: policy.fixes },
  }
}

function panelSnapshot(base: Awaited<ReturnType<typeof snapshot>>, user: string | null) {
  const role = panelRole(user)
  if (role === 'owner') return { ...base, user, role }
  return {
    user, role, settings: { oidc: base.settings.oidc },
    instances: base.instances.map(({uuid, name, stopped, health, issues, power}) => ({
      uuid, name, stopped, power: power && {...power, by: null}, health: {ok:health.ok, checkedAt:health.checkedAt}, issues: issues.map(({level}) => ({level}))
    })),
    jobs: base.jobs.map(({id, kind, target, status, scope}) => ({id,kind,target,status,scope,log:[]})),
    events: [],
  }
}

function stream(user: string | null): Response {
  const encoder = new TextEncoder()
  let listener: { send: (data: string) => void; user: string | null }
  let ping: ReturnType<typeof setInterval>
  let end: ReturnType<typeof setTimeout>
  const body = new ReadableStream({
    async start(controller) {
      const write = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          listeners.delete(listener)
          clearInterval(ping)
        }
      }
      listener = { send: (data) => write(`data: ${data}\n\n`), user }
      listeners.add(listener)
      // Proxies close a quiet connection; a comment line every 20 seconds keeps it open.
      ping = setInterval(() => write(': ping\n\n'), 20_000)
      // Whoever signs in through a provider can be removed there. The page opens the stream again at once, and is
      // turned away then, instead of watching for as long as the tab stays open.
      if (accessOn) end = setTimeout(() => {
        listeners.delete(listener)
        clearInterval(ping)
        try {
          controller.close()
        } catch {}
      }, cfg.streamMinutes * 60_000)
      listener.send(JSON.stringify(panelSnapshot(await snapshot(), user)))
    },
    cancel() {
      listeners.delete(listener)
      clearInterval(ping)
      clearTimeout(end)
    },
  })
  return new Response(body, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' } })
}

// ---- Metric history: one sample per instance every few minutes, kept for 7 days.
// Columns 5 to 10 hold each container's own readings, used for sizing: highest working memory,
// average CPU and share of time held back by the CPU limit, for the backend and then Postgres.
type Sample = [time: number, latency: number | null, memory: number | null, cpu: number | null, database: number | null, ...parts: (number | null)[]]
const metrics = new Map<string, Sample[]>()
const latencies = new Map<string, number[]>()
const databaseSizes = new Map<string, { at: number; bytes: number }>()
let lastSampleAt = 0
const metricsDir = () => join(cfg.dataDir, 'metrics')
const KEEP_MS = 7 * 86_400_000

async function sampleMetrics(): Promise<boolean> {
  if (Date.now() - lastSampleAt < cfg.metricEverySeconds * 1000) return false
  lastSampleAt = Date.now()
  await mkdir(metricsDir(), { recursive: true })
  for (const inst of fleet.values()) {
    if (isStopped(inst)) continue
    const seen = latencies.get(inst.uuid) ?? []
    latencies.delete(inst.uuid)
    const known = databaseSizes.get(inst.uuid)
    if (cfg.databaseQueries && (!known || Date.now() - known.at > 3_600_000) && inst.health.ok && (await canPull()))
      await queryDatabase(inst, 'select pg_database_size(current_database())')
        .then((out) => databaseSizes.set(inst.uuid, { at: Date.now(), bytes: Number(out.trim()) }))
        .catch(() => databaseSizes.set(inst.uuid, { at: Date.now(), bytes: known?.bytes ?? NaN }))
    const database = databaseSizes.get(inst.uuid)?.bytes
    const sample: Sample = [
      Date.now(),
      seen.length ? Math.round(seen.reduce((sum, value) => sum + value, 0) / seen.length) : null,
      inst.usage?.memory ?? null,
      inst.usage?.cpu == null ? null : Math.round(inst.usage.cpu * 10) / 10,
      database != null && Number.isFinite(database) ? database : null,
      ...partColumns(inst.uuid),
    ]
    const list = [...(metrics.get(inst.uuid) ?? []), sample].filter((entry) => entry[0] > Date.now() - KEEP_MS)
    metrics.set(inst.uuid, list)
    await appendFile(join(metricsDir(), `${inst.uuid}.jsonl`), JSON.stringify(sample) + '\n')
    // The file is rewritten about once a day so it does not grow past the 7 days kept.
    if (list.length && Math.random() < cfg.metricEverySeconds / 86_400) await writeFile(join(metricsDir(), `${inst.uuid}.jsonl`), list.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  }
  return true
}

function partColumns(uuid: string): (number | null)[] {
  const window = usageWindow.get(uuid)
  usageWindow.delete(uuid)
  const mean = (values: number[]) => (values.length ? Math.round((values.reduce((sum, value) => sum + value, 0) / values.length) * 1000) / 1000 : null)
  return (['backend', 'postgres'] as Part[]).flatMap((part) => {
    const use = window?.[part]
    return [use?.working.length ? Math.max(...use.working) : null, mean(use?.cpu ?? []), mean(use?.throttled ?? [])]
  })
}

function readingsFor(uuid: string): Record<Part, Reading[]> {
  const list = (metrics.get(uuid) ?? []).filter((entry) => entry.length > 5)
  const of = (offset: number) => list.map((entry): Reading => ({ time: entry[0], working: entry[offset] ?? null, cpu: entry[offset + 1] ?? null, throttled: entry[offset + 2] ?? null }))
  return { backend: of(5), postgres: of(8) }
}

async function loadMetrics() {
  for (const name of await readdir(metricsDir()).catch(() => [] as string[])) {
    if (!name.endsWith('.jsonl')) continue
    const lines = (await readFile(join(metricsDir(), name), 'utf8')).split('\n').filter(Boolean)
    const list = lines.flatMap((line) => {
      try {
        return [JSON.parse(line) as Sample]
      } catch {
        return []
      }
    })
    metrics.set(name.slice(0, -6), list.filter((entry) => entry[0] > Date.now() - KEEP_MS))
  }
}

function metricsFor(uuid: string, range: string) {
  const span = range === '7d' ? KEEP_MS : 86_400_000
  const list = (metrics.get(uuid) ?? []).filter((entry) => entry[0] > Date.now() - span)
  if (range !== '7d') return list
  // A week of 5-minute samples is more points than a small chart can show; hourly averages read the same.
  const hours = new Map<number, Sample[]>()
  for (const entry of list) hours.set(Math.floor(entry[0] / 3_600_000), [...(hours.get(Math.floor(entry[0] / 3_600_000)) ?? []), entry])
  const mean = (values: (number | null)[]) => {
    const real = values.filter((value): value is number => value != null)
    return real.length ? real.reduce((sum, value) => sum + value, 0) / real.length : null
  }
  return [...hours].map(([hour, group]): Sample => [hour * 3_600_000 + 1_800_000, mean(group.map((entry) => entry[1])), mean(group.map((entry) => entry[2])), mean(group.map((entry) => entry[3])), mean(group.map((entry) => entry[4]))])
}

// ---- Functions deployed from git: each instance can follow a repo, branch and folder.
type Source = { repo: string; branch: string; path: string; autoDeploy: boolean }
type CodeDeploy = { commit: string; message: string; at: number; by: string | null; ok: boolean; note?: string }
let sources: Record<string, Source> = {}
let codeHistory: Record<string, CodeDeploy[]> = {}
const heads = new Map<string, { sha: string; message: string; at: number }>()
const failedAuto = new Map<string, string>()
let lastSourcePoll = 0
const sourcesFile = () => join(cfg.dataDir, 'sources.json')
const codeFile = () => join(cfg.dataDir, 'code-deploys.json')
const saveSources = () => saveFile(sourcesFile(), JSON.stringify(sources, null, 2))
const saveCode = () => saveFile(codeFile(), JSON.stringify(codeHistory, null, 2))
const liveCode = (uuid: string) => codeHistory[uuid]?.find((entry) => entry.ok) ?? null

async function github(path: string) {
  const res = await fetch(`${cfg.githubApi}${path}`, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'camberdock', ...(cfg.githubToken ? { authorization: `Bearer ${cfg.githubToken}` } : {}) },
    signal: AbortSignal.timeout(20_000),
  })
  if (res.status === 404) throw Object.assign(new Error(cfg.githubToken ? 'GitHub has no such repository, branch or commit, or the token cannot see it' : 'GitHub has no such repository, or it is private and GITHUB_TOKEN is not set'), { status: 400 })
  if (!res.ok) throw new Error(res.status === 403 || res.status === 429 ? 'GitHub is rate limiting this panel. Set GITHUB_TOKEN to raise the limit.' : `GitHub answered ${res.status}`)
  return (await res.json()) as any
}

async function branchHead(source: Source) {
  const commit = await github(`/repos/${source.repo}/commits/${encodeURIComponent(source.branch)}`)
  return { sha: commit.sha as string, message: String(commit.commit.message).split('\n')[0] }
}

function parseSource(body: any): Source {
  const repo = String(body.repo ?? '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '')
  const branch = String(body.branch ?? '').trim() || 'main'
  const path = String(body.path ?? '').trim().replace(/^\.?\/+/, '').replace(/\/+$/, '')
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 })
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw bad('Give the repository as owner/name, like example/my-app')
  if (!/^[\w./-]{1,200}$/.test(branch) || branch.includes('..')) throw bad('That is not a branch name')
  if (path.split('/').includes('..') || !/^[\w./-]{0,200}$/.test(path)) throw bad('The folder must be a path inside the repository')
  return { repo, branch, path, autoDeploy: body.autoDeploy === true }
}

const indexLines = (out: string, sign: '+' | '-') => out.split('\n').filter((line) => line.trim().startsWith(`[${sign}]`)).map((line) => line.trim().slice(4).replace(/\s{2,}/g, ' '))

const builder = createBuilder(cfg.builderSockets)

// Downloads one commit and installs it in the build container, aimed at one address. Nothing of it runs in this one.
async function checkOut(source: Source, sha: string, target: string, log: (line: string) => void): Promise<Build> {
  const archive = await fetch(`${cfg.githubApi}/repos/${source.repo}/tarball/${sha}`, {
    headers: { 'user-agent': 'camberdock', ...(cfg.githubToken ? { authorization: `Bearer ${cfg.githubToken}` } : {}) },
    signal: AbortSignal.timeout(300_000),
  })
  if (!archive.ok) throw new Error(`Could not download the code from GitHub (${archive.status})`)
  const build = await builder.open(await archive.blob(), source.path, target)
  log(`Installed its dependencies with ${build.installedWith}.`)
  return build
}

async function deployCode(inst: Instance, options: { sha?: string; allowIndexDeletes: boolean }, log: (line: string) => void) {
  if (!cfg.gitDeploys) throw new Error('Repository execution is disabled')
  const source = sources[inst.uuid]
  if (!source) throw new Error(`${inst.name} is not linked to a repository`)
  if (!inst.url) throw new Error(`${inst.name} has no address`)
  const target = options.sha ? { sha: options.sha, message: String((await github(`/repos/${source.repo}/commits/${options.sha}`)).commit.message).split('\n')[0] } : await branchHead(source)
  log(`${source.repo} at ${target.sha.slice(0, 7)}: ${target.message}`)
  let build: Build | null = null
  const by = actorStore.getStore() || null
  const remember = async (ok: boolean, note?: string) => {
    codeHistory[inst.uuid] = [{ commit: target.sha, message: target.message, at: Date.now(), by, ok, note }, ...(codeHistory[inst.uuid] ?? [])].slice(0, 25)
    await saveCode()
  }
  try {
    const key = await adminKey(inst)
    build = await checkOut(source, target.sha, inst.url, log)
    const dry = await build.convex(['deploy', '--dry-run', '-y'], key)
    if (dry.code !== 0) throw new Error(`The dry run failed, so nothing was deployed: ${(dry.err || dry.out).trim().slice(-300)}`)
    const added = indexLines(dry.out + dry.err, '+')
    const deleted = indexLines(dry.out + dry.err, '-')
    if (added.length) log(`Indexes to add: ${added.join('; ')}.`)
    if (deleted.length && !options.allowIndexDeletes) throw new Error(`The deploy would delete ${deleted.length} index${deleted.length === 1 ? '' : 'es'} (${deleted.join('; ')}). Nothing was deployed. Deploy again with "Allow index deletions" if that is intended.`)
    if (deleted.length) log(`Indexes to delete, as allowed: ${deleted.join('; ')}.`)
    const deployed = await build.convex(['deploy', '-y'], key)
    if (deployed.code !== 0) throw new Error(`The deploy failed: ${(deployed.err || deployed.out).trim().slice(-300)}`)
    await remember(true)
    failedAuto.delete(inst.uuid)
    log(`${inst.name} now runs ${target.sha.slice(0, 7)}.`)
    if (cfg.codeHistory) void keepCode()
  } catch (error) {
    await remember(false, (error as Error).message.slice(0, 300))
    throw error
  } finally {
    await build?.close()
  }
}

function pollSources() {
  if (!cfg.gitDeploys) return
  if (Date.now() - lastSourcePoll < cfg.gitPollSeconds * 1000) return
  lastSourcePoll = Date.now()
  applications.pollPreviews().catch(() => {})
  for (const [uuid, source] of Object.entries(sources)) {
    const inst = fleet.get(uuid)
    if (!inst || isStopped(inst)) continue
    branchHead(source)
      .then((head) => {
        heads.set(uuid, { ...head, at: Date.now() })
        const live = liveCode(uuid)
        // Auto-deploy only follows a branch after one deploy from the panel, so turning it on never surprises.
        if (automationPaused(uuid) || !source.autoDeploy || !live || live.commit === head.sha || failedAuto.get(uuid) === head.sha || busyWith() || !inst.health.ok) return
        failedAuto.set(uuid, head.sha)
        startJob('Deploy functions', inst.name, async (log) => {
          log(`New commit on ${source.branch}.`)
          await deployCode(inst, { sha: head.sha, allowIndexDeletes: false }, log)
        }, [uuid])
      })
      .catch(() => {})
  }
}

function codeView(uuid: string) {
  const source = sources[uuid]
  if (!source) return null
  const live = liveCode(uuid)
  const head = heads.get(uuid) ?? null
  return { ...source, live, head, behind: Boolean(live && head && live.commit !== head.sha) }
}

// ---- Pinning: an instance runs a fixed image, so restarting it never moves it to a newer one.
// Convex publishes each build under its git commit too, so the pin is a tag that can always be pulled again.
const pinned = (inst: Instance) => inst.usesTagVar && inst.tag !== 'latest'
const tagsSeen = new Map<string, boolean>()
async function registryHasTag(repo: string, tag: string): Promise<boolean> {
  const key = `${repo}:${tag}`
  if (tagsSeen.has(key)) return tagsSeen.get(key)!
  const name = repo.replace(/^[^/]+\//, '')
  try {
    const { token } = (await (await fetch(`${cfg.registryUrl}/token?scope=repository:${name}:pull`, { signal: AbortSignal.timeout(15_000) })).json()) as { token: string }
    const res = await fetch(`${cfg.registryUrl}/v2/${name}/manifests/${tag}`, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' },
      signal: AbortSignal.timeout(15_000),
    })
    // Only a yes is kept: a rate limit or an unpublished build can become one later.
    if (res.ok) tagsSeen.set(key, true)
    return res.ok
  } catch {
    return false
  }
}

async function pinCurrentImage(inst: Instance, log: (line: string) => void) {
  if (pinned(inst)) return
  const current = await runningImage(inst).catch(() => null)
  if (!current) return log(`${inst.name}: could not read which image it runs, so it is not pinned. This restart may move it to a newer image.`)
  let tag = current.ref
  if (current.commit && (await registryHasTag(current.repo, current.commit))) tag = current.commit
  else await keepImage(current)
  if (!inst.usesTagVar) await useTagVariable(inst, log)
  await setEnv(inst.uuid, { CONVEX_TAG: tag })
  inst.tag = tag
  log(`${inst.name}: pinned to ${label(current)}, so restarts keep this version.`)
}

async function restartPinned(inst: Instance, log: (line: string) => void) {
  await pinCurrentImage(inst, log).catch((error: Error) => log(`${inst.name}: could not pin its image (${error.message}). Restarting anyway.`))
  await coolify('POST', `/services/${inst.uuid}/restart`)
  await sleep(cfg.settleSeconds * 1000)
}

// Instances a person rolled back stay where they were put until they are upgraded by hand.
let held = new Set<string>()
const heldFile = () => join(cfg.dataDir, 'held.json')
const saveHeld = () => saveFile(heldFile(), JSON.stringify([...held])).catch(() => {})

async function redeploy(inst: Instance, tag: string, pulled = false) {
  await setEnv(inst.uuid, { CONVEX_TAG: tag })
  await coolify('POST', `/services/${inst.uuid}/restart${pulled ? '' : '?latest=true'}`)
  // The old container keeps answering for a moment after the restart is queued.
  await sleep(cfg.settleSeconds * 1000)
  return waitUntilUp(inst.url!, cfg.upgradeWaitSeconds)
}

async function upgrade(inst: Instance, tag: string, options: { backup: boolean; includeFiles: boolean; pulled: boolean }, log: (line: string) => void) {
  if (!inst.url) throw new Error(`${inst.name} has no URL to check`)
  const previousTag = inst.tag
  const current = await runningImage(inst).catch(() => null)
  if (current) {
    await keepImage(current)
    const entries = deploys[inst.uuid] ??= []
    if (!entries.some(entry => entry.imageId === current.imageId)) {
      entries.unshift(current)
      await saveDeploys()
    }
  }
  const target = options.pulled ? await describeImage(`${repoOf(inst)}:${tag}`, repoOf(inst)) : null
  if (current && target?.imageId === current.imageId) {
    log(`${inst.name}: already runs ${label(current)}. Left alone, no restart.`)
    return
  }
  log(`${inst.name}: ${current ? label(current) : `tag ${previousTag}`} -> ${target ? label(target) : `tag ${tag}`}`)
  if (options.backup) {
    const { file } = await backup(inst, options.includeFiles, log, 'upgrade')
    const entry = deploys[inst.uuid]?.find((deploy) => deploy.imageId === current?.imageId)
    if (entry) {
      entry.backup = file
      await saveDeploys()
    }
  }
  if (!inst.usesTagVar) await useTagVariable(inst, log)
  if ((await redeploy(inst, tag, options.pulled)) && (await checkAdminKey(inst)) !== false) {
    inst.tag = tag
    held.delete(inst.uuid)
    await saveHeld()
    log(`${inst.name}: back up and answering.`)
    await pinCurrentImage(inst, log).catch(() => {})
    return
  }
  // Going back to the tag is useless when the tag itself moved (latest), so go back to the exact image.
  const back = current ? current.ref : previousTag
  log(`${inst.name}: did not come back healthy. Rolling back to ${current ? label(current) : `tag ${previousTag}`}.`)
  const restored = await redeploy(inst, back, Boolean(current))
  throw new Error(
    restored
      ? `${inst.name} failed on ${tag} and was rolled back to ${current ? label(current) : previousTag}`
      : `${inst.name} failed on ${tag} and did not come back after the rollback either. Check it in Coolify.`,
  )
}

// expect: the image a rollout tested. The rollback only replaces that image, never one put there after it or one it cannot read.
async function rollback(inst: Instance, imageId: string, restoreData: boolean, log: (line: string) => void, withoutSafetyBackup = false, expect?: string) {
  if (!inst.url) throw new Error(`${inst.name} has no URL to check`)
  const entry = deploys[inst.uuid]?.find((deploy) => deploy.imageId === imageId)
  if (!entry) throw new Error('That image is not in this instance\'s history')
  const current = await runningImage(inst)
  if (current?.imageId === imageId) throw new Error(`${inst.name} already runs that image`)
  if (expect && current?.imageId !== expect) throw new Error(movedOffTested(inst, current))
  if (restoreData && !entry.backup) throw new Error('There is no backup from that image to restore')
  const dataBackup = restoreData ? basename(entry.backup!) : null
  if (dataBackup) backupsInUse.add(dataBackup)
  try {
    return await rollbackTo(inst, entry, current, dataBackup, log, withoutSafetyBackup, expect)
  } finally {
    if (dataBackup) backupsInUse.delete(dataBackup)
  }
}

const movedOffTested = (inst: Instance, now: Deploy | null) => `${inst.name} ${now ? `now runs ${label(now)}` : 'runs an image that could not be read'}, not the image the rollout tested, so it was left alone`

async function rollbackTo(inst: Instance, entry: Deploy, current: Deploy | null, dataBackup: string | null, log: (line: string) => void, withoutSafetyBackup: boolean, expect?: string) {
  const imageId = entry.imageId
  // Checked before anything changes, so a backup that went missing or bad stops the rollback instead of half-finishing it.
  let restore: { file: string; tables: Record<string, number> } | null = null
  if (dataBackup) {
    const file = await ensureLocal(inst.uuid, dataBackup, log)
    restore = { file, tables: (await checkBackup(file, log)).report.tables }
  }

  if (!(await docker('GET', `/images/${imageId}/json`))) {
    const source = entry.commit ? `${entry.repo}:${entry.commit}` : entry.digest
    if (!source) throw new Error('That image was cleaned off the server and cannot be downloaded again')
    log('That image was cleaned off the server. Downloading it again.')
    await pullImage(source, log)
    const fetched = await describeImage(source, entry.repo)
    if (fetched?.imageId !== imageId) throw new Error('The registry no longer has that exact image. No instance was touched.')
  }
  await keepImage(entry)
  if (current) await keepImage(current)
  let safety: string | null = null
  if (inst.health.ok && inst.secret) safety = await safetyBackup(inst, log)
  else if (restore) throw new Error(`${inst.name} is not answering, so no safety backup can be taken before its data is replaced. Nothing was changed.`)
  else if (!withoutSafetyBackup) throw new Error(`${inst.name} is not answering, so no safety backup can be taken first. Confirm rolling back without one to go on. Nothing was changed.`)
  else log(`${inst.name} is not answering, so there is no safety backup. Going on as confirmed${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)

  // The backup above takes minutes; someone may have upgraded it by hand meanwhile.
  if (expect) {
    const now = await runningImage(inst).catch(() => null)
    if (now?.imageId !== expect) throw new Error(movedOffTested(inst, now))
  }
  log(`${inst.name}: ${current ? label(current) : 'current image'} -> ${label(entry)}`)
  if (!inst.usesTagVar) await useTagVariable(inst, log)
  if (!(await redeploy(inst, entry.ref, true))) {
    if (current) {
      log(`${inst.name}: did not come back on the older image. Returning to ${label(current)}.`)
      await redeploy(inst, current.ref, true)
    }
    throw new Error(`${inst.name} did not come back on ${label(entry)}${current ? ' and was returned to what it ran before' : ''}. An older backend may not open data written by a newer one.`)
  }
  inst.tag = entry.ref
  held.add(inst.uuid)
  await saveHeld()
  log(`${inst.name}: answering on ${label(entry)}. Automatic upgrades leave it here until you upgrade it.`)
  if (restore) {
    const project = join(cfg.dataDir, 'cli-project')
    await cli(inst, project, ['import', '--replace-all', '-y', restore.file])
    await verifyRestored(inst, restore.tables, safety!, log)
    log('Data restored from the backup taken while this image was last running.')
  }
}

function s3ConfigFor(inst: Instance) {
  return instanceStorage(inst, cfg.instanceEnv)
}

const bucketClient = (s3: S3Config, bucket: string) =>
  new S3Client({ endpoint: s3.endpoint, region: s3.region, accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey, bucket })

async function* listObjects(client: S3Client, prefix: string) {
  let continuationToken: string | undefined
  do {
    const page = await client.list({ prefix, continuationToken })
    for (const object of page.contents ?? []) yield { key: object.key, size: object.size ?? 0, modified: new Date(object.lastModified ?? 0).getTime() }
    continuationToken = page.isTruncated ? page.nextContinuationToken : undefined
  } while (continuationToken)
}

async function sha256(stream: AsyncIterable<Uint8Array>) {
  const hash = createHash('sha256')
  for await (const chunk of stream) hash.update(chunk)
  return hash.digest('hex')
}

// An instance's folder name is only stored inside its database. The export it just made sits in that
// folder with the same bytes as the downloaded copy, which proves which folder is its own.
async function findPrefix(inst: Instance, s3: S3Config, file: string, since: number): Promise<string> {
  const client = bucketClient(s3, s3.exports)
  const { size } = await stat(file)
  const wanted = await sha256(createReadStream(file))
  const found = new Set<string>()
  for await (const object of listObjects(client, `${inst.instanceName}-`)) {
    if (object.size !== size || object.modified < since - 120_000) continue
    const candidate = object.key.slice(0, object.key.indexOf('/') + 1)
    // Two instances with identical data make identical exports; a folder already known to be another's is not this one's.
    if (Object.entries(prefixes).some(([uuid, known]) => uuid !== inst.uuid && known === candidate)) continue
    if ((await sha256(client.file(object.key).stream() as any)) === wanted) found.add(candidate)
  }
  const [prefix] = found
  const shape = /^.+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/$/
  if (found.size !== 1 || !shape.test(prefix)) throw new Error(`Could not identify ${inst.name}'s storage folder (${found.size} matches). Nothing was changed.`)
  return prefix
}

async function folderUsage(s3: S3Config, prefix: string) {
  let objects = 0, bytes = 0, newest = 0
  for (const bucket of s3.buckets)
    for await (const object of listObjects(bucketClient(s3, bucket), prefix)) {
      objects++
      bytes += object.size
      newest = Math.max(newest, object.modified)
    }
  return { objects, bytes, newest }
}

const gb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`)

// The Convex CLI refuses to run outside a project, so it gets an empty one.
async function cliProject() {
  const project = join(cfg.dataDir, 'cli-project')
  await mkdir(project, { recursive: true })
  // Written once: rewriting it would let a CLI already running for another instance read half a file.
  const manifest = join(project, 'package.json')
  if (!(await Bun.file(manifest).exists())) await saveFile(manifest, '{"name":"camberdock-cli","private":true,"dependencies":{"convex":"*"}}')
  return project
}

async function cli(inst: Instance, project: string, args: string[]) {
  await cliProject()
  const { code, out, err } = await run([cfg.convexCli, ...args, '--url', inst.url!, '--admin-key', await adminKey(inst)], project)
  if (code !== 0) throw new Error(`convex ${args[0]} failed: ${(err || out).trim().slice(-300)}`)
  return out
}

// A copy stays on the server and destination of the one it copies. COOLIFY_DESTINATION_UUID belongs to
// the default server only, so it must not send a copy of an instance on another server across the fleet.
async function destinationFor(uuid: string, service: any): Promise<string> {
  if (service?.destination?.uuid) return service.destination.uuid
  await inventory.refresh()
  const server = inventory.status().error ? null : inventory.locate(uuid)
  if (server?.destination) return server.destination
  if (server) throw new Error(`${service?.name ?? uuid} runs on ${server.name}, and no Docker destination is known there. ${server.destinationProblem ?? ''} Set one on the Servers page.`.trim())
  if (cfg.destinationUuid && inventory.list().length <= 1) return cfg.destinationUuid
  const servers = await coolify<any[]>('GET', '/servers')
  const all = (await Promise.all(servers.map((server) => coolify<any[]>('GET', `/servers/${server.uuid}/destinations`)))).flat()
  if (all.length === 1) return all[0].uuid
  throw new Error('Coolify has several destinations. Set COOLIFY_DESTINATION_UUID on the panel.')
}

// Coolify checks the token before it looks for the service, so a name that cannot exist deletes nothing.
async function mayDelete() {
  await coolify('DELETE', '/services/camberdock-permission-check').catch((error) => {
    if (error.coolifyStatus === 403) throw new Error('A rebuild ends by deleting the old copy, and the Coolify token may not delete. Nothing was changed. In Coolify, under Keys & Tokens, make a token with read, read:sensitive, write, deploy and delete, and set it as COOLIFY_TOKEN.')
  })
}

async function rebuild(inst: Instance, log: (line: string) => void) {
  if (!inst.url || !inst.siteUrl) throw new Error(`${inst.name} needs CONVEX_CLOUD_ORIGIN and CONVEX_SITE_ORIGIN set`)
  if (!inst.health.ok || inst.adminKeyOk !== true) throw new Error(`${inst.name} must be answering with a working admin key before a rebuild`)
  if (inst.rebuild) throw new Error(`${inst.name} already has a rebuild waiting to be finished`)
  // There is one journal. Writing over it would forget a service that still has to be removed.
  const unfinished = await readFile(journalFile(), 'utf8').then(JSON.parse).catch((error: NodeJS.ErrnoException) => (error.code === 'ENOENT' ? null : {}))
  if (unfinished) throw new Error(`An earlier rebuild${unfinished.name ? ` of ${unfinished.name}` : ''} was not cleaned up. ${unfinished.newUuid ? `Delete service ${unfinished.newUuid} in Coolify, then restart the panel.` : `Check Coolify for a leftover copy, then remove ${journalFile()} and try again.`}`)
  const s3 = s3ConfigFor(inst)
  await mayDelete()
  const startedAt = Date.now()

  const { file, project } = await backup(inst, true, log)
  const prefix = await findPrefix(inst, s3, file, startedAt)
  prefixes[inst.uuid] = prefix
  await savePrefixes()
  const usage = await folderUsage(s3, prefix)
  log(`Its storage folder is ${prefix}: ${usage.objects} objects, ${gb(usage.bytes)}.`)
  const envFile = join(cfg.dataDir, 'backups', inst.uuid, 'convex.env')
  const convexEnv = await cli(inst, project, ['env', 'list', '--include-values'])
  await writeFile(envFile, convexEnv, { mode: 0o600 })
  log(`Saved ${convexEnv.split('\n').filter(Boolean).length} Convex environment variables.`)

  const service = await coolify('GET', `/services/${inst.uuid}`)
  const destination = await destinationFor(inst.uuid, service)
  // Written before anything is stopped, so a panel restart mid-rebuild can put the old copy back.
  await saveFile(journalFile(), JSON.stringify({ name: inst.name, oldUuid: inst.uuid }))
  await coolify('POST', `/services/${inst.uuid}/stop`)
  for (let i = 0; i < 36 && (await probe(inst.url)).ok; i++) await sleep(5000)
  if ((await probe(inst.url)).ok) {
    await coolify('POST', `/services/${inst.uuid}/start`)
    await unlink(journalFile()).catch(() => {})
    throw new Error(`${inst.name} did not stop within 3 minutes. It has been started again and nothing was changed.`)
  }
  const stoppedAt = Date.now()
  log('Old copy stopped. From here, a failure puts it back.')

  let newUuid: string | undefined
  try {
    newUuid = (await coolify('POST', `/services/${inst.uuid}/clone`, { destination_uuid: destination, name: inst.name, clone_volumes: false })).uuid as string
    await saveFile(journalFile(), JSON.stringify({ name: inst.name, oldUuid: inst.uuid, newUuid }))
    const host = (url: string) => new URL(url).host
    await coolify('PATCH', `/services/${newUuid}`, {
      urls: [{ name: 'backend', url: writeRoutes(host(inst.url), host(inst.siteUrl), inst.domains, inst.otherRoutes) }],
      force_domain_override: true,
    })
    await setEnv(newUuid, envToCopy(inst))
    await coolify('POST', `/services/${newUuid}/start`)
    log(`New copy ${newUuid} created with an empty database. Waiting for it to answer.`)
    if (!(await waitUntilUp(inst.url, cfg.createWaitSeconds))) throw new Error(`The new copy did not come up within ${createWait}`)
    if (!(await checkAdminKey(inst))) throw new Error('The new copy does not accept the admin key')

    await cli(inst, project, ['import', '--replace-all', '-y', file])
    log('Data and files imported into the new copy.')
    if (convexEnv.trim()) await cli(inst, project, ['env', 'set', '--force', '--from-file', envFile])
    log('Convex environment variables restored.')
    warnSecrets(convexEnv, log)
  } catch (error) {
    log(`Failed: ${(error as Error).message}. Putting the old copy back.`)
    let left = ''
    if (newUuid)
      await coolify('DELETE', `/services/${newUuid}?delete_volumes=true&delete_configurations=true`).catch(async (refused) => {
        if (refused.coolifyStatus === 404) return
        left = `The new copy ${newUuid} could not be removed (${refused.message}) and holds the same addresses. Delete service ${newUuid} in Coolify.`
        log(left)
        await coolify('POST', `/services/${newUuid}/stop`).catch((error: Error) => log(`It could not be stopped either: ${error.message}`))
      })
    await coolify('POST', `/services/${inst.uuid}/start`)
    // The journal stays while the new copy does, so the next start of the panel tries to remove it again.
    if (!left) await unlink(journalFile()).catch(() => {})
    throw new Error(`Rebuild of ${inst.name} failed and the old copy was started again${left ? `. ${left}` : ''}`)
  }

  rebuilds.push({ name: inst.name, oldUuid: inst.uuid, newUuid, prefix, buckets: s3.buckets, stoppedAt, startedAt, bytes: usage.bytes, objects: usage.objects })
  await saveRebuilds()
  await unlink(journalFile()).catch(() => {})
  await discover().catch(() => {})
  log('The new copy has your data but no functions yet. Run "npx convex deploy" from your project now.')
  log(`Then check the app and press Finish to delete the old copy and free ${gb(usage.bytes)}. Undo puts the old copy back.`)
}

function pendingRebuild(inst: Instance): Rebuild {
  const pending = rebuilds.find((r) => r.newUuid === inst.uuid)
  if (!pending) throw Object.assign(new Error(`${inst.name} has no rebuild waiting`), { status: 400 })
  return pending
}

async function finishRebuild(inst: Instance, log: (line: string) => void) {
  const pending = pendingRebuild(inst)
  if (!inst.health.ok) throw new Error(`${inst.name} is not answering. Fix that or undo the rebuild first.`)
  const s3 = { ...s3ConfigFor(inst), buckets: pending.buckets }
  // The old copy stopped writing at stoppedAt. Anything newer means this folder is in use, so it stays.
  const usage = await folderUsage(s3, pending.prefix)
  if (usage.newest > pending.stoppedAt + 60_000) throw new Error(`Something wrote to ${pending.prefix} after the old copy stopped. Not deleting it.`)

  // Saved before asking: Coolify deletes in the background, so after a lost answer or a restart the old
  // copy can still be listed while it is on its way out, and Undo must not trust that.
  pending.finishing = true
  await saveRebuilds()
  await coolify('DELETE', `/services/${pending.oldUuid}?delete_volumes=true&delete_configurations=true`).catch(async (error) => {
    if (error.coolifyStatus === 404) return
    // A plain refusal deleted nothing.
    if (error.coolifyStatus < 500) delete pending.finishing, await saveRebuilds()
    throw error
  })
  log('Old copy and its database volume deleted.')
  // Dropped before the folder: whatever happens to that, there is no old copy to go back to.
  rebuilds = rebuilds.filter((r) => r !== pending)
  await saveRebuilds()
  delete prefixes[pending.oldUuid]
  await savePrefixes()
  const deleted = await deleteFolder(s3, pending.prefix, usage.objects, log).catch((error: Error) => {
    throw new Error(`The old copy is deleted, but its storage folder ${pending.prefix} was not fully removed: ${error.message}. Remove the rest on the Storage page.`)
  })
  log(`Deleted ${deleted} objects from ${pending.prefix}. Freed ${gb(usage.bytes)}.`)
}

async function deleteFolder(s3: S3Config, prefix: string, total: number, log: (line: string) => void) {
  let deleted = 0
  for (const bucket of s3.buckets) {
    const client = bucketClient(s3, bucket)
    let batch: Promise<unknown>[] = []
    for await (const object of listObjects(client, prefix)) {
      batch.push(client.delete(object.key))
      if (batch.length === 25) {
        await Promise.all(batch)
        deleted += batch.length
        batch = []
        if (deleted % 5000 === 0) log(`Deleted ${deleted} of ${total} objects.`)
      }
    }
    await Promise.all(batch)
    deleted += batch.length
  }
  return deleted
}

// ---- Storage: what each bucket folder holds, whose it is, and removing folders nobody uses.
type Folder = { prefix: string; bytes: number; objects: number; newest: number }
let storageScan: { at: number; folders: Folder[] } | null = null
const storageFile = () => join(cfg.dataDir, 'storage.json')

function fleetStorage() {
  return combinedStorage(fleet.values(), cfg.instanceEnv)
}

async function scanStorage(log: (line: string) => void) {
  const s3 = fleetStorage()
  const folders = new Map<string, Folder>()
  for (const bucket of s3.buckets) {
    let seen = 0
    for await (const object of listObjects(bucketClient(s3, bucket), '')) {
      const slash = object.key.indexOf('/')
      if (slash < 1) continue
      const prefix = object.key.slice(0, slash + 1)
      const folder = folders.get(prefix) ?? { prefix, bytes: 0, objects: 0, newest: 0 }
      folder.bytes += object.size
      folder.objects++
      folder.newest = Math.max(folder.newest, object.modified)
      folders.set(prefix, folder)
      seen++
    }
    log(`${bucket}: ${seen} objects.`)
  }
  storageScan = { at: Date.now(), folders: [...folders.values()].sort((a, b) => b.bytes - a.bytes) }
  await saveFile(storageFile(), JSON.stringify(storageScan))
  log(`${storageScan.folders.length} folders, ${gb(storageScan.folders.reduce((sum, folder) => sum + folder.bytes, 0))} in total.`)
}

const onDisk = (inst: Instance) => !/S3_STORAGE_|S3_ENDPOINT_URL/.test(inst.compose) && !inst.env.S3_ENDPOINT_URL

// An instance that keeps its files on local disk has no folder in the buckets to identify.
function usesBuckets(inst: Instance) {
  try {
    s3ConfigFor(inst)
    return true
  } catch {
    return false
  }
}

function storageView() {
  const owners = new Map([...fleet.values()].flatMap((inst) => (prefixes[inst.uuid] ? [[prefixes[inst.uuid], inst.name] as const] : [])))
  const waiting = new Map(rebuilds.map((pending) => [pending.prefix, pending.name] as const))
  return {
    scannedAt: storageScan?.at ?? null,
    // A folder is only called left over when every instance's own folder is known, so none is mistaken for one.
    unidentified: [...fleet.values()].filter((inst) => usesBuckets(inst) && !prefixes[inst.uuid]).map((inst) => (isStopped(inst) ? `${inst.name} (stopped)` : inst.name)),
    folders: (storageScan?.folders ?? []).map((folder) => ({
      ...folder,
      owner: (folder.prefix === TRASH ? `Trash, deleted for good after ${cfg.trashDays} days` : undefined) ?? owners.get(folder.prefix) ?? (waiting.has(folder.prefix) ? `Old copy of ${waiting.get(folder.prefix)}` : null),
      state: folder.prefix === TRASH ? 'trash' : owners.has(folder.prefix) ? 'live' : waiting.has(folder.prefix) ? 'rebuild' : 'leftover',
    })),
  }
}

async function deleteLeftover(prefix: string, log: (line: string) => void) {
  const view = storageView()
  const folder = view.folders.find((entry) => entry.prefix === prefix)
  if (!folder || folder.state !== 'leftover') throw new Error('That folder is in use or not in the last scan')
  if (view.unidentified.length) throw new Error(`The folders of ${view.unidentified.join(', ')} are not known yet, so this one cannot be ruled out. Back those instances up first. A stopped instance still owns its folder: start it once and back it up, or delete it in Coolify if it is no longer needed.`)
  const s3 = fleetStorage()
  // Checked again now, not from the scan: anything written recently means something still uses it.
  const usage = await folderUsage(s3, prefix)
  const quietFor = (Date.now() - usage.newest) / 86_400_000
  if (quietFor < cfg.storageQuietDays) throw new Error(`Something wrote to ${prefix} ${quietFor < 1 ? 'today' : `${Math.floor(quietFor)} days ago`}. Only folders untouched for ${cfg.storageQuietDays} days can be deleted.`)
  const deleted = await deleteFolder(s3, prefix, usage.objects, log)
  storageScan = storageScan && { ...storageScan, folders: storageScan.folders.filter((entry) => entry.prefix !== prefix) }
  await saveFile(storageFile(), JSON.stringify(storageScan))
  log(`Deleted ${deleted} objects from ${prefix}. Freed ${gb(usage.bytes)}.`)
}

// ---- Clone: a second instance with a copy of the data, its own secret and its own addresses.
async function cloneInstance(source: Instance, input: { name: string; apiHost: string; siteHost: string }, log: (line: string) => void) {
  if (!source.url || !source.health.ok || source.adminKeyOk !== true) throw new Error(`${source.name} must be answering with a working admin key to be cloned`)
  if (cfg.cloudflareToken) for (const hostName of [input.apiHost, input.siteHost]) await pointAtServer(hostName, recordNote(input.name), log, await dnsTarget(source))
  else log('DNS is not set up on this panel. Both addresses must already point at the server.')
  const { file, project } = await backup(source, true, log)
  const envFile = join(cfg.dataDir, 'backups', source.uuid, 'convex.env')
  const convexVars = await cli(source, project, ['env', 'list', '--include-values'])
  await writeFile(envFile, convexVars, { mode: 0o600 })

  const destination = await destinationFor(source.uuid, await coolify('GET', `/services/${source.uuid}`))
  const newUuid = (await coolify('POST', `/services/${source.uuid}/clone`, { destination_uuid: destination, name: input.name, clone_volumes: false })).uuid as string
  try {
    const cloud = `https://${input.apiHost}`
    const site = `https://${input.siteHost}`
    await coolify('PATCH', `/services/${newUuid}`, { urls: [{ name: 'backend', url: `${cloud}:3210,${site}:3211` }], force_domain_override: true })
    const env: Record<string, string> = { ...envToCopy(source), INSTANCE_SECRET: randomBytes(32).toString('hex'), CONVEX_CLOUD_ORIGIN: cloud, CONVEX_SITE_ORIGIN: site }
    if (source.env.DB_PASSWORD) {
      env.DB_PASSWORD = randomBytes(24).toString('hex')
      if (source.env.POSTGRES_URL) env.POSTGRES_URL = source.env.POSTGRES_URL.replace(source.env.DB_PASSWORD, env.DB_PASSWORD)
    }
    await setEnv(newUuid, env)
    await coolify('POST', `/services/${newUuid}/start`)
    log(`Created ${input.name} (${newUuid}) with its own secret and an empty database. Waiting for it to answer.`)
    if (!(await waitUntilUp(cloud, cfg.createWaitSeconds))) throw new Error(`The clone did not come up within ${createWait}`)
    await discover()
    const clone = fleet.get(newUuid)
    if (!clone) throw new Error('The clone does not show up in Coolify')
    await cli(clone, project, ['import', '--replace-all', '-y', file])
    if (convexVars.trim()) await cli(clone, project, ['env', 'set', '--force', '--from-file', envFile])
    log(`Data, files and ${convexVars.split('\n').filter(Boolean).length} environment variables copied from ${source.name}.`)
    warnSecrets(convexVars, log)
  } catch (error) {
    let removed = 'The half-made clone was removed'
    await coolify('DELETE', `/services/${newUuid}?delete_volumes=true&delete_configurations=true`).catch((refused) => {
      if (refused.coolifyStatus !== 404) removed = `The half-made clone ${newUuid} could not be removed (${refused.message}). Delete it in Coolify`
    })
    throw new Error(`${(error as Error).message}. ${removed}; ${source.name} was not touched.`)
  }
  log('It has no functions yet. Its Code tab links a repository or gives the exact command to run from your project.')
}

// ---- Automation: upgrade a canary first, watch it, then roll the exact tested image out in paced
// batches; restart, resize and clean on schedule. Every automatic change waits out maintenance windows.
const SIZING_MODES: SizingMode[] = ['off', 'suggest', 'auto']
let policy: Policy = { autoUpgrade: false, canary: null, soakHours: 24, quietHour: 4, restarts: [], cleanStorage: false, sizing: 'suggest', fixes: cfg.autofix, backupEvery: {} }
type Planned = { kind: string; target: string; work: (log: (line: string) => void) => Promise<void> }
let rollout: Rollout | null = null
let lastRestartDay = ''
let settings: AutomationSettings = { pacing: { batchSize: 5, batchPauseMinutes: 15, quietOnly: true }, guard: DEFAULT_GUARD }
let overrides: Overrides = emptyOverrides()
const policyFile = () => join(cfg.dataDir, 'policy.json')
const rolloutFile = () => join(cfg.dataDir, 'rollout.json')
const automationFile = () => join(cfg.dataDir, 'automation.json')
const overridesFile = () => join(cfg.dataDir, 'schedule-overrides.json')
const queueFile = () => join(cfg.dataDir, 'queue.json')
const saveRollout = () => saveFile(rolloutFile(), JSON.stringify(rollout)).catch(() => {})
const setRollout = (next: Rollout) => ((rollout = next), saveRollout())
const saveOverrides = () => saveFile(overridesFile(), JSON.stringify(overrides, null, 2)).catch(() => {})
const short = (commit: string) => commit.slice(0, 10) || 'unknown'
const inQuietHour = () => new Date().getUTCHours() === policy.quietHour

async function loadAutomation() {
  const saved = JSON.parse(await readFile(automationFile(), 'utf8').catch(() => '{}')) as Partial<AutomationSettings>
  settings = { pacing: { ...settings.pacing, ...saved.pacing }, guard: { ...settings.guard, ...saved.guard } }
  overrides = { ...emptyOverrides(), ...JSON.parse(await readFile(overridesFile(), 'utf8').catch(() => '{}')) }
  queue.load(JSON.parse(await readFile(queueFile(), 'utf8').catch(() => '[]')))
  await loadMaintenance(join(cfg.dataDir, 'maintenance.json'))
}

async function runUpgrade(targets: Instance[], tag: string, options: { backup: boolean; includeFiles: boolean; pulled: boolean }, log: (line: string) => void) {
  // One at a time, stopping at the first failure, so a bad release only reaches the first instance.
  if (await canPull()) {
    const repos = new Set(targets.map(repoOf))
    log('Downloading the image before any instance restarts.')
    for (const repo of repos) await pullImage(`${repo}:${tag}`, log)
    options.pulled = true
  } else log('The panel has no Docker access, so each instance downloads the image while it is stopped.')
  const skipped: string[] = []
  for (const inst of targets) {
    const reason = isStopped(inst) ? 'it is stopped in Coolify' : !inst.url ? 'it has no address' : options.backup && !inst.secret ? 'it has no INSTANCE_SECRET in Coolify, so it cannot be backed up' : ''
    if (reason && (targets.length > 1 || isStopped(inst))) {
      skipped.push(inst.name)
      log(`${inst.name}: skipped because ${reason}.`)
    } else await upgrade(inst, tag, options, log)
  }
  if (skipped.length) log(`Upgraded ${targets.length - skipped.length} of ${targets.length}. Skipped: ${skipped.join(', ')}.`)
}

// The image under test gets a local tag derived from its id. Only the panel writes such tags, so every
// later instance gets byte-for-byte what the canary ran, even after `latest` moves on.
async function testImage(commit: string, repo: string, log: (line: string) => void): Promise<Tested> {
  log(`A newer image is out: commit ${short(commit)}. Downloading it.`)
  await pullImage(`${repo}:latest`, log)
  const image = await describeImage(`${repo}:latest`, repo)
  if (!image) throw new Error('The downloaded image could not be read back from Docker')
  if (image.commit && image.commit !== commit) log(`latest already moved on to commit ${short(image.commit)}. That image is the one tested and rolled out.`)
  await keepImage(image)
  return { imageId: image.imageId, repo, ref: image.ref, commit: image.commit, digest: image.digest, built: image.built }
}

async function ensureTested(inst: Instance, tested: Tested, log: (line: string) => void) {
  const repo = repoOf(inst)
  if (!(await docker('GET', `/images/${tested.imageId}/json`))) {
    const source = tested.digest ?? (tested.commit ? `${tested.repo}:${tested.commit}` : null)
    if (!source) throw new Error('The tested image was cleaned off the server and cannot be downloaded again')
    log('The tested image was cleaned off the server. Downloading it again.')
    await pullImage(source, log)
  }
  await docker('POST', `/images/${tested.imageId}/tag?repo=${encodeURIComponent(repo)}&tag=${tested.ref}`).catch(() => null)
  const check = await describeImage(`${repo}:${tested.ref}`, repo)
  if (check?.imageId !== tested.imageId) throw new Error(`${inst.name}: the image on hand is not the exact one the canary ran, so nothing was changed`)
}

async function upgradeTested(inst: Instance, tested: Tested, watchMinutes: number, log: (line: string) => void) {
  await ensureTested(inst, tested, log)
  const baseline = inst.history.filter((value) => value >= 0).slice(-30)
  const previous = (await runningImage(inst).catch(() => null))?.imageId ?? null
  await upgrade(inst, tested.ref, { backup: true, includeFiles: true, pulled: true }, log)
  if (!rollout) return
  rollout.upgraded = [...new Set([...(rollout.upgraded ?? []), inst.uuid])]
  rollout.watch = { ...rollout.watch, [inst.uuid]: { baseline, samples: [], since: Date.now(), until: Date.now() + watchMinutes * 60_000, previous, lastAt: Date.now(), tag: inst.tag } }
  await saveRollout()
}

const watchVerdict = (watch: Watch) => assess(watch.baseline, watch.samples, settings.guard)

// Runs on every check, not just in the quiet hour, so a canary that degrades at 3 pm is caught at 3 pm.
function watchRollout() {
  if (!rollout?.watch || (rollout.state !== 'soaking' && rollout.state !== 'rolling')) return
  const now = Date.now()
  let dirty = false
  for (const [uuid, watch] of Object.entries(rollout.watch)) {
    const inst = fleet.get(uuid)
    // Past its window a watch still collects until it has enough checks to judge.
    if (!inst || (now > watch.until && watchVerdict(watch).verdict !== 'wait') || inMaintenance(uuid) || inst.health.checkedAt <= watch.lastAt) continue
    // The tag moves only when the panel upgrades, rolls back or pins it; image details can lag a restart.
    if (watch.tag && inst.tag !== watch.tag && !(rollout.tested && inst.tag === rollout.tested.commit)) return haltRollout(inst, `it was moved off commit ${short(rollout.tested?.commit ?? '')}`, false)
    watch.samples.push(inst.health.ok ? (inst.health.latencyMs ?? 0) : -1)
    if (watch.samples.length > 5000) watch.samples.shift()
    watch.lastAt = inst.health.checkedAt
    dirty = true
    const verdict = watchVerdict(watch)
    if (verdict.verdict === 'breach') return haltRollout(inst, verdict.reason, settings.guard.autoRollback)
  }
  if (dirty) saveRollout()
}

function haltRollout(inst: Instance, reason: string, rollBack: boolean) {
  if (!rollout) return
  const previous = rollout.watch?.[inst.uuid]?.previous ?? null
  const back = rollBack && previous && rollout.tested ? previous : null
  const prior = rollout.rollback
  const rollback: RolloutRollback | undefined = back
    ? { whole: prior?.whole ?? false, by: prior?.by ?? null, items: prior?.items ?? [], waiting: [...(prior?.waiting ?? []).filter((entry) => entry.uuid !== inst.uuid), { uuid: inst.uuid, imageId: back }], settled: false }
    : prior
  setRollout({ ...rollout, state: 'halted', note: `${inst.name}: ${reason}`, rollback })
  if (back) releaseRollbacks()
  const how = !back ? 'The other instances were not upgraded.' : inMaintenance(inst.uuid) ? 'It goes back to the image it ran before when its maintenance window ends.' : 'Rolling it back to the image it ran before.'
  record('error', inst.name, `Rollout of commit ${short(rollout.commit)} stopped: ${reason}. ${how}`)
}

const rollbackBatch = () => `rollout-${rollout?.commit.slice(0, 10) ?? ''}`

// Automatic rollbacks wait out maintenance windows like every other automatic change.
function releaseRollbacks() {
  const pending = rollout?.rollback
  const tested = rollout?.tested
  if (!pending?.waiting.length || !tested) return
  const waiting: RolloutRollback['waiting'] = []
  for (const entry of pending.waiting) {
    const inst = fleet.get(entry.uuid)
    if (!inst) {
      if (lastDiscoveryError) waiting.push(entry)
      continue
    }
    if (inMaintenance(entry.uuid)) {
      waiting.push(entry)
      continue
    }
    const item = enqueue({ action: 'rollback', target: inst.name, params: { uuid: entry.uuid, imageId: entry.imageId, expect: tested.imageId }, priority: 10, maxAttempts: 2, batch: rollbackBatch() })
    if (!pending.items.includes(item.id)) pending.items.push(item.id)
  }
  pending.waiting = waiting
  saveRollout()
}

// A rollback job that found its instance in a window goes back to waiting instead of being dropped.
function deferRollback(item: QueueItem) {
  const pending = rollout?.rollback
  if (!pending || rollout?.tested?.imageId !== item.params.expect) return
  pending.items = pending.items.filter((id) => id !== item.id)
  if (!pending.waiting.some((entry) => entry.uuid === item.params.uuid)) pending.waiting.push({ uuid: String(item.params.uuid), imageId: String(item.params.imageId) })
  pending.settled = false
  saveRollout()
}

function rollbackProgress(pending: RolloutRollback) {
  const items = pending.items.flatMap((id) => queue.list().find((item) => item.id === id) ?? [])
  return {
    pending: pending.waiting.length + items.filter((item) => item.status === 'queued' || item.status === 'running').length,
    done: items.filter((item) => item.status === 'done').length,
    failed: items.filter((item) => item.status === 'failed' || item.status === 'skipped' || item.status === 'cancelled'),
  }
}

const rollbackPending = () => Boolean(rollout?.rollback && !rollout.rollback.settled && rollbackProgress(rollout.rollback).pending)

// The note says "rolled back" only once every rollback job has actually finished.
function settleRollback() {
  const pending = rollout?.rollback
  if (!rollout || !pending || pending.settled) return
  const { pending: open, done, failed } = rollbackProgress(pending)
  if (open) return
  pending.settled = true
  const who = pending.by ? ` by ${pending.by}` : ''
  const failures = failed.map((item) => `${item.target}: ${item.note ?? item.status}`).join('; ')
  if (pending.whole) rollout.note = failed.length ? `Rollback${who} did not finish. ${done} rolled back. ${failures}` : `Rolled back${who}`
  else if (failed.length) rollout.note = `${rollout.note}. Automatic rollback did not finish: ${failures}`
  saveRollout()
  if (pending.whole || failed.length) record(failed.length ? 'error' : 'info', 'Fleet', `Rollback of commit ${short(rollout.commit)}${who}: ${done} instance${done === 1 ? '' : 's'} rolled back${failed.length ? `, not done: ${failures}` : ''}.`)
}

const rolloutActive = () => rollout?.state === 'soaking' || rollout?.state === 'rolling'

function rolloutStart(force: boolean): Planned | null {
  if (!policy.autoUpgrade || !latest || rollout?.commit === latest.commit) return null
  // A newer image waits for the running rollout and any rollback it queued; it never replaces them mid-way.
  if (rolloutActive() || rollbackPending()) return null
  if (!force && !regularDue('upgrade', policy.quietHour, overrides, Date.now())) return null
  const commit = latest.commit
  // An instance pinned by a rollback was put there on purpose and is left for a person to move.
  const behind = [...fleet.values()].filter((inst) => inst.updateAvailable && !held.has(inst.uuid) && !isStopped(inst)).sort((a, b) => a.name.localeCompare(b.name))
  if (!behind.length) return null
  const canary = policy.canary ? fleet.get(policy.canary) : undefined
  // A configured canary that is gone fails closed: no other instance stands in for it.
  if (policy.canary && !canary) return null
  if (canary && !behind.includes(canary)) {
    if (canary.image?.commit !== commit) {
      setRollout({ commit, state: 'halted', canaryAt: Date.now(), note: `${canary.name} is pinned to an older image` })
      return null
    }
    return adoptCanary(canary, commit)
  }
  const first = canary ?? behind.find((inst) => !automationPaused(inst.uuid) && inst.secret && inst.url)
  if (!first || automationPaused(first.uuid)) return null
  return {
    kind: canary ? 'Automatic upgrade of the canary' : 'Automatic upgrade',
    target: first.name,
    work: async (log) => {
      if (rolloutActive() || rollbackPending()) throw new Error(`The rollout of commit ${short(rollout!.commit)} or its rollback is still under way. Nothing was changed.`)
      const tested = await testImage(commit, repoOf(first), log)
      // Named after what was actually tested, which can be newer than the commit that started it.
      setRollout({ commit: tested.commit || commit, state: canary ? 'soaking' : 'rolling', canaryAt: Date.now(), note: '', tested, upgraded: [], watch: {}, nextBatchAt: 0 })
      try {
        await upgradeTested(first, tested, canary ? Math.max(policy.soakHours * 60, settings.guard.watchMinutes) : settings.guard.watchMinutes, log)
      } catch (error) {
        setRollout({ ...rollout!, state: 'failed', note: (error as Error).message })
        throw new Error(`${(error as Error).message}. Automatic upgrades to this image are stopped; the next image will be tried.`)
      }
      rollout!.canaryAt = Date.now()
      rollout!.nextBatchAt = Date.now() + settings.pacing.batchPauseMinutes * 60_000
      await saveRollout()
      log(canary ? `The other instances follow in ${policy.soakHours} hours if ${first.name} stays within the limits.` : `The rest follow in batches of ${settings.pacing.batchSize} while ${first.name} stays within the limits.`)
    },
  }
}

// The canary already runs the new image (upgraded by hand, or a rollout from before this version): it is the test.
function adoptCanary(canary: Instance, commit: string): Planned {
  return {
    kind: 'Start rollout',
    target: canary.name,
    work: async (log) => {
      const image = await runningImage(canary)
      if (!image) throw new Error(`Could not read which image ${canary.name} runs`)
      if (image.commit !== commit) {
        setRollout({ commit, state: 'halted', canaryAt: Date.now(), note: `${canary.name} runs ${label(image)}, not the new image` })
        throw new Error(`${canary.name} does not run commit ${short(commit)}, so there is nothing to soak`)
      }
      await keepImage(image)
      const tested = { imageId: image.imageId, repo: image.repo, ref: image.ref, commit: image.commit, digest: image.digest, built: image.built }
      const canaryAt = rollout?.commit === commit ? rollout.canaryAt : Date.now()
      const watch: Watch = { baseline: [], samples: [], since: Date.now(), until: canaryAt + policy.soakHours * 3_600_000, previous: null, lastAt: Date.now(), tag: canary.tag }
      setRollout({ commit, state: 'soaking', canaryAt, note: '', tested, upgraded: [canary.uuid], watch: { [canary.uuid]: watch } })
      log(`${canary.name} already runs ${label(image)}. It is watched for ${policy.soakHours} hours before the others follow.`)
    },
  }
}

// A watch still judging blocks the rollout. Its instance leaving the fleet does not count as passing.
function watchesBlock(): 'wait' | 'missing' | null {
  let result: 'wait' | null = null
  for (const [uuid, watch] of Object.entries(rollout?.watch ?? {})) {
    if (watchVerdict(watch).verdict !== 'wait') continue
    if (!fleet.has(uuid)) {
      if (lastDiscoveryError) return 'wait'
      haltRollout({ uuid, name: uuid } as Instance, 'it is no longer in the fleet, so its watch cannot finish', false)
      return 'missing'
    }
    result = 'wait'
  }
  return result
}

function rolloutStep(force: boolean): Planned | null {
  if (!policy.autoUpgrade || !rollout) return null
  const canary = policy.canary ? fleet.get(policy.canary) : undefined
  if ((rollout.state === 'soaking' || rollout.state === 'rolling') && !rollout.tested) return canary ? adoptCanary(canary, rollout.commit) : null
  if (rollout.state === 'soaking') {
    if (Date.now() - rollout.canaryAt < policy.soakHours * 3_600_000) return null
    if (!Object.keys(rollout.watch ?? {}).length) {
      setRollout({ ...rollout, state: 'halted', note: 'Nothing was watched during the soak, so nothing proved the image' })
      return null
    }
    if (watchesBlock()) return null
    setRollout({ ...rollout, state: 'rolling', nextBatchAt: 0, note: '' })
    record('info', canary?.name ?? 'Fleet', `Stayed within the limits on commit ${short(rollout.commit)} for ${policy.soakHours} hours. The other instances follow.`)
  }
  if (rollout.state !== 'rolling') return null
  if (!force && (Date.now() < (rollout.nextBatchAt ?? 0) || (settings.pacing.quietOnly && !inQuietHour()) || overrides.skips.includes(keyOf('upgrade', Date.now())))) return null
  // The previous batch proves itself before the next one starts.
  if (watchesBlock()) return null
  const tested = rollout.tested!
  const done = new Set(rollout.upgraded ?? [])
  // Only instances on an older build: one already moved past the tested image is never taken back.
  const left = [...fleet.values()].filter((inst) => !done.has(inst.uuid) && !held.has(inst.uuid) && !isStopped(inst) && inst.url && inst.secret && inst.image && inst.image.commit !== tested.commit && (!tested.built || inst.image.built < tested.built)).sort((a, b) => a.name.localeCompare(b.name))
  if (!left.length) {
    // Watches stay: each keeps the image its instance ran before, which "Roll back this rollout" needs.
    setRollout({ ...rollout, state: 'done', note: '' })
    record('info', 'Fleet', `Commit ${short(rollout.commit)} reached every instance automation may upgrade.`)
    return null
  }
  const batch = left.filter((inst) => !automationPaused(inst.uuid)).slice(0, settings.pacing.batchSize)
  if (!batch.length) return null
  return {
    kind: 'Automatic upgrade',
    target: batch.length === 1 ? batch[0].name : `${batch.length} instances`,
    work: async (log) => {
      log(`Batch of ${batch.length}, ${left.length - batch.length} left after it. Exact image: ${label({ built: '', ...tested, since: 0 } as Deploy)}.`)
      for (const inst of batch) {
        if (rollout?.state !== 'rolling') return log('The rollout was stopped. The rest of this batch was left alone.')
        if (automationPaused(inst.uuid)) {
          log(`${inst.name}: entered a maintenance window. Left for a later batch.`)
          continue
        }
        try {
          await upgradeTested(inst, tested, settings.guard.watchMinutes, log)
        } catch (error) {
          setRollout({ ...rollout!, state: 'halted', note: `${inst.name}: ${(error as Error).message}` })
          throw error
        }
      }
      if (rollout) setRollout({ ...rollout, nextBatchAt: Date.now() + settings.pacing.batchPauseMinutes * 60_000 })
      log(`Next batch after ${settings.pacing.batchPauseMinutes} minutes if these stay within the limits.`)
    },
  }
}

function restartPlan(force: boolean): Planned | null {
  const today = new Date().toISOString().slice(0, 10)
  const targets = policy.restarts.flatMap((uuid) => fleet.get(uuid) ?? []).filter((inst) => !isStopped(inst) && !automationPaused(inst.uuid))
  if (!targets.length || (lastRestartDay === today && !force)) return null
  lastRestartDay = today
  return {
    kind: 'Scheduled restart',
    target: targets.length === 1 ? targets[0].name : `${targets.length} instances`,
    work: async (log) => {
      const failed: string[] = []
      for (const inst of targets) {
        if (automationPaused(inst.uuid)) {
          log(`${inst.name}: skipped, it is in a maintenance window.`)
          continue
        }
        await power.onItsOwn(() => restartPinned(inst, log))
        if (inst.url && !(await waitUntilUp(inst.url, cfg.upgradeWaitSeconds))) failed.push(inst.name)
        else log(`${inst.name}: restarted and answering.`)
      }
      if (failed.length) throw new Error(`Not answering after its restart: ${failed.join(', ')}`)
    },
  }
}

function taskPlan(task: TaskId, force: boolean, key?: string): Planned | null {
  if (task === 'backup') return nightlyBackupPlan(key ? 'moved' : 'manual', key ?? `backup@manual-${Date.now()}`)
  if (task === 'upgrade') return rolloutStep(force) ?? rolloutStart(force)
  if (task === 'restart') return restartPlan(force)
  if (task === 'resize') return quietResize(force)
  return storagePlan(force)
}

function taskBlocked(task: TaskId): string | null {
  if (task === 'backup') return fleet.size ? null : 'There are no instances'
  if (task === 'upgrade') return !policy.autoUpgrade ? 'Automatic upgrades are off' : !latest ? 'No newer image is known yet' : null
  if (task === 'restart') return policy.restarts.length ? null : 'No instance is set to restart nightly'
  if (task === 'resize') return [...fleet.values()].some((inst) => inst.sizing?.mode === 'auto') ? null : 'No instance sizes itself automatically'
  return policy.cleanStorage ? null : 'Storage cleanup is off'
}

function automation() {
  watchRollout()
  releaseRollbacks()
  settleRollback()
  const now = Date.now()
  const moves = dueMoves(overrides, now)
  for (const move of moves) {
    overrides = consume(overrides, move.key)
    enqueue({ action: 'task', target: TASK_LABEL[move.task], params: { task: move.task, key: move.key }, priority: 5 })
  }
  const pruned = prune(overrides, now)
  if (moves.length || pruned.skips.length !== overrides.skips.length || pruned.moves.length !== overrides.moves.length) {
    overrides = pruned
    saveOverrides()
  }
  if (!lastDiscoveryError && fleet.size) pruneWindows((uuid) => fleet.has(uuid) || Boolean(migrations.involving(uuid))).catch(() => {})
  queue.pump().catch((error: Error) => console.error('queue', error.message))
  if (busyWith()) return
  // A rollout already under way paces itself; everything else starts in the quiet hour.
  const step = rolloutStep(false)
  if (step) return void startJob(step.kind, step.target, step.work)
  if (!inQuietHour()) return
  const due = (task: TaskId) => regularDue(task, policy.quietHour, overrides, now)
  const plan = rolloutStart(false) ?? (due('restart') ? restartPlan(false) : null) ?? (due('resize') ? quietResize() : null) ?? (due('storage') ? storagePlan(false) : null)
  if (plan) startJob(plan.kind, plan.target, plan.work)
}

// ---- Job queue: bulk operations and "run now" wait their turn here and are checked again right
// before each attempt, so nothing runs on an instance that changed while it waited.
const enqueue = (input: Parameters<typeof queue.enqueue>[0]) => {
  const item = queue.enqueue(input)
  queue.pump().catch(() => {})
  return item
}
const queue = createQueue({
  handlers: queueHandlers(),
  launch: (kind, target, work, item) => {
    const scope = item.action === 'task' ? undefined : [String(item.params.uuid)]
    if (blockingJob(jobs, scope)) return null
    return new Promise<void>((resolve, reject) => {
      startJob(kind, target, async (log) => {
        try {
          await work(log)
          resolve()
        } catch (error) {
          reject(error)
          throw error
        }
      }, scope)
    })
  },
  save: (items) => {
    // Persist the bounded queue before launching work. A restart must not replay an in-flight mutation.
    const file = queueFile()
    writeFileSync(file + '.tmp', JSON.stringify(items), { mode: 0o600, flush: true })
    renameSync(file + '.tmp', file)
  },
  onChange: () => (settleRollback(), changed()),
})

function queueHandlers(): Partial<Record<QueueAction, Handler>> {
  const target = (item: QueueItem) => fleet.get(String(item.params.uuid))
  const common = (item: QueueItem) => {
    const inst = target(item)
    return !inst ? 'The instance is gone' : isStopped(inst) ? 'It is stopped in Coolify' : inst.rebuild ? 'It is being rebuilt' : moveGuard(inst)
  }
  const notAgain = (error: Error) => !/already|no longer|not the exact|cannot be downloaded|left alone/i.test(error.message)
  return {
    restart: {
      kind: () => 'Restart',
      validate: (item) => common(item) ?? (!target(item)!.url ? 'It has no address to check' : null),
      run: async (item, log) => {
        const inst = target(item)!
        await restartPinned(inst, log)
        if (!(await waitUntilUp(inst.url!, cfg.upgradeWaitSeconds))) throw new Error(`${inst.name} is not answering after its restart`)
        log(`${inst.name}: restarted and answering.`)
      },
    },
    backup: {
      kind: () => 'Backup',
      validate: (item) => common(item) ?? (!target(item)!.secret ? 'It has no INSTANCE_SECRET in Coolify' : !target(item)!.health.ok ? 'It is not answering' : null),
      run: async (item, log) => void (await backup(target(item)!, item.params.includeFiles !== false, log)),
    },
    upgrade: {
      kind: () => 'Upgrade',
      validate: (item) => {
        const inst = target(item)
        const tag = String(item.params.tag ?? '')
        return common(item) ?? (!/^[\w.-]{1,128}$/.test(tag) ? 'Not an image tag' : !inst!.url ? 'It has no address to check' : !inst!.secret ? 'It has no INSTANCE_SECRET, so it cannot be backed up first' : tag !== 'latest' && inst!.tag === tag ? `It already runs ${tag}` : null)
      },
      run: async (item, log) => {
        try {
          await runUpgrade([target(item)!], String(item.params.tag), { backup: true, includeFiles: true, pulled: false }, log)
        } catch (error) {
          // A release that broke one instance is not pushed onto the rest of the batch.
          const stopped = item.batch ? queue.cancelBatch(item.batch) : 0
          if (stopped) log(`Cancelled the ${stopped} upgrade${stopped === 1 ? '' : 's'} still waiting in this batch.`)
          throw error
        }
      },
      retryable: () => false,
    },
    resize: {
      kind: () => 'Resize',
      validate: (item) => common(item) ?? (!target(item)!.sizing?.plan ? 'Its sizing has nothing to change any more' : null),
      run: (item, log) => resize(target(item)!, target(item)!.sizing!.plan!, log, false),
      retryable: () => false,
    },
    rollback: {
      kind: () => 'Rollback',
      validate: async (item) => {
        const inst = target(item)
        if (!inst) return 'The instance is gone'
        if (!(await canPull())) return 'Rollback needs Docker access'
        if (!deploys[inst.uuid]?.some((entry) => entry.imageId === item.params.imageId)) return 'That image is not in its history'
        if (typeof item.params.expect !== 'string') return 'It does not say which image it replaces, so it was left alone'
        const running = await runningImage(inst).catch(() => null)
        if (running?.imageId === item.params.imageId) return 'It already runs that image'
        if (running?.imageId !== item.params.expect) return movedOffTested(inst, running)
        if (!item.by && inMaintenance(inst.uuid)) {
          deferRollback(item)
          return 'It is in a maintenance window. It is rolled back when the window ends.'
        }
        return null
      },
      // Never withoutSafetyBackup: an instance that is not answering stays put until a person decides.
      run: (item, log) => rollback(target(item)!, String(item.params.imageId), false, log, false, String(item.params.expect)),
      retryable: notAgain,
    },
    task: {
      kind: (item) => TASK_LABEL[item.params.task as TaskId] ?? 'Automation',
      validate: (item) => (TASKS.includes(item.params.task as TaskId) ? taskBlocked(item.params.task as TaskId) : 'Unknown automation'),
      run: async (item, log) => {
        const plan = taskPlan(item.params.task as TaskId, true, typeof item.params.key === 'string' ? item.params.key : undefined)
        if (!plan) return log('Nothing to do right now.')
        log(`${plan.kind}: ${plan.target}`)
        await plan.work(log)
      },
      retryable: () => false,
    },
  }
}

function taskPlans(): TaskPlan[] {
  const now = Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const tomorrow = Date.parse(today) + 86_400_000
  const autoSizing = [...fleet.values()].some((inst) => (inst.sizing?.mode ?? sizingMode(inst.uuid)) === 'auto')
  const canaryGone = policy.autoUpgrade && policy.canary && !fleet.has(policy.canary) && !rolloutActive() ? `Waiting: the canary ${policy.canary} is not in the fleet` : null
  const upgradeNote = canaryGone ?? (!rollout ? null : rollout.state === 'soaking' ? `Commit ${short(rollout.commit)} is soaking on the canary` : rollout.state === 'rolling' ? `Rolling out commit ${short(rollout.commit)}` : rollout.state === 'halted' || rollout.state === 'failed' ? `Stopped: ${rollout.note}` : null)
  return [
    { task: 'backup', hour: cfg.backupHour < 0 ? null : cfg.backupHour, earliest: lastNightly === today ? tomorrow : undefined },
    { task: 'upgrade', hour: policy.autoUpgrade ? policy.quietHour : null, note: upgradeNote },
    { task: 'restart', hour: policy.restarts.length ? policy.quietHour : null, earliest: lastRestartDay === today ? tomorrow : undefined, note: policy.restarts.flatMap((uuid) => fleet.get(uuid)?.name ?? []).join(', ') || null },
    { task: 'resize', hour: autoSizing ? policy.quietHour : null, earliest: lastQuietResize === today ? tomorrow : undefined },
    { task: 'storage', hour: policy.cleanStorage ? policy.quietHour : null, earliest: lastStorageClean + (cfg.cleanEveryDays - 0.5) * 86_400_000, once: true },
  ]
}

function pausedAt(task: TaskId, at: number): string[] {
  const scope = task === 'upgrade' ? [...fleet.values()] : task === 'restart' ? policy.restarts.flatMap((uuid) => fleet.get(uuid) ?? []) : task === 'resize' ? [...fleet.values()].filter((inst) => inst.sizing?.mode === 'auto') : []
  return scope.filter((inst) => inMaintenance(inst.uuid, at)).map((inst) => inst.name)
}

function rolloutView() {
  if (!rollout) return null
  const { watch, rollback: pending, ...rest } = rollout
  const progress = pending && rollbackProgress(pending)
  return {
    ...rest,
    rollback: pending && progress ? { whole: pending.whole, by: pending.by, pending: progress.pending, done: progress.done, failed: progress.failed.length } : null,
    watch: Object.entries(watch ?? {}).map(([uuid, entry]) => ({ uuid, name: fleet.get(uuid)?.name ?? uuid, since: entry.since, until: entry.until, samples: entry.samples.length, hasPrevious: Boolean(entry.previous), ...watchVerdict(entry) })),
  }
}

function scheduleView() {
  const now = Date.now()
  return {
    now,
    quietHour: policy.quietHour,
    occurrences: upcoming(taskPlans(), overrides, now, pausedAt),
    labels: TASK_LABEL,
    windows: listWindows().map((window) => ({ ...window, name: fleet.get(window.uuid)?.name ?? window.uuid, active: activeWindow(window.uuid, now)?.id === window.id })),
    maintenance: [...fleet.values()].filter((inst) => inMaintenance(inst.uuid, now)).map((inst) => inst.uuid),
    queue: queue.list().slice(-50).reverse(),
    rollout: rolloutView(),
    settings,
    autoUpgrade: policy.autoUpgrade,
    canary: policy.canary,
    soakHours: policy.soakHours,
  }
}

function parsePacing(body: any, current: RolloutPacing): RolloutPacing {
  const next = {
    batchSize: body?.batchSize === undefined ? current.batchSize : Number(body.batchSize),
    batchPauseMinutes: body?.batchPauseMinutes === undefined ? current.batchPauseMinutes : Number(body.batchPauseMinutes),
    quietOnly: typeof body?.quietOnly === 'boolean' ? body.quietOnly : current.quietOnly,
  }
  if (!Number.isInteger(next.batchSize) || next.batchSize < 1 || next.batchSize > 50) throw Object.assign(new Error('A batch is 1 to 50 instances'), { status: 400 })
  if (!Number.isInteger(next.batchPauseMinutes) || next.batchPauseMinutes < 0 || next.batchPauseMinutes > 1440) throw Object.assign(new Error('The pause between batches is 0 to 1440 minutes'), { status: 400 })
  return next
}

const BULK: QueueAction[] = ['restart', 'backup', 'upgrade', 'resize']
const ATTEMPTS: Partial<Record<QueueAction, number>> = { restart: 2, backup: 3, upgrade: 1, resize: 1 }

async function automationApi(method: string, resource: string | undefined, id: string | undefined, action: string | undefined, body: any): Promise<Response | null> {
  const by = actorStore.getStore() || null
  const who = by ? ` by ${by}` : ''
  if (resource === 'schedule' && !id && method === 'GET') return json(scheduleView())
  if (resource === 'schedule' && method === 'POST') {
    const task = body.task as TaskId
    const key = String(body.key ?? '')
    if (id === 'run') {
      if (!TASKS.includes(task)) return json({ error: 'Unknown automation' }, 400)
      const blocked = taskBlocked(task)
      if (blocked) return json({ error: blocked }, 400)
      const item = enqueue({ action: 'task', target: TASK_LABEL[task], params: { task }, priority: 5, by })
      await record('info', 'Fleet', `${TASK_LABEL[task]} queued to run now${who}.`)
      return json({ item }, 202)
    }
    if (!/^(backup|upgrade|restart|resize|storage)@\d{4}-\d{2}-\d{2}$/.test(key)) return json({ error: 'No such occurrence' }, 400)
    const name = TASK_LABEL[key.split('@')[0] as TaskId]
    if (id === 'skip') overrides = skip(overrides, key)
    else if (id === 'unskip') overrides = unskip(overrides, key)
    else if (id === 'reschedule') overrides = reschedule(overrides, key.split('@')[0] as TaskId, key, Number(body.at), Date.now())
    else return json({ error: 'Not found' }, 404)
    await saveOverrides()
    const when = id === 'reschedule' ? ` to ${new Date(Number(body.at)).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''
    await record('info', 'Fleet', `${name} on ${key.split('@')[1]} ${id === 'skip' ? 'will be skipped' : id === 'unskip' ? 'runs as planned again' : 'moved'}${when}${who}.`)
    changed()
    return json(scheduleView())
  }

  if (resource === 'automation' && !id && method === 'GET') return json({ settings, rollout: rolloutView() })
  if (resource === 'automation' && id === 'settings' && method === 'POST') {
    settings = { pacing: parsePacing(body.pacing, settings.pacing), guard: parseGuard(body.guard, settings.guard) }
    await saveFile(automationFile(), JSON.stringify(settings, null, 2))
    await record('info', 'Fleet', `Rollout pacing and limits changed${who}.`)
    return json({ settings })
  }

  if (resource === 'rollout' && method === 'POST') {
    if (!rollout) return json({ error: 'No rollout yet' }, 400)
    if (id === 'halt') {
      if (rollout.state !== 'soaking' && rollout.state !== 'rolling') return json({ error: 'The rollout is not running' }, 400)
      setRollout({ ...rollout, state: 'halted', note: `Stopped${who}` })
    } else if (id === 'resume') {
      if (rollout.state !== 'halted') return json({ error: 'Only a stopped rollout can resume' }, 400)
      if (!rollout.tested) return json({ error: 'This rollout has no tested image to continue with' }, 400)
      if (rollbackPending()) return json({ error: 'A rollback from this rollout is still waiting or running. Resume after it finishes.' }, 409)
      if (rollout.rollback?.whole) return json({ error: 'This rollout was rolled back. Upgrade by hand, or wait for the next image.' }, 409)
      if (lastDiscoveryError) return json({ error: 'Coolify cannot be reached, so the watched instances cannot be checked' }, 409)
      // Resuming is the person's call to drop watches whose instance left the fleet; they never pass on their own.
      const gone = Object.keys(rollout.watch ?? {}).filter((uuid) => !fleet.has(uuid))
      const watch = Object.fromEntries(Object.entries(rollout.watch ?? {}).filter(([uuid]) => fleet.has(uuid)).map(([uuid, entry]) => [uuid, { ...entry, samples: [], until: Math.max(entry.until, Date.now() + settings.guard.watchMinutes * 60_000), lastAt: Date.now() }]))
      setRollout({ ...rollout, state: 'rolling', note: '', watch, nextBatchAt: Date.now() })
      if (gone.length) await record('warn', 'Fleet', `Stopped watching ${gone.join(', ')}, no longer in the fleet${who}.`)
    } else if (id === 'next') {
      if (rollout.state !== 'rolling') return json({ error: 'The rollout is not between batches' }, 400)
      const item = enqueue({ action: 'task', target: TASK_LABEL.upgrade, params: { task: 'upgrade' }, priority: 5, by })
      return json({ item }, 202)
    } else if (id === 'rollback') {
      const tested = rollout.tested
      if (!tested) return json({ error: 'This rollout has no tested image, so there is nothing to roll back from' }, 400)
      if (rollout.rollback?.whole && !rollout.rollback.settled) return json({ error: 'This rollout is already being rolled back' }, 409)
      const prior = rollout.rollback
      // Each job checks again, right before it changes anything, that its instance still runs the tested image.
      const items = (rollout.upgraded ?? []).flatMap((uuid) => {
        const inst = fleet.get(uuid)
        const previous = rollout!.watch?.[uuid]?.previous
        return inst && previous ? [enqueue({ action: 'rollback', target: inst.name, params: { uuid, imageId: previous, expect: tested.imageId }, priority: 10, maxAttempts: 2, by, batch: rollbackBatch() })] : []
      })
      if (!items.length) return json({ error: 'No upgraded instance has a known previous image to return to' }, 400)
      const queued = new Set(items.map((item) => String(item.params.uuid)))
      const rollback: RolloutRollback = { whole: true, by, items: [...new Set([...(prior?.items ?? []), ...items.map((item) => item.id)])], waiting: (prior?.waiting ?? []).filter((entry) => !queued.has(entry.uuid)), settled: false }
      setRollout({ ...rollout, state: 'halted', note: `Rolling back${who}`, rollback })
      await record('warn', 'Fleet', `Rollback of commit ${short(rollout.commit)} queued for ${items.length} instance${items.length === 1 ? '' : 's'}${who}.`)
      settleRollback()
      return json({ items }, 202)
    } else return json({ error: 'Not found' }, 404)
    await record('info', 'Fleet', `Rollout of commit ${short(rollout.commit)} ${id === 'halt' ? 'stopped' : 'resumed'}${who}.`)
    return json({ rollout: rolloutView() })
  }

  if (resource === 'maintenance' && !id && method === 'POST') {
    const inst = instanceOr404(String(body.uuid ?? ''))
    const window = await addWindow(parseWindow(body, inst.uuid))
    await record('info', inst.name, `Maintenance window "${window.label}" added${who}. Alerts, restarts, upgrades and resizing pause during it.`)
    inst.issues = issuesFor(inst)
    changed()
    return json({ window }, 201)
  }
  if (resource === 'maintenance' && id && method === 'DELETE') {
    const window = listWindows().find((entry) => entry.id === id)
    if (!window || !(await removeWindow(id))) return json({ error: 'No such window' }, 404)
    await record('info', fleet.get(window.uuid)?.name ?? window.uuid, `Maintenance window "${window.label}" removed${who}.`)
    changed()
    return json({ ok: true })
  }

  if (resource === 'queue' && !id && method === 'GET') return json(queue.list().slice().reverse())
  if (resource === 'queue' && !id && method === 'POST') {
    const kind = body.action as QueueAction
    if (!BULK.includes(kind)) return json({ error: 'Bulk actions are restart, backup, upgrade and resize' }, 400)
    const uuids: string[] = Array.isArray(body.uuids) ? [...new Set(body.uuids.map(String))] as string[] : []
    if (!uuids.length) return json({ error: 'Pick at least one instance' }, 400)
    const targets = uuids.map(instanceOr404).sort((a, b) => a.name.localeCompare(b.name))
    const tag = String(body.tag ?? 'latest').trim()
    if (kind === 'upgrade' && !/^[\w.-]{1,128}$/.test(tag)) return json({ error: 'Give an image tag, like latest' }, 400)
    const batch = targets.length > 1 ? randomBytes(4).toString('hex') : null
    const items = targets.map((inst) => enqueue({ action: kind, target: inst.name, params: kind === 'upgrade' ? { uuid: inst.uuid, tag } : { uuid: inst.uuid }, maxAttempts: ATTEMPTS[kind], batch, by }))
    await record('info', 'Fleet', `${kind[0].toUpperCase()}${kind.slice(1)} queued for ${items.length} instance${items.length === 1 ? '' : 's'}${who}.`)
    return json({ batch, items }, 202)
  }
  if (resource === 'queue' && id === 'batch' && action && method === 'POST') return json({ cancelled: queue.cancelBatch(action) })
  if (resource === 'queue' && id && action === 'cancel' && method === 'POST') return json({ item: queue.cancel(id) })
  if (resource === 'queue' && id && action === 'retry' && method === 'POST') {
    const item = queue.retry(id)
    queue.pump().catch(() => {})
    return json({ item })
  }
  return null
}

// ---- Storage cleanup: Convex never deletes function packages or search index files it has replaced.
// The files an instance still uses are the ones its database mentions; the rest are moved to a trash
// folder in the same bucket and deleted for good a few days later.
const TRASH = '_fleet-trash/'
const OBJECT_ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
let lastStorageClean = 0

async function queryDatabase(inst: Instance, sql: string): Promise<string> {
  if (!cfg.databaseQueries) throw new Error('Enable DATABASE_QUERIES and the database proxy rules to read Postgres')
  const container = cfg.postgresTemplate.replace('{uuid}', inst.uuid)
  const json = { 'content-type': 'application/json' }
  const cmd = ['psql', '-U', 'postgres', '-d', inst.instanceName.replace(/-/g, '_'), '-At', '-v', 'ON_ERROR_STOP=1', '-c', sql]
  const created = await dockerFetch(`/containers/${container}/exec`, { method: 'POST', headers: json, body: JSON.stringify({ AttachStdout: true, AttachStderr: true, Tty: true, Cmd: cmd }) }, 30_000)
  if (!created.ok) throw new Error(created.status === 403 ? 'The Docker proxy does not allow database queries. Use the rules in compose.database.yml, or compose.coolify-database.yaml for a Coolify application.' : `Could not reach the database container ${container} (${created.status})`)
  const { Id } = (await created.json()) as { Id: string }
  const started = await dockerFetch(`/exec/${Id}/start`, { method: 'POST', headers: json, body: JSON.stringify({ Detach: false, Tty: true }) }, 3_600_000)
  const out = await started.text()
  const result = await docker('GET', `/exec/${Id}/json`)
  if (!started.ok || result?.ExitCode !== 0) throw new Error(`The database query failed: ${out.trim().slice(-200) || started.status}`)
  return out
}

async function filesInUse(inst: Instance): Promise<Set<string>> {
  const out = await queryDatabase(inst, `copy (select distinct m[1] from documents, regexp_matches(convert_from(json_value, 'UTF8'), '${OBJECT_ID}', 'g') as m where json_value is not null) to stdout`)
  return new Set(out.split(/\r?\n/).filter((line) => new RegExp(`^${OBJECT_ID}$`).test(line)))
}

async function moveObject(client: S3Client, from: string, to: string, size: number) {
  await client.write(to, await client.file(from).arrayBuffer())
  // The copy is confirmed before the original goes.
  if ((await client.file(to).stat()).size !== size) throw new Error(`Copy of ${from} is incomplete`)
  await client.delete(from)
}

async function cleanInstanceStorage(inst: Instance, log: (line: string) => void) {
  const s3 = s3ConfigFor(inst)
  const inUse = await filesInUse(inst)
  if (!inUse.size) throw new Error(`${inst.name}: its database lists no files at all, which cannot be right. Nothing was moved.`)
  const [, , modules, files, search] = s3.buckets
  type Entry = { bucket: string; key: string; size: number; modified: number; used: boolean }
  const folders = new Map<string, Entry[]>()
  for (const bucket of [modules, files, search])
    for await (const object of listObjects(bucketClient(s3, bucket), `${inst.instanceName}-`)) {
      const slash = object.key.indexOf('/')
      const folder = object.key.slice(0, slash + 1)
      folders.set(folder, [...(folders.get(folder) ?? []), { bucket, ...object, used: inUse.has(object.key.slice(slash + 1)) }])
    }
  // The instance's folder is the one whose files its database mentions. Exactly one must qualify.
  const mine = [...folders].filter(([, entries]) => entries.some((entry) => entry.used))
  if (mine.length !== 1) throw new Error(`${inst.name}: ${mine.length} bucket folders match its database, so its own cannot be told apart. Nothing was moved.`)
  const [folder, entries] = mine[0]
  if (prefixes[inst.uuid] !== folder) {
    prefixes[inst.uuid] = folder
    await savePrefixes()
  }
  const cutoff = Date.now() - cfg.cleanMinAgeHours * 3_600_000
  // User files are never touched, and anything recent may be an upload the database has not recorded yet.
  const unused = entries.filter((entry) => !entry.used && entry.bucket !== files && entry.modified < cutoff)
  const day = new Date().toISOString().slice(0, 10)
  let bytes = 0
  for (let i = 0; i < unused.length; i += 16)
    await Promise.all(
      unused.slice(i, i + 16).map(async (entry) => {
        await moveObject(bucketClient(s3, entry.bucket), entry.key, `${TRASH}${day}/${entry.key}`, entry.size)
        bytes += entry.size
      }),
    )
  log(`${inst.name}: ${entries.filter((entry) => entry.used).length} files in use, ${unused.length} unused files moved to the trash (${gb(bytes)}).`)
}

async function emptyOldTrash(log: (line: string) => void, everything = false) {
  const s3 = fleetStorage()
  const cutoff = new Date(Date.now() - cfg.trashDays * 86_400_000).toISOString().slice(0, 10)
  let deleted = 0, bytes = 0
  for (const bucket of s3.buckets) {
    const client = bucketClient(s3, bucket)
    let batch: Promise<unknown>[] = []
    for await (const object of listObjects(client, TRASH)) {
      const day = object.key.slice(TRASH.length, TRASH.length + 10)
      if (!everything && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > cutoff)) continue
      batch.push(client.delete(object.key))
      deleted++
      bytes += object.size
      if (batch.length === 25) {
        await Promise.all(batch)
        batch = []
      }
    }
    await Promise.all(batch)
  }
  if (everything) log(deleted ? `Trash deleted for good: ${deleted} files, ${gb(bytes)} freed. They cannot be put back.` : 'The trash was already empty.')
  else if (deleted) log(`Trash older than ${cfg.trashDays} days deleted for good: ${deleted} files, ${gb(bytes)} freed.`)
}

async function emptyTrash(log: (line: string) => void) {
  await emptyOldTrash(log, true)
  storageScan = storageScan && { ...storageScan, folders: storageScan.folders.filter((entry) => entry.prefix !== TRASH) }
  if (storageScan) await saveFile(storageFile(), JSON.stringify(storageScan))
}

async function cleanStorage(log: (line: string) => void) {
  const targets = [...fleet.values()].filter((inst) => usesBuckets(inst) && !isStopped(inst) && !migrations.involving(inst.uuid))
  const failed: string[] = []
  for (const inst of targets) {
    if (!inst.health.ok) {
      log(`${inst.name}: skipped because it is not answering.`)
      continue
    }
    await cleanInstanceStorage(inst, log).catch((error: Error) => {
      log(error.message.startsWith(inst.name) ? error.message : `${inst.name}: ${error.message}`)
      failed.push(inst.name)
    })
  }
  await emptyOldTrash(log)
  lastStorageClean = Date.now()
  await writeFile(join(cfg.dataDir, 'last-storage-clean.txt'), String(lastStorageClean)).catch(() => {})
  if (failed.length) throw new Error(`Storage was not cleaned for ${failed.join(', ')}`)
}

async function restoreTrash(log: (line: string) => void) {
  const s3 = fleetStorage()
  let restored = 0
  for (const bucket of s3.buckets) {
    const client = bucketClient(s3, bucket)
    const found: { key: string; size: number }[] = []
    for await (const object of listObjects(client, TRASH)) found.push(object)
    for (let i = 0; i < found.length; i += 16)
      await Promise.all(found.slice(i, i + 16).map((object) => moveObject(client, object.key, object.key.slice(TRASH.length + 11), object.size).then(() => restored++)))
  }
  log(`${restored} files put back where they were.`)
}

function storagePlan(force: boolean): Planned | null {
  if (!policy.cleanStorage || (!force && Date.now() - lastStorageClean < (cfg.cleanEveryDays - 0.5) * 86_400_000)) return null
  if (![...fleet.values()].some((inst) => usesBuckets(inst) && !isStopped(inst))) return null
  lastStorageClean = Date.now()
  return { kind: 'Storage cleanup', target: 'unused bucket files', work: cleanStorage }
}

// Coolify refuses to start what already runs, which is as good as started.
async function startService(uuid: string) {
  await coolify('POST', `/services/${uuid}/start`).catch(async (error) => {
    if (!/^running/.test((await coolify('GET', `/services/${uuid}`)).status ?? '')) throw error
  })
}

async function undoRebuild(inst: Instance, log: (line: string) => void) {
  const pending = pendingRebuild(inst)
  if (pending.finishing) throw new Error(`Finish has already asked Coolify to delete the old copy of ${inst.name}, so it cannot be put back. Press Finish again.`)
  await coolify('GET', `/services/${pending.oldUuid}`).catch((error) => {
    if (error.coolifyStatus !== 404) throw error
    throw new Error(`The old copy of ${inst.name} is no longer in Coolify, so the new copy holds the only data and was not deleted. Press Finish instead.`)
  })
  // Coolify answers 400 to stopping what is already stopped.
  await coolify('POST', `/services/${pending.newUuid}/stop`).catch((error) => { if (error.coolifyStatus !== 400) throw error })
  // The new copy is deleted only once the old one has taken the start.
  await startService(pending.oldUuid)
  log('Old copy started again, with its data as it was when the rebuild began.')
  rebuilds = rebuilds.filter((r) => r !== pending)
  await saveRebuilds()
  await coolify('DELETE', `/services/${pending.newUuid}?delete_volumes=true&delete_configurations=true`).catch((error) => {
    if (error.coolifyStatus !== 404) throw new Error(`The old copy is running again, but the new copy ${pending.newUuid} could not be removed (${error.message}). Delete it in Coolify.`)
  })
  fleet.delete(pending.newUuid)
  await discover().catch(() => {})
  log('New copy deleted.')
}

const cpuSeen = new Map<string, { total: number; system: number; periods?: number; throttledPeriods?: number }>()
async function containerUsage(name: string) {
  const stats = await docker('GET', `/containers/${name}/stats?stream=false&one-shot=true`)
  if (!stats?.memory_stats?.usage) return null
  const total: number = stats.cpu_stats.cpu_usage.total_usage
  const system: number = stats.cpu_stats.system_cpu_usage ?? 0
  const before = cpuSeen.get(name)
  // Percent of one core, like `docker stats`: needs two readings, so the first sample has none.
  const cpu = before && system > before.system ? ((total - before.total) / (system - before.system)) * (stats.cpu_stats.online_cpus ?? 1) * 100 : null
  const memory = stats.memory_stats.usage - (stats.memory_stats.stats?.inactive_file ?? 0)
  // What the kernel cannot reclaim: page cache is left out, so caching does not look like need.
  const raw = stats.memory_stats.stats ?? {}
  const working = raw.anon != null ? raw.anon + (raw.shmem ?? 0) : memory
  const periods = stats.cpu_stats.throttling_data ?? {}
  const throttled = before?.periods != null && periods.periods > before.periods ? (periods.throttled_periods - before.throttledPeriods!) / (periods.periods - before.periods) : null
  cpuSeen.set(name, { total, system, periods: periods.periods, throttledPeriods: periods.throttled_periods })
  return { cpu, memory, memoryLimit: stats.memory_stats.limit as number, working, throttled }
}

type PartUse = { memory: number; working: number; limit: number; cpu: number | null; throttled: number | null }
// Readings between two metric samples: the sample keeps the highest memory and the average CPU.
const usageWindow = new Map<string, Record<Part, { working: number[]; cpu: number[]; throttled: number[] }>>()

async function sampleUsage(inst: Instance) {
  if (!(await canPull())) return void (inst.usage = null)
  const [backend, postgres] = await Promise.all([cfg.containerTemplate, cfg.postgresTemplate].map((template) => containerUsage(template.replace('{uuid}', inst.uuid))))
  const window = usageWindow.get(inst.uuid) ?? { backend: { working: [], cpu: [], throttled: [] }, postgres: { working: [], cpu: [], throttled: [] } }
  usageWindow.set(inst.uuid, window)
  for (const [part, use] of [['backend', backend], ['postgres', postgres]] as const) {
    inst.parts[part] = use ? { memory: use.memory, working: use.working, limit: use.memoryLimit, cpu: use.cpu, throttled: use.throttled } : null
    if (!use) continue
    window[part].working.push(use.working)
    if (use.cpu != null) window[part].cpu.push(use.cpu)
    if (use.throttled != null) window[part].throttled.push(use.throttled)
  }
  const parts = [backend, postgres].filter((part) => part !== null)
  inst.usage = parts.length
    ? { cpu: parts.some((part) => part.cpu === null) ? null : parts.reduce((sum, part) => sum + part.cpu!, 0), memory: parts.reduce((sum, part) => sum + part.memory, 0), memoryLimit: parts.reduce((sum, part) => sum + part.memoryLimit, 0) }
    : null
}

type Host = { cpus: number | null; memory: number | null; memoryUsed: number; memoryLimits: number; diskFree: number; diskTotal: number }
let host: Host | null = null
let hostInfo: { at: number; cpus: number | null; memory: number | null } = { at: 0, cpus: null, memory: null }
let diskWarnedOn = ''
async function sampleHost() {
  if (Date.now() - hostInfo.at > 600_000) {
    const info = (await canPull()) ? await docker('GET', '/info').catch(() => null) : null
    hostInfo = { at: Date.now(), cpus: info?.NCPU ?? null, memory: info?.MemTotal ?? null }
  }
  // The panel's data volume lives on the same disk as Docker's volumes on a default install.
  const disk = await statfs(cfg.dataDir)
  const used = [...fleet.values()].flatMap((inst) => (inst.usage ? [inst.usage] : []))
  // A container with no limit reports the whole machine as its limit; those are left out of the total.
  const limited = used.filter((usage) => !hostInfo.memory || usage.memoryLimit < hostInfo.memory)
  host = { cpus: hostInfo.cpus, memory: hostInfo.memory, memoryUsed: used.reduce((sum, usage) => sum + usage.memory, 0), memoryLimits: limited.reduce((sum, usage) => sum + usage.memoryLimit, 0), diskFree: disk.bavail * disk.bsize, diskTotal: disk.blocks * disk.bsize }
  const full = 1 - host.diskFree / host.diskTotal
  const today = new Date().toISOString().slice(0, 10)
  if (full > 0.9 && diskWarnedOn !== today) {
    diskWarnedOn = today
    await record('error', 'Server', `The disk is ${Math.round(full * 100)}% full. A full disk stops every instance.`)
  }
}

const readLimits = (compose: string): Limits => {
  const services = (Bun.YAML.parse(compose) as any)?.services ?? {}
  const of = (service: any) => [String(service?.cpus ?? ''), String(service?.mem_limit ?? '')]
  const [backendCpus, backendMemory] = of(services.backend)
  const [postgresCpus, postgresMemory] = of(services.postgres)
  return { backendCpus, backendMemory, postgresCpus, postgresMemory }
}

// ---- Automatic sizing: memory and CPU limits follow what each instance uses. The rules are in sizing.ts.
type SizingView = { mode: SizingMode; override: SizingMode | null; plan: Plan | null; blocked: string | null; lastChange: number; note: string | null }
type SizingState = { lastChange: number; changes: number[]; started: Partial<Record<Part, string>>; oom: Partial<Record<Part, boolean>> }
let sizingModes: Record<string, SizingMode> = {}
let sizingState: Record<string, SizingState> = {}
let lastQuietResize = ''
const sizingFile = () => join(cfg.dataDir, 'sizing.json')
const saveSizing = () => saveFile(sizingFile(), JSON.stringify({ modes: sizingModes, state: sizingState }, null, 2))
const sizingMode = (uuid: string) => sizingModes[uuid] ?? policy.sizing
const stateOf = (uuid: string) => (sizingState[uuid] ??= { lastChange: 0, changes: [], started: {}, oom: {} })
const RESERVED = 1.5 * 1024 ** 3

// A container that restarted on its own, right after running at the edge of its limit, ran out of memory.
async function watchForOom(inst: Instance) {
  const state = stateOf(inst.uuid)
  const last = readingsFor(inst.uuid)
  const limits = readLimits(inst.compose)
  for (const [part, template] of [['backend', cfg.containerTemplate], ['postgres', cfg.postgresTemplate]] as const) {
    const container = await docker('GET', `/containers/${template.replace('{uuid}', inst.uuid)}/json`).catch(() => null)
    const started: string | undefined = container?.State?.StartedAt
    if (!started) continue
    const seen = state.started[part]
    state.started[part] = started
    if (!seen || seen === started || Date.now() - (startedByPanel.get(inst.uuid) ?? 0) < 5 * 60_000) continue
    const limit = parseMemory(limits[`${part}Memory`]) ?? Infinity
    const before = last[part].at(-2)?.working ?? 0
    if (container.State.OOMKilled || before >= 0.9 * limit) {
      state.oom[part] = true
      await record('error', inst.name, `${part === 'backend' ? 'The backend' : 'Postgres'} ran out of its ${describeMemory(limit)} of memory and restarted.`)
    }
  }
}

// Memory limits are promises, not reservations, but together they should fit the server.
function roomFor(inst: Instance, plan: Plan): string | null {
  if (!hostInfo.memory || !plan.changes.some((change) => change.resource === 'memory' && change.to > change.from)) return null
  const total = [...fleet.values()]
    .filter((other) => !isStopped(other) && inventory.serverOf(other.uuid)?.uuid === inventory.serverOf(inst.uuid)?.uuid)
    .reduce((sum, other) => {
      const limits = other.uuid === inst.uuid ? applyPlan(readLimits(other.compose), plan) : readLimits(other.compose)
      return sum + (parseMemory(limits.backendMemory) ?? 0) + (parseMemory(limits.postgresMemory) ?? 0)
    }, 0)
  return total <= hostInfo.memory - RESERVED ? null : `The instances' memory limits would total ${describeMemory(total)}, more than the server's ${describeMemory(hostInfo.memory)} less ${describeMemory(RESERVED)} kept for everything else.`
}

async function evaluateSizing() {
  const now = Date.now()
  const urgent: { inst: Instance; plan: Plan }[] = []
  for (const inst of fleet.values()) {
    const mode = sizingMode(inst.uuid)
    const state = stateOf(inst.uuid)
    const view = (plan: Plan | null, blocked: string | null, note: string | null): SizingView => ({ mode, override: sizingModes[inst.uuid] ?? null, plan, blocked, lastChange: state.lastChange, note })
    if (isStopped(inst) || inst.rebuild || !inst.parts.backend) {
      inst.sizing = view(null, null, isStopped(inst) ? 'Stopped in Coolify.' : inst.rebuild ? 'Waits until the rebuild is finished.' : 'Needs Docker access to read what the instance uses.')
      continue
    }
    await watchForOom(inst).catch(() => {})
    const limits = readLimits(inst.compose)
    const ran = Object.values(state.oom).some(Boolean)
    if (mode === 'off' || (!inst.health.ok && !ran)) {
      inst.sizing = view(null, null, mode === 'off' ? null : 'Waits until the instance answers again.')
      continue
    }
    const plan = planSizing({ now, limits, readings: readingsFor(inst.uuid), oom: state.oom, lastChange: state.lastChange, host: { memory: hostInfo.memory, cpus: hostInfo.cpus } })
    const today = state.changes.filter((at) => at > now - 86_400_000).length
    // Running out of memory is worse than overpromising it, so that raise is not held back by room.
    const blocked = !plan ? null : !ran && roomFor(inst, plan) ? roomFor(inst, plan) : mode === 'auto' && today >= 3 ? 'It was resized 3 times in the last day, so the next change waits for you.' : null
    const note = !plan && !readingsFor(inst.uuid).backend.some((reading) => reading.time < now - 7 * 86_400_000 + 3_600_000) ? 'Lowering a limit waits for a full week of readings.' : null
    inst.sizing = view(plan, blocked, note)
    if (mode === 'auto' && plan?.urgent && !blocked && !automationPaused(inst.uuid)) urgent.push({ inst, plan })
  }
  await saveSizing()
  for (const inst of fleet.values()) inst.issues = issuesFor(inst)
  changed()
  if (urgent.length && !busyWith()) startResize(urgent, true)
}

function quietResize(force = false): Planned | null {
  const today = new Date().toISOString().slice(0, 10)
  if (lastQuietResize === today && !force) return null
  const targets = [...fleet.values()].filter((inst) => inst.sizing?.mode === 'auto' && inst.sizing.plan && !inst.sizing.blocked && !automationPaused(inst.uuid)).map((inst) => ({ inst, plan: inst.sizing!.plan! }))
  if (!targets.length) return null
  lastQuietResize = today
  return resizePlan(targets, true)
}

function startResize(targets: { inst: Instance; plan: Plan }[], automatic: boolean) {
  const planned = resizePlan(targets, automatic)
  return startJob(planned.kind, planned.target, planned.work, targets.map(({ inst }) => inst.uuid))
}

function resizePlan(targets: { inst: Instance; plan: Plan }[], automatic: boolean): Planned {
  return { kind: automatic ? 'Automatic resize' : 'Resize', target: targets.length === 1 ? targets[0].inst.name : `${targets.length} instances`, work: async (log) => {
    const failed: string[] = []
    for (const { inst, plan } of targets) await resize(inst, plan, log, automatic).catch((error: Error) => (failed.push(inst.name), log(`${inst.name}: ${error.message}`)))
    if (failed.length) throw new Error(`Not resized: ${failed.join(', ')}`)
  } }
}

async function resize(inst: Instance, plan: Plan, log: (line: string) => void, automatic: boolean) {
  const before = readLimits(inst.compose)
  for (const change of plan.changes) log(`${inst.name}: ${describeChange(change)}. ${change.why}`)
  try {
    await applySettings(inst, inst.name, applyPlan(before, plan), log)
  } catch (error) {
    log(`${inst.name}: putting the previous limits back.`)
    await applySettings(inst, inst.name, before, log).catch((problem: Error) => log(`${inst.name}: could not put them back either: ${problem.message}`))
    throw error
  }
  const state = stateOf(inst.uuid)
  state.lastChange = Date.now()
  state.changes = [...state.changes.filter((at) => at > Date.now() - 86_400_000), Date.now()]
  state.oom = {}
  if (inst.sizing) inst.sizing = { ...inst.sizing, plan: null, lastChange: state.lastChange }
  await saveSizing()
  await record('info', inst.name, `${automatic ? 'Resized automatically' : 'Resized'}: ${plan.changes.map(describeChange).join(', ')}. ${plan.changes.map((change) => change.why).join(' ')}`)
}

async function applySettings(inst: Instance, name: string, limits: Limits | null, log: (line: string) => void) {
  if (name !== inst.name) {
    await coolify('PATCH', `/services/${inst.uuid}`, { name })
    log(`Renamed to ${name}.`)
  }
  if (!limits) return
  const service = await coolify('GET', `/services/${inst.uuid}`)
  const doc = Bun.YAML.parse(service.docker_compose_raw) as any
  const set = (target: any, cpus: string, memory: string) => {
    if (!target) return
    target.cpus = Number(cpus)
    target.mem_limit = memory
    target.memswap_limit = memory
  }
  set(doc.services?.backend, limits.backendCpus, limits.backendMemory)
  set(doc.services?.postgres, limits.postgresCpus, limits.postgresMemory)
  await coolify('PATCH', `/services/${inst.uuid}`, { docker_compose_raw: Buffer.from(Bun.YAML.stringify(doc, null, 2)).toString('base64') })
  log(`Limits set: backend ${limits.backendCpus} CPU / ${limits.backendMemory}, Postgres ${limits.postgresCpus} CPU / ${limits.postgresMemory}. Restarting to apply them.`)
  await restartPinned(inst, log)
  if (inst.url && !(await waitUntilUp(inst.url, cfg.upgradeWaitSeconds))) throw new Error(`${inst.name} did not come back after the restart. A memory limit that is too low is the usual cause.`)
  log(`${inst.name} is answering with the new limits.`)
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
// One entry of `env list` as the Convex CLI writes it. A secret is a comment without its value. Double quotes stay on one line
// with \n for a line break. Single quotes may span lines, with a quote inside only beside a literal \n. A bare value may start with a quote.
const ENV_ENTRY = /^(?:# (\w+)=\[Secret omitted\]$|(\w+)=(?:"([^\n]*)"$|'([^\n]*|[^']*|(?:(?!\n(?:# )?\w+=)[\s\S])*?\\n(?:(?!\n(?:# )?\w+=)[\s\S])*?)'(?=\n(?:# )?\w+=|\n*(?![\s\S]))|([^\n]*)$))/gm
async function convexEnv(inst: Instance): Promise<{ name: string; value: string; secret?: boolean }[]> {
  const out = await cli(inst, await cliProject(), ['env', 'list', '--include-values'])
  return [...out.matchAll(ENV_ENTRY)].flatMap(([, secret, name, double, single, plain]) => {
    if (!ENV_NAME.test(secret ?? name)) return []
    if (secret) return [{ name: secret, value: '', secret: true }]
    return [{ name, value: double?.replaceAll('\\n', '\n') ?? single ?? plain }]
  })
}
// `env set --from-file` skips secrets, because the list holds only their names.
function warnSecrets(list: string, log: (line: string) => void) {
  const names = [...list.matchAll(ENV_ENTRY)].flatMap((entry) => entry[1] ?? [])
  if (names.length) log(`Not copied, because Convex never shows the value of a secret: ${names.join(', ')}. Set ${names.length === 1 ? 'it' : 'them'} again by hand.`)
}

type Check = { name: string; state: 'ok' | 'warn' | 'fail'; detail: string; fix?: string; action?: { label: string; path: string } }
// Tests each thing the panel depends on, so a wrong setting shows up here and not in the middle of a job.
async function doctor(): Promise<Check[]> {
  const checks: Check[] = []
  const add = (name: string, state: Check['state'], detail: string, fix?: string) => checks.push({ name, state, detail, fix })
  const all = [...fleet.values()]

  const version = await fetch(`${cfg.coolifyUrl}/api/v1/version`, { headers: { authorization: `Bearer ${cfg.coolifyToken}` }, signal: AbortSignal.timeout(10_000) }).then((res) => (res.ok ? res.text() : null), () => null)
  if (lastDiscoveryError) add('Coolify', 'fail', lastDiscoveryError, 'Check COOLIFY_API_URL and COOLIFY_TOKEN. The token needs read, read:sensitive, write, deploy and delete.')
  else add('Coolify', 'ok', `Reachable${version ? `, version ${version.replace(/"/g, '').trim()}` : ''}. ${all.length} Convex service${all.length === 1 ? '' : 's'} found.`)
  if (all.length) {
    const hidden = all.filter((inst) => !inst.secret)
    if (sensitiveHidden) add('Secrets from Coolify', 'fail', 'Coolify leaves out every environment value and compose file for this token.', 'Create a Coolify API token with read, write, deploy and "read:sensitive", and set COOLIFY_TOKEN to it.')
    else if (hidden.length === all.length) add('Secrets from Coolify', 'fail', 'No instance shows an INSTANCE_SECRET.', 'Give the Coolify token permission to read sensitive values, or save INSTANCE_SECRET on each service.')
    else if (hidden.length) add('Secrets from Coolify', 'warn', `No INSTANCE_SECRET for ${hidden.map((inst) => inst.name).join(', ')}.`, 'Save INSTANCE_SECRET on those services in Coolify.')
    else add('Secrets from Coolify', 'ok', 'Every instance has its INSTANCE_SECRET.')
    const rejected = all.filter((inst) => inst.adminKeyOk === false)
    if (rejected.length) add('Admin keys', 'fail', `Rejected by ${rejected.map((inst) => inst.name).join(', ')}.`, 'INSTANCE_NAME or INSTANCE_SECRET in Coolify does not match what is running.')
    else add('Admin keys', all.some((inst) => inst.adminKeyOk) ? 'ok' : 'warn', all.some((inst) => inst.adminKeyOk) ? 'Derived keys are accepted.' : 'Not confirmed yet: no instance has accepted a key.')
  }

  const keygen = await run([cfg.generateKeyBin, 'check', 'a'.repeat(64)]).then((result) => result.code === 0, () => false)
  add('Key generator', keygen ? 'ok' : 'fail', keygen ? 'Runs.' : `${cfg.generateKeyBin} does not run.`, keygen ? undefined : 'Use the provided Dockerfile, or set GENERATE_KEY_BIN.')
  const cliVersion = await run([cfg.convexCli, '--version']).then((result) => (result.code === 0 ? result.out.trim() : null), () => null)
  add('Convex CLI', cliVersion ? 'ok' : 'fail', cliVersion ? `Version ${cliVersion}.` : 'Not found. Backups, restores and environment variables need it.', cliVersion ? undefined : 'Use the provided Dockerfile, or set CONVEX_CLI.')

  const shared = await teamStorage()
  if (cfg.storage === 'local') add('New instances', 'ok', 'Files use a dedicated Docker volume on this host.')
  else if (!shared.readable) add('New instances', 'fail', 'Cannot read the Coolify team variables that hold the R2 keys, so creating one fails.', 'Give the Coolify token read access.')
  else if (shared.missing.length) add('New instances', 'fail', `Their files go to object storage, but the team variable${shared.missing.length === 1 ? '' : 's'} ${shared.missing.join(', ')} ${shared.missing.length === 1 ? 'is' : 'are'} missing, so creating one fails.`, 'Add them in Coolify under Shared Variables, Team.')
  else add('New instances', 'ok', `Their files go to object storage, using the Coolify team variables ${Object.values(STORAGE_VARS).join(', ')}.`)
  const copies = ownCopies()
  if (copies.length) add('Shared R2 keys', 'warn', `${copies.map((inst) => inst.name).join(', ')} ${copies.length === 1 ? 'keeps its' : 'keep their'} own copy of the R2 keys.`, `In Coolify, set ${Object.entries(STORAGE_VARS).map(([key, name]) => `${key} to {{team.${name}}}`).join(', ')}.`)
  else if (all.some(onR2)) add('Shared R2 keys', 'ok', 'Every instance on R2 uses the Coolify team variables.')
  if (!(await canPull())) add('Docker access', 'warn', 'None. Upgrades download while the instance is stopped, and rollback, the changelog and resource use are off.', 'Run the docker-proxy service from docker-compose.yaml.')
  else {
    // An instance stopped in Coolify has no container, which is not a fault of the proxy or the name template.
    const running = all.filter((inst) => !isStopped(inst))
    const containerOf = (inst: Instance) => `/containers/${cfg.containerTemplate.replace('{uuid}', inst.uuid)}`
    const missing: string[] = []
    for (const inst of running) if (!(await docker('GET', `${containerOf(inst)}/json`).catch(() => null))) missing.push(inst.name)
    if (missing.length) add('Docker access', 'fail', `Connected, but found no container for ${missing.join(', ')}.`, `The panel looks for "${cfg.containerTemplate}". Set BACKEND_CONTAINER_TEMPLATE to match the names in "docker ps".`)
    else add('Docker access', 'ok', `Connected${running.length ? ', and every running backend container was found' : ''}.`)
    const probe = running.find((inst) => !missing.includes(inst.name))
    const stats = probe ? await docker('GET', `${containerOf(probe)}/stats?stream=false&one-shot=true`).then((result) => Boolean(result), () => false) : true
    if (!stats) add('Resource use', 'warn', 'The Docker proxy refuses stats and info.', 'Update the docker-proxy rules from docker-compose.yaml.')
  }

  if (!cfg.cloudflareToken) add('Cloudflare DNS', 'warn', 'No token set. New addresses must be pointed at the server by hand.', 'Set CLOUDFLARE_API_TOKEN to a token with DNS edit on your zones.')
  else
    try {
      const ip = await serverIp()
      const hosts = all.flatMap(publicHosts)
      for (const hostName of hosts) await zoneFor(hostName)
      add('Cloudflare DNS', 'ok', `Token works${hosts.length ? ` for all ${hosts.length} addresses` : ''}. Records point at ${ip}${cfg.serverIp ? '' : ', which was detected, not set'}.`, cfg.serverIp ? undefined : 'Set SERVER_IP if that is not the address Cloudflare should send traffic to.')
    } catch (error) {
      add('Cloudflare DNS', 'fail', (error as Error).message, 'The token needs DNS edit on every zone used by an instance.')
    }

  const storage: string[] = []
  const bucketInstances = all.filter(inst => /S3_STORAGE_/.test(inst.compose) || inst.env.S3_STORAGE_FILES_BUCKET)
  for (const inst of bucketInstances)
    try {
      const s3 = s3ConfigFor(inst)
      await bucketClient(s3, s3.exports).list({ maxKeys: 1 })
    } catch (error) {
      storage.push(inst.name)
    }
  if (bucketInstances.length) add('Instance storage', storage.length ? 'warn' : 'ok', storage.length ? `The S3 settings or buckets of ${storage.join(', ')} cannot be read.` : 'The buckets of every instance can be read.', storage.length ? 'Rebuild storage needs this. Set INSTANCE_AWS_* and INSTANCE_S3_ENDPOINT_URL on the panel.' : undefined)

  const cleanable = all.find((inst) => usesBuckets(inst) && !isStopped(inst) && inst.health.ok)
  if (cleanable && cfg.databaseQueries) {
    const reachable = (await canPull()) ? await queryDatabase(cleanable, 'select 1').then(() => '', (error: Error) => error.message) : 'The panel has no Docker access.'
    add('Storage cleanup', reachable ? 'warn' : 'ok', reachable || `Can read which files each instance uses. ${policy.cleanStorage ? `Runs every ${cfg.cleanEveryDays} days` : 'The schedule is off'}; trash is kept ${cfg.trashDays} days.`, reachable ? 'Without this, unused files pile up in the buckets. See the database section of docs/configuration.md.' : undefined)
  }

  const restoreProblem = verifyTargetProblem()
  if (!protection.verifyUrl && rehearsals.available()) add('Restore tests', 'ok', 'Backups are restored into the sandbox and compared.')
  else if (!protection.verifyUrl) add('Restore tests', 'warn', 'Restore tests are off.', 'Set BACKUP_VERIFY_URL and BACKUP_VERIFY_ADMIN_KEY for a disposable backend.')
  else if (restoreProblem) add('Restore tests', 'fail', restoreProblem, 'Choose a separate disposable backend.')
  else add('Restore tests', 'ok', 'A restore test backend is configured. Its data will be replaced during tests.')
  if (!offsite) add('Off-site backups', 'warn', 'Backups stay on this server only.', 'Set BACKUP_S3_BUCKET (and BACKUP_S3_* keys if they differ from the instance keys).')
  else
    try {
      await offsite.list({ maxKeys: 1 })
      add('Off-site backups', 'ok', `Copied to ${cfg.backupBucket}, kept ${cfg.backupRetentionDays} days${cfg.backupHour < 0 ? '. The nightly run is off' : `, nightly at ${String(cfg.backupHour).padStart(2, '0')}:00 UTC`}.`)
    } catch (error) {
      add('Off-site backups', 'fail', `Cannot reach ${cfg.backupBucket}: ${(error as Error).message.slice(0, 120)}`, 'Check the bucket name and the BACKUP_S3_* keys.')
    }

  const hasDashboard = await Bun.file(join(dashboardRoot, 'index.html')).exists()
  if (!hasDashboard) add('Convex dashboard', 'warn', 'Not installed yet.', cfg.dashboardUrl ? 'Use Install below.' : `Give port ${cfg.dashboardPort} its own domain in Coolify and set DASHBOARD_URL to it.`)
  else if (!cfg.dashboardUrl) add('Convex dashboard', 'warn', 'Installed, but it has no address.', `Give port ${cfg.dashboardPort} its own domain in Coolify and set DASHBOARD_URL to it.`)
  if (cfg.dashboardUrl) {
    await latestDashboard().catch(() => {})
    const current = dashboardInstalled ? `Convex release ${dashboardInstalled.version}, installed ${new Date(dashboardInstalled.installedAt).toISOString().slice(0, 10)}` : 'the copy built into the panel image'
    const newer = dashboardBehind() ? dashboardLatest!.version : null
    const action = { label: newer ? `Update to ${newer}` : hasDashboard ? 'Reinstall the newest' : 'Install', path: '/dashboard/update' }
    if (hasDashboard)
      add('Convex dashboard', dashboardCheckError ? 'warn' : 'ok', `Served at ${cfg.dashboardUrl}, on ${current}. ${newer ? `${newer} is available.` : dashboardCheckError ? '' : 'That is the newest.'}`.trim(), dashboardCheckError ? `Cannot check for a newer one: ${dashboardCheckError}.` : cfg.dashboardUpdates ? `Automatic updates every ${cfg.updateHours} hours.` : 'Manual updates only.')
    checks.find((check) => check.name === 'Convex dashboard')!.action = action
  }
  add('Sign-in', accessOn ? 'ok' : 'warn', verifyOidc ? 'OIDC' : accessOn ? `Cloudflare Access (${cfg.accessTeam}).` : 'A shared password.', accessOn ? undefined : 'Set up Cloudflare Access from the step above.')
  add('Alerts', cfg.alertWebhook && cfg.heartbeatUrl ? 'ok' : 'warn', [cfg.alertWebhook ? 'Problems are sent to the webhook.' : 'No webhook: problems only show in this panel.', cfg.heartbeatUrl ? 'A heartbeat is sent.' : 'No heartbeat: nothing notices if the panel stops.'].join(' '), cfg.alertWebhook && cfg.heartbeatUrl ? undefined : 'Set ALERT_WEBHOOK_URL and HEARTBEAT_URL.')
  if (host) {
    const full = Math.round((1 - host.diskFree / host.diskTotal) * 100)
    add('Disk', full > 90 ? 'fail' : full > 80 ? 'warn' : 'ok', `${full}% full, ${gb(host.diskFree)} free.`, full > 80 ? 'Remove old images and backups, or grow the disk.' : undefined)
  }
  return checks
}

// One-click dashboard: a short-lived ticket from the panel becomes a cookie on the dashboard's own
// address, and the bundled dashboard then asks that address for the instance's credentials.
const tickets = new Map<string, { uuid: string; expires: number }>()
const dashboardSessions = new Map<string, { uuid: string; expires: number }>()

async function serveDashboard(req: Request): Promise<Response> {
  const url = new URL(req.url)
  if (url.pathname.startsWith('/.well-known/')) return new Response('Not found', { status: 404 })
  for (const sessions of [tickets, dashboardSessions])
    for (const [id, value] of sessions) if (value.expires <= Date.now()) sessions.delete(id)
  const ticket = url.searchParams.get('ticket')
  if (ticket) {
    const found = tickets.get(ticket)
    tickets.delete(ticket)
    if (!found || found.expires < Date.now()) return new Response('This link has expired. Open the dashboard from the fleet panel again.', { status: 403 })
    const session = randomBytes(32).toString('hex')
    dashboardSessions.set(session, { uuid: found.uuid, expires: Date.now() + 43_200_000 })
    const secure = cfg.dashboardUrl.startsWith('https://') ? '; Secure' : ''
    return new Response(null, { status: 302, headers: { location: '/', 'set-cookie': `fleet_dash=${session}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200${secure}` } })
  }
  if (url.pathname === '/api/current_deployment') {
    const session = dashboardSessions.get(req.headers.get('cookie')?.match(/(?:^|;\s*)fleet_dash=([0-9a-f]{64})/)?.[1] ?? '')
    const inst = session && session.expires > Date.now() ? fleet.get(session.uuid) : undefined
    if (!inst?.url) return new Response('Not signed in', { status: 404 })
    return Response.json({ name: inst.name, url: inst.url, adminKey: await adminKey(inst) }, { headers: { 'cache-control': 'no-store' } })
  }
  const root = dashboardRoot
  let path: string
  try {
    path = decodeURIComponent(url.pathname)
  } catch {
    return new Response('Bad request', { status: 400 })
  }
  const wanted = normalize(join(root, path))
  if (wanted !== root && !wanted.startsWith(root + '/')) return new Response('Not found', { status: 404 })
  for (const candidate of [wanted, `${wanted}.html`, join(wanted, 'index.html'), join(root, 'index.html')]) {
    const file = Bun.file(candidate)
    if ((await file.exists()) && (await file.stat()).isFile()) return new Response(file, { headers: { 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' } })
  }
  return new Response('Not found', { status: 404 })
}

// The panel keeps its own copy of the newest dashboard.zip from Convex's releases in DATA_DIR, so the
// dashboard updates without rebuilding the panel image. The copy baked into the image is the fallback.
type DashboardRelease = { digest?: string; version: string; url: string; published: string; checkedAt: number }
let dashboardInstalled: { version: string; installedAt: number } | null = null
let dashboardRoot = cfg.dashboardDir
let dashboardLatest: DashboardRelease | null = null
let dashboardCheckError: string | null = null
const dashboardHome = () => join(cfg.dataDir, 'dashboard')
const dashboardFile = () => join(cfg.dataDir, 'dashboard.json')

async function loadDashboard() {
  const saved = await Bun.file(dashboardFile()).json().catch(() => null)
  if (saved?.version && (await Bun.file(join(dashboardHome(), saved.version, 'index.html')).exists())) {
    dashboardInstalled = saved
    dashboardRoot = join(dashboardHome(), saved.version)
  }
}

async function latestDashboard(): Promise<DashboardRelease> {
  try {
    const res = await fetch(`${cfg.githubApi}/repos/${cfg.githubRepo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'camberdock', ...(cfg.githubToken ? { authorization: `Bearer ${cfg.githubToken}` } : {}) },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the latest Convex release`)
    const release = await res.json()
    const asset = (release.assets ?? []).find((entry: any) => entry.name === 'dashboard.zip')
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/.test(release.tag_name)) throw new Error('Invalid dashboard release name')
    if (!asset) throw new Error(`Convex release ${release.tag_name} has no dashboard.zip`)
    dashboardCheckError = null
    return (dashboardLatest = { digest: asset.digest, version: String(release.tag_name), url: asset.browser_download_url, published: release.published_at ?? '', checkedAt: Date.now() })
  } catch (error) {
    dashboardCheckError = (error as Error).message
    throw error
  }
}

const dashboardBehind = () => Boolean(dashboardLatest && dashboardLatest.version !== dashboardInstalled?.version)

async function updateDashboard(log: (line: string) => void) {
  const release = await latestDashboard()
  if (release.version === dashboardInstalled?.version) return log(`Already on ${release.version}, the newest.`)
  log(`Downloading the dashboard from Convex release ${release.version}.`)
  await mkdir(dashboardHome(), { recursive: true })
  const dir = join(dashboardHome(), release.version)
  const partial = `${dir}.partial`
  const zip = `${dir}.zip`
  await rm(partial, { recursive: true, force: true })
  const res = await fetch(release.url, { signal: AbortSignal.timeout(120_000) })
  if (!res.ok) throw new Error(`The download answered ${res.status}`)
  await Bun.write(zip, res)
  try {
    if (release.digest && release.digest !== 'sha256:' + await sha256(createReadStream(zip))) throw new Error('Dashboard checksum mismatch')
    const unzip = await run(['unzip', '-q', '-o', zip, '-d', partial])
    if (unzip.code !== 0) throw new Error(`Could not unpack it: ${unzip.err.trim() || `unzip exited with ${unzip.code}`}`)
    if (!(await Bun.file(join(partial, 'index.html')).exists())) throw new Error('The download has no index.html, so it was not installed')
    await rm(dir, { recursive: true, force: true })
    await rename(partial, dir)
  } finally {
    await rm(zip, { force: true })
    await rm(partial, { recursive: true, force: true })
  }
  const previous = dashboardInstalled?.version
  dashboardInstalled = { version: release.version, installedAt: Date.now() }
  dashboardRoot = dir
  await saveFile(dashboardFile(), JSON.stringify(dashboardInstalled))
  for (const entry of await readdir(dashboardHome())) if (entry !== release.version && entry !== previous) await rm(join(dashboardHome(), entry), { recursive: true, force: true })
  log(`The dashboard is now on ${release.version}${previous ? `, up from ${previous}` : ''}. Open tabs pick it up when reloaded.`)
}

let dashboardAttempt = 0
async function autoUpdateDashboard() {
  if (!cfg.dashboardUrl || Date.now() - dashboardAttempt < cfg.updateHours * 3_600_000) return
  dashboardAttempt = Date.now()
  await latestDashboard()
  if (dashboardBehind() && !busyWith()) startJob('Dashboard update', dashboardLatest!.version, updateDashboard)
}

type Latest = ConvexBuild & { checkedAt: number }
const UPDATE_RETRY_MS = 5 * 60_000
const imageChecks = createImageChecks(cfg.registryUrl)
let latest: Latest | null = null
let lastUpdateAttempt = 0
let updateError: string | null = null

const judgeUpdate = (inst: Instance) => Object.assign(inst, imageChecks.judge(repoOf(inst), inst.image, latest))

const checkForUpdate = singleFlight(async () => {
  lastUpdateAttempt = Date.now()
  const { newest, error } = await imageChecks.run([...fleet.values()].map(repoOf))
  updateError = error
  const moved = newest && latest && latest.commit !== newest.commit
  if (newest) latest = { ...newest, checkedAt: Date.now() }
  for (const inst of fleet.values()) judgeUpdate(inst)
  if (moved) await record('warn', 'Convex', `A newer backend image is out: commit ${newest.commit.slice(0, 10)}, built ${newest.built.slice(0, 10)}.`)
  if (newest) await upkeep.noteLatest().catch((problem: Error) => console.error(`The release list could not be updated: ${problem.message}`))
  changed()
})

const NOTABLE = /self.?host|local.?backend|migrat|breaking|secur|postgres|mysql|sqlite|persistence|storage|\bs3\b|export|import|search index|vector|node (action|executor)|scheduler|cron|memory|leak|panic|crash|docker/i
const changelogs = new Map<string, unknown>()

async function changelog(from: string) {
  if (!latest) throw Object.assign(new Error(updateError ?? 'The latest version has not been checked yet'), { status: 503 })
  if (!/^[0-9a-f]{7,40}$/.test(from)) throw Object.assign(new Error('That is not a commit'), { status: 400 })
  const key = `${from}...${latest.commit}`
  const cached = changelogs.get(key)
  if (cached) return cached
  const res = await fetch(`${cfg.githubApi}/repos/${cfg.githubRepo}/compare/${key}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'camberdock', ...(cfg.githubToken ? { authorization: `Bearer ${cfg.githubToken}` } : {}) }, signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw Object.assign(new Error(res.status === 403 || res.status === 429 ? 'GitHub is rate limiting this server. Try again in an hour.' : `GitHub answered ${res.status}`), { status: 502 })
  const data = (await res.json()) as any
  const commits = (data.commits as any[])
    .map((entry) => {
      const title = String(entry.commit.message).split('\n')[0]
      return { sha: entry.sha as string, date: entry.commit.author?.date as string, title, notable: NOTABLE.test(title) && !/^dashboard:/i.test(title) }
    })
    .reverse()
  const result = { from, to: latest.commit, built: latest.built, total: data.total_commits ?? commits.length, url: data.html_url, status: data.status, commits }
  changelogs.set(key, result)
  return result
}

const publicHosts = (inst: Instance) => [inst.url, inst.siteUrl].flatMap((url) => (url?.startsWith('https://') ? [new URL(url).host] : []))

async function checkDns(inst: Instance) {
  nextDnsCheck.set(inst.uuid, Date.now() + 3_600_000)
  try {
    const ip = await dnsTarget(inst)
    const states = await Promise.all(publicHosts(inst).map(host => dnsState(host, ip)))
    const problems = states.flatMap(state => state.problem && !state.unverified ? [state.problem] : [])
    if (problems.length) inst.dnsProblem = `DNS: ${problems.join('; ')}.`
    else if (!inst.health.ok && !isStopped(inst) && states.some(state => state.unverified)) {
      inst.dnsProblem = 'DNS could not be checked: Cloudflare could not verify the CNAME target.'
      nextDnsCheck.set(inst.uuid, Date.now() + 300_000)
    } else inst.dnsProblem = null
  } catch (error) {
    nextDnsCheck.set(inst.uuid, error instanceof DnsRateLimit ? dnsResumeAt() : Date.now() + 300_000)
    inst.dnsProblem = `DNS could not be checked: ${(error as Error).message}`
  }
}

// The instance one of these hosts already belongs to.
const ownerOf = (hosts: string[], except?: Instance) =>
  [...fleet.values()].find((inst) => inst !== except && hosts.some((host) => inst.url === `https://${host}` || inst.siteUrl === `https://${host}` || inst.domains.some((domain) => domain.host === host)))

// Any answer from Convex counts, also a refusal. Traefik's own 404 means that nothing is routed there.
async function reaches(host: string): Promise<boolean> {
  try {
    const res = await fetch(`https://${host}/version`, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
    if (res.status === 404) return !(await res.text()).startsWith('404 page not found')
    await res.body?.cancel().catch(() => {})
    return res.status < 500
  } catch {
    return false
  }
}
// With Cloudflare connected, a name that is new to the instance must be an active domain in the account. Without it
// nothing is asked: whether the name leads here shows in the test after the change.
async function notTheirs(hosts: string[]): Promise<string | null> {
  if (!cfg.cloudflareToken || !hosts.length) return null
  const zones = await listZones()
  return hosts.map((host) => ownershipProblem(host, zones)).find(Boolean) ?? null
}
const addressesOf = (host: string) => Bun.dns.lookup(host, { family: 4 }).then((found) => found.map(({ address }) => address), () => [] as string[])

const testDomains = (inst: Instance, domains: Domain[]) =>
  Promise.all(
    domains.map((domain) =>
      testDomain(domain, {
        ownership: async (host) => (cfg.cloudflareToken ? ownershipProblem(host, await listZones()) : undefined),
        dns: async (host) => {
          const ip = await dnsTarget(inst)
          if (!cfg.cloudflareToken) {
            const found = await addressesOf(host)
            return !found.length ? `${host} has no DNS record. Point it at ${ip}` : found.includes(ip) ? null : undefined
          }
          const { problem, unverified } = await dnsState(host, ip)
          return unverified ? undefined : problem
        },
      }),
    ),
  )
const mainDomains = (inst: Instance): Domain[] => [...(inst.url?.startsWith('https://') ? [{ host: new URL(inst.url).host, to: 'api' as const }] : []), ...(inst.siteUrl?.startsWith('https://') ? [{ host: new URL(inst.siteUrl).host, to: 'site' as const }] : [])]

// Removes the DNS records of hosts an instance has just given up. The work before it is done, so nothing here fails it:
// what stays behind is said instead. `ip` is read while the instance still exists.
async function dropRecords(hosts: string[], ip: string, { uuid, name }: Instance, log: (line: string) => void) {
  for (const host of hosts)
    try {
      const other = [...fleet.values()].find((inst) => inst.uuid !== uuid && [...mainDomains(inst), ...inst.domains].some((domain) => domain.host === host))
      const { problems } = await addressCollisions([host], uuid)
      if (other || problems.length) log(`The DNS record of ${host} stays, because ${other ? `${other.name} uses it` : 'another service in Coolify uses it'}.`)
      else log(await removeRecord(host, ip, name))
    } catch (error) {
      log(`The DNS record of ${host} stays: ${(error as Error).message}. Remove it in Cloudflare if you no longer need it.`)
    }
}

const nextDomainCheck = new Map<string, number>()
async function checkDomains(inst: Instance) {
  nextDomainCheck.set(inst.uuid, Date.now() + 300_000)
  const silent = async () => (await Promise.all(inst.domains.map(async ({ host }) => ((await reaches(host)) ? [] : [host])))).flat()
  let found = await silent()
  if (found.length) {
    await sleep(20_000)
    const again = await silent()
    found = found.filter((host) => again.includes(host))
  }
  const current = fleet.get(inst.uuid)
  if (current) current.silentDomains = found.filter((host) => current.domains.some((domain) => domain.host === host))
}

type CreateInput = {
  name: string
  projectUuid: string
  apiHost: string
  siteHost: string
  tag: string
  backendCpus: string
  backendMemory: string
  postgresCpus: string
  postgresMemory: string
  storage: Record<string, string>
  // Empty means the best fit at the moment the service is created.
  serverUuid: string
}

const ownCopies = () =>
  [...fleet.values()].filter((inst) => Object.keys(STORAGE_VARS).some((key) => !inst.refs[key] && inst.env[key] && inst.env[key] === cfg.instanceEnv[key]))

const OWNER_RE = /\[camberdock:([\w/-]+)\]/
const ownerOfService = (service: any) => String(service?.description ?? '').match(OWNER_RE)?.[1] ?? null

// The fleet only holds services discovery has seen, so a service created moments ago, or one that never
// started, is looked up in Coolify itself before an address is handed out again.
async function addressCollisions(hosts: string[], except?: string, owner?: string) {
  const services = await coolify<any[]>('GET', '/services')
  // A service this same environment created earlier is resumed, not reported as a collision.
  const ours = new Set(services.filter((service) => service.uuid === except || (owner && ownerOfService(service) === owner)).map((service) => String(service.uuid)))
  const problems = services.flatMap((service) => {
    if (ours.has(service.uuid)) return []
    const routed = [service.fqdn, ...(service.applications ?? []).map((app: any) => app.fqdn)].join(',')
    const used = hosts.filter((host) => new RegExp(`https?://${host.replaceAll('.', '\\.')}(:\\d+)?(/|,|$)`).test(routed))
    const by = ownerOfService(service)
    return used.map((host) => `${host} is already routed to Coolify service ${service.name} (${service.uuid}${by ? `, created by Camberdock for ${by}` : ''})`)
  })
  return { ours, problems }
}

// sslip.io answers any name that holds an address with that address, so these work without a domain. The server
// is settled now, because its address is in the name.
async function giveFreeAddresses(input: Omit<CreateInput, 'storage'>) {
  await freshServers()
  const { uuid, name } = choose(placementServers(inventory.list(), placedInstances()), input, input.serverUuid)
  const ip = await inventory.ipOf(inventory.get(uuid)).catch(() => null)
  if (!ip || !/^[\d.]+$/.test(ip)) throw Object.assign(new Error(`The public address of ${name} is unknown, so it cannot get a free one. Give both addresses, or set the server's address on the Servers page.`), { status: 400 })
  const label = input.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'convex'
  input.serverUuid = uuid
  input.apiHost = `${label}-api.${ip.replaceAll('.', '-')}.sslip.io`
  input.siteHost = `${label}-site.${ip.replaceAll('.', '-')}.sslip.io`
}

async function validateCreate(body: any, except?: string): Promise<CreateInput> {
  const input: Omit<CreateInput, 'storage'> = {
    name: String(body.name ?? '').trim(),
    projectUuid: String(body.projectUuid ?? ''),
    apiHost: String(body.apiHost ?? '').trim().toLowerCase(),
    siteHost: String(body.siteHost ?? '').trim().toLowerCase(),
    tag: String(body.tag || 'latest').trim(),
    backendCpus: String(body.backendCpus || '2'),
    backendMemory: String(body.backendMemory || '4G'),
    postgresCpus: String(body.postgresCpus || '1'),
    postgresMemory: String(body.postgresMemory || '2G'),
    serverUuid: String(body.serverUuid ?? '').trim(),
  }
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 })
  if (!/^[\w .-]{2,60}$/.test(input.name)) throw bad('Name: 2 to 60 letters, digits, spaces, dots or dashes')
  if (input.serverUuid && !/^[\w-]{1,64}$/.test(input.serverUuid)) throw bad('That is not a Coolify server UUID')
  if (!/^\d+(\.\d+)?$/.test(input.backendCpus) || !/^\d+(\.\d+)?$/.test(input.postgresCpus)) throw bad('CPUs must be a number')
  if (![input.backendMemory, input.postgresMemory].every((value) => /^\d+[MG]$/i.test(value))) throw bad('Memory looks like 2G or 512M')
  if (!cfg.cloudflareToken && !input.apiHost && !input.siteHost) await giveFreeAddresses(input)
  const projects = input.projectUuid ? [] : await coolify<{ uuid: string }[]>('GET', '/projects')
  if (projects.length > 1) throw bad('Pick a Coolify project')
  if (!HOST_RE.test(input.apiHost) || !HOST_RE.test(input.siteHost)) throw bad('Both addresses must be plain hostnames, like cloud-convex.example.com')
  if (input.apiHost === input.siteHost) throw bad('The API and site addresses must differ')
  if (!/^[\w.-]{1,128}$/.test(input.tag)) throw bad('That is not a valid image tag')
  const collisions = await addressCollisions([input.apiHost, input.siteHost], except, typeof body.owner === 'string' ? body.owner : undefined)
  for (const host of [input.apiHost, input.siteHost])
    if ([...fleet.values()].some((inst) => !collisions.ours.has(inst.uuid) && (inst.url === `https://${host}` || inst.siteUrl === `https://${host}` || inst.domains.some((domain) => domain.host === host)))) throw bad(`${host} is already used by another instance`)
  if (collisions.problems.length) throw bad(`${collisions.problems.join('; ')}. If an earlier run left it behind, delete it in Coolify or attach it, then try again.`)
  const storage = await teamStorage()
  // Convex ties a deployment to its storage when its database is created, so starting it without
  // the keys cannot be fixed later by adding them.
  if (!storage.readable) throw bad('Cannot read the Coolify team variables that hold the R2 keys. Give the Coolify token read access.')
  if (storage.missing.length) throw bad(`New instances read their R2 keys from Coolify team variables, but ${storage.missing.join(', ')} ${storage.missing.length === 1 ? 'is' : 'are'} missing. Add ${storage.missing.length === 1 ? 'it' : 'them'} in Coolify under Shared Variables, Team.`)
  // A Coolify nobody has used yet has no project to put an instance in.
  if (!input.projectUuid) input.projectUuid = projects[0]?.uuid ?? (await coolify<{ uuid: string }>('POST', '/projects', { name: 'Convex' })).uuid
  return { ...input, storage: storage.env }
}

// Coolify's server list is read again here rather than trusted from when the form was filled in.
async function freshServers() {
  await Promise.all([inventory.refresh(), discover().catch(() => {})])
  const { error } = inventory.status()
  if (error) throw Object.assign(new Error(`Could not read the servers from Coolify, so nothing was changed: ${error}`), { status: 502 })
}

// null when this panel does not manage DNS. Throws rather than fall back to the panel's own address.
async function dnsAddressOf(server: ManagedServer | null) {
  if (!cfg.cloudflareToken) return null
  const ip = await inventory.ipOf(server)
  if (!ip) throw Object.assign(new Error(`The public address of ${server?.name ?? 'the server'} is unknown, so DNS cannot be pointed at it. Set it on the Servers page${server ? ' or choose another server' : ''}.`), { status: 400 })
  return ip
}

async function placeNew(input: CreateInput) {
  await freshServers()
  const limits = { backendCpus: input.backendCpus, backendMemory: input.backendMemory, postgresCpus: input.postgresCpus, postgresMemory: input.postgresMemory }
  const choice = choose(placementServers(inventory.list(), placedInstances()), limits, input.serverUuid)
  return { ...choice, ip: await dnsAddressOf(inventory.get(choice.uuid)) }
}

async function pointNewAddresses(input: Pick<CreateInput, 'name' | 'apiHost' | 'siteHost'>, log: (line: string) => void, target: { name: string; ip: string | null }) {
  if (cfg.cloudflareToken && target.ip) {
    for (const host of [input.apiHost, input.siteHost]) await pointAtServer(host, recordNote(input.name), log, target.ip)
  } else if (input.apiHost.endsWith('.sslip.io')) log(`Using free addresses: ${input.apiHost} and ${input.siteHost}.`)
  else log(`No CLOUDFLARE_API_TOKEN set. Skipping DNS: point both addresses at ${target.name} yourself.`)
}

async function create(input: CreateInput, log: (line: string) => void, options: { owner?: string; created?: (uuid: string, serverUuid: string) => Promise<void> } = {}) {
  const placement = await placeNew(input)
  log(`Placing it on ${placement.name}${input.serverUuid ? ', as chosen' : ', the best fit'}.`)
  for (const warning of placement.warnings) log(warning)
  await pointNewAddresses(input, log, placement)

  const compose = readTemplate()
    .replaceAll('__BACKEND_CPUS__', input.backendCpus)
    .replaceAll('__BACKEND_MEMORY__', input.backendMemory)
    .replaceAll('__POSTGRES_CPUS__', input.postgresCpus)
    .replaceAll('__POSTGRES_MEMORY__', input.postgresMemory)

  const { uuid } = await coolify('POST', '/services', {
    name: input.name,
    project_uuid: input.projectUuid,
    environment_name: 'production',
    server_uuid: placement.uuid,
    ...(placement.destination ? { destination_uuid: placement.destination } : {}),
    instant_deploy: false,
    docker_compose_raw: Buffer.from(compose).toString('base64'),
    ...(options.owner ? { description: `Provisioned by Camberdock [camberdock:${options.owner}]` } : {}),
    // The ports say which of the backend's two listeners each address reaches.
    urls: [{ name: 'backend', url: `https://${input.apiHost}:3210,https://${input.siteHost}:3211` }],
  })
  log(`Created Coolify service ${uuid} on ${placement.name}.`)
  await options.created?.(uuid, placement.uuid)
  return startCreated(uuid, input, log)
}

// Also finishes a start an earlier run began: secrets already set are kept, because Postgres was
// initialised with that password the first time it ran.
async function startCreated(uuid: string, input: CreateInput, log: (line: string) => void) {
  const { env } = await serviceEnv(uuid)
  if (env.INSTANCE_SECRET && env.DB_PASSWORD) {
    log('Secrets were already set by the earlier run. Keeping them.')
  } else {
    const dbPassword = randomBytes(24).toString('hex')
    await setEnv(uuid, {
      ...input.storage,
      INSTANCE_SECRET: randomBytes(32).toString('hex'),
      DB_PASSWORD: dbPassword,
      POSTGRES_URL: `postgresql://postgres:${dbPassword}@postgres:5432`,
      CONVEX_CLOUD_ORIGIN: `https://${input.apiHost}`,
      CONVEX_SITE_ORIGIN: `https://${input.siteHost}`,
      CONVEX_TAG: input.tag,
    })
  }
  if ((await probe(`https://${input.apiHost}`)).ok) log('Already answering.')
  else {
    await coolify('POST', `/services/${uuid}/start`)
    log('Secrets set and service started. Waiting for it to answer.')
  }

  const version = await waitUntilUp(`https://${input.apiHost}`, cfg.createWaitSeconds)
  if (!version) throw new Error(`The backend did not come up within ${createWait}. Look at service ${uuid} in Coolify.`)
  log(`Answering as ${version}.`)

  await discover()
  const inst = fleet.get(uuid)
  if (!inst) throw new Error('Created, but it does not show up in Coolify service list')
  inst.adminKeyOk = await checkAdminKey(inst)
  log(inst.adminKeyOk ? 'Admin key generated and accepted by the backend.' : 'Admin key generated, but the backend has not accepted it yet.')
  log('It has no functions yet. Its Code tab links a repository or gives the exact command to run from your project.')
  return uuid as string
}

// Points an instance at its addresses in one go: DNS, Coolify's routing, and the origins Convex reports. The two main
// addresses are those Convex puts in file links and sign-in tokens. The extra domains only lead to it.
async function setDomains(inst: Instance, apiHost: string, siteHost: string, domains: Domain[], removeDns: boolean, log: (line: string) => void) {
  const kept = new Set([apiHost, siteHost, ...domains.map(({ host }) => host)])
  const dropped = [...mainDomains(inst), ...inst.domains].map(({ host }) => host).filter((host) => !kept.has(host))
  const before = { url: inst.url, siteUrl: inst.siteUrl, domains: inst.domains, other: inst.otherRoutes }
  const sameMain = before.url === `https://${apiHost}` && before.siteUrl === `https://${siteHost}`
  const added = domains.filter(({ host }) => !before.domains.some((domain) => domain.host === host) && ![before.url, before.siteUrl].includes(`https://${host}`))
  if (cfg.cloudflareToken) {
    const ip = await dnsTarget(inst)
    if (!sameMain) for (const host of [apiHost, siteHost]) await pointAtServer(host, recordNote(inst.name), log, ip)
    for (const { host } of added) await pointAtServer(host, recordNote(inst.name), log, ip)
  } else if (!sameMain || added.length) log(`DNS is not set up on this panel. Point new addresses at ${await dnsTarget(inst).catch(() => 'the server')} yourself.`)
  const apply = async (api: string, site: string, extra: Domain[], origins: boolean) => {
    await coolify('PATCH', `/services/${inst.uuid}`, { urls: [{ name: 'backend', url: writeRoutes(api, site, extra, before.other) }], force_domain_override: true })
    if (origins) await setEnv(inst.uuid, { CONVEX_CLOUD_ORIGIN: `https://${api}`, CONVEX_SITE_ORIGIN: `https://${site}` })
    await restartPinned(inst, log)
    return waitUntilUp(`https://${api}`, cfg.createWaitSeconds)
  }
  log(`Routing ${[apiHost, ...domains.filter(({ to }) => to === 'api').map(({ host }) => host)].join(', ')} to the API and ${[siteHost, ...domains.filter(({ to }) => to === 'site').map(({ host }) => host)].join(', ')} to HTTP actions, then restarting.`)
  if (await apply(apiHost, siteHost, domains, !sameMain)) {
    log(`${inst.name} answers at https://${apiHost}.${sameMain ? '' : ' Update CONVEX_SELF_HOSTED_URL in your projects.'}`)
    // A certificate takes a moment, and a record elsewhere may not be there yet. Neither is a reason to undo the rest.
    const deadline = Date.now() + Math.min(cfg.createWaitSeconds, 90) * 1000
    let results = await testDomains(inst, domains)
    while (results.some((result) => !result.ok) && Date.now() < deadline) {
      await sleep(5000)
      const again = await testDomains(inst, results.filter((result) => !result.ok))
      results = results.map((result) => again.find(({ host }) => host === result.host) ?? result)
    }
    for (const { host, ok, steps } of results) log(ok ? `${host} works.` : `${host} does not work yet. ${steps.find((step) => step.state === 'fail')!.detail} The route is in place, so test it again in a few minutes.`)
    if (cfg.cloudflareToken && dropped.length) {
      if (removeDns) await dropRecords(dropped, await dnsTarget(inst), inst, log)
      else log(`The DNS ${dropped.length === 1 ? 'record' : 'records'} of ${dropped.join(', ')} ${dropped.length === 1 ? 'was' : 'were'} left in Cloudflare.`)
    }
    return
  }
  const hadRealAddress = before.url?.startsWith('https://') && before.siteUrl?.startsWith('https://')
  if (!hadRealAddress) throw new Error(`${inst.name} did not answer at https://${apiHost} within ${createWait}. Check the DNS record and the certificate in Coolify.`)
  log(`No answer at https://${apiHost} within ${createWait}. Putting the previous addresses back.`)
  const restored = await apply(new URL(before.url!).host, new URL(before.siteUrl!).host, before.domains, !sameMain)
  throw new Error(restored ? `The new addresses did not work, so ${inst.name} is back on ${before.url}` : `The new addresses did not work and ${inst.name} is not answering on ${before.url} either. Check it in Coolify.`)
}

// ---- Applications: production, development and preview instances provisioned and promoted as a group.
// The rules live in server/applications; this adapter is the only way they reach the fleet.
import { createApplications, type Host as ApplicationHost } from './server/applications/service'
import { SECRET_OMITTED, TABLE_NAME } from './server/applications/model'
import { githubWriter, readPullRequests } from './server/applications/github'
const applicationHost: ApplicationHost = {
  dataDir: cfg.dataDir,
  features: () => ({ git: cfg.gitDeploys, dns: Boolean(cfg.cloudflareToken), githubWrite: Boolean(cfg.githubToken) }),
  // Only used when an application turns preview status checks or link comments on.
  githubSend: cfg.githubToken ? githubWriter(cfg.githubApi, cfg.githubToken) : undefined,
  instance(uuid) {
    const inst = fleet.get(uuid)
    if (!inst) return null
    const history = codeHistory[uuid] ?? []
    return {
      uuid,
      name: inst.name,
      url: inst.url,
      siteUrl: inst.siteUrl,
      tag: inst.usesTagVar ? inst.tag : null,
      healthy: inst.health.ok,
      version: inst.health.version,
      limits: inst.compose ? readLimits(inst.compose) : null,
      source: sources[uuid] ?? null,
      liveCommit: liveCode(uuid)?.commit ?? null,
      deployedCommits: [...new Set(history.filter((entry) => entry.ok).map((entry) => entry.commit))],
      stopped: isStopped(inst) ? true : /^running/.test(inst.status ?? '') ? false : null,
    }
  },
  addressOwner: (address) => ownerOf([address])?.name ?? null,
  actor: () => actorStore.getStore() || null,
  startJob,
  busy: () => Boolean(busyWith()),
  async validate(input) {
    await placeNew(await validateCreate({ ...input, ...input.limits }))
  },
  async provision(input, log, created) {
    return create(await validateCreate({ ...input, ...input.limits }), log, { owner: input.owner, created })
  },
  // The service already exists, so its DNS follows the server it is on, never a fresh choice.
  async resume(uuid, input, log) {
    const checked = await validateCreate({ ...input, ...input.limits }, uuid)
    await freshServers()
    const server = inventory.locate(uuid, input.serverUuid)
    if (!server && inventory.list().length > 1) throw new Error(`Coolify does not say which server service ${uuid} is on, so its DNS was not changed. Refresh the Servers page and retry.`)
    await pointNewAddresses(checked, log, { name: server?.name ?? 'the server', ip: await dnsAddressOf(server) })
    await startCreated(uuid, checked, log)
  },
  async ownership(uuid, owner) {
    let service: any
    try {
      service = await coolify('GET', `/services/${uuid}`)
    } catch (error) {
      if ((error as { coolifyStatus?: number }).coolifyStatus === 404) return { state: 'missing' }
      throw new Error(`Could not ask Coolify about service ${uuid}, so nothing was changed: ${(error as Error).message}`)
    }
    const found = ownerOfService(service)
    if (found === owner) return { state: 'owned' }
    return { state: 'foreign', detail: found ? `that service is marked as created for ${found}` : 'that service carries no mark saying this panel created it' }
  },
  async findOwned(owner) {
    return (await coolify<any[]>('GET', '/services')).filter((service) => ownerOfService(service) === owner).map((service) => String(service.uuid))
  },
  async linkSource(uuid, link) {
    const source = parseSource(link)
    await github(`/repos/${source.repo}`)
    heads.set(uuid, { ...(await branchHead(source)), at: Date.now() })
    sources[uuid] = source
    await saveSources()
  },
  branchHead: (repo, branch) => branchHead({ repo, branch, path: '', autoDeploy: false }),
  deploy: (uuid, sha, options, log) => deployCode(instanceOr404(uuid), { sha, allowIndexDeletes: options.allowIndexDeletes }, log),
  backup: async (uuid, log) => void (await backup(instanceOr404(uuid), true, log)),
  lastBackup: async (uuid) => (await listBackups(instanceOr404(uuid))).find(entry => entry.verified === true)?.time ?? null,
  async verify(uuid) {
    const inst = instanceOr404(uuid)
    const answer = inst.url ? await probe(inst.url) : { ok: false, version: null }
    const checks = [
      { name: 'Answering', ok: answer.ok, detail: answer.ok ? `version ${answer.version}` : `no answer at ${inst.url ?? 'any address'}` },
      { name: 'Addresses', ok: Boolean(inst.url?.startsWith('https://') && inst.siteUrl?.startsWith('https://')), detail: `${inst.url ?? 'none'} and ${inst.siteUrl ?? 'none'}` },
    ]
    inst.adminKeyOk = await checkAdminKey(inst)
    checks.push({ name: 'Admin key', ok: inst.adminKeyOk === true, detail: inst.adminKeyOk ? 'accepted' : 'not accepted' })
    if (cfg.cloudflareToken) {
      await checkDns(inst)
      checks.push({ name: 'DNS', ok: !inst.dnsProblem, detail: inst.dnsProblem ?? 'both records point at this server' })
    }
    return checks
  },
  envList: async (uuid) => Object.fromEntries((await convexEnv(instanceOr404(uuid))).map(({ name, value, secret }) => [name, secret ? SECRET_OMITTED : value])),
  async envSet(uuid, values) {
    const inst = instanceOr404(uuid)
    const project = await cliProject()
    for (const [name, value] of Object.entries(values)) {
      const valueFile = join(cfg.dataDir, `env-value-${randomBytes(8).toString('hex')}`)
      await writeFile(valueFile, value, { mode: 0o600 })
      await cli(inst, project, ['env', 'set', name, '--from-file', valueFile]).finally(() => unlink(valueFile).catch(() => {}))
    }
  },
  async tables(uuid) {
    const out = await cli(instanceOr404(uuid), await cliProject(), ['data'])
    return [...new Set(out.split('\n').map((line) => line.trim()).filter((line) => TABLE_NAME.test(line)))].sort()
  },
  async envRemove(uuid, names) {
    const inst = instanceOr404(uuid)
    const project = await cliProject()
    for (const name of names) await cli(inst, project, ['env', 'remove', name])
  },
  // Kept apart from the instance's backups, so a copy neither counts toward retention nor goes off-site.
  async exportData(uuid, log) {
    const inst = instanceOr404(uuid)
    if (!inst.url) throw new Error(`${inst.name} has no address to export from`)
    const file = join(cfg.dataDir, 'recovery', `copy-${randomBytes(6).toString('hex')}.zip`)
    const { code, out, err } = await runExport(['--url', inst.url, '--admin-key', await adminKey(inst)], await cliProject(), file, log)
    const report = code === 0 ? await inspectArchive(file) : null
    if (!report?.ok) {
      await unlink(file).catch(() => {})
      throw new Error(report ? `The export of ${inst.name} read back damaged: ${report.problems.join('; ')}` : `Exporting ${inst.name} failed: ${(err || out).trim().slice(-300)}`)
    }
    log(`Exported ${inst.name} and read it back: ${describeReport(report)}.`)
    return { file, tables: report.tables }
  },
  discardExport: (file) => unlink(file).catch(() => {}),
  safetyBackup: async (uuid, log) => basename(await safetyBackup(instanceOr404(uuid), log)),
  async importTable(uuid, file, table, log) {
    const target = instanceOr404(uuid)
    const dir = join(cfg.dataDir, `copy-${randomBytes(6).toString('hex')}`)
    try {
      await mkdir(dir, { recursive: true })
      const unpacked = await run(['unzip', '-o', '-j', file, `${table}/documents.jsonl`, '-d', dir])
      if (unpacked.code !== 0) throw new Error(`the export has no ${table}/documents.jsonl`)
      await cli(target, await cliProject(), ['import', '--table', table, '--format', 'jsonLines', '--replace', '-y', join(dir, 'documents.jsonl')])
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
    log(`Imported ${table} into ${target.name}.`)
  },
  applyLimits: (uuid, limits, log) => {
    const inst = instanceOr404(uuid)
    return applySettings(inst, inst.name, limits, log)
  },
  async remove(uuid, log) {
    const inst = instanceOr404(uuid)
    const blocked = moveGuard(inst)
    if (blocked) throw new Error(blocked)
    if (inst.rebuild) throw new Error('A rebuild is waiting on it')
    const hosts = [...mainDomains(inst), ...inst.domains].map(({ host }) => host)
    const ip = cfg.cloudflareToken ? await dnsTarget(inst).catch(() => null) : null
    await coolify('DELETE', `/services/${uuid}?delete_volumes=true&delete_configurations=true`)
    fleet.delete(uuid)
    delete sources[uuid]
    await saveSources()
    log(`Deleted ${inst.name} and its database volume.`)
    if (ip) await dropRecords(hosts, ip, inst, log)
    else if (cfg.cloudflareToken) log(`The DNS records of ${hosts.join(', ')} stay, because the address of its server is unknown. Remove them in Cloudflare.`)
  },
  pulls: (repo, tracked) => readPullRequests(github, repo, tracked),
  inMaintenance: automationPaused,
  powerBlocked(uuid) {
    const inst = fleet.get(uuid)
    if (!inst) return 'it is not in the fleet'
    const move = moveGuard(inst)
    if (move) return move
    if (inst.rebuild) return `${inst.name} has a rebuild waiting. Finish or undo it on the instance page first`
    if (inMaintenance(uuid)) return `${inst.name} is in a maintenance window. Wake it after the window ends, or remove the window`
    return null
  },
  record: (level, instance, text) => void record(level, instance, text),
  activity(uuid) {
    if (!fleet.get(uuid)) return null
    // Column 6 is the backend container's average CPU between samples, in percent of one core.
    const samples = (metrics.get(uuid) ?? []).map((sample) => ({ at: sample[0], cpu: sample.length > 6 ? (sample[6] ?? null) : null }))
    const deployed = (codeHistory[uuid] ?? []).map((entry) => entry.at)
    return { samples, everySeconds: cfg.metricEverySeconds, lastDeployAt: deployed.length ? Math.max(...deployed) : null }
  },
  async sleep(uuid, log) {
    const inst = instanceOr404(uuid)
    const blocked = moveGuard(inst)
    if (blocked) throw new Error(blocked)
    if (inst.rebuild) throw new Error('A rebuild is waiting on it')
    await coolify('POST', `/services/${uuid}/stop`)
    log(`Coolify accepted the stop for ${inst.name}.`)
  },
  async wake(uuid, log) {
    const inst = instanceOr404(uuid)
    const blocked = moveGuard(inst)
    if (blocked) throw new Error(blocked)
    if (inst.rebuild) throw new Error('A rebuild is waiting on it')
    if (!inst.url) throw new Error(`${inst.name} has no address to check once started`)
    await pinCurrentImage(inst, log).catch(() => {})
    await coolify('POST', `/services/${uuid}/start`)
    log(`Started ${inst.name}. Waiting for it to answer.`)
    const version = await waitUntilUp(inst.url, cfg.createWaitSeconds)
    if (!version) throw new Error(`${inst.name} did not answer at ${inst.url} within ${cfg.createWaitSeconds} seconds`)
    inst.health = { ...inst.health, ok: true, version, checkedAt: Date.now(), fails: 0 }
  },
  async extractTable(archive, table) {
    if (!TABLE_NAME.test(table)) throw new Error(`${table} is not a table name`)
    const dir = join(cfg.dataDir, 'recovery', `extract-${randomBytes(6).toString('hex')}`)
    const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {})
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const unpacked = await run(['unzip', '-o', '-j', archive, `${table}/documents.jsonl`, '-d', dir])
    if (unpacked.code !== 0) {
      await cleanup()
      throw new Error(`the export has no ${table}/documents.jsonl`)
    }
    return { file: join(dir, 'documents.jsonl'), cleanup }
  },
  async importDocuments(uuid, table, file, log) {
    const target = instanceOr404(uuid)
    await cli(target, await cliProject(), ['import', '--table', table, '--format', 'jsonLines', '--replace', '-y', file])
    log(`Imported ${table} into ${target.name}.`)
  },
}
const applications = await createApplications(applicationHost)
powerHeld = applications.powerHeld

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })

function backupView(uuid: string, name: string) {
  const seen = backupSeen.get(uuid)
  if (!seen) return null
  const running = jobs.some((job) => job.status === 'running' && /backup/i.test(job.kind) && (job.target === name || (!job.scope && protectionStore.nightly?.pending.includes(uuid))))
  return { lastAt: seen.lastAt, ...seen.schedule, limitHours: ageLimitHours(protection.maxAgeHours, seen.schedule.every), running }
}

const publicInstance = ({ secret, restarts, env, refs, compose, dnsProblem, logProblems, otherRoutes, silentDomains, ...rest }: Instance) => ({ ...rest, power: beingMade(rest) ?? power.of(rest.uuid), hasSecret: Boolean(secret), stopped: isStopped(rest as Instance), held: held.has(rest.uuid), code: codeView(rest.uuid), limits: readLimits(compose), backup: backupView(rest.uuid, rest.name), onDisk: onDisk({ compose, env } as Instance) })

function instanceOr404(uuid: string): Instance {
  const inst = fleet.get(uuid)
  if (!inst) throw Object.assign(new Error('No such instance'), { status: 404 })
  return inst
}

const audit = auditLog(cfg.dataDir)

const clientErrors: number[] = []
// A crash in someone's browser is invisible from the server unless the page reports it.
async function clientError(req: Request) {
  const body = await req.json().catch(() => ({}))
  const now = Date.now()
  while (clientErrors.length && clientErrors[0] < now - 60_000) clientErrors.shift()
  if (clientErrors.length < 20) {
    clientErrors.push(now)
    const text = (value: unknown, max: number) => String(value ?? '').replace(/[\r\n]+/g, ' | ').slice(0, max)
    console.error(`Page error for ${actorStore.getStore() || 'someone'} on ${text(body.page, 100)}: ${text(body.message, 300)} [${text(body.agent, 160)}] ${text(body.stack, 3000)}`)
  }
  return json({ ok: true })
}

async function api(req: Request, url: URL, internalRequest = false): Promise<Response> {
  if (req.method === 'POST' && url.pathname === '/api/client-error') return clientError(req)
  if (req.method === 'GET' && url.pathname === '/api/audit') return json(await audit.search(url.searchParams.get('q') ?? ''))
  if (req.method === 'GET' && !url.pathname.endsWith('/admin-key')) return handlePanelRequest(req, url, internalRequest)
  const entry = { at: Date.now(), actor: actorStore.getStore() || 'Shared password', method: req.method, ...describeRequest(url.pathname) }
  try {
    const response = await handlePanelRequest(req, url, internalRequest)
    await audit.write({ ...entry, status: response.status })
    return response
  } catch (error) {
    await audit.write({ ...entry, status: (error as {status?: number}).status ?? 500 })
    throw error
  }
}

// ---- Cloudflare Access, set up from the panel. The Cloudflare token is in the request and nowhere else.
let settingUpAccess = false
async function accessRoutes(req: Request, method: string, action: string | undefined, body: any): Promise<Response> {
  const { saved } = ownAccess
  if (method === 'GET' && !action) {
    const ready = saved && !saved.confirmedAt ? await asksToSignIn(saved.host, saved.team) : false
    return json({ state: accessOn ? 'on' : saved ? 'trial' : 'off', host: saved?.host ?? null, emails: saved?.emails ?? [], ready, canMove: canRoute(cfg.routeFile) } satisfies AccessStatus)
  }
  if (accessOn) return json({ error: 'People already sign in through an identity provider.' }, 409)
  if (method === 'POST' && action === 'connect') return json(await cloudflareAccess(String(body.token ?? '').trim(), { api: cfg.cloudflareUrl }).connect())
  if (method === 'POST' && action === 'protect') {
    if (settingUpAccess) return json({ error: 'This is already running.' }, 409)
    const host = String(body.host ?? '').trim().toLowerCase()
    const emails = parseEmails(body.emails)
    const without = emails.filter((email) => panelRole(email) !== 'owner')
    if (rolesOn && without.length === emails.length) return json({ error: 'TEAM_ROLES names none of these people as owner, so nobody could manage the panel. Add an owner there, or invite one here.' }, 400)
    const here = req.headers.get('host')?.replace(/:\d+$/, '').toLowerCase()
    const moves = host !== here
    if (moves && !canRoute(cfg.routeFile)) return json({ error: `The panel cannot give itself a new address here. Add https://${host} to it in Coolify first and open it there, then do this again.` }, 409)
    settingUpAccess = true
    try {
      const made = await cloudflareAccess(String(body.token ?? '').trim(), { api: cfg.cloudflareUrl }).protect({ host, emails, ip: await serverIp() })
      const next = { ...made, at: Date.now(), confirmedAt: null, routed: moves }
      writeAccess(cfg.dataDir, next)
      forgetAccessKeys()
      useOwnAccess(next)
      if (moves) writeRoute(cfg.routeFile, host)
      record('info', 'Sign-in', `Cloudflare Access is ready at ${host}. The password works until someone has signed in there.`)
      return json({ state: 'trial', host })
    } finally {
      settingUpAccess = false
    }
  }
  if (method === 'DELETE' && !action) {
    writeAccess(cfg.dataDir, null)
    useOwnAccess(null)
    if (canRoute(cfg.routeFile)) writeRoute(cfg.routeFile, null)
    return json({ state: 'off' })
  }
  return json({ error: 'Not found' }, 404)
}

// The first person to arrive through Access proves it works, and ends the password.
async function confirmAccess(req: Request): Promise<string | null> {
  if (accessOn || !ownAccess.saved) return null
  const user = await accessUser(req)
  if (!user?.includes('@') || panelRole(user) !== 'owner') return null
  const next = { ...ownAccess.saved, confirmedAt: Date.now() }
  writeAccess(cfg.dataDir, next)
  useOwnAccess(next)
  record('info', 'Sign-in', `${user} signed in through Cloudflare Access. The panel password no longer works.`)
  return user
}

async function handlePanelRequest(req: Request, url: URL, internalRequest: boolean): Promise<Response> {
  const [, , resource, uuid, action, step] = url.pathname.split('/')
  const method = req.method
  const body = method === 'GET' ? {} : await req.json().catch(() => ({}))

  if (resource === 'stream' && method === 'GET') return stream(actorStore.getStore() || null)
  if (resource === 'state' && method === 'GET') return json(internalRequest ? await snapshot() : panelSnapshot(await snapshot(), actorStore.getStore() || null))
  if (resource === 'doctor' && method === 'GET') return json(await doctor())
  if (resource === 'config-backup' && !uuid && method === 'GET') return json(await configBackups.status())
  if (resource === 'config-backup' && !uuid && method === 'POST') return json(await configBackups.run())
  if (resource === 'monitoring' && monitoring) return monitoring.handle(method, url.pathname.split('/').slice(3), url.searchParams, body)
  if (resource === 'memory') return memoryWatch.handle(method, url.pathname.split('/').slice(3), body)
  if (resource === 'panel-update') {
    const answer = await updates.handle(method, uuid, body)
    return answer ? json(answer) : json({ error: 'Not found' }, 404)
  }
  if (resource === 'access') return accessRoutes(req, method, uuid, body)
  if (resource === 'setup-steps' && uuid && method === 'POST') {
    if (!setupNow().some((step) => step.id === uuid)) return json({ error: 'No such step' }, 404)
    if (body.skip === true) skippedSteps.add(uuid)
    else skippedSteps.delete(uuid)
    await saveFile(setupFile(), JSON.stringify([...skippedSteps]))
    changed()
    return json({ setup: setupNow() })
  }
  if (resource === 'functions' && !uuid) {
    const handled = functions.handle(method, url.searchParams)
    if (handled) return handled
  }
  if (resource === 'upkeep') {
    const handled = await upkeep.handle(method, url.pathname.split('/').slice(3), url.searchParams, body)
    if (handled) return handled
  }
  const automated = await automationApi(method, resource, uuid, action, body)
  if (automated) return automated
  const moved = await fleetApi(req, url, body, fleetRoutes)
  if (moved) return moved
  const provisioned = await provisioningApi(method, url.pathname, url, body, provisioning)
  if (provisioned) return provisioned
  if (resource === 'dashboard' && uuid === 'update' && method === 'POST') {
    if (!cfg.dashboardUrl) return json({ error: 'Set DASHBOARD_URL on the panel first' }, 400)
    const job = startJob('Dashboard update', 'Convex dashboard', updateDashboard)
    return json({ job: job.id }, 202)
  }
  if (resource === 'policy' && method === 'GET') return json({ policy, rollout, latest, canUpgrade: await canPull() })
  if (resource === 'policy' && method === 'POST') {
    const known = (value: unknown) => typeof value === 'string' && fleet.has(value)
    const next: Policy = {
      autoUpgrade: body.autoUpgrade === true,
      canary: known(body.canary) ? body.canary : null,
      soakHours: Number(body.soakHours),
      quietHour: Number(body.quietHour),
      restarts: Array.isArray(body.restarts) ? body.restarts.filter(known) : [],
      cleanStorage: body.cleanStorage === true,
      sizing: SIZING_MODES.includes(body.sizing) ? body.sizing : policy.sizing,
      fixes: typeof body.fixes === 'boolean' ? body.fixes : policy.fixes,
      backupEvery:
        body.backupEvery && typeof body.backupEvery === 'object'
          ? Object.fromEntries(Object.entries(body.backupEvery as Record<string, unknown>).filter(([uuid, hours]) => fleet.has(uuid) && BACKUP_EVERY.includes(Number(hours))).map(([uuid, hours]) => [uuid, Number(hours)]))
          : policy.backupEvery,
    }
    if (!Number.isInteger(next.quietHour) || next.quietHour < 0 || next.quietHour > 23) return json({ error: 'The quiet hour is a whole number from 0 to 23' }, 400)
    if (!(next.soakHours >= 0 && next.soakHours <= 720)) return json({ error: 'The wait is between 0 and 720 hours' }, 400)
    if (next.autoUpgrade && !(await canPull())) return json({ error: 'Automatic upgrades need the panel to have Docker access, to know which image each instance runs' }, 400)
    if (next.sizing !== 'off' && next.sizing !== policy.sizing && !(await canPull())) return json({ error: 'Sizing needs the panel to have Docker access, to read what each instance uses' }, 400)
    policy = next
    await saveFile(policyFile(), JSON.stringify(policy, null, 2))
    await record('info', 'Fleet', `Automation settings changed${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)
    return json({ policy })
  }
  if (resource === 'storage' && !uuid && method === 'GET') return json(storageView())
  if (resource === 'storage' && uuid === 'clean' && method === 'POST') return json({ job: startJob('Storage cleanup', 'unused bucket files', cleanStorage).id }, 202)
  if (resource === 'storage' && uuid === 'restore' && method === 'POST') return json({ job: startJob('Restore from trash', 'all buckets', restoreTrash).id }, 202)
  if (resource === 'storage' && uuid === 'empty-trash' && method === 'POST') {
    if (body.confirm !== 'delete') return json({ error: 'Type delete to confirm' }, 400)
    return json({ job: startJob('Empty trash', 'all buckets', emptyTrash).id }, 202)
  }
  if (resource === 'storage' && uuid === 'scan' && method === 'POST') return json({ job: startJob('Storage scan', 'all buckets', scanStorage).id }, 202)
  if (resource === 'storage' && uuid === 'delete' && method === 'POST') {
    const prefix = String(body.prefix ?? '')
    if (body.confirm !== prefix) return json({ error: 'Type the folder name to confirm' }, 400)
    return json({ job: startJob('Delete left-over storage', prefix, (log) => deleteLeftover(prefix, log)).id }, 202)
  }
  if (resource === 'changelog' && method === 'GET') return json(await changelog(url.searchParams.get('from') ?? ''))
  if (resource === 'updates' && method === 'POST') {
    await checkForUpdate()
    return json({ latest, error: updateError, instances: [...fleet.values()].map(({ uuid, updateAvailable, updateProblem }) => ({ uuid, updateAvailable, updateProblem })) })
  }

  if (resource === 'projects' && method === 'GET')
    return json((await coolify<any[]>('GET', '/projects')).map(({ uuid, name }) => ({ uuid, name })))

  if (resource === 'upgrade' && method === 'POST') {
    const tag = String(body.tag ?? '').trim()
    if (!/^[\w.-]{1,128}$/.test(tag)) return json({ error: 'Give an image tag, like latest' }, 400)
    const targets = (Array.isArray(body.uuids) && body.uuids.length ? body.uuids.map(instanceOr404) : [...fleet.values()]).sort(
      (a: Instance, b: Instance) => a.name.localeCompare(b.name),
    )
    const options = { backup: body.backup !== false, includeFiles: body.includeFiles !== false, pulled: false }
    const job = startJob('Upgrade', targets.length === 1 ? targets[0].name : `${targets.length} instances`, (log) => runUpgrade(targets, tag, options, log), targets.map((inst: Instance) => inst.uuid))
    return json({ job: job.id }, 202)
  }

  if (resource === 'applications' || resource === 'app-templates' || resource === 'app-presets') {
    const result = await applications.handle(method, url.pathname.split('/').slice(2), body, url.searchParams)
    return json(result.data, result.status)
  }

  if (resource === 'protection') {
    const handled = await protectionRoutes(method, [uuid, action, step], body)
    if (handled) return handled
  }

  if (resource === 'instances' && !uuid && method === 'POST') {
    const input = await validateCreate(body)
    await placeNew(input)
    const job = startJob('Create', input.name, async (log) => void (await create(input, log)), undefined, input.name)
    return json({ job: job.id }, 202)
  }

  if (resource === 'instances' && uuid) {
    // These copy the instance's settings, so they start from what Coolify holds now.
    if (method === 'POST' && (action === 'clone' || action === 'domains' || (action === 'rebuild' && !step))) await discover()
    const inst = instanceOr404(uuid)
    if (action === 'admin-key' && method === 'GET') return json({ adminKey: await adminKey(inst), url: inst.url })
    if (action === 'clone' && method === 'POST') {
      const name = String(body.name ?? '').trim()
      const apiHost = String(body.apiHost ?? '').trim().toLowerCase()
      const siteHost = String(body.siteHost ?? '').trim().toLowerCase()
      if (!/^[\w .-]{2,60}$/.test(name)) return json({ error: 'Name: 2 to 60 letters, digits, spaces, dots or dashes' }, 400)
      if (!HOST_RE.test(apiHost) || !HOST_RE.test(siteHost) || apiHost === siteHost) return json({ error: 'Give two different plain hostnames, like cloud-staging.example.com' }, 400)
      const taken = ownerOf([apiHost, siteHost])
      if (taken) return json({ error: `${taken.name} already uses one of those addresses` }, 400)
      const job = startJob('Clone', `${inst.name} to ${name}`, (log) => cloneInstance(inst, { name, apiHost, siteHost }, log), undefined, name)
      return json({ job: job.id }, 202)
    }
    if (action === 'dashboard' && method === 'POST') {
      if (!cfg.dashboardUrl) return json({ error: 'Set DASHBOARD_URL on the panel first' }, 400)
      const ticket = randomBytes(24).toString('hex')
      tickets.set(ticket, { uuid, expires: Date.now() + 60_000 })
      await adminKey(inst)
      return json({ url: `${cfg.dashboardUrl}/?ticket=${ticket}` })
    }
    if (action === 'backups' && !step && method === 'GET') return json(await listBackups(inst))
    if (action === 'backups' && !step && method === 'POST') {
      const job = startJob('Backup', inst.name, async (log) => void (await backup(inst, true, log)), [uuid])
      return json({ job: job.id }, 202)
    }
    if (action === 'backups' && step) {
      const [, , , , , , operation] = url.pathname.split('/')
      if (!BACKUP_NAME.test(step)) return json({ error: 'No such backup' }, 404)
      if (operation === 'download' && method === 'GET') {
        if (offsite && (await offsite.file(`${uuid}/${step}`).exists())) return json({ url: offsite.presign(`${uuid}/${step}`, { expiresIn: 900 }) })
        const file = Bun.file(join(cfg.dataDir, 'backups', uuid, step))
        if (!(await file.exists())) return json({ error: 'No such backup' }, 404)
        return new Response(file, { headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${inst.name.replace(/[^\w.-]+/g, '-')}-${step}"` } })
      }
      if (operation === 'restore' && method === 'POST') {
        if (body.confirm !== inst.name) return json({ error: 'Type the instance name to confirm' }, 400)
        const job = startJob('Restore', inst.name, (log) => restoreBackup(inst, step, log), [uuid])
        return json({ job: job.id }, 202)
      }
      if (operation === 'verify' && method === 'POST') {
        // Every restore test imports into the same test backend, so two of them may not overlap.
        const job = startJob('Verify backup', inst.name, (log) => verifyBackup(inst, step, log), [uuid, 'restore-test'])
        return json({ job: job.id }, 202)
      }
    }
    if (action === 'settings' && method === 'GET') return json({ name: inst.name, limits: readLimits(inst.compose) })
    if (action === 'resize' && method === 'POST') {
      const plan = inst.sizing?.plan
      if (!plan) return json({ error: 'There is nothing to change right now' }, 400)
      return json({ job: startResize([{ inst, plan }], false).id }, 202)
    }
    if (action === 'sizing' && method === 'POST') {
      const mode = body.mode
      if (mode !== 'default' && !SIZING_MODES.includes(mode)) return json({ error: 'Sizing is default, off, suggest or auto' }, 400)
      if (mode === 'default') delete sizingModes[uuid]
      else sizingModes[uuid] = mode
      await saveSizing()
      if (inst.sizing) inst.sizing = { ...inst.sizing, mode: sizingMode(uuid), override: sizingModes[uuid] ?? null, plan: sizingMode(uuid) === 'off' ? null : inst.sizing.plan }
      inst.issues = issuesFor(inst)
      changed()
      await record('info', inst.name, `Sizing set to ${mode === 'default' ? `the fleet setting (${policy.sizing})` : mode}${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)
      return json({ ok: true })
    }
    if (action === 'settings' && method === 'POST') {
      const name = String(body.name ?? inst.name).trim()
      if (!/^[\w .-]{2,60}$/.test(name)) return json({ error: 'Name: 2 to 60 letters, digits, spaces, dots or dashes' }, 400)
      const limits = body.limits as Limits | undefined
      const current = readLimits(inst.compose)
      const changed = limits && (Object.keys(current) as (keyof Limits)[]).some((key) => String(limits[key]) !== current[key])
      if (changed && ![limits.backendCpus, limits.postgresCpus].every((value) => /^\d+(\.\d+)?$/.test(String(value)) && Number(value) > 0)) return json({ error: 'CPUs must be a number above zero' }, 400)
      if (changed && ![limits.backendMemory, limits.postgresMemory].every((value) => /^\d+[MG]$/i.test(String(value)))) return json({ error: 'Memory looks like 2G or 512M' }, 400)
      if (!changed && name === inst.name) return json({ error: 'Nothing changed' }, 400)
      const job = startJob('Apply settings', inst.name, async (log) => {
        await applySettings(inst, name, changed ? limits : null, log)
        // Limits set by hand are respected for a week before sizing would lower them.
        if (changed) {
          const state = stateOf(inst.uuid)
          state.lastChange = Date.now()
          // Running out of the old limit says nothing about the new one, and a suggestion made for it is stale.
          for (const part of ['backend', 'postgres'] as const) if (limits[`${part}Memory`] !== current[`${part}Memory`]) delete state.oom[part]
          const live = fleet.get(inst.uuid)
          if (live?.sizing) live.sizing = { ...live.sizing, plan: null, lastChange: state.lastChange }
          if (live) live.issues = issuesFor(live)
          await saveSizing()
        }
      }, [uuid])
      return json({ job: job.id }, 202)
    }
    if (action === 'env' && method === 'GET') return json(await convexEnv(inst))
    if (action === 'env' && (method === 'POST' || method === 'DELETE')) {
      const name = String(method === 'DELETE' ? step : body.name)
      if (!ENV_NAME.test(name)) return json({ error: 'Names use letters, digits and underscores, and do not start with a digit' }, 400)
      const project = join(cfg.dataDir, 'cli-project')
      if (method === 'DELETE') await cli(inst, project, ['env', 'remove', name])
      else {
        // The value goes through a file so it never appears in a process list and may start with a dash.
        const valueFile = join(cfg.dataDir, `env-value-${randomBytes(8).toString('hex')}`)
        await writeFile(valueFile, String(body.value ?? ''), { mode: 0o600 })
        await cli(inst, project, ['env', 'set', name, '--from-file', valueFile]).finally(() => unlink(valueFile).catch(() => {}))
      }
      await record('info', inst.name, `Environment variable ${name} ${method === 'DELETE' ? 'removed' : 'set'}${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)
      return json({ ok: true })
    }
    if (action === 'logs' && method === 'GET') {
      const lines = Math.min(Math.max(Number(url.searchParams.get('lines')) || 300, 1), 2000)
      const { logs } = await coolify('GET', `/services/${uuid}/logs?sub_service_name=${encodeURIComponent(inst.backendName)}&lines=${lines}`)
      return json({ logs: typeof logs === "string" ? redact(logs) : logs })
    }
    if (action === 'dns' && method === 'POST') {
      if (!cfg.cloudflareToken) return json({ error: 'Set CLOUDFLARE_API_TOKEN on the panel first' }, 400)
      const lines: string[] = []
      try {
        const ip = await dnsTarget(inst)
        for (const host of publicHosts(inst)) await pointAtServer(host, recordNote(inst.name), (line) => lines.push(line), ip)
      } finally {
        await checkDns(inst)
        inst.issues = issuesFor(inst)
      }
      await record('info', inst.name, `DNS checked: ${lines.join(' ')}`)
      return json({ lines })
    }
    if (action === 'deploys' && method === 'GET') {
      const current = (await runningImage(inst).catch(() => null))?.imageId
      return json((deploys[uuid] ?? []).map(({ imageId, commit, built, since, backup }) => ({ imageId, commit, built, since, hasBackup: Boolean(backup), current: imageId === current })))
    }
    if (action === 'rollback' && method === 'POST') {
      if (!(await canPull())) return json({ error: 'Rollback needs the panel to have Docker access' }, 400)
      const job = startJob('Rollback', inst.name, (log) => rollback(inst, String(body.imageId ?? ''), body.restoreData === true, log, body.withoutSafetyBackup === true), [uuid])
      return json({ job: job.id }, 202)
    }
    if (action === 'domains' && method === 'GET' && !step) return json({ managed: Boolean(cfg.cloudflareToken), zones: cfg.cloudflareToken ? await listZones() : [] })
    if (action === 'domains' && step === 'records' && method === 'GET') return json(cfg.cloudflareToken ? await recordFates([...mainDomains(inst), ...inst.domains].map(({ host }) => host), await dnsTarget(inst), inst.name) : [])
    if (action === 'domains' && step === 'test' && method === 'POST') {
      if (isStopped(inst)) return json({ error: `${inst.name} is stopped. Start it to test its domains.` }, 400)
      return json(await testDomains(inst, [...mainDomains(inst), ...inst.domains]))
    }
    if (action === 'domains' && method === 'POST' && !step) {
      const apiHost = String(body.apiHost ?? '').trim().toLowerCase()
      const siteHost = String(body.siteHost ?? '').trim().toLowerCase()
      if (!HOST_RE.test(apiHost) || !HOST_RE.test(siteHost) || apiHost === siteHost) return json({ error: 'Give two different plain hostnames, like cloud-convex.example.com' }, 400)
      if (inst.rebuild) return json({ error: 'Finish or undo the rebuild first' }, 400)
      if (moveGuard(inst)) return json({ error: moveGuard(inst) }, 400)
      // A caller that does not know about extra domains keeps the ones there are.
      let domains = inst.domains.filter(({ host }) => host !== apiHost && host !== siteHost)
      if (body.domains !== undefined)
        try {
          domains = parseDomains(body.domains, [apiHost, siteHost])
        } catch (error) {
          return json({ error: (error as Error).message }, 400)
        }
      const hosts = [apiHost, siteHost, ...domains.map(({ host }) => host)]
      const taken = ownerOf(hosts, inst)
      if (taken) return json({ error: `${taken.name} already uses one of those addresses` }, 400)
      const { problems } = await addressCollisions(hosts, uuid)
      if (problems.length) return json({ error: `${problems.join('; ')}.` }, 400)
      const known = new Set([...mainDomains(inst), ...inst.domains].map(({ host }) => host))
      const fresh = hosts.filter((host) => !known.has(host))
      const refused = await notTheirs(fresh).catch((error: Error) => `Could not check who owns the new domains: ${error.message}`)
      if (refused) return json({ error: `${refused}.` }, 400)
      const job = startJob('Set domains', inst.name, (log) => setDomains(inst, apiHost, siteHost, domains, body.removeDns === true, log), [uuid])
      return json({ job: job.id }, 202)
    }
    if (action === 'rebuild' && method === 'POST') {
      if (moveGuard(inst)) return json({ error: moveGuard(inst) }, 400)
      if (step && body.confirm !== inst.name) return json({ error: 'Type the instance name to confirm' }, 400)
      const work = step === 'finish' ? finishRebuild : step === 'undo' ? undoRebuild : step ? null : rebuild
      if (!work) return json({ error: 'Not found' }, 404)
      if (!step && onDisk(inst)) return json({ error: `${inst.name} keeps its files on its server's disk. A rebuild only clears old files out of S3 or R2 buckets.` }, 400)
      const job = startJob(step === 'finish' ? 'Finish rebuild' : step === 'undo' ? 'Undo rebuild' : 'Rebuild', inst.name, (log) => work(inst, log))
      return json({ job: job.id }, 202)
    }
    if (action === 'rehearsals' && !step && method === 'GET') return json({ available: rehearsals.available(), rehearsals: rehearsals.list(uuid) })
    if (action === 'rehearsals' && !step && method === 'POST') return json({ job: startRehearsal(inst, body).id }, 202)
    if (action === 'functions' && method === 'GET') return functions.handle(method, url.searchParams, uuid)!
    if (action === 'code' && !step && method === 'GET') {
      const worse = functions.view('24h', uuid).functions.filter((fn) => fn.change?.level === 'worse').map((fn) => fn.name)
      return json({ ...(await codeVersions.view(uuid)), worse })
    }
    if (action === 'code' && /^[0-9a-f]{16}$/.test(step ?? '') && (method === 'GET' || method === 'POST')) {
      if (!cfg.codeHistory) return json({ error: 'Keeping deployed code is off. Remove CODE_HISTORY=false on the panel.' }, 400)
      if (!codeInstance(inst).ready) return json({ error: `${inst.name} has to be running` }, 409)
      if (method === 'GET') return json(await codeVersions.preview(codeInstance(inst), step!))
      const from = String(body.from ?? '')
      if (!/^[0-9a-f]{16}$/.test(from)) return json({ error: 'Look at what would change first' }, 400)
      return json({ job: startJob('Undo deploy', inst.name, (log) => codeVersions.restore(codeInstance(inst), step!, from, log), [uuid]).id }, 202)
    }
    if (action === 'metrics' && method === 'GET') return json({ points: metricsFor(uuid, url.searchParams.get('range') ?? '24h') })
    if (action === 'source' && method === 'GET') return json({ code: codeView(uuid), history: codeHistory[uuid] ?? [], token: Boolean(cfg.githubToken) })
    if (!cfg.gitDeploys && (action === 'source' || action === 'deploy') && method === 'POST')
      return json({ error: 'Repository execution is disabled. Set ALLOW_GIT_DEPLOYS=true only for trusted code.' }, 403)
    if (action === 'source' && method === 'POST') {
      const source = parseSource(body)
      await github(`/repos/${source.repo}`)
      const head = await branchHead(source)
      heads.set(uuid, { ...head, at: Date.now() })
      sources[uuid] = source
      await saveSources()
      await record('info', inst.name, `Linked to ${source.repo} (${source.branch}${source.path ? `, ${source.path}` : ''})${source.autoDeploy ? ' with auto-deploy' : ''}${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)
      return json({ code: codeView(uuid) })
    }
    if (action === 'source' && method === 'DELETE') {
      delete sources[uuid]
      await saveSources()
      return json({ ok: true })
    }
    if (action === 'deploy' && method === 'POST') {
      if (!sources[uuid]) return json({ error: 'Link this instance to a repository first' }, 400)
      const sha = body.sha ? String(body.sha) : undefined
      if (sha && !/^[0-9a-f]{7,40}$/.test(sha)) return json({ error: 'That is not a commit' }, 400)
      const job = startJob('Deploy functions', inst.name, (log) => deployCode(inst, { sha, allowIndexDeletes: body.allowIndexDeletes === true }, log), [uuid])
      return json({ job: job.id }, 202)
    }
    if (action === 'r2-fix' && method === 'POST') return json({ job: startJob('R2 upload fix', inst.name, (log) => applyR2Fix(inst, log), [uuid]).id }, 202)
    if (['restart', 'stop', 'start'].includes(action ?? '') && method === 'POST') {
      const running = action === 'stop' && clashingJob(jobs, [uuid])
      if (running) return json({ error: `Wait for ${running.kind} of ${running.target} to finish` }, 409)
      if (action !== 'stop') await pinCurrentImage(inst, (line) => void record('info', inst.name, line)).catch(() => {})
      await coolify('POST', `/services/${uuid}/${action}`)
      await record('info', inst.name, `${action} requested from the panel${actorStore.getStore() ? ` by ${actorStore.getStore()}` : ''}.`)
      return json({ ok: true })
    }
    if (!action && method === 'DELETE') {
      if (inst.rebuild) return json({ error: 'Finish or undo the rebuild first' }, 400)
      if (moveGuard(inst)) return json({ error: moveGuard(inst) }, 400)
      if (body.confirm !== inst.name) return json({ error: 'Type the instance name to confirm' }, 400)
      const hosts = [...mainDomains(inst), ...inst.domains].map(({ host }) => host)
      const ip = cfg.cloudflareToken && body.removeDns === true ? await dnsTarget(inst).catch(() => null) : null
      // Checked right before the delete, so no job can start in between.
      const running = clashingJob(jobs, [uuid])
      if (running) return json({ error: `Wait for ${running.kind} of ${running.target} to finish` }, 409)
      await coolify('DELETE', `/services/${uuid}?delete_volumes=true&delete_configurations=true`)
      fleet.delete(uuid)
      power.forget(uuid)
      const dns: string[] = []
      if (ip) await dropRecords(hosts, ip, inst, (line) => dns.push(line))
      else if (cfg.cloudflareToken && body.removeDns === true) dns.push('The DNS records stay, because the address of its server is unknown.')
      await record('warn', inst.name, ['Deleted, including its database volume.', ...dns].join(' '))
      return json({ ok: true, dns })
    }
  }
  return json({ error: 'Not found' }, 404)
}

await mkdir(cfg.dataDir, { recursive: true })
rebuilds = await readState(rebuildsFile(), '[]')
prefixes = JSON.parse(await readFile(join(cfg.dataDir, 'prefixes.json'), 'utf8').catch(() => '{}'))
policy = { ...policy, ...(await readState(policyFile(), '{}')) }
rollout = JSON.parse(await readFile(rolloutFile(), 'utf8').catch(() => 'null'))
storageScan = JSON.parse(await readFile(storageFile(), 'utf8').catch(() => 'null'))
deploys = JSON.parse(await readFile(deploysFile(), 'utf8').catch(() => '{}'))
// Only the health bar, so a damaged file is not worth refusing to start over.
savedHistory = await readFile(historyFile(), 'utf8').then(JSON.parse).catch(() => ({}))
;({ modes: sizingModes = {}, state: sizingState = {} } = JSON.parse(await readFile(sizingFile(), 'utf8').catch(() => '{}')))
fixAttempts = JSON.parse(await readFile(fixesFile(), 'utf8').catch(() => '{}'))
held = new Set(JSON.parse(await readFile(heldFile(), 'utf8').catch(() => '[]')))
await loadAutomation()
sources = JSON.parse(await readFile(sourcesFile(), 'utf8').catch(() => '{}'))
codeHistory = JSON.parse(await readFile(codeFile(), 'utf8').catch(() => '{}'))
await loadMetrics()
await inventory.init()
await migrations.init()
await provisioning.init()
// Opt-in checks and notifications (server/monitoring). Each dependency is the panel's own access.
function monitoringDeps(): Parameters<typeof createMonitoring>[0] {
  const within = <T,>(promise: Promise<T>, ms: number) => Promise.race([promise, sleep(ms).then((): never => { throw new Error(`no answer in ${ms / 1000}s`) })])
  const bucketsOf = (bucket: string | null) => {
    let s3: S3Config
    try {
      s3 = fleetStorage()
    } catch (error) {
      throw Object.assign(error as Error, { status: 400 })
    }
    if (bucket && !s3.buckets.includes(bucket)) throw Object.assign(new Error('That bucket belongs to no instance'), { status: 400 })
    return { s3, bucket: bucket || s3.buckets[0] }
  }
  return {
    dataDir: cfg.dataDir,
    redact,
    instances: () => [...fleet.values()].map((inst) => ({ uuid: inst.uuid, name: inst.name, url: inst.url, siteUrl: inst.siteUrl, stopped: isStopped(inst), healthy: inst.health.ok })),
    inMaintenance: (uuid) => inMaintenance(uuid),
    database: cfg.databaseQueries
      ? async (uuid) => {
          const out = await queryDatabase(instanceOr404(uuid), "select pg_database_size(current_database()) || '|' || (select count(*) from pg_stat_activity) || '|' || current_setting('max_connections')")
          const [bytes, connections, maxConnections] = out.trim().split('|').map(Number)
          if (![bytes, connections, maxConnections].every(Number.isFinite)) throw new Error('Postgres answered something unexpected')
          return { bytes, connections, maxConnections }
        }
      : null,
    storageProbe: async (uuid) => {
      const inst = instanceOr404(uuid)
      if (!usesBuckets(inst)) return null
      const s3 = s3ConfigFor(inst)
      const started = performance.now()
      await within(Promise.all(s3.buckets.map((bucket) => bucketClient(s3, bucket).list({ maxKeys: 1 }))), 15_000)
      return { label: onR2(inst) ? 'R2' : 'S3', buckets: s3.buckets.length, latencyMs: Math.round(performance.now() - started) }
    },
    containers: async (uuid) => {
      if (!(await canPull())) throw new Error('the panel has no Docker access')
      const parts = await Promise.all(
        ([['backend', cfg.containerTemplate], ['postgres', cfg.postgresTemplate]] as const).map(async ([part, template]) => {
          const info = await docker('GET', `/containers/${template.replace('{uuid}', uuid)}/json`)
          return info ? [{ part, startedAt: String(info.State?.StartedAt ?? ''), restartCount: Number(info.RestartCount ?? 0), restarting: info.State?.Restarting === true, oomKilled: info.State?.OOMKilled === true }] : []
        }),
      )
      return parts.flat()
    },
    disk: async () => (host ? { free: host.diskFree, total: host.diskTotal } : null),
    storageScan: () => (storageScan ? { at: storageScan.at, folders: storageView().folders.map((folder) => ({ bytes: folder.bytes, owner: folder.state === 'trash' ? 'Trash' : folder.owner })) } : null),
    startStorageScan: () => {
      if (busyWith() || ![...fleet.values()].some(usesBuckets)) return false
      startJob('Storage scan', 'all buckets', scanStorage)
      return true
    },
    browse: async (requested, prefix, cursor) => {
      const { s3, bucket } = bucketsOf(requested)
      const page = await within(bucketClient(s3, bucket).list({ prefix, delimiter: '/', maxKeys: 200, ...(cursor ? { continuationToken: cursor } : {}) }), 20_000)
      return {
        buckets: s3.buckets,
        bucket,
        prefix,
        prefixes: (page.commonPrefixes ?? []).map((entry) => entry.prefix),
        objects: (page.contents ?? []).map((object) => ({ key: object.key, size: object.size ?? 0, modified: new Date(object.lastModified ?? 0).getTime() })),
        next: page.isTruncated ? (page.nextContinuationToken ?? null) : null,
      }
    },
    link: async (requested, key) => {
      const { s3, bucket } = bucketsOf(requested)
      return bucketClient(s3, bucket).presign(key, { expiresIn: 300 })
    },
    capabilities: async () => ({ database: cfg.databaseQueries, docker: await canPull(), buckets: [...fleet.values()].some(usesBuckets) }),
  }
}
monitoring = createMonitoring(monitoringDeps())
await monitoring.load()
// Memory forecasts, sustained alerts and right-sizing (server/memory), from the readings sampleMetrics keeps.
const memoryWatch = createMemoryWatch({
  dataDir: cfg.dataDir,
  intervalMs: cfg.metricEverySeconds * 1000,
  instances: placedInstances,
  servers: () => inventory.list(),
  placement: () => placementServers(inventory.list(), placedInstances()),
  samples: (uuid) => (metrics.get(uuid) ?? []).filter((entry) => entry.length > 5).map((entry) => ({ time: entry[0], backend: entry[5] ?? null, postgres: entry[8] ?? null })),
  paused: (uuid) => Boolean(migrations.involving(uuid)),
  channels: () => (monitoring?.config().channels ?? []).filter((channel) => channel.enabled).map((channel) => ({ id: channel.id, name: channel.name })),
  send: async (id, message) => {
    const channel = monitoring?.config().channels.find((entry) => entry.id === id && entry.enabled)
    if (!channel) return { ok: false, error: 'The channel is no longer enabled' }
    return attempt(channel, message, fetch, redact)
  },
  record,
})
await memoryWatch.load()
// Encrypted copies of the panel's own settings (server/config-backup). Its heartbeat also stops an offline restore
// from writing under a running panel.
const configBackups = createConfigBackups({
  dataDir: cfg.dataDir,
  settings: configBackupSettings(process.env),
  offsite: offsite ? s3Store(offsite) : null,
  fleet: () => [...fleet.values()].map((inst) => ({ uuid: inst.uuid, name: inst.name, url: inst.url, siteUrl: inst.siteUrl, domains: inst.domains.map(({ host }) => host), tag: inst.tag, stopped: isStopped(inst) })),
  env: process.env,
  panelVersion: await Bun.file(join(import.meta.dir, 'package.json')).json().then((pkg) => String(pkg.version)).catch(() => 'unknown'),
  record: (level, text) => void record(level, 'Configuration', text),
})
await configBackups.load()
// Restores, deploys and upgrades tried on a throwaway backend first (server/rehearsal).
const rehearsalInstance = (inst: Instance): RehearsalInstance => ({ uuid: inst.uuid, name: inst.name, url: inst.url!, repo: repoOf(inst), commit: inst.image!.commit })
const rehearsals = await createRehearsals({
  dataDir: cfg.dataDir,
  sockets: cfg.sandboxSockets,
  registryUrl: cfg.registryUrl,
  convexCli: cfg.convexCli,
  run,
  cliProject,
  deriveKey: deriveAdminKey,
  liveKey: ({ uuid }) => adminKey(fleet.get(uuid)!),
  backup: async ({ uuid, name: instance }, log, chosen) => {
    const name = chosen ?? (await backupFacts(fleet.get(uuid)!)).newestChecked?.name
    if (!name) throw new Error(`${instance} has no checked backup yet. Back it up first.`)
    const file = await ensureLocal(uuid, name, log)
    const { manifest, report } = await checkBackup(file, log)
    return {
      file, name, at: manifest?.createdAt ?? (await stat(file)).mtimeMs, tables: report.tables,
      tested: async (ok, detail) => {
        const current = await readManifest(file)
        if (current) await writeManifest(file, { ...current, restoreTest: { at: Date.now(), ok, detail } })
      },
    }
  },
  exportTables,
  settings: async ({ uuid }) => Object.fromEntries((await convexEnv(fleet.get(uuid)!)).map(({ name, value }) => [name, value])),
  redact: (text) => redact(text),
})

// Rehearsals share one sandbox, so they take turns, and hold no instance: they only read it.
const REHEARSAL_SCOPE = ['rehearsal']
function startRehearsal(inst: Instance, body: any): Job {
  const bad = (message: string) => Object.assign(new Error(message), { status: 400 })
  if (!rehearsals.available()) throw bad('This panel has no sandbox. See docs/rehearsals.md.')
  if (isStopped(inst) || !inst.url || !inst.secret || !inst.image?.commit) throw bad(`${inst.name} has to be running, with its image known, to be rehearsed`)
  const { kind } = body
  if (kind !== 'restore' && kind !== 'deploy' && kind !== 'upgrade') throw bad('Rehearse a restore, a deploy or an upgrade')
  const version = kind === 'upgrade' ? String(body.version || latest?.commit || '') : undefined
  if (kind === 'upgrade' && !/^[\w.-]{1,128}$/.test(version!)) throw bad('Which Convex version?')
  const source = kind !== 'deploy' ? null : body.repo ? parseSource(body) : (sources[inst.uuid] ?? null)
  if (kind === 'deploy' && !cfg.gitDeploys) throw Object.assign(new Error('Repository execution is disabled. Set ALLOW_GIT_DEPLOYS=true only for trusted code.'), { status: 403 })
  if (kind === 'deploy' && !source) throw bad(`${inst.name} is not linked to a repository`)
  const checks: AskedCheck[] = (Array.isArray(body.checks) ? body.checks : []).slice(0, 10).filter((check: any) => /^[\w/]+:\w+$/.test(check?.name))
  const by = actorStore.getStore() || null
  return startJob(`Rehearse ${kind}`, inst.name, async (log) => {
    const checkout = async (address: string): Promise<Checkout> => {
      const target = body.sha && /^[0-9a-f]{7,40}$/.test(body.sha) ? { sha: String(body.sha), message: '' } : await branchHead(source!)
      const { convex, close } = await checkOut(source!, target.sha, address, log)
      return { what: `${source!.repo} at ${target.sha.slice(0, 7)}${target.message ? `: ${target.message}` : ''}`, convex, done: close }
    }
    const report = await rehearsals.rehearse(rehearsalInstance(inst), { kind, version, checkout, checks, by }, log)
    for (const finding of report.findings) log(`${finding.level === 'info' ? 'Note' : finding.level === 'warn' ? 'Look first' : 'Blocks it'}: ${finding.text}`)
    if (!report.ok) throw new Error(report.steps.find((step) => !step.ok)?.detail ?? report.checks.find((check) => !check.ok)?.text ?? 'It would not work')
    log(`${inst.name}: nothing was changed on it.`)
  }, REHEARSAL_SCOPE)
}

// Totals per Convex function from each backend's record of its runs (server/functions).
const functions = createFunctions({
  dataDir: cfg.dataDir,
  enabled: cfg.functionInsights,
  fleet: () => [...fleet.values()].map((inst) => ({ uuid: inst.uuid, name: inst.name, url: inst.url, stopped: isStopped(inst), healthy: inst.health.ok })),
  adminKey: (uuid) => adminKey(fleet.get(uuid)!),
  rows: async (uuid) => {
    const names = (await readdir(backupDir(uuid)).catch(() => [] as string[])).filter((name) => name.endsWith('.zip')).sort().reverse()
    for (const name of names) {
      const manifest = await readManifest(join(backupDir(uuid), name))
      if (manifest?.tables) return manifest.tables
    }
    return {}
  },
  record,
  redact: (text) => redact(text),
})
await functions.load().catch((error) => console.error(`Function insights could not be read: ${error.message}`))
// The last versions of each instance's own code, whoever deployed it, to put one back (server/code).
const codeInstance = (inst: Instance): CodeInstance => ({ uuid: inst.uuid, name: inst.name, url: inst.url, ready: Boolean(inst.secret) && !isStopped(inst) && inst.health.ok })
const codeVersions = createCodeHistory({
  dataDir: cfg.dataDir,
  enabled: cfg.codeHistory,
  fleet: () => [...fleet.values()].map(codeInstance),
  adminKey: (uuid) => adminKey(fleet.get(uuid)!),
  store: (uuid) => {
    const inst = fleet.get(uuid)!
    const s3 = s3ConfigFor(inst)
    const client = bucketClient(s3, s3.buckets[2])
    return { list: () => listObjects(client, prefixes[uuid] ?? `${inst.instanceName}-`), read: async (key) => new Uint8Array(await client.file(key).arrayBuffer()) }
  },
  redact: (text) => redact(text),
})
// Deploys from CI through the panel, with a token in place of the admin key.
const pushes = createPushes({
  find: (uuid) => { const inst = fleet.get(uuid); return inst && codeInstance(inst) },
  adminKey: (uuid) => adminKey(fleet.get(uuid)!),
  code: codeVersions,
  startJob: (kind, inst, work) => startJob(kind, inst.name, work, [inst.uuid]),
  redact: (text) => redact(text),
})
const keepCode = singleFlight(() => codeVersions.collect().catch((error: Error) => console.error(`Deployed code could not be kept: ${error.message}`)))
// Release summaries, upgrade windows from proxy load signals, and Docker cleanup (server/upkeep).
const upkeep = await createUpkeep({
  dataDir: cfg.dataDir,
  latest: () => latest,
  checkError: () => updateError,
  fleet: () => [...fleet.values()].map((inst) => ({ uuid: inst.uuid, name: inst.name, commit: inst.image?.commit || null })),
  compare: async (from, to) => {
    const res = await fetch(`${cfg.githubApi}/repos/${cfg.githubRepo}/compare/${from}...${to}`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'camberdock', ...(cfg.githubToken ? { authorization: `Bearer ${cfg.githubToken}` } : {}) }, signal: AbortSignal.timeout(20_000) })
    if (!res.ok) throw new Error(res.status === 403 || res.status === 429 ? 'GitHub is rate limiting this server' : `GitHub answered ${res.status}`)
    const data = (await res.json()) as any
    return { total: Number(data.total_commits ?? 0), url: data.html_url ?? null, commits: ((data.commits ?? []) as any[]).map((entry) => ({ sha: String(entry.sha), title: String(entry.commit?.message ?? '') })) }
  },
  series: () => [...fleet.values()].filter((inst) => !isStopped(inst)).map((inst) => ({ uuid: inst.uuid, name: inst.name, readings: (metrics.get(inst.uuid) ?? []).map((entry) => ({ time: entry[0], backendCpu: entry[6] ?? entry[3] ?? null, postgresCpu: entry[9] ?? null, latency: entry[1] ?? null })) })),
  quietHour: () => policy.quietHour,
  record,
  actor: () => actorStore.getStore() || null,
  cleanup: {
    snapshot: async () => {
      const images = await docker('GET', '/images/json')
      const containers = await docker('GET', '/containers/json?all=true')
      if (!Array.isArray(images) || !Array.isArray(containers)) throw new Error('Docker inventory is incomplete. Check proxy permissions.')
      return { images, containers }
    },
    protection: async () => {
      const uuids = new Map<string, string>()
      const add = (uuid: string | null | undefined, why: string) => uuid && !uuids.has(uuid) && uuids.set(uuid, why)
      // Read fresh from Coolify: a failure here throws, so nothing is offered while ownership is unknown.
      for (const service of await coolify<any[]>('GET', '/services')) add(service.uuid, 'Coolify still has this service')
      for (const inst of fleet.values()) add(inst.uuid, `Instance ${inst.name}`)
      for (const move of migrations.list()) for (const uuid of [move.sourceUuid, move.targetUuid]) add(uuid, `Part of the move of ${move.name}`)
      for (const pending of rebuilds) for (const uuid of [pending.oldUuid, pending.newUuid]) add(uuid, `Part of the rebuild of ${pending.name}`)
      for (const plan of recoveryPlans.list()) for (const uuid of [plan.target, plan.source]) add(uuid, `Named in recovery plan ${plan.name}`)
      for (const uuid of held) add(uuid, 'Held on a rolled-back image')
      for (const name of await readdir(join(cfg.dataDir, 'backups')).catch(error => { if (error.code === 'ENOENT') return []; throw error })) add(name, 'Has backups on this server')
      const imageIds = new Map<string, string>()
      for (const [uuid, history] of Object.entries(deploys)) for (const entry of history) imageIds.set(entry.imageId, `Rollback image for ${fleet.get(uuid)?.name ?? uuid}`)
      if (rollout?.tested) imageIds.set(rollout.tested.imageId, `Image the rollout of ${short(rollout.commit)} tested`)
      for (const watch of Object.values(rollout?.watch ?? {})) if (watch.previous) imageIds.set(watch.previous, 'Image a watched upgrade can roll back to')
      const tags = new Map<string, string>()
      for (const inst of fleet.values()) {
        const repo = inst.compose.match(IMAGE_RE)?.[1]
        if (repo) tags.set(`${repo}:${inst.tag}`, `Tag ${inst.name} starts from`).set(`${repo}:latest`, 'Tag new and unpinned instances start from')
      }
      return { uuids, imageIds, tags, latestCommit: latest?.commit ?? null } satisfies Protection
    },
    blocked: () => {
      const job = busyWith()
      if (job) return `${job.kind} on ${job.target} is running. Try again when it is done.`
      if (lastDiscoveryError) return `The fleet could not be read from Coolify: ${lastDiscoveryError}`
      if (!fleet.size) return 'The fleet is empty or not read yet, so ownership cannot be checked'
      if (rolloutActive() || rollbackPending()) return 'A rollout or rollback is in progress'
      return null
    },
    repos: () => [...new Set([...fleet.values()].flatMap((inst) => inst.compose.match(IMAGE_RE)?.[1] ?? []))],
    containerTemplate: cfg.containerTemplate,
    minAgeDays: cfg.upkeepMinAgeDays,
    executeEnabled: cfg.upkeepCleanup,
    imageId: async (ref) => (await docker('GET', `/images/${ref}/json`))?.Id ?? null,
    removeImageRef: async (ref) => {
      if (!/^[\w./:@-]+$/.test(ref)) throw new Error(`Unexpected image name ${ref}`)
      if (!(await docker('DELETE', `/images/${ref}`))) throw new Error('Image no longer exists')
    },
    removeContainer: async (id) => { if (!(await docker('DELETE', `/containers/${encodeURIComponent(id)}`))) throw new Error('Container no longer exists') },
    inspectContainer: (id) => docker('GET', `/containers/${encodeURIComponent(id)}/json`),
  },
})
// A fresh install waits for the next scheduled hour before its first nightly run.
lastStorageClean = Number(await readFile(join(cfg.dataDir, 'last-storage-clean.txt'), 'utf8').catch(() => '0')) || 0
lastNightly = (await readFile(join(cfg.dataDir, 'last-nightly.txt'), 'utf8').catch(() => '')).trim()
if (!lastNightly) {
  lastNightly = firstNightlyDay(cfg.backupHour < 0 ? null : cfg.backupHour, Date.now())
  // Saved at once: a restart before the first run must not decide this again.
  await writeFile(join(cfg.dataDir, 'last-nightly.txt'), lastNightly).catch(() => {})
}
// The run is saved before last-nightly.txt, so a restart between the two must not start the day's run again.
if (protectionStore.nightly?.source === 'regular' && dayOf(protectionStore.nightly.startedAt) > lastNightly) lastNightly = dayOf(protectionStore.nightly.startedAt)
for (const job of JSON.parse(await readFile(jobsFile(), 'utf8').catch(() => '[]')) as Job[]) {
  if (job.status === 'running') {
    job.status = 'failed'
    job.finishedAt = Date.now()
    job.log.push(`${new Date().toISOString().slice(11, 19)}  Interrupted: the panel restarted while this was running. Check the instance before running it again.`)
    await record('error', job.target, `${job.kind} was interrupted by a panel restart.`)
  }
  jobs.push(job)
}
saveJobs()

// A rebuild that was cut off has stopped the old copy and may have created a new one. Put the old copy back.
async function recoverRebuild() {
  const journal = JSON.parse(await readFile(journalFile(), 'utf8').catch(() => 'null')) as { name: string; oldUuid: string; newUuid?: string } | null
  if (!journal) return
  // The rebuild got as far as being recorded: the new copy is the live one, and Finish or Undo decides.
  if (rebuilds.some((pending) => pending.newUuid === journal.newUuid)) return void (await unlink(journalFile()))
  for (let attempt = 1; ; attempt++) {
    try {
      if (journal.newUuid) await coolify('DELETE', `/services/${journal.newUuid}?delete_volumes=true&delete_configurations=true`).catch((error: Error) => { if (!/ 404/.test(error.message)) throw error })
      await startService(journal.oldUuid)
      await unlink(journalFile())
      return record('warn', journal.name, 'A rebuild was cut off by a panel restart. The old copy was started again and nothing was deleted from storage.')
    } catch (error) {
      if (attempt === 10) return record('error', journal.name, `An unfinished rebuild could not be cleaned up: ${(error as Error).message}. In Coolify, ${journal.newUuid ? `delete service ${journal.newUuid} and ` : ''}check that service ${journal.oldUuid} is running.`)
      await sleep(30_000)
    }
  }
}
const publicDir = join(import.meta.dir, 'public')
// What a phone needs to add the panel to its home screen.
const APP_FILES = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'])
// A panel installed again gets an empty route file, and people could not reach the address they sign in at.
if (ownAccess.saved?.routed && canRoute(cfg.routeFile) && !(await readFile(cfg.routeFile, 'utf8')).includes(`\`${ownAccess.saved.host}\``)) writeRoute(cfg.routeFile, ownAccess.saved.host)
// Runs the panel's own router as a non-panel actor (an API token or the status page), mapping errors like fetch does.
const internal: InternalFor = (actor) => (method, path, body) => {
  const url = new URL(path, 'http://internal')
  const req = new Request(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return actorStore.run(actor, () => api(req, url, true)).catch((error: Error & { status?: number }) => json({ error: redact(error.message) }, error.status ?? 500))
}

const guesses = createGuesses()
const listener = Bun.serve({
  port: cfg.port,
  development: false,
  idleTimeout: 120,
  maxRequestBodySize: 8 * 1024 ** 2,
  async fetch(req, server) {
    const url = new URL(req.url)
    if (url.pathname === '/health') return json({ ok: true })
    // This path is open to the internet so certificates can be issued. Nothing of the panel is served on it.
    if (url.pathname.startsWith('/.well-known/')) return new Response('Not found', { status: 404 })
    const open = await publicRoutes(req, url, internal)
    if (open) return open
    if (!url.pathname.startsWith('/api/')) {
      const asset = await serveAsset(publicDir, url.pathname, req.headers.get('accept-encoding'))
      if (asset) return asset
      // A missing asset must not get the page as its answer: a browser that asks for the code of a replaced
      // version would run HTML as a script. The page itself is never cached, so it always names current files.
      if (url.pathname.startsWith('/assets/')) return new Response('Not found', { status: 404 })
      if (APP_FILES.has(url.pathname)) return new Response(Bun.file(join(publicDir, url.pathname)), { headers: { 'cache-control': 'public, max-age=3600' } })
      return new Response(Bun.file(join(publicDir, 'index.html')), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...PAGE_HEADERS } })
    }
    if (!fromOwnPage(req)) return json({ error: 'Cross-site request refused' }, 403)
    const confirmed = await confirmAccess(req)
    if (url.pathname === '/api/auth') return json({ mode: accessOn ? 'access' : 'password', ...(accessOn && ownAccess.saved ? { address: `https://${ownAccess.saved.host}` } : {}) })
    // Signed by the ingress Worker, not a panel session; it can only wake opted-in development. See docs/auto-wake.md.
    if (url.pathname === '/api/wake/v1') return actorStore.run('auto-wake', () => applications.wakeIngress(req))
    const viaToken = await tokenRoutes(req, url, internal, (who) => actorStore.run(`token ${who.name}`, () => pushes.handle(req, url, who, () => server.timeout(req, 0))))
    if (viaToken) return viaToken
    // With Access on, the password is not accepted: a second, weaker way in would defeat it.
    const caller = callerOf(req, server)
    if (!accessOn && guesses.blocked(caller)) return json({ error: 'Too many wrong passwords. Wait a minute.' }, 429)
    const user = confirmed ?? (accessOn ? await (verifyOidc ?? accessUser)(req) : passwordOk(req) ? '' : null)
    if (user === null && !accessOn && guessed(req)) guesses.miss(caller)
    if (user === null) return json({ error: verifyOidc ? 'OIDC authentication required' : accessOn ? 'Cloudflare Access did not sign this request' : 'Wrong password' }, 401)
    const byRole = await panelRoutes(req, url, user)
    if (byRole) {
      if (req.method !== 'GET' && panelRole(user)) {
        await audit.write({ at: Date.now(), actor: user || 'Shared password', method: req.method, ...describeRequest(url.pathname), status: byRole.status })
      }
      return byRole
    }
    try {
      return await actorStore.run(user, () => api(req, url))
    } catch (error) {
      const { message, status } = error as Error & { status?: number }
      return json({ error: redact(message) }, status ?? 500)
    }
  },
})

await loadDashboard()
if (cfg.dashboardUrl) Bun.serve({ port: cfg.dashboardPort, development: false, fetch: serveDashboard })

recoverRebuild()
inventory.refresh().then(() => migrations.recover()).catch((error: Error) => record('error', 'Servers', `Could not check moves cut off by a restart: ${error.message}`))
const monitorOnce = singleFlight(() => runMonitor())
function checkFleet() {
  monitorOnce()
}
checkFleet()
setInterval(checkFleet, cfg.checkSeconds * 1000)
if (cfg.functionInsights) setInterval(functions.collect, cfg.functionPollSeconds * 1000)
if (cfg.codeHistory) {
  setTimeout(keepCode, 30_000)
  setInterval(keepCode, 5 * 60_000)
}
configBackups.start()
await updates.begin()
const lookForUpdate = singleFlight(() => updates.tick())
const tickUpdates = () => void lookForUpdate().catch((error: Error) => console.error(`Update check failed: ${error.message}`))
tickUpdates()
setInterval(tickUpdates, 60_000)
console.log(`Sign-in: ${verifyOidc ? 'OIDC' : accessOn ? `Cloudflare Access (${cfg.accessTeam})` : 'panel password'}`)
console.log(`Camberdock on :${listener.port}, checking every ${cfg.checkSeconds}s, autofix ${cfg.autofix ? 'on' : 'off'}`)
