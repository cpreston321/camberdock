/** A finished export on its way to the panel. `expected` is the size of the last one like it. */
export type Download = { bytes: number; expected?: number; stalled?: boolean }

export type WorkJob = {
  id: number
  kind: string
  target: string
  status: string
  startedAt: number
  finishedAt?: number
  scope?: string[]
  // Who asked for it, null when the panel did it on its own or cannot tell.
  by?: string | null
  // The name of the instance it is making.
  makes?: string
  // How long jobs like it took before, when enough of them ran to say.
  usualMs?: number
  download?: Download
}

const WORDS: Record<string, string> = {
  Upgrade: 'Upgrading', 'Automatic upgrade': 'Upgrading', 'Start rollout': 'Upgrading', Rollback: 'Rolling back',
  'Deploy functions': 'Deploying', 'Deploy from CI': 'Deploying', 'Undo deploy': 'Putting code back', Backup: 'Backing up', 'Backup retry': 'Backing up', 'Scheduled backup': 'Backing up',
  Restore: 'Restoring', 'Off-site recovery': 'Restoring', 'Verify backup': 'Checking a backup', 'Prepare recovery': 'Checking a backup',
  Rebuild: 'Rebuilding', 'Finish rebuild': 'Finishing the rebuild', 'Undo rebuild': 'Undoing the rebuild', 'Rehearse upgrade': 'Rehearsing', 'Rehearse deploy': 'Rehearsing', 'Rehearse restore': 'Rehearsing',
  'Apply settings': 'Applying settings', Resize: 'Applying settings', 'Set domains': 'Setting domains', 'R2 upload fix': 'Fixing uploads', 'Automatic R2 fix': 'Fixing uploads',
}

export type Work = { word: string; job: WorkJob | null }

/** What is being done to an instance right now, apart from a restart, which it says itself. */
export function workOf(inst: { uuid: string; name: string; backup?: { running: boolean } | null }, jobs: WorkJob[]): Work | null {
  const job = jobs.find((entry) => entry.status === 'running' && (entry.scope ? entry.scope.includes(inst.uuid) : entry.target === inst.name))
  // Only the job knows which of several it is at, so for those it says no more than that it runs.
  if (job) return { word: (job.scope?.filter((id) => id !== 'restore-test').length ?? 1) > 1 ? `${job.kind} running` : (WORDS[job.kind] ?? job.kind), job }
  const clone = jobs.find((entry) => entry.status === 'running' && entry.kind === 'Clone' && entry.target.startsWith(`${inst.name} to `))
  if (clone) return { word: 'Being cloned', job: clone }
  return inst.backup?.running ? { word: 'Backing up', job: null } : null
}

/** Instances on their way that Coolify does not list yet. */
export const comingUp = (jobs: WorkJob[], instances: { name: string }[]) => jobs.filter((job) => job.status === 'running' && job.makes && !instances.some((inst) => inst.name === job.makes))

export const lasts = (ms: number) => {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes} min${minutes < 10 && seconds % 60 ? ` ${seconds % 60} s` : ''}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`
}
const rough = (ms: number) => (ms < 55_000 ? `${Math.max(5, Math.round(ms / 5000) * 5)} s` : `${Math.max(1, Math.round(ms / 60_000))} min`)

/** "40 s so far, usually about 2 min", then "Took 2 min 4 s". */
export const timeText = (job: WorkJob, now = Date.now()) =>
  job.status !== 'running' ? (job.finishedAt ? `took ${lasts(job.finishedAt - job.startedAt)}` : '') : `${lasts(now - job.startedAt)} so far${job.usualMs ? `, usually about ${rough(job.usualMs)}` : ''}`

const mb = (bytes: number) => (bytes < 10e6 ? (bytes / 1e6).toFixed(1) : String(Math.round(bytes / 1e6)))
/** "106 of about 130 MB" */
export const mbOf = ({ bytes, expected }: Download) => `${mb(bytes)}${expected ? ` of about ${mb(expected)}` : ''} MB`

export const downloadText = (job: WorkJob) => (job.status === 'running' && job.download ? `${job.download.stalled ? 'Download stalled at' : 'Downloading'} ${mbOf(job.download)}` : null)

const KEPT = 7
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
/** Past durations: of the same job on the same target, or else of the same kind. Two of the first or three of the second say something. */
export class JobTimes {
  constructor(public all: Record<string, number[]> = {}) {}
  usual({ kind, target }: { kind: string; target: string }): number | undefined {
    const same = this.all[`${kind}|${target}`] ?? []
    const alike = this.all[kind] ?? []
    return same.length >= 2 ? median(same) : alike.length >= 3 ? median(alike) : undefined
  }
  add({ kind, target }: { kind: string; target: string }, ms: number) {
    for (const key of [`${kind}|${target}`, kind]) this.all[key] = [...(this.all[key] ?? []), Math.round(ms)].slice(-KEPT)
    // Targets come and go, so the oldest entries make room.
    const keys = Object.keys(this.all)
    if (keys.length > 400) for (const key of keys.slice(0, keys.length - 400)) delete this.all[key]
  }
}
