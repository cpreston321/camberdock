import { goingWord, isDown, isGoing, type Power } from '../../shared/power'

type Named = { name: string; stopped: boolean; health: { ok: boolean }; power?: Power | null }
const APP = 'Camberdock'

/** The browser tab says what is going on, the most urgent first, for whoever is looking at another one. */
export function titleOf(state: { instances: Named[]; jobs: { status: string; kind: string; target: string }[] } | null, page: string): string {
  if (!state) return APP
  const down = state.instances.filter(isDown)
  const going = state.instances.filter((inst) => isGoing(inst))
  const verbs = new Set(going.map((inst) => inst.power!.verb))
  const job = state.jobs.find((entry) => entry.status === 'running')
  const news = down.length ? (down.length === 1 ? `${down[0].name} is down` : `${down.length} instances down`)
    : going.length ? (going.length === 1 ? `${goingWord(going[0].power!)} ${going[0].name}` : verbs.size === 1 ? `${goingWord(going[0].power!)} ${going.length} instances` : `${going.length} instances changing`)
      : job ? `${job.kind}: ${job.target}` : ''
  return [news || page, APP].filter(Boolean).join(' | ')
}
