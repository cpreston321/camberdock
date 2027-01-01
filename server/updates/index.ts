import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isNewer, readNotes, type PanelRelease, type PanelUpdate } from '../../shared/panel-update'

// The panel's own updates. It finds a release and decides when; a helper on the server does the switching, because
// a container cannot replace itself. The helper takes one of two words, `download` or `switch`, and always means the
// release the installer follows, so nothing said here can make it run something else.

type Saved = { auto: boolean; skipped: string[]; failed: string | null; running: string | null; announced: string | null; arrived: { from: string; at: number } | null }
type Told = { state: 'downloaded' | 'switching' | 'done' | 'failed' | 'unavailable'; version: string; reason?: string; at: number }

export const NOTES_LABEL = 'sh.camberdock.notes'
const CHECK_EVERY = 6 * 3600_000
const ASK_AGAIN = 30 * 60_000
const HELPER_GRACE = 20 * 60_000

export function createUpdates(deps: {
  dataDir: string
  root: string
  // `ghcr.io/owner/name:latest`, or empty when nothing is followed: a pinned release, or a panel deployed another way.
  follow: string
  inDir: string
  outDir: string
  registryUrl: string
  quietHour: () => number
  // Why switching now would interrupt something, or null.
  busy: () => string | null
  record: (level: 'info' | 'warn' | 'error', text: string) => unknown
  save: (path: string, text: string) => Promise<unknown>
  changed: () => void
  fetcher?: typeof fetch
  now?: () => number
}) {
  const now = deps.now ?? Date.now
  const file = join(deps.dataDir, 'panel-update.json')
  const read = (path: string) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return ''
    }
  }
  const json = <T>(text: string): T | null => {
    try {
      return JSON.parse(text)
    } catch {
      return null
    }
  }
  const current = String(json<{ version: string }>(read(join(deps.root, 'package.json')))?.version ?? 'unknown')
  const saved: Saved = { auto: true, skipped: [], failed: null, running: null, announced: null, arrived: null, ...json<Partial<Saved>>(read(file)) }
  const [, name, tag] = deps.follow.match(/^ghcr\.io\/([a-z0-9._/-]+):([\w.-]+)$/) ?? []
  let release: PanelRelease | null = null
  let checkedAt = 0
  let askedToSwitch = 0
  let askedToDownload = 0
  let problem: string | null = null
  const store = async () => {
    await deps.save(file, JSON.stringify(saved))
    deps.changed()
  }

  const canAsk = () => {
    try {
      return Boolean(name) && statSync(deps.inDir).isDirectory() && existsSync(join(deps.outDir, 'helper'))
    } catch {
      return false
    }
  }
  const told = () => json<Told>(read(join(deps.outDir, 'status.json')))
  const ask = (word: 'download' | 'switch') => writeFileSync(join(deps.inDir, 'request'), word)

  async function check() {
    if (!name) return
    checkedAt = now()
    const get = async (path: string, token?: string) => {
      const res = await (deps.fetcher ?? fetch)(`${deps.registryUrl}${path}`, {
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' },
        signal: AbortSignal.timeout(20_000),
      })
      if (!res.ok) throw new Error(`The registry answered ${res.status}`)
      return (await res.json()) as any
    }
    try {
      const { token } = await get(`/token?scope=repository:${name}:pull`)
      let manifest = await get(`/v2/${name}/manifests/${tag}`, token)
      if (manifest.manifests) {
        const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
        const mine = manifest.manifests.find((entry: any) => entry.platform?.architecture === arch)
        if (!mine) throw new Error(`The release has no build for ${arch}`)
        manifest = await get(`/v2/${name}/manifests/${mine.digest}`, token)
      }
      const image = await get(`/v2/${name}/blobs/${manifest.config.digest}`, token)
      const labels = image.config?.Labels ?? {}
      const version = String(labels['org.opencontainers.image.version'] ?? '')
      if (!/^[\w.-]{1,40}$/.test(version)) throw new Error('The release does not say its version')
      const { notes, before } = readNotes(Buffer.from(String(labels[NOTES_LABEL] ?? ''), 'base64').toString('utf8'), version)
      const fresh = isNewer(version, current) && saved.announced !== version
      release = { version, builtAt: typeof image.created === 'string' ? image.created : null, notes, before }
      problem = null
      if (fresh) {
        saved.announced = version
        await deps.save(file, JSON.stringify(saved))
        await deps.record('info', `Camberdock ${version} is out.`)
      }
    } catch (error) {
      problem = `Could not look for a new version: ${(error as Error).message}`
    }
    deps.changed()
  }

  const next = () => (release && isNewer(release.version, current) && !saved.skipped.includes(release.version) ? release : null)
  const downloaded = () => {
    const status = told()
    return Boolean(next()) && status?.version === next()!.version && status.state !== 'switching'
  }
  const switching = () => askedToSwitch > 0 && now() - askedToSwitch < HELPER_GRACE

  function view(): PanelUpdate {
    const wanted = next()
    const failed = Boolean(wanted) && saved.failed === wanted!.version
    return {
      current,
      helper: canAsk(),
      auto: saved.auto,
      quietHour: deps.quietHour(),
      next: wanted,
      phase: switching() ? 'switching' : !wanted ? 'none' : failed ? 'failed' : downloaded() ? 'ready' : 'available',
      problem: failed ? (told()?.reason ?? 'The new version did not start, so the one before it was put back.') : problem,
      waitingFor: wanted ? deps.busy() : null,
      arrived: saved.arrived ? { ...saved.arrived, notes: readNotes(read(join(deps.root, 'CHANGELOG.md')), current).notes } : null,
    }
  }

  // Who asked matters: a release that needs reading first, or one that failed here, only goes in when a person says so.
  function start(by: 'person' | 'clock') {
    const wanted = next()
    const refuse = (message: string) => Object.assign(new Error(message), { status: 409 })
    if (!wanted) throw refuse('There is no newer version.')
    if (!canAsk()) throw refuse('This panel cannot switch versions itself. Run sudo camberdock update on the server.')
    if (switching()) throw refuse('The update is already running.')
    const busy = deps.busy()
    if (busy) throw refuse(`${busy} The update can start when it is done.`)
    askedToSwitch = now()
    ask('switch')
    deps.record('info', `Updating Camberdock from ${current} to ${wanted.version}${by === 'clock' ? ', in the quiet hour' : ''}.`)
    deps.changed()
  }

  /** Called every minute. */
  async function tick() {
    if (now() - checkedAt > CHECK_EVERY) await check()
    const status = told()
    // Still running after a failed switch means the helper put this version back.
    if (askedToSwitch && status && ['done', 'failed', 'unavailable'].includes(status.state) && status.at * 1000 >= askedToSwitch - 1000) {
      askedToSwitch = 0
      if (status.state === 'failed') await noteFailure(status)
      if (status.state === 'unavailable') problem = status.reason ?? null
      deps.changed()
    }
    const wanted = next()
    if (!wanted || !canAsk() || switching() || saved.failed === wanted.version) return
    if (!downloaded()) {
      if (saved.auto && now() - askedToDownload > ASK_AGAIN) {
        askedToDownload = now()
        ask('download')
      }
      return
    }
    if (saved.auto && !wanted.before.length && new Date(now()).getUTCHours() === deps.quietHour() && !deps.busy()) start('clock')
  }

  async function noteFailure(status: Told) {
    if (saved.failed === status.version) return
    saved.failed = status.version
    await deps.record('error', `Camberdock ${status.version} did not start, so ${current} was put back.`)
    await store()
  }

  async function begin() {
    const status = told()
    if (status?.state === 'failed' && status.version !== current) await noteFailure(status)
    if (saved.running !== current) {
      const from = saved.running
      saved.running = current
      if (from && isNewer(current, from)) {
        saved.arrived = { from, at: now() }
        saved.failed = null
        await deps.record('info', `Camberdock was updated from ${from} to ${current}.`)
      }
      await store()
    }
  }

  async function handle(method: string, action: string | undefined, body: any): Promise<PanelUpdate | null> {
    if (method === 'GET' && !action) return view()
    if (method !== 'POST') return null
    if (action === 'check') await check()
    else if (action === 'start') {
      start('person')
      saved.failed = null
    } else if (action === 'skip') {
      const wanted = next()
      if (wanted) saved.skipped = [...saved.skipped, wanted.version].slice(-20)
    } else if (action === 'auto') saved.auto = body.on === true
    else if (action === 'seen') saved.arrived = null
    else return null
    await store()
    return view()
  }

  return { view, tick, begin, handle, switching }
}
