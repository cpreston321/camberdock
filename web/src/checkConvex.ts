import { call, type Instance, type State } from './api'
import { toasts } from './components'

type Checked = { latest: State['latest']; error: string | null; instances: Pick<Instance, 'uuid' | 'updateAvailable' | 'updateProblem'>[] }

// Asks the image registry now. With an instance, the answer is about that one.
export async function checkConvex(uuid?: string) {
  try {
    const { latest, error, instances } = await call<Checked>('POST', '/updates')
    const about = uuid ? instances.filter((inst) => inst.uuid === uuid) : instances
    const problem = error ?? (uuid ? about[0]?.updateProblem : null)
    if (problem) return void toasts.add({ title: 'Could not check for updates', description: problem, variant: 'error' })
    const behind = about.filter((inst) => inst.updateAvailable).length
    toasts.add({
      title: behind ? 'A newer Convex is out' : 'No newer Convex',
      description: `The newest image is ${latest?.commit.slice(0, 7)}, built ${latest?.built.slice(0, 10)}.${!uuid && behind ? ` ${behind} ${behind === 1 ? 'instance runs' : 'instances run'} an older one.` : ''}`,
      variant: 'success',
    })
  } catch (error) {
    toasts.add({ title: 'Could not check for updates', description: (error as Error).message, variant: 'error' })
  }
}
