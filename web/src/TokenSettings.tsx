import { useEffect, useState } from 'react'
import { Button, Input } from '@cloudflare/kumo'
import { call } from './api'
import { Panel } from './components'

type Token = { id: string; name: string; expiresAt: number; scopes: string[]; instance?: string }
type Identity = { tokens: boolean; scopes: string[] }

export function TokenSettings() {
  const [identity, setIdentity] = useState<Identity>()
  const [tokens, setTokens] = useState<Token[]>([])
  const [secret, setSecret] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let current = true
    async function load() {
      const me = await call<Identity>('GET', '/me')
      const list = me.tokens ? await call<{tokens: Token[]}>('GET','/tokens').then(r => r.tokens, (e: Error) => { if (current) setError(e.message); return [] }) : []
      if (current) { setTokens(list); setIdentity(me) }
    }
    load().catch(e => { if (current) setError(e.message) })
    return () => { current = false }
  }, [])
  if (!identity && !error) return null
  async function mutate(action: () => Promise<void>) {
    setPending(true)
    setError('')
    try { await action() }
    catch (e) { setError((e as Error).message) }
    finally { setPending(false) }
  }
  return <Panel title="API tokens" description={!identity ? 'Scoped API access for integrations.' : identity.tokens ? 'Only grant the permissions each integration needs. These tokens can access every instance. A token that only deploys code to one is made on that instance’s Code tab.' : 'Set API_TOKENS=true and redeploy to enable scoped API access.'}>
    {error && <p role="alert" className="text-kumo-danger">{error}</p>}
    {identity?.tokens && <>
      {tokens.map(t => <div key={t.id} className="flex items-center justify-between gap-3">
        <div className="min-w-0 break-words"><strong>{t.name}</strong> · {t.expiresAt <= Date.now() ? 'Expired' : 'Expires'} {new Date(t.expiresAt).toLocaleDateString()}
          <p className="text-sm text-kumo-subtle">{t.instance ? 'Deploys code to one instance' : t.scopes.join(', ')}</p></div>
        <Button disabled={pending} onClick={() => {
          if (confirm('Revoke ' + t.name + '? Integrations using this token will lose access.')) void mutate(async () => {
            await call('DELETE','/tokens/' + encodeURIComponent(t.id) + '?by=id')
            setTokens(old => old.filter(item => item.id !== t.id))
            setSecret('')
          })
        }}>Revoke</Button>
      </div>)}
      {secret ? <div className="grid gap-3">
        <strong>Store this token now. It won’t be shown again.</strong>
        <input className="w-full rounded border border-kumo-hairline p-2 font-mono" aria-label="New API token" type="password" readOnly value={secret} onFocus={e=>e.target.select()}/>
        <div className="flex gap-2"><Button onClick={async () => {
          try { await navigator.clipboard.writeText(secret); setSecret('') }
          catch { setError('Select the token and copy it manually.') }
        }}>Copy and hide</Button><Button onClick={()=>setSecret('')}>Dismiss</Button></div>
      </div> : <details><summary className="cursor-pointer font-medium">Create token</summary>
        <form className="mt-4 grid gap-4" onSubmit={event => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          void mutate(async () => {
            const created = await call<{token: string; record: Token}>('POST','/tokens',{name:data.get('name'), expires:data.get('days')+'d', scopes:data.getAll('scopes')})
            setTokens(old => [...old,created.record])
            setSecret(created.token)
          })
        }}>
          <Input label="Integration name" name="name" required maxLength={60}/>
          <Input label="Expires in days" type="number" min={1} max={365} defaultValue={30} name="days" required/>
          <fieldset className="grid gap-2 sm:grid-cols-3"><legend className="mb-2">Permissions</legend>
            {identity.scopes.filter(scope => scope !== 'code:deploy').map(scope => <label key={scope} className="flex gap-2 text-sm"><input type="checkbox" name="scopes" value={scope}/>{scope}</label>)}
          </fieldset>
          <Button type="submit" disabled={pending} className="w-fit">Create token</Button>
        </form></details>}
    </>}
  </Panel>
}
