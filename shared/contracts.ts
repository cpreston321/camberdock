export type SizingMode = 'off' | 'suggest' | 'auto'
// backupEvery: instances backed up more often than nightly, as hours between backups.
export type Policy = { autoUpgrade: boolean; canary: string | null; soakHours: number; quietHour: number; restarts: string[]; cleanStorage: boolean; sizing: SizingMode; fixes: boolean; backupEvery: Record<string, number> }
export type Limits = { backendCpus: string; backendMemory: string; postgresCpus: string; postgresMemory: string }
export type BackupKind = 'manual' | 'nightly' | 'retry' | 'interval' | 'safety' | 'upgrade'
export type BackupEntry = {
  name: string
  time: number
  size: number
  local: boolean
  offsite: boolean
  kind?: BackupKind | null
  // null: never checked. A backup made before checks existed, or one only off-site.
  verified?: boolean | null
  offsiteVerified?: boolean
  problem?: string | null
  sha256?: string | null
  tables?: number
  documents?: number
  restoreTest?: { at: number; ok: boolean; detail: string } | null
  protected?: string | null
}
export type RetryState = { attempts: number; nextAt: number | null; lastError: string; since: number; gaveUp: boolean }
// An off-site copy that failed: the same local backup is uploaded again, it is never exported again.
export type UploadRetry = { name: string; attempts: number; nextAt: number; lastError: string; since: number }
// every: hours between this instance's own backups, or null when only the nightly run covers it.
export type BackupSchedule = { every: number | null; nightlyHour: number | null; nextAt: number | null }
export type ProtectionInstance = {
  uuid: string
  name: string
  stopped: boolean
  // The running job that keeps this instance's own actions waiting.
  busy: string | null
  lastGood: { name: string; time: number; verified: boolean | null; offsite: boolean } | null
  lastOffsite: number | null
  lastRestoreTest: { at: number; ok: boolean; detail: string } | null
  retry: RetryState | null
  upload: UploadRetry | null
  age: { level: 'ok' | 'warn' | 'error'; text: string; limitHours: number }
  schedule: BackupSchedule
}
export type ProtectionView = {
  busy: string | null
  settings: { nightlyHour: number; retryMinutes: number[]; maxAgeHours: number; keep: number; offsite: boolean; retentionDays: number; verifyTarget: boolean; verifyEveryDays: number }
  instances: ProtectionInstance[]
}
export type OffsiteBackup = { name: string; time: number; size: number; checksum: boolean; tables: number | null; documents: number | null }
export type OffsiteFolder = { uuid: string; instance: string; inFleet: boolean; backups: OffsiteBackup[] }
export type RecoveryPlan = {
  id: string
  source: string
  sourceInstance: string
  name: string
  target: string
  targetName: string
  createdAt: number
  expiresAt: number
  status: 'preparing' | 'ready' | 'failed' | 'running' | 'done' | 'cancelled' | 'expired'
  by: string | null
  checksum: 'match' | 'missing' | 'mismatch' | null
  sha256: string | null
  bytes: number
  tables: Record<string, number>
  storageFiles: number
  problem: string | null
  approvedBy: string | null
}
