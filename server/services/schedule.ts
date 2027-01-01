import type { Occurrence, Overrides, TaskId } from '../../shared/automation'

export const TASKS: TaskId[] = ['backup', 'upgrade', 'restart', 'resize', 'storage']
export const TASK_LABEL: Record<TaskId, string> = { backup: 'Nightly backup', upgrade: 'Automatic upgrade', restart: 'Scheduled restart', resize: 'Automatic resize', storage: 'Storage cleanup' }

// Every automation runs at a whole UTC hour; `earliest` holds back one that runs every few days.
export type TaskPlan = { task: TaskId; hour: number | null; earliest?: number; once?: boolean; note?: string | null }

const DAY_MS = 86_400_000
export const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
export const keyOf = (task: TaskId, at: number) => `${task}@${dayOf(at)}`
const slot = (day: number, hour: number) => {
  const date = new Date(day)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hour)
}

// The day to count as already backed up on a fresh install: today once the hour has begun, so the first run
// waits for the next one, and otherwise yesterday, so tonight's run still happens.
export const firstNightlyDay = (hour: number | null, now: number) => dayOf(hour !== null && new Date(now).getUTCHours() < hour ? now - DAY_MS : now)

export const emptyOverrides = (): Overrides => ({ skips: [], moves: [] })
const movedFrom = (overrides: Overrides, key: string) => overrides.moves.some((move) => move.key === key)

export function upcoming(plans: TaskPlan[], overrides: Overrides, now: number, pausedAt: (task: TaskId, at: number) => string[], days = 7): Occurrence[] {
  const list: Occurrence[] = []
  for (const plan of plans) {
    if (plan.hour === null) continue
    for (let offset = 0; offset <= days; offset++) {
      const at = slot(now + offset * DAY_MS, plan.hour)
      // An occurrence stays listed for the hour it may start in.
      if (at + 3_600_000 <= now || (plan.earliest && at + 3_600_000 <= plan.earliest)) continue
      const key = keyOf(plan.task, at)
      if (movedFrom(overrides, key)) continue
      list.push({ task: plan.task, key, at, skipped: overrides.skips.includes(key), moved: false, paused: pausedAt(plan.task, at), note: plan.note ?? null })
      if (plan.once) break
    }
  }
  for (const move of overrides.moves) list.push({ task: move.task, key: move.key, at: move.at, skipped: false, moved: true, paused: pausedAt(move.task, move.at), note: null })
  return list.sort((a, b) => a.at - b.at || TASKS.indexOf(a.task) - TASKS.indexOf(b.task))
}

// Whether the regular occurrence of a task may start now. `catchUp` lets it start later the same day.
export function regularDue(task: TaskId, hour: number | null, overrides: Overrides, now: number, catchUp = false) {
  if (hour === null) return false
  const current = new Date(now).getUTCHours()
  if (catchUp ? current < hour : current !== hour) return false
  const key = keyOf(task, now)
  return !overrides.skips.includes(key) && !movedFrom(overrides, key)
}

export const dueMoves = (overrides: Overrides, now: number) => overrides.moves.filter((move) => move.at <= now)

export function skip(overrides: Overrides, key: string): Overrides {
  const moves = overrides.moves.filter((move) => move.key !== key)
  return { skips: [...new Set([...overrides.skips, key])], moves }
}

export function unskip(overrides: Overrides, key: string): Overrides {
  return { skips: overrides.skips.filter((entry) => entry !== key), moves: overrides.moves.filter((move) => move.key !== key) }
}

export function reschedule(overrides: Overrides, task: TaskId, key: string, at: number, now: number): Overrides {
  if (!key.startsWith(`${task}@`)) throw Object.assign(new Error('That occurrence belongs to another automation'), { status: 400 })
  if (!Number.isFinite(at) || at < now - 60_000) throw Object.assign(new Error('Pick a time in the future'), { status: 400 })
  if (at > now + 30 * DAY_MS) throw Object.assign(new Error('Reschedule at most 30 days ahead'), { status: 400 })
  return { skips: overrides.skips.filter((entry) => entry !== key), moves: [...overrides.moves.filter((move) => move.key !== key), { task, key, at }] }
}

// The occurrence ran at its new time, so its original slot must not run it again.
export function consume(overrides: Overrides, key: string): Overrides {
  return { skips: [...new Set([...overrides.skips, key])], moves: overrides.moves.filter((move) => move.key !== key) }
}

export function prune(overrides: Overrides, now: number): Overrides {
  const yesterday = dayOf(now - DAY_MS)
  return { skips: overrides.skips.filter((key) => key.split('@')[1] >= yesterday), moves: overrides.moves.filter((move) => move.at > now - DAY_MS) }
}
