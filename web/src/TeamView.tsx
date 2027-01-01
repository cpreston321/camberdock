import { useState } from 'react'
import { Button, Input, LayerCard } from '@cloudflare/kumo'
import { blockingJob } from '../../shared/jobs'
import { goingWord, isGoing } from '../../shared/power'
import { ago, call, type Instance, type State } from './api'
import logo from './camberdock.svg'

export function TeamView({state}: {state: State}) {
  const [filter, setFilter] = useState('')
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState('')
  const operator = state.role === 'operator'
  const busyOn = (uuid: string) => pending || state.instances.some((i) => i.uuid === uuid && isGoing(i)) || Boolean(blockingJob(state.jobs, [uuid]))
  async function run(instance: Instance, action: 'start'|'stop'|'restart'|'backups') {
    const label = action === 'backups' ? 'Back up' : action
    if (!confirm(`${label} ${instance.name}?`)) return
    setPending(true)
    try {
      await call('POST', '/instances/' + encodeURIComponent(instance.uuid) + '/' + action)
      setMessage(`${instance.name} · ${label} request accepted`)
    } catch (error) {
      setMessage((error as Error).message)
    } finally { setPending(false) }
  }
  return <main className="mx-auto grid max-w-5xl gap-5 px-4 py-8">
    <header className="flex flex-wrap items-center gap-3">
      <img src={logo} width="36" alt=""/><h1 className="text-xl font-semibold">Camberdock</h1>
      <span className="ml-auto text-sm text-kumo-subtle">{state.user} · {state.role}</span>
      {!state.settings.oidc && <a href="/cdn-cgi/access/logout">Sign out</a>}
    </header>
    <Input label="Find an instance" value={filter} onChange={e=>setFilter(e.target.value)}/>
    {message && <p role="status">{message}</p>}
    <LayerCard className="divide-y divide-kumo-hairline p-0">
      {state.instances.filter(i => i.name.toLowerCase().includes(filter.trim().toLowerCase())).map(i =>
        <div key={i.uuid} className="flex flex-wrap items-center gap-3 p-4">
          <div className="mr-auto"><strong>{i.name}</strong>
            <p className="text-sm text-kumo-subtle">{isGoing(i) ? goingWord(i.power!) : i.stopped ? 'Stopped' : i.health.ok ? 'Healthy' : 'Not answering'} · {ago(i.health.checkedAt)} · {i.issues.length} issues</p>
          </div>
          {operator && (i.stopped ? <Button disabled={busyOn(i.uuid)} onClick={()=>run(i,'start')}>Start</Button> :
            <><Button disabled={busyOn(i.uuid) || !i.health.ok} onClick={()=>run(i,'backups')}>Back up</Button>
            <Button disabled={busyOn(i.uuid)} onClick={()=>run(i,'restart')}>Restart</Button>
            <Button disabled={busyOn(i.uuid)} onClick={()=>run(i,'stop')}>Stop</Button></>)}
        </div>)}
    </LayerCard>
    <h2 className="font-semibold">Recent jobs</h2>
    {state.jobs.length ? state.jobs.map(j=><p key={j.id}>{j.kind} · {j.target} · {j.status}</p>) : <p>No recent jobs.</p>}
  </main>
}
