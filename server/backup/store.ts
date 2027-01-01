import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RetryState, UploadRetry } from '../../shared/contracts'
import { saveFile } from '../services/save'

// A nightly run in progress. Instances leave `pending` once handled, so a restart resumes only the rest.
export type NightlyRun = { key: string; source: 'regular' | 'moved' | 'manual'; startedAt: number; targets: string[]; pending: string[] }

// `uploads` is keyed by the UUID whose backup folder holds the file, so it is not moved with an instance.
type Saved = { retries: Record<string, RetryState>; firstSeen: Record<string, number>; alerts: Record<string, 'ok' | 'warn' | 'error'>; nightly?: NightlyRun | null; uploads?: Record<string, UploadRetry> }

// Survives panel restarts, so a retry waiting four hours still runs and an alert is not sent twice.
export class ProtectionStore {
  retries: Saved['retries'] = {}
  firstSeen: Saved['firstSeen'] = {}
  alerts: Saved['alerts'] = {}
  nightly: NightlyRun | null = null
  uploads: Record<string, UploadRetry> = {}
  constructor(private dir: string) {}

  private get file() {
    return join(this.dir, 'protection.json')
  }

  async load() {
    const saved: Partial<Saved> = JSON.parse(await readFile(this.file, 'utf8').catch(() => '{}'))
    this.retries = saved.retries ?? {}
    this.firstSeen = saved.firstSeen ?? {}
    this.alerts = saved.alerts ?? {}
    this.nightly = saved.nightly?.pending?.length ? saved.nightly : null
    this.uploads = saved.uploads ?? {}
    return this
  }

  save() {
    const saved: Saved = { retries: this.retries, firstSeen: this.firstSeen, alerts: this.alerts, nightly: this.nightly, uploads: this.uploads }
    return saveFile(this.file, JSON.stringify(saved, null, 2))
  }

  seen(uuid: string, now = Date.now()) {
    return (this.firstSeen[uuid] ??= now)
  }
}
