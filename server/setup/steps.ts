import type { SetupStep } from '../../shared/setup'

export type SetupFacts = {
  coolifyError: string | null
  instances: number
  running: number
  // Running instances known to have no good backup. One not looked at yet is not counted.
  unprotected: string[]
  checkSeconds: number
  signIn: boolean
  offsite: boolean
  alerts: boolean
  watched: boolean
  restoreTests: boolean
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** What a panel still needs, read from how it is set up now, most important first. */
export function setupSteps(facts: SetupFacts, skipped: ReadonlySet<string>): SetupStep[] {
  const steps: (Omit<SetupStep, 'state'> & { done: boolean })[] = [
    { id: 'fleet', done: !facts.coolifyError && facts.instances > 0, title: 'Connect your instances', why: facts.coolifyError ? 'Coolify does not answer, so nothing here is up to date.' : 'Coolify has no Convex service yet.', how: facts.coolifyError ? 'Check COOLIFY_API_URL and COOLIFY_TOKEN. The checks below say what is wrong.' : 'Use New instance, or add a service that uses the convex-backend image.' },
    { id: 'sign-in', done: facts.signIn, title: 'Sign in as yourself', why: 'Everyone shares one password, so nobody can be told apart or removed.', href: '#/setup/sign-in', label: 'Set it up' },
    { id: 'alerts', done: facts.alerts, title: 'Send alerts somewhere', why: `${plural(facts.running, 'instance')} ${facts.running === 1 ? 'is' : 'are'} checked every ${facts.checkSeconds} seconds, but nobody is told when one goes down.`, href: '#/monitoring/notifications', label: 'Add a channel' },
    { id: 'backups', done: !facts.unprotected.length, title: 'Back up every instance', why: `No good backup yet: ${facts.unprotected.slice(0, 3).join(', ')}${facts.unprotected.length > 3 ? ` and ${facts.unprotected.length - 3} more` : ''}.`, href: '#/protection', label: 'Back up' },
    { id: 'offsite', done: facts.offsite, title: 'Copy backups off this server', why: 'If this server is lost, its backups go with it.', how: 'Set BACKUP_S3_BUCKET and the BACKUP_S3_* keys on the panel.' },
    { id: 'watch', done: facts.watched, title: 'Watch the panel itself', why: 'It runs beside your instances. If this server goes down, the alarm goes down with it.', how: 'Make a check at an outside service, such as healthchecks.io, and set HEARTBEAT_URL to its address.' },
    { id: 'restore', done: facts.restoreTests, title: 'Test a real restore', why: 'Backups are read back in full, but none has been loaded into a backend.', how: 'Deploy the panel with its sandbox container (docs/rehearsals.md), or set BACKUP_VERIFY_URL and BACKUP_VERIFY_ADMIN_KEY to a throwaway backend.' },
  ]
  return steps.map(({ done, ...step }) => ({ ...step, state: done ? 'done' : skipped.has(step.id) ? 'skipped' : 'todo' }))
}
