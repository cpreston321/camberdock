import { join } from 'node:path'
import type { ReleasesView } from '../../shared/upkeep'
import { createCleanup, type CleanupDeps } from './cleanup'
import { commonCommit, ReleaseLog, sameCommit, summarize, type Commit } from './releases'
import { recommendWindows, type Series } from './windows'

export type Latest = { commit: string; built: string; checkedAt: number }
export type UpkeepDeps = {
  dataDir: string
  latest: () => Latest | null
  checkError: () => string | null
  fleet: () => { uuid: string; name: string; commit: string | null }[]
  compare: (from: string, to: string) => Promise<{ total: number; url: string | null; commits: Commit[] }>
  series: () => Series[]
  quietHour: () => number
  record: (level: 'info' | 'warn' | 'error', instance: string, text: string) => Promise<void>
  actor: () => string | null
  cleanup: CleanupDeps
}

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const SUMMARY_RETRY_MS = 3_600_000

export async function createUpkeep(deps: UpkeepDeps) {
  const log = await new ReleaseLog(join(deps.dataDir, 'releases.json')).load()
  const cleanup = createCleanup(deps.cleanup)
  const tried = new Map<string, number>()

  async function describe(commit: string, base: string | null) {
    tried.set(commit, Date.now())
    if (!base || sameCommit(base, commit)) return log.describe(commit, { summary: null, summaryError: 'No earlier commit is known to compare with' })
    try {
      const compared = await deps.compare(base, commit)
      await log.describe(commit, { summary: summarize({ from: base, to: commit, ...compared }), summaryError: null })
    } catch (error) {
      await log.describe(commit, { summary: null, summaryError: (error as Error).message })
    }
  }

  // Called after every registry check. A new commit becomes a release, compared with the previous release,
  // or with what most instances run when it is the first one seen.
  async function noteLatest() {
    const latest = deps.latest()
    if (!latest) return
    const detected = await log.detect(latest.commit, latest.built)
    if (detected) {
      const base = detected.previous?.commit ?? commonCommit(deps.fleet().map((inst) => inst.commit))
      await describe(latest.commit, base)
      const summary = log.all().find((entry) => entry.commit === latest.commit)?.summary
      await deps.record('info', 'Convex', `Release ${latest.commit.slice(0, 10)} detected${summary ? `. ${summary.headline}` : '.'}${summary?.risk === 'high' ? ' Read the changes before upgrading.' : ''}`)
      return
    }
    const releases = log.all()
    for (const [index, release] of releases.entries()) {
      if (release.summary || Date.now() - (tried.get(release.commit) ?? 0) < SUMMARY_RETRY_MS) continue
      await describe(release.commit, releases[index + 1]?.commit ?? commonCommit(deps.fleet().map((inst) => inst.commit)))
    }
  }

  function releasesView(): ReleasesView {
    const latest = deps.latest()
    return {
      latest,
      checkError: deps.checkError(),
      releases: log.all(),
      behind: latest ? deps.fleet().filter((inst) => inst.commit && !sameCommit(inst.commit, latest.commit)) : [],
      unknown: latest ? deps.fleet().filter((inst) => !inst.commit).map((inst) => inst.name) : [],
    }
  }

  const windowsView = (hours?: number) => recommendWindows(deps.series(), { hours, quietHour: deps.quietHour() })

  async function handle(method: string, parts: (string | undefined)[], params: URLSearchParams, body: any): Promise<Response | null> {
    const [section] = parts
    if (method === 'GET' && !section) return json({ releases: releasesView(), windows: windowsView(Number(params.get('hours') ?? 2)) })
    if (section !== 'cleanup') return null
    try {
      if (method === 'GET') return json(await cleanup.preview())
      if (method === 'POST') {
        const result = await cleanup.execute(body ?? {})
        const by = deps.actor()
        await deps.record(
          'info',
          'Docker',
          `Cleanup${by ? ` by ${by}` : ''} removed ${result.removed.length} item${result.removed.length === 1 ? '' : 's'}${result.skipped.length ? ` and kept ${result.skipped.length} that changed or became protected after the preview` : ''}.`,
        )
        return json(result)
      }
    } catch (error) {
      return json({ error: (error as Error).message }, (error as { status?: number }).status ?? 500)
    }
    return null
  }

  return { noteLatest, releasesView, windowsView, handle, cleanup }
}

export type Upkeep = Awaited<ReturnType<typeof createUpkeep>>
