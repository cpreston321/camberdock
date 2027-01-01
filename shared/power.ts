export type PowerVerb = 'restart' | 'stop' | 'start'
/**
 * The last time an instance was restarted, stopped or started. `going` until it answers again, or has stopped.
 * via: 'panel' for a person or a job here, 'auto' for the panel on its own, 'outside' for Coolify itself or a crash.
 */
export type Power = { verb: PowerVerb; going: boolean; at: number; by: string | null; via: 'panel' | 'auto' | 'outside' }

// Longer than this is no longer a restart but an instance that is down.
export const GOING_MS = 5 * 60_000

type Has = { stopped: boolean; health: { ok: boolean }; power?: Power | null }
export const isGoing = ({ power }: Pick<Has, 'power'>, now = Date.now()) => Boolean(power?.going && now - power.at < GOING_MS)
/** Not answering, though nobody stopped it and it is not on its way back. */
export const isDown = (inst: Has) => !inst.health.ok && !inst.stopped && !isGoing(inst)

const NOW: Record<PowerVerb, string> = { restart: 'Restarting', stop: 'Stopping', start: 'Starting' }
const DONE: Record<PowerVerb, string> = { restart: 'Restarted', stop: 'Stopped', start: 'Started' }
export const goingWord = ({ verb }: Power) => NOW[verb]
/** Beside the word itself while it is under way: "Asked by ana@example.com". After: "Restarted by ana@example.com". */
export const powerText = ({ verb, going, by, via }: Power) =>
  going
    ? via === 'auto' ? 'The panel does this on its own' : by ? `Asked by ${by}` : 'Until it answers it is not counted as down'
    : `${DONE[verb]}${via === 'auto' ? ' automatically' : via === 'outside' ? ' outside the panel' : by ? ` by ${by}` : ''}`
