import type { Overrides } from '../../shared/automation'
import type { BackupKind, RetryState, UploadRetry } from '../../shared/contracts'
import { regularDue, upcoming } from '../services/schedule'
import type { NightlyRun } from './store'

// ---- Retries: a failed nightly backup is tried again after each delay in turn, then left for a person.
export function afterFailure(previous: RetryState | undefined, now: number, error: string, delays: number[], fromNightly: boolean): RetryState {
  // A fresh nightly failure starts a new series, even after an earlier one gave up.
  if (!previous || fromNightly) return { attempts: 0, nextAt: now + delays[0], lastError: error, since: previous && !previous.gaveUp ? previous.since : now, gaveUp: false }
  const attempts = previous.attempts + 1
  return attempts < delays.length
    ? { attempts, nextAt: now + delays[attempts], lastError: error, since: previous.since, gaveUp: false }
    : { attempts, nextAt: null, lastError: error, since: previous.since, gaveUp: true }
}

export const dueRetries = (retries: Record<string, RetryState>, now: number) =>
  Object.entries(retries).filter(([, state]) => !state.gaveUp && state.nextAt !== null && state.nextAt <= now).map(([uuid]) => uuid)

// ---- Resuming a nightly run a restart cut off.
export type ResumeContext = {
  // Today's regular occurrence may start now and has not run yet: a fresh full run covers everyone.
  regularDueNow: boolean
  nightlyOn: boolean
  skipped: (key: string) => boolean
  movedLater: (key: string) => boolean
}

export function resumeDecision(run: NightlyRun, context: ResumeContext): { action: 'resume' | 'drop'; reason: string } {
  if (context.regularDueNow) return { action: 'drop', reason: "today's nightly backup starts now and covers them" }
  // Overrides made after the run started still count: a moved occurrence will run at its new time.
  if (context.movedLater(run.key)) return { action: 'drop', reason: 'that run was rescheduled and runs again at its new time' }
  if (run.source === 'regular' && !context.nightlyOn) return { action: 'drop', reason: 'the nightly backup is now turned off' }
  // A moved occurrence is marked skipped when it fires, so only a regular run can be skipped afterwards.
  if (run.source === 'regular' && context.skipped(run.key)) return { action: 'drop', reason: 'that run was skipped' }
  return { action: 'resume', reason: '' }
}

// Which pending instances still need a backup. One whose good backup is newer than the run's start was
// already done (the restart came after the backup, before the run noted it), or was backed up by hand since.
export function pendingToResume(run: NightlyRun, known: (uuid: string) => { exists: boolean; lastGoodAt: number | null }) {
  const resume: string[] = []
  const done: string[] = []
  const gone: string[] = []
  for (const uuid of run.pending) {
    const facts = known(uuid)
    if (!facts.exists) gone.push(uuid)
    else if (facts.lastGoodAt !== null && facts.lastGoodAt >= run.startedAt) done.push(uuid)
    else resume.push(uuid)
  }
  return { resume, done, gone }
}

// ---- Retention. Names are ISO timestamps, so sorting them sorts by age.
// `full` false marks a backup without file storage. Left out, a backup counts as full, as older ones were.
export type Kept = { name: string; kind: BackupKind | null; verified: boolean | null; full?: boolean | null }

export function localToDelete(entries: Kept[], keep: number, protectedNames: ReadonlySet<string>): string[] {
  const newest = [...entries].sort((a, b) => b.name.localeCompare(a.name))
  const stay = new Set<string>(protectedNames)
  // A backup that failed its check does not count towards the number kept, so bad ones never push out good ones.
  for (const entry of newest.filter((entry) => entry.verified !== false).slice(0, Math.max(1, keep))) stay.add(entry.name)
  const newestVerified = newest.find((entry) => entry.verified === true)
  if (newestVerified) stay.add(newestVerified.name)
  // Newer data-only backups must never leave the server without a checked backup that includes file storage.
  const newestFull = newest.find((entry) => entry.verified === true && entry.full !== false)
  if (newestFull) stay.add(newestFull.name)
  // The copy taken just before the latest restore is the way back from it.
  const newestSafety = newest.find((entry) => entry.kind === 'safety')
  if (newestSafety) stay.add(newestSafety.name)
  return newest.filter((entry) => !stay.has(entry.name)).map((entry) => entry.name)
}

// Off-site, every backup stays for `denseHours`. After that only the newest of each day stays, until
// `retentionDays`. Frequent backups would otherwise fill the bucket with near-identical copies.
// A day also keeps its newest full copy when a data-only one is newer, and the newest full copy overall always stays.
export function offsiteToDelete(objects: { name: string; modified: number; full?: boolean | null }[], now: number, retentionDays: number, protectedNames: ReadonlySet<string>, minimum = 3, denseHours = 48): string[] {
  const cutoff = now - retentionDays * 86_400_000
  const dense = now - denseHours * 3_600_000
  const days = new Set<string>()
  const fullDays = new Set<string>()
  let fullSeen = false
  const gone: string[] = []
  ;[...objects]
    .sort((a, b) => b.name.localeCompare(a.name))
    .forEach((object, index) => {
      if (object.full === null) return
      const day = object.name.slice(0, 10)
      const full = object.full !== false
      const newestOfDay = !days.has(day) || (full && !fullDays.has(day))
      const newestFull = full && !fullSeen
      days.add(day)
      if (full) fullDays.add(day)
      fullSeen ||= full
      if (index < minimum || newestFull || protectedNames.has(object.name)) return
      if (object.modified < cutoff || (object.modified < dense && !newestOfDay)) gone.push(object.name)
    })
  return gone
}

// ---- Age.
export type Age = { level: 'ok' | 'warn' | 'error'; text: string }
const span = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)} seconds` : ms < 2 * 3_600_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.floor(ms / 3_600_000)} hours`)

// An instance on its own interval may miss one run before it counts as stale, never longer than the fleet-wide limit.
export function ageLimitHours(maxAgeHours: number, every: number | null) {
  return every ? Math.min(maxAgeHours, Math.max(2 * every, every + 1)) : maxAgeHours
}

export function assessAge(input: { lastGood: number | null; lastOffsite: number | null; firstSeen: number; offsite: boolean; stopped: boolean; now: number; maxAgeHours: number; every?: number | null }): Age {
  const limit = ageLimitHours(input.maxAgeHours, input.every ?? null) * 3_600_000
  const expected = input.every ? `, and it is due every ${input.every === 1 ? 'hour' : `${input.every} hours`}` : ''
  if (input.stopped) return { level: 'ok', text: 'Stopped on purpose, so not backed up.' }
  if (input.lastGood === null)
    return input.now - input.firstSeen > limit ? { level: 'error', text: `No good backup in the ${span(input.now - input.firstSeen)} since the panel first saw it${expected}.` } : { level: 'ok', text: 'No backup yet.' }
  const age = input.now - input.lastGood
  if (age > limit) return { level: 'error', text: `The newest good backup is ${span(age)} old${expected}.` }
  if (input.offsite && (input.lastOffsite === null || input.now - input.lastOffsite > limit))
    return { level: 'warn', text: input.lastOffsite === null ? 'No backup has a checked off-site copy.' : `The newest checked off-site copy is ${span(input.now - input.lastOffsite)} old${expected}.` }
  return { level: 'ok', text: `Backed up ${span(age)} ago.` }
}

// ---- Next backup.
// The first nightly occurrence that will really run: skipped ones are passed over, moved ones count at their new time.
export function nextNightlyAt(hour: number | null, overrides: Overrides, now: number, ranToday: boolean): number | null {
  // The scheduler catches up overdue runs even after the original hour ends.
  if (!ranToday && regularDue('backup', hour, overrides, now, true)) return now
  const today = Date.parse(new Date(now).toISOString().slice(0, 10))
  const next = upcoming([{ task: 'backup', hour, earliest: ranToday ? today + 86_400_000 : undefined }], overrides, now, () => [], 31).find((entry) => entry.task === 'backup' && !entry.skipped)
  return next ? Math.max(now, next.at) : null
}

export function nextBackupAt(input: { now: number; stopped: boolean; nightlyAt: number | null; every: number | null; lastFull: number | null; intervalTriedAt: number | null; retry: RetryState | null }): number | null {
  if (input.stopped) return null
  const times: number[] = []
  if (input.nightlyAt !== null) times.push(input.nightlyAt)
  // A failed interval backup is marked tried so that it comes round again 15 minutes later.
  if (input.every) times.push(Math.max(input.now, Math.max(input.lastFull ?? 0, input.intervalTriedAt ?? 0) + input.every * 3_600_000))
  if (input.retry && !input.retry.gaveUp && input.retry.nextAt !== null) times.push(Math.max(input.now, input.retry.nextAt))
  return times.length ? Math.min(...times) : null
}

// ---- Off-site upload retries. The checked local backup stays; only its upload is tried again, never a new export.
export const UPLOAD_RETRY_MS = 15 * 60_000

export function uploadFailed(previous: UploadRetry | undefined, name: string, now: number, error: string): UploadRetry {
  const same = previous?.name === name
  return { name, attempts: same ? previous.attempts + 1 : 1, nextAt: now + UPLOAD_RETRY_MS, lastError: error, since: same ? previous.since : now }
}

// The waiting upload after a new backup's upload succeeded (error null) or failed. A data-only backup never
// replaces or clears a waiting full one, so the full copy keeps its place in the queue and its retry time.
export function afterUpload(pending: { retry: UploadRetry; full: boolean } | undefined, backup: { name: string; full: boolean }, now: number, error: string | null): UploadRetry | undefined {
  if (pending?.full && !backup.full) return pending.retry
  return error === null ? undefined : uploadFailed(pending?.retry, backup.name, now, error)
}

export const dueUploads = (uploads: Record<string, UploadRetry>, now: number) => Object.entries(uploads).filter(([, state]) => state.nextAt <= now).map(([uuid]) => uuid)

// A backup with file storage left out is not a full backup: it neither resets an interval nor counts as the newest good one.
export const isFullBackup = (manifest: { includeFiles?: boolean; problem?: string } | null) => Boolean(manifest && !manifest.problem && manifest.includeFiles !== false)
