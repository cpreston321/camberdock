// Moving an instance to another server, one confirmed step at a time:
//   prepare        copy it to the target under temporary addresses. The original keeps serving.
//   cutover        final copy, stop the original, move the addresses. A failure before the copy can
//                  have been reached puts the original back; after that the move waits for a person.
//   finish         delete the stopped original, after the copy has served for a while.
//   rollback       carry the copy's data back to the original and move the addresses back.
//   resume         (reconcile) let the copy take over after all.
//   keep-original  (reconcile) accept that the original serves again.
//   abort          delete a copy that never took over.
// Nothing here deletes or stops anything without a person asking for that step.
import { randomBytes } from 'node:crypto'
import { open, readFile, rename, unlink } from 'node:fs/promises'
import type { Limits } from '../../shared/contracts'
import { compareTables } from '../backup/archive'
import type { Candidate } from './capacity'

export type MigrationState = 'preparing' | 'prepared' | 'cutting-over' | 'live' | 'reconcile' | 'rolling-back' | 'rolled-back' | 'finished' | 'aborted' | 'failed'
// Each "-ing" step is written before the outside change it names, so a restart knows the change may have happened.
export const CUTOVER_STEPS = ['final-export', 'stopping-source', 'source-stopped', 'importing', 'imported', 'switching-target', 'target-switched', 'switching-dns', 'dns-switched', 'verified'] as const
export const ROLLBACK_STEPS = ['stopping-copy', 'copy-stopped', 'switching-dns-back', 'starting-source', 'importing-back', 'imported-back', 'keeping-original'] as const
export type CutoverStep = (typeof CUTOVER_STEPS)[number]
export type RollbackStep = (typeof ROLLBACK_STEPS)[number]
type Hosts = { api: string; site: string }
type Export = { file: string; env: string; tables: Record<string, number> }

export type Migration = {
  id: string
  name: string
  sourceUuid: string
  targetUuid: string | null
  fromServer: string
  toServer: string
  fromServerName: string
  toServerName: string
  fromIp: string | null
  toIp: string | null
  destination: string
  live: Hosts
  staging: Hosts
  dns: 'cloudflare' | 'manual'
  tag: string | null
  state: MigrationState
  step: CutoverStep | RollbackStep | null
  createdAt: number
  updatedAt: number
  liveAt: number | null
  finalExport: string | null
  // Set, and saved, before the first change that can let the copy be reached on the live addresses.
  committedAt?: number | null
  // Which service the panel's per-instance settings (repository link, history, sizing, holds) belong to.
  settingsOn?: 'source' | 'target'
  attention: string | null
  error: string | null
}

export type Subject = { uuid: string; name: string; url: string | null; siteUrl: string | null; extraHosts?: string[]; answering: boolean; adminKeyOk: boolean | null; stopped: boolean; rebuilding: boolean; limits: Limits; tag: string }
export type Check = { name: string; state: 'ok' | 'warn' | 'fail'; detail: string }
export type PlanInput = { instance: string; server: string; apiHost: string; siteHost: string }
type Log = (line: string) => void
type ServerInfo = { uuid: string; name: string; destination: string | null; ip: string | null }

export type MigrationDeps = {
  now: () => number
  subject: (uuid: string) => Subject | null
  serverOf: (uuid: string) => Promise<ServerInfo | null>
  // Where Coolify lists the service right now, read fresh. Null when it does not list it on any server.
  locate: (uuid: string) => Promise<ServerInfo | null>
  server: (uuid: string) => Promise<ServerInfo | null>
  placement: (limits: Limits, exceptUuid: string) => Candidate[]
  usedHosts: (exceptUuid: string) => string[]
  // Exact image to give the copy, so it does not start a newer version than the one whose data it receives.
  pinnedTag: (uuid: string) => Promise<string | null>
  dns: boolean
  dnsProblem: (host: string) => Promise<string | null>
  pointDns: (host: string, ip: string, comment: string, log: Log) => Promise<void>
  exportData: (uuid: string, log: Log, url?: string) => Promise<Export>
  importData: (uuid: string, url: string, data: Export, log: Log) => Promise<void>
  // Documents per table at url, from a fresh export.
  tables: (uuid: string, url: string) => Promise<Record<string, number>>
  cloneTo: (uuid: string, destination: string, name: string) => Promise<string>
  copyEnv: (uuid: string) => Record<string, string>
  configure: (uuid: string, hosts: Hosts, options: { name?: string; env?: Record<string, string> }) => Promise<void>
  origin: (uuid: string) => Promise<string | null>
  start: (uuid: string) => Promise<unknown>
  stop: (uuid: string) => Promise<unknown>
  restart: (uuid: string) => Promise<void>
  remove: (uuid: string) => Promise<unknown>
  // Coolify's status, null when the service is gone. Throws when Coolify cannot be asked.
  status: (uuid: string) => Promise<string | null>
  answers: (url: string) => Promise<boolean>
  adminKeyWorks: (uuid: string, url: string) => Promise<boolean>
  adopt: (from: string, to: string) => Promise<void>
  record: (level: 'info' | 'warn' | 'error', instance: string, text: string) => Promise<void>
  sleep: (ms: number) => Promise<unknown>
  waits: { upSeconds: number; downSeconds: number; manualDnsSeconds: number; soakMinutes: number }
}

const HOST_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/
const ACTIVE: MigrationState[] = ['preparing', 'prepared', 'cutting-over', 'live', 'reconcile', 'rolling-back', 'failed', 'rolled-back']
const RUNNING = /^(running|starting|restarting|healthy|degraded)/i
// Only a status Coolify reports as stopped counts. Unknown, missing or unreadable is never taken as stopped.
const STOPPED = /^(exited|stopped)\b/i
const https = (host: string) => `https://${host}`
const hostOf = (url: string | null) => (url?.startsWith('https://') ? new URL(url).host : null)
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status })
const reached = (migration: Migration, step: CutoverStep) => {
  const at = CUTOVER_STEPS.indexOf(migration.step as CutoverStep)
  return at >= 0 && at >= CUTOVER_STEPS.indexOf(step)
}
// From this step on, the copy may have answered on the live addresses and taken writes. With manual DNS
// the person may have pointed the addresses already, so that is as soon as the copy claims them.
const pointOfNoReturn = (migration: Migration): CutoverStep => (migration.dns === 'manual' ? 'switching-target' : 'switching-dns')
const committed = (migration: Migration) => Boolean(migration.committedAt) || reached(migration, pointOfNoReturn(migration))

export function createMigrations(deps: MigrationDeps, file: string) {
  let list: Migration[] = []
  let writing: Promise<unknown> = Promise.resolve()
  // Written to a side file, synced and renamed over the journal, so a crash leaves the old or the new list, never half of one.
  const save = () => {
    const text = JSON.stringify(list, null, 2)
    const done = writing.then(async () => {
      const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
      try {
        const handle = await open(temp, 'w', 0o600)
        try {
          await handle.writeFile(text)
          await handle.sync()
        } finally {
          await handle.close()
        }
        await rename(temp, file)
      } catch (error) {
        await unlink(temp).catch(() => {})
        throw error
      }
    })
    writing = done.catch(() => {})
    return done
  }
  // A step that could not be recorded is not taken: the change is undone in memory and the caller stops.
  const update = async (migration: Migration, patch: Partial<Migration>) => {
    const before = { ...migration }
    Object.assign(migration, patch, { updatedAt: deps.now() })
    try {
      await save()
    } catch (error) {
      Object.assign(migration, before)
      throw new Error(`The move's record could not be saved (${(error as Error).message})`)
    }
  }
  const checkpoint = (migration: Migration, step: CutoverStep | RollbackStep) => update(migration, { step })
  const note = (level: 'info' | 'warn' | 'error', migration: Migration, text: string) => deps.record(level, migration.name, text).catch(() => {})

  async function waitFor(check: () => Promise<boolean>, seconds: number) {
    const deadline = deps.now() + seconds * 1000
    for (;;) {
      if (await check().catch(() => false)) return true
      if (deps.now() >= deadline) return false
      await deps.sleep(5000)
    }
  }
  const waitUp = (url: string, seconds = deps.waits.upSeconds) => waitFor(() => deps.answers(url), seconds)
  const waitDown = (url: string) => waitFor(async () => !(await deps.answers(url)), deps.waits.downSeconds)
  const isStopped = async (uuid: string) => STOPPED.test((await deps.status(uuid).catch(() => null)) ?? '')
  const isRunning = async (uuid: string) => RUNNING.test((await deps.status(uuid).catch(() => null)) ?? '')
  const waitStopped = (uuid: string) => waitFor(() => isStopped(uuid), deps.waits.downSeconds)

  async function mustBeOn(uuid: string, server: string, what: string, serverName: string, fail: (message: string) => Error = bad) {
    const found = await deps.locate(uuid).catch(() => null)
    if (found?.uuid !== server) throw fail(`Coolify does not show ${what} on ${serverName}${found ? `; it lists it on ${found.name}` : ''}`)
  }
  async function verifyTables(uuid: string, url: string, expected: Record<string, number>, log: Log) {
    const differences = compareTables(expected, await deps.tables(uuid, url))
    if (differences.length) throw new Error(`The import finished but ${url} does not hold what was exported (${differences.slice(0, 5).join('; ')})`)
    log(`Checked ${url}: every table holds what was exported.`)
  }

  function find(id: string) {
    const migration = list.find((entry) => entry.id === id)
    if (!migration) throw bad('No such migration', 404)
    return migration
  }
  const involving = (uuid: string) => list.find((entry) => ACTIVE.includes(entry.state) && (entry.sourceUuid === uuid || entry.targetUuid === uuid)) ?? null

  async function plan(input: PlanInput) {
    const checks: Check[] = []
    const add = (name: string, state: Check['state'], detail: string) => checks.push({ name, state, detail })
    const source = deps.subject(input.instance)
    if (!source) throw bad('No such instance', 404)
    const apiHost = input.apiHost.trim().toLowerCase()
    const siteHost = input.siteHost.trim().toLowerCase()
    const from = await deps.serverOf(source.uuid)
    const to = await deps.server(input.server)
    if (!to) throw bad('No such server', 404)
    const live = { api: hostOf(source.url), site: hostOf(source.siteUrl) }

    if (source.stopped) add('Instance', 'fail', `${source.name} is stopped. Start it before moving it.`)
    else if (!source.answering || source.adminKeyOk !== true) add('Instance', 'fail', `${source.name} must be answering with a working admin key, so its data can be copied.`)
    else add('Instance', 'ok', `${source.name} is answering and its admin key works.`)
    if (source.rebuilding) add('Rebuild', 'fail', 'Finish or undo its rebuild first.')
    const busy = involving(source.uuid)
    if (busy) add('Other moves', 'fail', `It is already part of a move to ${busy.toServerName}. Finish or abort that first.`)
    if (!live.api || !live.site) add('Addresses', 'fail', 'Both of its addresses must be https:// hostnames, so they can be moved to the new server.')
    else add('Addresses', 'ok', `${live.api} and ${live.site} move with it at cutover.`)
    // Cutover and every way back only know the two main addresses, so others would be lost on the way.
    if (source.extraHosts?.length) add('Extra domains', 'fail', `${source.extraHosts.join(', ')} cannot move with it yet. Remove them in its Settings, under Domains, then add them back after the move.`)

    if (!from) add('Current server', 'fail', 'Coolify does not say which server it runs on, so the move cannot be planned.')
    else if (from.uuid === to.uuid) add('Target server', 'fail', `It already runs on ${to.name}.`)
    const fit = deps.placement(source.limits, source.uuid).find((candidate) => candidate.uuid === to.uuid)
    if (!fit) add('Capacity', 'fail', `${to.name} is not a managed server.`)
    else if (!fit.fits) add('Capacity', 'fail', fit.reasons.join(' '))
    else add('Capacity', fit.warnings.length ? 'warn' : 'ok', [`It fits on ${to.name}.`, ...fit.warnings].join(' '))
    if (!to.destination) add('Destination', 'fail', `No Docker destination is known on ${to.name}. Choose one in its settings.`)

    const used = deps.usedHosts(source.uuid)
    if (!HOST_RE.test(apiHost) || !HOST_RE.test(siteHost) || apiHost === siteHost) add('Temporary addresses', 'fail', 'Give two different plain hostnames for the copy, like cloud-move.example.com.')
    else if ([apiHost, siteHost].some((host) => host === live.api || host === live.site || used.includes(host))) add('Temporary addresses', 'fail', 'The temporary addresses must not be used by any instance.')
    else add('Temporary addresses', 'ok', `The copy answers at ${apiHost} until cutover.`)

    if (!to.ip) add('Target address', 'fail', `${to.name} has no known public IPv4 address. Set it in the server settings.`)
    if (deps.dns) {
      if (!from?.ip) add('Way back', 'fail', `${from?.name ?? 'The current server'} has no known public IPv4 address, so DNS could not be put back on a rollback. Set it in the server settings.`)
      for (const host of [live.api, live.site].filter(Boolean) as string[]) {
        const problem = await deps.dnsProblem(host).catch((error: Error) => error.message)
        if (problem) add(`DNS for ${host}`, 'fail', `${problem}. Cutover changes it to a single A record, so make it one first, or move it by hand without the Cloudflare token.`)
      }
      if (!checks.some((check) => check.name.startsWith('DNS for'))) add('DNS', 'ok', 'Cloudflare records are switched at cutover. If cutover fails before they move, the original is put back on its own.')
    } else add('DNS', 'warn', `No Cloudflare token: during cutover you point both addresses at ${to.ip ?? 'the new server'} yourself, and the panel waits up to ${Math.round(deps.waits.manualDnsSeconds / 60)} minutes for them. If that fails, the move waits for you to decide which server serves.`)

    const tag = await deps.pinnedTag(source.uuid).catch(() => null)
    if (tag) add('Version', 'ok', `The copy runs the same image (${tag}).`)
    else if (source.tag === 'latest') add('Version', 'fail', `${source.name} follows "latest" and the panel cannot tell which version that is, so the copy could start a newer one. Pin it first (AUTO_PIN or an upgrade to a tag).`)
    else add('Version', 'ok', `The copy runs tag ${source.tag}.`)
    add('Write pause', 'warn', 'Cutover and rollback stop one side right after its last copy is taken. Writes in those seconds are lost, so pause writers for both.')

    return { ok: !checks.some((check) => check.state === 'fail'), checks, source, from, to, live, staging: { api: apiHost, site: siteHost }, tag: tag ?? (source.tag === 'latest' ? null : source.tag) }
  }

  async function begin(input: PlanInput) {
    const planned = await plan(input)
    if (!planned.ok) throw bad(planned.checks.filter((check) => check.state === 'fail').map((check) => check.detail).join(' '))
    const now = deps.now()
    const migration: Migration = {
      id: `m${now.toString(36)}`,
      name: planned.source.name,
      sourceUuid: planned.source.uuid,
      targetUuid: null,
      fromServer: planned.from!.uuid,
      toServer: planned.to.uuid,
      fromServerName: planned.from!.name,
      toServerName: planned.to.name,
      fromIp: planned.from!.ip,
      toIp: planned.to.ip,
      destination: planned.to.destination!,
      live: { api: planned.live.api!, site: planned.live.site! },
      staging: planned.staging,
      dns: deps.dns ? 'cloudflare' : 'manual',
      tag: planned.tag,
      state: 'preparing',
      step: null,
      createdAt: now,
      updatedAt: now,
      liveAt: null,
      finalExport: null,
      settingsOn: 'source',
      attention: null,
      error: null,
    }
    list.push(migration)
    try {
      await save()
    } catch (error) {
      list = list.filter((entry) => entry !== migration)
      throw error
    }
    return migration
  }

  async function prepare(migration: Migration, log: Log) {
    let created: string | null = null
    try {
      const data = await deps.exportData(migration.sourceUuid, log)
      created = await deps.cloneTo(migration.sourceUuid, migration.destination, `${migration.name} (moving)`)
      await update(migration, { targetUuid: created })
      await mustBeOn(created, migration.toServer, `the new copy ${created}`, migration.toServerName, (message) => new Error(message))
      log(`Created ${created} on ${migration.toServerName} with an empty database.`)
      const env = { ...deps.copyEnv(migration.sourceUuid), ...(migration.tag ? { CONVEX_TAG: migration.tag } : {}) }
      await deps.configure(created, migration.staging, { env })
      if (migration.dns === 'cloudflare') for (const host of [migration.staging.api, migration.staging.site]) await deps.pointDns(host, migration.toIp!, `${migration.name} move to ${migration.toServerName}`, log)
      else log(`Point ${migration.staging.api} and ${migration.staging.site} at ${migration.toIp} now, if they do not already lead there.`)
      await deps.start(created)
      log('Started. Waiting for the copy to answer.')
      const url = https(migration.staging.api)
      if (!(await waitUp(url, migration.dns === 'manual' ? deps.waits.manualDnsSeconds : deps.waits.upSeconds))) throw new Error(`The copy did not answer at ${url}`)
      if (!(await deps.adminKeyWorks(created, url))) throw new Error('The copy does not accept the admin key')
      await deps.importData(created, url, data, log)
      if (!(await deps.answers(url)) || !(await deps.adminKeyWorks(created, url))) throw new Error('The copy stopped answering after the import')
      await verifyTables(created, url, data.tables, log)
      await update(migration, { state: 'prepared', error: null })
      log(`The copy answers at ${url} with the data as of the start of this job. ${migration.name} was not touched.`)
      log('Deploy your functions to the copy if you want to try it, then Cut over. Cutover copies the data again.')
    } catch (error) {
      const message = (error as Error).message
      let left = created
      if (created) {
        log(`Failed: ${message}. Removing the half-made copy.`)
        await deps.remove(created).then(
          () => void (left = null),
          () => log(`Could not remove ${created}. Abort removes it.`),
        )
      }
      await update(migration, { targetUuid: left, state: left ? 'failed' : 'aborted', error: message }).catch((problem: Error) => log(`${problem.message}. A restart marks this move failed.`))
      throw new Error(`${message}. ${migration.name} was not touched.`)
    }
  }

  // Puts the original back after a cutover that failed before the copy could have been reached on the live addresses.
  async function restoreSource(migration: Migration, log: Log) {
    const notes: string[] = []
    if (migration.targetUuid && reached(migration, 'switching-target'))
      await deps
        .configure(migration.targetUuid, migration.staging, { name: `${migration.name} (moving)` })
        .then(() => deps.restart(migration.targetUuid!))
        .catch((error: Error) => notes.push(`The copy could not be moved back to its temporary addresses: ${error.message}.`))
    await deps.start(migration.sourceUuid)
    const back = (await waitUp(https(migration.live.api))) && (await deps.adminKeyWorks(migration.sourceUuid, https(migration.live.api)).catch(() => false))
    const attention = back && !notes.length ? null : [back ? '' : `${migration.name} was started on ${migration.fromServerName} but is not answering yet. Check it in Coolify.`, ...notes].filter(Boolean).join(' ')
    await update(migration, { state: 'prepared', step: null, attention })
    return { back, attention }
  }

  // The restore itself failed. The copy was never reachable, so the move goes back to prepared for a person to act on.
  async function restoreFailed(migration: Migration, error: Error) {
    const attention = `${migration.name} could not be started on ${migration.fromServerName} again (${error.message}). Start it in Coolify, then Cut over again or Abort.`
    const patch: Partial<Migration> = { state: 'prepared', step: null, attention }
    await update(migration, patch).catch(() => Object.assign(migration, patch))
    return { back: false, attention }
  }

  async function reconcile(migration: Migration, what: string, message: string, log: Log) {
    const attention = `${what} stopped after the live addresses may have reached a different server (${message}). Nothing was put back, because the side now serving may have taken writes. Check which server answers at ${migration.live.api}, then Complete cutover, Keep original or Roll back.`
    log(attention)
    await update(migration, { state: 'reconcile', error: message, attention }).catch((problem: Error) => {
      Object.assign(migration, { state: 'reconcile', error: message, attention: `${attention} ${problem.message}.` })
    })
    await note('error', migration, attention)
    return attention
  }

  // Bookkeeping once the copy serves. Nothing here may undo the move.
  async function goLive(migration: Migration, log: Log) {
    const live: Partial<Migration> = { step: 'verified', state: 'live', liveAt: deps.now(), attention: null, error: null }
    await update(migration, live).catch((error: Error) =>
      Object.assign(migration, live, { attention: `${error.message}. After a panel restart this move will ask you to settle it again.` }),
    )
    if (migration.settingsOn !== 'target')
      await deps.adopt(migration.sourceUuid, migration.targetUuid!).then(
        () => (Object.assign(migration, { settingsOn: 'target' }), save().catch(() => {})),
        (error: Error) => log(`Its repository link and settings could not be moved to the copy: ${error.message}`),
      )
    log(`${migration.name} now runs on ${migration.toServerName}. The original stays stopped on ${migration.fromServerName} until you finish the move.`)
    await note('info', migration, `Moved to ${migration.toServerName}. The stopped original stays until the move is finished.`)
  }

  // Gives the copy the live addresses, points DNS at it and checks that it alone answers there.
  async function takeOver(migration: Migration, target: string, options: { manualDnsDone?: boolean }, log: Log, onCommit: () => void) {
    const liveUrl = https(migration.live.api)
    await update(migration, { step: 'switching-target', ...(migration.dns === 'manual' ? { committedAt: migration.committedAt ?? deps.now() } : {}) })
    if (migration.dns === 'manual') onCommit()
    await deps.configure(target, migration.live, { name: migration.name })
    if (await isRunning(target)) await deps.restart(target)
    else await deps.start(target)
    await checkpoint(migration, 'target-switched')
    log(`The copy now owns ${migration.live.api} and ${migration.live.site} in Coolify.`)
    if (migration.dns === 'cloudflare') {
      await update(migration, { step: 'switching-dns', committedAt: migration.committedAt ?? deps.now() })
      onCommit()
      for (const host of [migration.live.api, migration.live.site]) await deps.pointDns(host, migration.toIp!, `${migration.name} on ${migration.toServerName}`, log)
    } else log(`Point ${migration.live.api} and ${migration.live.site} at ${migration.toIp} now. Waiting up to ${Math.round(deps.waits.manualDnsSeconds / 60)} minutes.`)
    await checkpoint(migration, 'dns-switched')
    const wait = migration.dns === 'manual' && !options.manualDnsDone ? deps.waits.manualDnsSeconds : deps.waits.upSeconds
    const answered = await waitUp(liveUrl, wait)
    if (!answered) throw new Error(`Nothing answered at ${liveUrl}`)
    // Both copies share INSTANCE_SECRET, so the admin key cannot tell them apart. Only a confirmed-stopped original can.
    if (!(await isStopped(migration.sourceUuid))) throw new Error(`Coolify does not show ${migration.name} stopped on ${migration.fromServerName}, so the answer at ${liveUrl} cannot be trusted`)
    if (!(await deps.adminKeyWorks(target, liveUrl))) throw new Error(`${liveUrl} does not accept the admin key`)
  }

  async function cutover(migration: Migration, options: { manualDnsDone?: boolean }, log: Log) {
    if (migration.state !== 'prepared') throw bad(`Cutover needs a prepared copy; this move is ${migration.state}`)
    const source = deps.subject(migration.sourceUuid)
    const target = migration.targetUuid
    const liveUrl = https(migration.live.api)
    const stagingUrl = https(migration.staging.api)
    if (!source?.answering || source.adminKeyOk !== true) throw bad(`${migration.name} must be answering with a working admin key`)
    if (!(await isRunning(migration.sourceUuid))) throw bad(`Coolify does not show ${migration.name} running, so the panel cannot tell what answers at ${liveUrl}`)
    if (!target || !(await deps.answers(stagingUrl)) || !(await deps.adminKeyWorks(target, stagingUrl))) throw bad(`The copy must be answering at ${stagingUrl}. Abort and start again if it is gone.`)
    await mustBeOn(target, migration.toServer, 'the copy', migration.toServerName)
    await mustBeOn(migration.sourceUuid, migration.fromServer, migration.name, migration.fromServerName)

    await update(migration, { state: 'cutting-over', step: 'final-export', committedAt: null, attention: null, error: null })
    let data: Export
    try {
      data = await deps.exportData(migration.sourceUuid, log)
      await update(migration, { finalExport: data.file })
    } catch (error) {
      await update(migration, { state: 'prepared', step: null, error: (error as Error).message }).catch(() => {})
      throw new Error(`The final copy failed: ${(error as Error).message}. Nothing was changed.`)
    }
    const startedAt = deps.now()
    let past = false
    try {
      await checkpoint(migration, 'stopping-source')
      await deps.stop(migration.sourceUuid)
      if (!(await waitStopped(migration.sourceUuid))) throw new Error(`Coolify does not show ${migration.name} stopped`)
      if (!(await waitDown(liveUrl))) throw new Error(`${migration.name} still answers at ${liveUrl}`)
      await checkpoint(migration, 'source-stopped')
      log(`${migration.name} stopped ${Math.round((deps.now() - startedAt) / 1000)}s after its final copy. Until the addresses move, a failure puts it back.`)
      await checkpoint(migration, 'importing')
      await deps.importData(target, stagingUrl, data, log)
      await verifyTables(target, stagingUrl, data.tables, log)
      await checkpoint(migration, 'imported')
      await mustBeOn(target, migration.toServer, 'the copy', migration.toServerName, (message) => new Error(message))
      await takeOver(migration, target, options, log, () => (past = true))
    } catch (error) {
      const message = (error as Error).message
      if (past) {
        const attention = await reconcile(migration, 'Cutover', message, log)
        throw new Error(`Cutover failed: ${message}. ${attention}`)
      }
      log(`Failed: ${message}. Nobody can have reached the copy yet, so ${migration.name} goes back on ${migration.fromServerName}.`)
      const { back, attention } = await restoreSource(migration, log).catch((problem: Error) => restoreFailed(migration, problem))
      await update(migration, { error: message, attention }).catch(() => {})
      throw new Error(`Cutover failed: ${message}. ${back ? `${migration.name} is answering on ${migration.fromServerName} again.` : attention}`)
    }
    await goLive(migration, log)
  }

  // Settling a move that stopped half way: the copy takes over after all.
  async function resume(migration: Migration, options: { manualDnsDone?: boolean }, log: Log) {
    if (migration.state !== 'reconcile') throw bad(`Only a move waiting for you to settle it can be completed; this one is ${migration.state}`)
    const target = migration.targetUuid
    if (!target || (await deps.status(target)) === null) throw bad(`The copy is gone from ${migration.toServerName}, so it cannot take over. Keep the original instead.`)
    if (!(await isStopped(migration.sourceUuid))) throw bad(`Coolify must show ${migration.name} stopped on ${migration.fromServerName} before the copy takes over, or both could take writes. Stop it there first, or Keep original.`)
    await mustBeOn(target, migration.toServer, 'the copy', migration.toServerName)
    // A move only needs settling after its point of no return, so a restart from here must never put the original back.
    await update(migration, { state: 'cutting-over', step: 'switching-target', committedAt: migration.committedAt ?? deps.now(), attention: null, error: null })
    try {
      await takeOver(migration, target, options, log, () => {})
    } catch (error) {
      const message = (error as Error).message
      const attention = await reconcile(migration, 'Completing the cutover', message, log)
      throw new Error(`The copy did not take over: ${message}. ${attention}`)
    }
    await goLive(migration, log)
  }

  // Settling a move that stopped half way: the original serves, and the copy is kept stopped.
  async function keepOriginal(migration: Migration, log: Log) {
    if (migration.state !== 'reconcile') throw bad(`Only a move waiting for you to settle it can keep its original; this one is ${migration.state}`)
    const target = migration.targetUuid
    const liveUrl = https(migration.live.api)
    const copy = target ? await deps.status(target) : null
    if (copy !== null && !STOPPED.test(copy)) throw bad(`Coolify shows the copy on ${migration.toServerName} as ${copy}. Stop it there first, so only the original can answer at ${liveUrl}.`)
    if (!(await isRunning(migration.sourceUuid))) throw bad(`Coolify must show ${migration.name} running on ${migration.fromServerName}. Start it there first.`)
    await mustBeOn(migration.sourceUuid, migration.fromServer, migration.name, migration.fromServerName)
    await update(migration, { state: 'rolling-back', step: 'keeping-original', attention: null, error: null })
    try {
      if (migration.dns === 'cloudflare') for (const host of [migration.live.api, migration.live.site]) await deps.pointDns(host, migration.fromIp!, `${migration.name} on ${migration.fromServerName}`, log)
      else log(`Point ${migration.live.api} and ${migration.live.site} at ${migration.fromIp ?? migration.fromServerName}, if they do not lead there.`)
      if (!(await waitUp(liveUrl, migration.dns === 'manual' ? deps.waits.manualDnsSeconds : deps.waits.upSeconds))) throw new Error(`Nothing answered at ${liveUrl}`)
      if (!(await deps.adminKeyWorks(migration.sourceUuid, liveUrl))) throw new Error(`${liveUrl} does not accept the admin key`)
    } catch (error) {
      const message = (error as Error).message
      await update(migration, { state: 'reconcile', error: message, attention: `Keeping the original failed: ${message}. The copy stays stopped. Check ${migration.live.api}, then try again.` }).catch(() => {})
      throw new Error(`Keeping the original failed: ${message}`)
    }
    await settleBack(migration, log)
    await update(migration, { state: 'rolled-back', step: null, liveAt: null, attention: null, error: null }).catch((error: Error) => log(error.message))
    log(`${migration.name} serves from ${migration.fromServerName}. The stopped copy stays on ${migration.toServerName} until you abort the move.`)
    await note('warn', migration, `Move to ${migration.toServerName} settled: the original serves again.`)
  }

  // The stopped copy goes back to its temporary addresses and the settings to the original. Neither undoes anything.
  async function settleBack(migration: Migration, log: Log) {
    const target = migration.targetUuid
    if (target && (await deps.origin(target).catch(() => null)) !== https(migration.staging.api))
      await deps.configure(target, migration.staging, { name: `${migration.name} (moving)` }).catch((error: Error) => log(`The stopped copy keeps the live addresses in Coolify (${error.message}). Abort removes it.`))
    if (target && migration.settingsOn !== 'source')
      await deps.adopt(target, migration.sourceUuid).then(
        () => void Object.assign(migration, { settingsOn: 'source' }),
        (error: Error) => log(`Its repository link and settings could not be moved back: ${error.message}`),
      )
  }

  async function rollback(migration: Migration, options: { withoutCopyData?: boolean; acknowledge?: boolean }, log: Log) {
    if (migration.state !== 'live' && migration.state !== 'reconcile') throw bad(`Only a move that has cut over can be rolled back; this one is ${migration.state}`)
    if (options.acknowledge !== true) throw bad('Confirm that writers are paused: writes to the copy after its last export are lost')
    const target = migration.targetUuid!
    const liveUrl = https(migration.live.api)
    const sourceStatus = await deps.status(migration.sourceUuid)
    if (sourceStatus === null) throw bad(`The original ${migration.sourceUuid} is gone from Coolify, so there is nothing to roll back to`)
    if (!STOPPED.test(sourceStatus)) throw bad(`Coolify shows the original as ${sourceStatus}, not stopped, so the panel cannot tell which copy answers at ${liveUrl}. Stop it in Coolify first${migration.state === 'reconcile' ? ', or Keep original' : ''}.`)
    await mustBeOn(migration.sourceUuid, migration.fromServer, migration.name, migration.fromServerName)
    await mustBeOn(target, migration.toServer, 'the copy', migration.toServerName)
    const copyUrl = await deps.origin(target).catch(() => null)
    let data: Export | null = null
    if (copyUrl && (await deps.answers(copyUrl)) && (await deps.adminKeyWorks(target, copyUrl))) data = await deps.exportData(target, log, copyUrl)
    else if (!options.withoutCopyData) throw bad('The copy is not answering, so the data written to it since cutover cannot be carried back. Roll back without its data to accept that.')
    else log('The copy is not answering. Rolling back without the data written to it since cutover.')

    const prior = { state: migration.state, step: migration.step }
    await update(migration, { state: 'rolling-back', step: 'stopping-copy', attention: null, error: null })
    let past = false
    try {
      await deps.stop(target)
      if (!(await waitStopped(target))) throw new Error('Coolify does not show the copy stopped')
      await checkpoint(migration, 'copy-stopped')
      if (migration.dns === 'cloudflare') {
        await checkpoint(migration, 'switching-dns-back')
        past = true
        for (const host of [migration.live.api, migration.live.site]) await deps.pointDns(host, migration.fromIp!, `${migration.name} on ${migration.fromServerName}`, log)
      } else log(`Point ${migration.live.api} and ${migration.live.site} back at ${migration.fromIp ?? migration.fromServerName} now.`)
      await checkpoint(migration, 'starting-source')
      past = true
      await deps.start(migration.sourceUuid)
      if (!(await waitUp(liveUrl, migration.dns === 'manual' ? deps.waits.manualDnsSeconds : deps.waits.upSeconds))) throw new Error(`The original did not answer at ${liveUrl}`)
      // The copy is confirmed stopped, so with the shared secret an accepted key here can only be the original's.
      if (!(await isStopped(target))) throw new Error('Coolify does not show the copy stopped any more')
      if (!(await deps.adminKeyWorks(migration.sourceUuid, liveUrl))) throw new Error('The original does not accept the admin key')
      if (data) {
        await checkpoint(migration, 'importing-back')
        await deps.importData(migration.sourceUuid, liveUrl, data, log)
        await verifyTables(migration.sourceUuid, liveUrl, data.tables, log)
        await checkpoint(migration, 'imported-back')
      }
    } catch (error) {
      const message = (error as Error).message
      if (past) {
        const attention = await reconcile(migration, 'Rollback', message, log)
        throw new Error(`Rollback failed: ${message}. ${attention}`)
      }
      log(`Failed: ${message}. The addresses never moved, so the copy is started again.`)
      await deps.start(target).catch(() => {})
      const back = await waitUp(liveUrl)
      await update(migration, { ...prior, error: message, attention: back ? null : `Neither copy is answering at ${liveUrl}. Check both in Coolify.` }).catch(() => {})
      throw new Error(`Rollback failed: ${message}. ${back ? `The copy on ${migration.toServerName} is answering again.` : migration.attention}`)
    }
    await settleBack(migration, log)
    await update(migration, { state: 'rolled-back', step: null, liveAt: null, error: null }).catch((error: Error) => log(error.message))
    log(`${migration.name} is back on ${migration.fromServerName}${data ? ' with the data written since cutover' : ''}. The stopped copy stays on ${migration.toServerName} until you abort the move.`)
    await note('warn', migration, `Move to ${migration.toServerName} rolled back.`)
  }

  async function finish(migration: Migration, log: Log) {
    if (migration.state !== 'live') throw bad(`Only a move that has cut over can be finished; this one is ${migration.state}`)
    const soakEnds = (migration.liveAt ?? 0) + deps.waits.soakMinutes * 60_000
    if (deps.now() < soakEnds) throw bad(`Let the copy serve until ${new Date(soakEnds).toISOString().slice(11, 16)} UTC first, so problems show while the original can still come back.`)
    const liveUrl = https(migration.live.api)
    const status = await deps.status(migration.sourceUuid)
    if (status !== null && !STOPPED.test(status)) throw bad(`Coolify shows the original as ${status}, not stopped. Stop it or roll back first.`)
    if (!(await deps.answers(liveUrl)) || !(await deps.adminKeyWorks(migration.targetUuid!, liveUrl))) throw bad(`${liveUrl} must be answering with a working admin key before the original is deleted`)
    await mustBeOn(migration.targetUuid!, migration.toServer, 'the copy', migration.toServerName)
    // Deleting the original strands whatever is still recorded against it.
    if (migration.settingsOn !== 'target') {
      await deps.adopt(migration.sourceUuid, migration.targetUuid!).catch((error: Error) => {
        throw new Error(`Its repository link and settings could not be moved to the copy (${error.message}). The original was not deleted.`)
      })
      await update(migration, { settingsOn: 'target' })
    }
    if (status !== null) {
      await deps.remove(migration.sourceUuid)
      log(`Deleted the original on ${migration.fromServerName}, with its database volume.`)
    } else log('The original was already gone from Coolify.')
    await update(migration, { state: 'finished', attention: null }).catch((error: Error) => log(error.message))
    if (migration.finalExport) log(`Its final export stays at ${migration.finalExport}.`)
    log('Its old bucket folder, if it used one, shows as left-over on the Storage page once scanned.')
    await note('info', migration, `Move to ${migration.toServerName} finished. The original was deleted.`)
  }

  async function abort(migration: Migration, log: Log) {
    if (!['prepared', 'failed', 'rolled-back'].includes(migration.state))
      throw bad(`A ${migration.state} move cannot be aborted${migration.state === 'live' ? '. Roll it back first' : migration.state === 'reconcile' ? '. Settle it first: Complete cutover, Keep original or Roll back' : ''}`)
    const target = migration.targetUuid
    const status = target ? await deps.status(target) : null
    if (target && status !== null) {
      const origin = await deps.origin(target).catch(() => null)
      if (!origin) throw bad('The panel cannot read which address the copy is configured for, so it may be serving. Not deleting it.')
      if (origin !== https(migration.staging.api) && !STOPPED.test(status)) throw bad(`The copy is configured for ${origin} and Coolify shows it ${status}, so it may be serving. Not deleting it.`)
      if (migration.state !== 'failed') {
        if (!(await isRunning(migration.sourceUuid))) throw bad(`Coolify does not show ${migration.name} running on ${migration.fromServerName}. Get it running before deleting the copy.`)
        if (!(await deps.answers(https(migration.live.api)))) throw bad(`${migration.name} is not answering at ${migration.live.api}. Get it answering before deleting the copy.`)
      }
      await deps.stop(target).catch(() => {})
      await deps.remove(target)
      log(`Deleted the copy ${target} on ${migration.toServerName}.`)
    }
    await update(migration, { state: 'aborted', attention: null })
    if (migration.dns === 'cloudflare') log(`DNS records for ${migration.staging.api} and ${migration.staging.site} were left in Cloudflare. Remove them if you no longer need them.`)
    await note('info', migration, `Move to ${migration.toServerName} aborted.`)
  }

  // After a panel restart. Only puts the original back while nobody can have reached the copy.
  async function recover() {
    for (const migration of list) {
      if (migration.state === 'preparing') {
        await update(migration, { state: migration.targetUuid ? 'failed' : 'aborted', error: 'The panel restarted while the copy was being prepared.', attention: migration.targetUuid ? 'Abort removes the half-made copy.' : null })
        continue
      }
      if (migration.state === 'cutting-over' && !committed(migration)) {
        const { back, attention } = await restoreSource(migration, () => {}).catch((error: Error) => restoreFailed(migration, error))
        await note(back ? 'warn' : 'error', migration, `A cutover was cut off by a panel restart before the addresses moved. ${back ? `${migration.name} was started again on ${migration.fromServerName}.` : attention ?? ''}`)
        continue
      }
      if (migration.state === 'cutting-over' || migration.state === 'rolling-back') {
        const attention = `The panel restarted during ${migration.state === 'cutting-over' ? 'cutover, after the addresses may have moved' : 'a rollback'} (step ${migration.step ?? 'unknown'}). Nothing was put back. Check which server answers at ${migration.live.api}, then Complete cutover, Keep original or Roll back.`
        await update(migration, { state: 'reconcile', attention })
        await note('error', migration, attention)
      }
    }
  }

  return {
    async init() {
      list = JSON.parse(await readFile(file, 'utf8').catch((error) => { if (error.code === 'ENOENT') return '[]'; throw error }))
    },
    list: () => [...list].sort((a, b) => b.createdAt - a.createdAt),
    find,
    involving,
    // The original of a move that cut over is stopped and must not be checked, healed, re-pointed or shown.
    // During a rollback it is the instance being brought back, so the panel has to see it.
    hidden: () => new Set(list.filter((entry) => entry.state === 'live' || entry.state === 'reconcile').map((entry) => entry.sourceUuid)),
    plan,
    begin,
    // A move that never started its job leaves no record.
    async discard(migration: Migration) {
      if (migration.state !== 'preparing' || migration.targetUuid) return
      list = list.filter((entry) => entry !== migration)
      await save()
    },
    prepare,
    cutover,
    resume,
    keepOriginal,
    rollback,
    finish,
    abort,
    recover,
  }
}

export type Migrations = ReturnType<typeof createMigrations>
