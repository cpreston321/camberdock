export type MaintenanceWindow =
  | { id: string; uuid: string; label: string; kind: 'once'; start: number; end: number }
  | { id: string; uuid: string; label: string; kind: 'weekly'; days: number[]; startMinute: number; durationMinutes: number; timeZone: string }

export type RolloutPacing = { batchSize: number; batchPauseMinutes: number; quietOnly: boolean }
export type RolloutGuard = { maxLatencyFactor: number; maxLatencyMs: number | null; maxErrorRate: number; minSamples: number; watchMinutes: number; autoRollback: boolean }
export type AutomationSettings = { pacing: RolloutPacing; guard: RolloutGuard }

export type TaskId = 'backup' | 'upgrade' | 'restart' | 'resize' | 'storage'
export type Overrides = { skips: string[]; moves: { task: TaskId; key: string; at: number }[] }
export type Occurrence = { task: TaskId; key: string; at: number; skipped: boolean; moved: boolean; paused: string[]; note: string | null }

export type RolloutState = 'soaking' | 'rolling' | 'done' | 'failed' | 'halted'
export type Tested = { imageId: string; repo: string; ref: string; commit: string; digest: string | null; built?: string }
export type Watch = { baseline: number[]; samples: number[]; since: number; until: number; previous: string | null; lastAt: number; tag?: string }
export type Rollout = {
  commit: string
  state: RolloutState
  canaryAt: number
  note: string
  tested?: Tested
  upgraded?: string[]
  watch?: Record<string, Watch>
  nextBatchAt?: number
  rollback?: RolloutRollback
}
// waiting: automatic rollbacks held back by a maintenance window. items: their queue jobs once queued.
export type RolloutRollback = { whole: boolean; by: string | null; items: string[]; waiting: { uuid: string; imageId: string }[]; settled: boolean }

export type QueueAction = 'restart' | 'backup' | 'upgrade' | 'resize' | 'rollback' | 'task'
export type QueueStatus = 'queued' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled'
export type QueueItem = {
  id: string
  action: QueueAction
  target: string
  params: Record<string, unknown>
  status: QueueStatus
  attempts: number
  maxAttempts: number
  notBefore: number
  enqueuedAt: number
  finishedAt?: number
  priority: number
  batch: string | null
  by: string | null
  note: string | null
}
