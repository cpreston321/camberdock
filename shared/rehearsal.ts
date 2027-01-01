export type RehearsalKind = 'restore' | 'deploy' | 'upgrade'
export type RehearsalStep = { label: string; ok: boolean; ms: number; detail: string | null }
// blocker: it would fail, or lose something. warn: a person should look first. info: what would change.
export type RehearsalFinding = { level: 'blocker' | 'warn' | 'info'; text: string }
export type RehearsalCheck = { name: string; ok: boolean; ms: number; docs: number | null; text: string }
export type Rehearsal = {
  id: string
  uuid: string
  instance: string
  kind: RehearsalKind
  at: number
  ms: number
  ok: boolean
  by: string | null
  // What was tried: a commit of the app's code, or of Convex.
  what: string | null
  backup: { name: string; at: number } | null
  steps: RehearsalStep[]
  findings: RehearsalFinding[]
  checks: RehearsalCheck[]
}
