import { randomBytes } from 'node:crypto'
import type { QueueAction, QueueItem } from '../../shared/automation'

type Log = (line: string) => void
export type Handler = {
  // The job title shown in Activity.
  kind: (item: QueueItem) => string
  // Runs right before every attempt. A reason means the item no longer makes sense and is skipped, not retried.
  validate: (item: QueueItem) => Promise<string | null> | string | null
  run: (item: QueueItem, log: Log) => Promise<void>
  retryable?: (error: Error) => boolean
}
// Starts a job and settles with it, or returns null when a running job is in its way.
export type Launch = (kind: string, target: string, work: (log: Log) => Promise<void>, item: QueueItem) => Promise<void> | null

export type Enqueue = { action: QueueAction; target: string; params?: Record<string, unknown>; maxAttempts?: number; priority?: number; batch?: string | null; by?: string | null; dedupe?: string }

const KEEP = 200
const ACTIVE = new Set(['queued', 'running'])

export function createQueue(options: { handlers: Partial<Record<QueueAction, Handler>>; launch: Launch; save: (items: QueueItem[]) => void; now?: () => number; backoffMs?: number; onChange?: () => void }) {
  const now = options.now ?? Date.now
  const backoff = options.backoffMs ?? 60_000
  let items: QueueItem[] = []
  let pumping = false
  const touch = () => {
    if (items.length > KEEP) {
      const finished = items.filter((item) => !ACTIVE.has(item.status))
      const drop = new Set(finished.slice(0, items.length - KEEP).map((item) => item.id))
      items = items.filter((item) => !drop.has(item.id))
    }
    options.save(items)
    options.onChange?.()
  }
  const dedupeKey = (item: Pick<QueueItem, 'action' | 'params'>) => `${item.action}:${String(item.params.uuid ?? item.params.task ?? '')}`

  function enqueue(input: Enqueue): QueueItem {
    if (!options.handlers[input.action]) throw Object.assign(new Error(`Unknown action ${input.action}`), { status: 400 })
    const params = input.params ?? {}
    const key = input.dedupe ?? dedupeKey({ action: input.action, params })
    const existing = items.find((item) => ACTIVE.has(item.status) && dedupeKey(item) === key)
    if (existing) return existing
    const item: QueueItem = {
      id: randomBytes(6).toString('hex'),
      action: input.action,
      target: input.target,
      params,
      status: 'queued',
      attempts: 0,
      maxAttempts: Math.max(1, Math.min(input.maxAttempts ?? 1, 10)),
      notBefore: now(),
      enqueuedAt: now(),
      priority: input.priority ?? 0,
      batch: input.batch ?? null,
      by: input.by ?? null,
      note: null,
    }
    items.push(item)
    try { touch() } catch (error) {
      items = items.filter(entry => entry !== item)
      throw error
    }
    return item
  }

  function next() {
    const at = now()
    return items
      .filter((item) => item.status === 'queued' && item.notBefore <= at)
      .sort((a, b) => b.priority - a.priority || a.enqueuedAt - b.enqueuedAt)[0]
  }

  async function pump(): Promise<boolean> {
    if (pumping || items.some((item) => item.status === 'running')) return false
    pumping = true
    try {
      for (let item = next(); item; item = next()) {
        const handler = options.handlers[item.action]!
        let reason: string | null
        try { reason = await handler.validate(item) } catch (error) { reason = String(error) || 'Validation failed' }
        // Cancellation or a higher-priority rollback can arrive during validation.
        if (item.status !== 'queued' || next() !== item) continue
        if (reason) {
          finish(item, 'skipped', reason)
          continue
        }
        item.status = 'running'
        item.attempts++
        try { touch() } catch (error) {
          item.status = 'queued'
          item.attempts--
          throw error
        }
        const started = options.launch(handler.kind(item), item.target, (log) => {
          if (item.by && item.attempts === 1) log(`Queued by ${item.by}.`)
          if (item.attempts > 1) log(`Attempt ${item.attempts} of ${item.maxAttempts}.`)
          return handler.run(item, log)
        }, item)
        if (!started) {
          item.status = 'queued'
          item.attempts--
          touch()
          return false
        }
        started.then(
          () => finish(item, 'done', null),
          (error: Error) => {
            const again = item.attempts < item.maxAttempts && (handler.retryable?.(error) ?? true)
            if (!again) return finish(item, 'failed', error.message)
            item.status = 'queued'
            item.notBefore = now() + backoff * 2 ** (item.attempts - 1)
            item.note = `${error.message}. Retrying after checking again.`
            touch()
          },
        ).catch(error => console.error('Could not save queue result', error))
        return true
      }
      return false
    } finally {
      pumping = false
    }
  }

  function finish(item: QueueItem, status: QueueItem['status'], note: string | null) {
    item.status = status
    item.note = note
    item.finishedAt = now()
    touch()
  }

  function cancel(id: string) {
    const item = items.find((entry) => entry.id === id)
    if (!item) throw Object.assign(new Error('No such queued job'), { status: 404 })
    if (item.status !== 'queued') throw Object.assign(new Error(item.status === 'running' ? 'It is already running' : 'It is not waiting'), { status: 409 })
    finish(item, 'cancelled', 'Cancelled before it started.')
    return item
  }

  function cancelBatch(batch: string) {
    const waiting = items.filter((item) => item.batch === batch && item.status === 'queued')
    for (const item of waiting) finish(item, 'cancelled', 'Cancelled before it started.')
    return waiting.length
  }

  function retry(id: string) {
    const item = items.find((entry) => entry.id === id)
    if (!item) throw Object.assign(new Error('No such queued job'), { status: 404 })
    if (ACTIVE.has(item.status)) throw Object.assign(new Error('It is still waiting or running'), { status: 409 })
    if (item.status === 'done') throw Object.assign(new Error('It already finished'), { status: 409 })
    Object.assign(item, { status: 'queued', attempts: 0, notBefore: now(), note: null, finishedAt: undefined })
    touch()
    return item
  }

  // A job cut off by a restart is in an unknown state, so it is reported rather than run again.
  function load(saved: QueueItem[]) {
    items = saved.map((item) => (item.status === 'running' ? { ...item, status: 'failed', note: 'Interrupted by a panel restart. Check the instance, then retry.', finishedAt: now() } : item))
  }

  return { enqueue, pump, cancel, cancelBatch, retry, load, list: () => items.slice() }
}
