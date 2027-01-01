// Tries something on a throwaway backend that holds a copy of an instance's data, before it is done for real.
// It reads the instance and writes only to the sandbox, which is emptied afterwards whatever happens.
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { type AddressInfo, connect, createServer } from 'node:net'
import { join } from 'node:path'
import type { Rehearsal, RehearsalCheck, RehearsalKind } from '../../shared/rehearsal'
import { compareTables } from '../backup/archive'
import { saveFile } from '../services/save'
import { fetchProgram } from './binary'
import { type Code, compareCode, envNames, scrubSchemaError, standIn, type Spec } from './compare'

const KEEP = 40
const NAME = 'rehearsal'
type Log = (line: string) => void
export type RehearsalInstance = { uuid: string; name: string; url: string; repo: string; commit: string }
export type Checkout = { what: string; convex: (args: string[], key: string) => Promise<{ code: number; out: string; err: string }>; done: () => Promise<unknown> }
export type AskedCheck = { name: string; args?: Record<string, unknown>; as?: string; kind?: 'query' | 'mutation'; waitSeconds?: number }
export type RehearsalDeps = {
  dataDir: string
  // The folder shared with the sandbox's container. It has no network, so its sockets there are the only way in.
  sockets: string
  registryUrl: string
  convexCli: string
  run: (cmd: string[], cwd?: string, env?: Record<string, string>) => Promise<{ code: number; out: string; err: string }>
  cliProject: () => Promise<string>
  deriveKey: (name: string, secret: string) => Promise<string>
  liveKey: (inst: RehearsalInstance) => Promise<string>
  // The named backup, or else the newest checked one, on this server.
  backup: (inst: RehearsalInstance, log: Log, name?: string) => Promise<{ file: string; name: string; at: number; tables: Record<string, number>; tested: (ok: boolean, detail: string) => Promise<unknown> }>
  exportTables: (url: string, key: string, scrub: (text: string) => string) => Promise<Record<string, number>>
  settings: (inst: RehearsalInstance) => Promise<Record<string, string>>
  redact: (text: string) => string
}

const totals = (tables: Record<string, number>) => {
  const own = Object.entries(tables).filter(([name]) => !name.split('/').pop()!.startsWith('_'))
  return `${own.length} tables and ${own.reduce((sum, [, count]) => sum + count, 0).toLocaleString('en-US')} documents`
}

export async function createRehearsals(deps: RehearsalDeps) {
  const file = join(deps.dataDir, 'rehearsals.json')
  let past: Rehearsal[] = JSON.parse(await Bun.file(file).text().catch(() => '[]'))
  let running = false

  const control = join(deps.sockets, 'control.sock')
  const available = () => Boolean(deps.sockets) && existsSync(control)

  // The Convex CLI needs an address, so while a rehearsal runs the backend's socket gets one, for this container only.
  async function openBackend() {
    const bridge = createServer((client) => {
      const backend = connect(join(deps.sockets, 'backend.sock'))
      for (const [from, to] of [[client, backend], [backend, client]] as const) {
        from.on('error', () => to.destroy())
        from.on('close', () => to.destroy())
        from.pipe(to)
      }
    })
    await new Promise<void>((resolve, reject) => bridge.once('error', reject).listen(0, '127.0.0.1', resolve))
    return { url: `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`, close: () => void bridge.close() }
  }

  const sandbox = async (method: string, path: string, body?: unknown, ms = 90_000) => {
    const res = await fetch(`http://sandbox${path}`, { unix: control, method, body: body === undefined ? undefined : body instanceof Blob ? body : JSON.stringify(body), signal: AbortSignal.timeout(ms) })
    const answer = (await res.json().catch(() => ({}))) as { error?: string; output?: string; here?: boolean }
    // What the backend printed can hold data, so only its last panic or error line is passed on.
    const why = answer.output?.split('\n').reverse().find((line) => /panicked|ERROR|Error:/.test(line))
    if (!res.ok) throw new Error(`The sandbox: ${answer.error ?? res.status}${why ? `. ${deps.redact(why).slice(0, 200)}` : ''}`)
    return answer
  }

  // A panel that was stopped halfway through left its copy behind.
  if (available()) void sandbox('POST', '/stop').catch(() => {})

  async function bring(repo: string, version: string, log: Log) {
    const known = version.replace(/[^\w.-]/g, '-')
    if ((await sandbox('GET', `/bin/${known}`)).here) return known
    log(`Getting Convex ${version.slice(0, 10)} from the registry.`)
    const dir = join(deps.dataDir, 'recovery', `program-${randomBytes(4).toString('hex')}`)
    try {
      const program = await fetchProgram({ registry: deps.registryUrl, repo, reference: version, dir })
      await sandbox('PUT', `/bin/${known}`, Bun.file(program), 300_000)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
    return known
  }

  const cli = (args: string[], url: string, key: string, cwd: string) =>
    deps.run([deps.convexCli, ...args], cwd, { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: cwd, CI: '1', CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: key })

  async function codeOf(url: string, key: string, cwd: string): Promise<Code> {
    const spec = await cli(['function-spec'], url, key, cwd)
    const at = spec.out.indexOf('{')
    if (spec.code !== 0 || at < 0) throw new Error(`The functions of ${url.startsWith('http://127.0.0.1') ? 'the sandbox' : 'the instance'} could not be listed`)
    const indexed = await fetch(`${url}/api/get_indexes`, { headers: { authorization: `Convex ${key}` }, signal: AbortSignal.timeout(20_000) })
    const config = await fetch(`${url}/api/get_config`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ adminKey: key, version: '1.52.0' }), signal: AbortSignal.timeout(60_000) })
    if (!indexed.ok || !config.ok) throw new Error('The code that runs could not be read')
    const { indexes } = (await indexed.json()) as { indexes: { table: string; name: string }[] }
    const { modules } = (await config.json()) as { modules: { source: string }[] }
    return { functions: (JSON.parse(spec.out.slice(at)) as { functions: Spec[] }).functions, indexes: indexes.map((index) => `${index.table}.${index.name}`), env: envNames(modules.map((module) => module.source)) }
  }

  async function check(asked: AskedCheck, url: string, key: string): Promise<RehearsalCheck> {
    const identity = asked.as ? `:${Buffer.from(JSON.stringify({ subject: asked.as, issuer: 'https://rehearsal.invalid', tokenIdentifier: `https://rehearsal.invalid|${asked.as}` })).toString('base64')}` : ''
    const auth = { authorization: `Convex ${key}${identity}`, 'content-type': 'application/json' }
    const started = performance.now()
    const res = await fetch(`${url}/api/${asked.kind ?? 'query'}`, { method: 'POST', headers: auth, body: JSON.stringify({ path: asked.name, args: asked.args ?? {}, format: 'json' }), signal: AbortSignal.timeout(60_000) })
    const ms = Math.round(performance.now() - started)
    const answer = (await res.json().catch(() => ({}))) as { status?: string; errorMessage?: string }
    // The one rehearsal slot is held while this waits.
    if (asked.waitSeconds) await Bun.sleep(Math.min(Math.max(Number(asked.waitSeconds) || 0, 0), 60) * 1000)
    const seen = (await fetch(`${url}/api/app_metrics/stream_udf_execution?cursor=0`, { headers: { authorization: `Convex ${key}` }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json(), () => null)) as { entries?: any[] } | null
    const mine = seen?.entries?.filter((entry) => entry.kind === 'Completion' && entry.identifier === asked.name).at(-1)
    const ok = answer.status === 'success'
    return { name: asked.name, ok, ms, docs: mine ? Number(mine.usageStats?.databaseReadDocuments ?? 0) : null, text: ok ? 'Ran.' : deps.redact(String(answer.errorMessage ?? `HTTP ${res.status}`).split('\n')[0]).slice(0, 200) }
  }

  /**
   * `restore` loads the newest backup and compares every table. `upgrade` then starts a newer Convex on the same
   * files. `deploy` pushes other app code onto the data instead and lists what it would change.
   */
  async function rehearse(inst: RehearsalInstance, options: { kind: RehearsalKind; backup?: string; version?: string; checkout?: (target: string) => Promise<Checkout>; checks?: AskedCheck[]; by?: string | null }, log: Log): Promise<Rehearsal> {
    if (!available()) throw new Error('This panel has no sandbox. See docs/rehearsals.md.')
    if (running) throw Object.assign(new Error('Another rehearsal is running'), { status: 409 })
    running = true
    const started = Date.now()
    const report: Rehearsal = { id: `${started}`, uuid: inst.uuid, instance: inst.name, kind: options.kind, at: started, ms: 0, ok: false, by: options.by ?? null, what: options.version ?? null, backup: null, steps: [], findings: [], checks: [] }
    let checkout: Checkout | null = null
    let backend: Awaited<ReturnType<typeof openBackend>> | null = null
    const step = async <T>(label: string, work: () => Promise<[T, string | null]>): Promise<T> => {
      log(`${label}.`)
      const at = performance.now()
      try {
        const [value, detail] = await work()
        report.steps.push({ label, ok: true, ms: Math.round(performance.now() - at), detail })
        if (detail) log(detail)
        return value
      } catch (error) {
        report.steps.push({ label, ok: false, ms: Math.round(performance.now() - at), detail: (error as Error).message })
        throw error
      }
    }
    try {
      backend = await openBackend()
      const backendUrl = backend.url
      const secret = randomBytes(32).toString('hex')
      const key = await deps.deriveKey(NAME, secret)
      const scrub = (text: string) => deps.redact(text.replaceAll(key, '[redacted]').replaceAll(secret, '[redacted]'))
      const start = (version: string, keep = false) => sandbox('POST', '/start', { version, name: NAME, secret, keep, origin: backendUrl, site: `${backendUrl}/http` })
      const project = await deps.cliProject()

      await step(`Starting an empty Convex ${inst.commit.slice(0, 10)}, the version ${inst.name} runs`, async () => [await start(await bring(inst.repo, inst.commit, log)), null])

      const backup = await deps.backup(inst, log, options.backup)
      report.backup = { name: backup.name, at: backup.at }
      await step(`Loading the backup of ${new Date(backup.at).toISOString().slice(0, 16).replace('T', ' ')} UTC`, async () => {
        try {
          const loaded = await cli(['import', '--replace-all', '-y', backup.file], backendUrl, key, project)
          if (loaded.code !== 0) throw new Error(`The import failed: ${scrub((loaded.err || loaded.out).trim().slice(-300))}`)
          const differences = compareTables(backup.tables, await deps.exportTables(backendUrl, key, scrub))
          if (differences.length) throw new Error(`The restored copy differs: ${differences.slice(0, 5).join('; ')}`)
        } catch (error) {
          await backup.tested(false, `Restore test failed: ${(error as Error).message}`)
          throw error
        }
        const detail = `Restored into the sandbox: all ${totals(backup.tables)} are there.`
        await backup.tested(true, detail)
        return [null, detail]
      })

      if (options.kind === 'upgrade') {
        const version = options.version!
        await step(`Starting Convex ${version.slice(0, 10)} on the same files`, async () => {
          const next = await bring(inst.repo, version, log)
          await sandbox('POST', '/stop/keep')
          await start(next, true)
          return [null, 'It started and answers.']
        })
        await step('Comparing every table again', async () => {
          const differences = compareTables(backup.tables, await deps.exportTables(backendUrl, key, scrub))
          if (differences.length) throw new Error(`Data changed: ${differences.slice(0, 5).join('; ')}`)
          return [null, `Nothing changed: ${totals(backup.tables)}.`]
        })
      }

      if (options.kind === 'deploy') {
        const live = await step(`Reading the code ${inst.name} runs now`, async () => {
          const code = await codeOf(inst.url, await deps.liveKey(inst), project)
          return [code, `${code.functions.length} functions.`]
        })
        const settings = await deps.settings(inst)
        await step('Getting the new code', async () => {
          checkout = await options.checkout!(backendUrl)
          report.what = checkout.what
          return [null, checkout.what]
        })
        await step('Deploying it onto the copy', async () => {
          for (const [name, value] of Object.entries(settings)) {
            const set = await cli(['env', 'set', name, standIn(value)], backendUrl, key, project)
            if (set.code !== 0) throw new Error(`The setting ${name} could not be made up for the sandbox`)
          }
          const pushed = await checkout!.convex(['deploy', '-y'], key)
          if (pushed.code !== 0) {
            const why = scrubSchemaError(scrub(pushed.err || pushed.out))
            report.findings.push({ level: 'blocker', text: why || 'The deploy failed.' })
            throw new Error(`The new code does not deploy onto this data. ${why}`)
          }
          return [null, 'It deploys, and the data fits its schema.']
        })
        await step('Comparing the new code with what runs now', async () => {
          report.findings.push(...compareCode(live, await codeOf(backendUrl, key, project), new Set(Object.keys(settings))))
          return [null, null]
        })
      }

      for (const asked of options.checks ?? []) {
        const result = await check(asked, backendUrl, key)
        report.checks.push(result)
        log(`${result.name}: ${result.ok ? `${result.docs ?? 'unknown'} documents, ${result.ms} ms` : result.text}`)
      }
      report.ok = !report.findings.some((finding) => finding.level === 'blocker') && report.checks.every((entry) => entry.ok)
    } catch (error) {
      if (!report.steps.some((entry) => !entry.ok)) report.steps.push({ label: 'Rehearsal', ok: false, ms: 0, detail: (error as Error).message })
      report.steps = report.steps.map((entry) => ({ ...entry, detail: entry.detail && deps.redact(entry.detail).slice(0, 600) }))
    } finally {
      await (checkout as Checkout | null)?.done().catch(() => {})
      await sandbox('POST', '/stop').then(() => log('The copy is deleted.'), (error: Error) => log(`The sandbox did not confirm that the copy is deleted: ${error.message}`))
      backend?.close()
      running = false
    }
    report.ms = Date.now() - started
    past = [report, ...past].slice(0, KEEP)
    await saveFile(file, JSON.stringify(past, null, 1))
    return report
  }

  return { rehearse, available, list: (uuid?: string) => past.filter((entry) => !uuid || entry.uuid === uuid) }
}
