import type { Policy } from '../../shared/contracts'
import type { ProtectionStore } from '../backup/store'

// Keep historical artifacts under the UUID that produced them. Only active settings
// and pending work follow the logical instance, including when a move rolls back.
export function transferSetting<T>(entries: Record<string, T>, from: string, to: string) {
  if (from === to || !Object.hasOwn(entries, from)) return
  entries[to] = entries[from]
  delete entries[from]
}

export function transferPolicy(policy: Policy, protection: ProtectionStore, from: string, to: string) {
  const replace = (ids: string[]) => [...new Set(ids.map(id => id === from ? to : id))]
  if (policy.canary === from) policy.canary = to
  policy.restarts = replace(policy.restarts)
  transferSetting(policy.backupEvery ??= {}, from, to)
  transferSetting(protection.retries, from, to)
  // Archives stay under the old UUID, so the new one starts its age limit afresh.
  if (from !== to) {
    protection.firstSeen[to] = Date.now()
    delete protection.firstSeen[from]
    delete protection.alerts[from]
    delete protection.alerts[to]
  }
  if (protection.nightly) {
    protection.nightly.targets = replace(protection.nightly.targets)
    protection.nightly.pending = replace(protection.nightly.pending)
  }
}
