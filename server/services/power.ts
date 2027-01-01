import { AsyncLocalStorage } from 'node:async_hooks'
import { GOING_MS, isGoing, type Power, type PowerVerb } from '../../shared/power'

export type PowerDeps = {
  known: (uuid: string) => boolean
  actor: () => string | null
  // Whether it answers, and what Coolify says of it now. Both also bring the panel's own record up to date.
  answers: (uuid: string) => Promise<boolean>
  stopped: (uuid: string) => Promise<boolean>
  record: (uuid: string, text: string) => void
  save: (all: Record<string, Power>) => void
  changed: () => void
  settleMs: number
  pollMs?: number
}

/** Follows every restart, stop and start to its end, so the panel can tell one that was asked for from an outage. */
export function createPower(deps: PowerDeps, saved: Record<string, Power> = {}) {
  // One that was under way when the panel itself stopped is not followed any more.
  const last = new Map(Object.entries(saved).map(([uuid, power]) => [uuid, { ...power, going: false }]))
  const automatic = new AsyncLocalStorage<true>()
  const keep = () => deps.save(Object.fromEntries(last))
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  async function follow(uuid: string, power: Power) {
    let gone = false
    while (last.get(uuid) === power && deps.known(uuid) && isGoing({ power })) {
      const answers = await deps.answers(uuid).catch(() => false)
      if (!answers) gone = true
      // The old container keeps answering for a moment after Coolify takes the request.
      const over = power.verb === 'stop' ? !answers && (await deps.stopped(uuid).catch(() => false)) : answers && (gone || Date.now() - power.at >= deps.settleMs)
      if (over) {
        if (gone && power.verb !== 'stop') deps.record(uuid, `Answering again, ${Math.max(1, Math.round((Date.now() - power.at) / 1000))} s after the ${power.verb}.`)
        break
      }
      await wait(deps.pollMs ?? 2000)
    }
    if (last.get(uuid) !== power) return
    last.set(uuid, { ...power, going: false })
    keep()
    deps.changed()
  }

  return {
    of: (uuid: string) => last.get(uuid) ?? null,
    going: (uuid: string) => isGoing({ power: last.get(uuid) }),
    /** What runs in here is the panel's own idea, not that of the person or job before it. */
    onItsOwn: <T>(work: () => Promise<T>) => automatic.run(true, work),
    /** Coolify took a request to restart, stop or start it. */
    asked(uuid: string, verb: PowerVerb) {
      if (!deps.known(uuid)) return
      const by = deps.actor()
      const auto = Boolean(automatic.getStore()) || by === 'auto-wake'
      const power: Power = { verb, going: true, at: Date.now(), by: auto ? null : by, via: auto ? 'auto' : 'panel' }
      last.set(uuid, power)
      keep()
      deps.changed()
      void follow(uuid, power)
    },
    /** It is seen stopped, running or in a new container, and nothing here asked for that. */
    seen(uuid: string, verb: PowerVerb, at = Date.now()) {
      const power = last.get(uuid)
      // Coolify's own status runs behind for a while after a request, so it is not believed against a fresh one.
      if (power && (at - power.at < GOING_MS || (verb !== 'restart' && power.verb === verb))) return
      last.set(uuid, { verb, going: false, at, by: null, via: 'outside' })
      keep()
      deps.record(uuid, `${{ restart: 'Restarted', stop: 'Stopped', start: 'Started' }[verb]} outside the panel, in Coolify or on the server.`)
    },
    forget(uuid: string) {
      if (last.delete(uuid)) keep()
    },
  }
}
