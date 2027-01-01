import { Banner, Button } from '@cloudflare/kumo'
import { KeyIcon } from '@phosphor-icons/react'
import { useEffect, useState } from 'react'
import { ago, call, type Instance } from './api'
import { CopyBlock, CopyButton, Hold, Panel, Rows, toasts } from './components'

type Token = { id: string; name: string; expiresAt: number; lastUsedAt: number | null; instance?: string }
type Me = { tokens: boolean; scopes: string[] }
const DAYS = 90
const ROOM: [number, number] = [150, 130]
const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })

export const workflowOf = (check: string) => `- name: Deploy Convex functions
  id: deploy
  run: npx convex deploy
  env:
    CONVEX_SELF_HOSTED_URL: \${{ secrets.CONVEX_SELF_HOSTED_URL }}
    CONVEX_SELF_HOSTED_ADMIN_KEY: \${{ secrets.CONVEX_SELF_HOSTED_ADMIN_KEY }}

# Replace this with a check of your own app
- name: Check that it works
  run: curl -fsS ${check}/version

- name: Undo the deploy
  if: failure() && steps.deploy.outcome == 'success'
  run: |
    curl -sS --fail-with-body -X POST "$PANEL/api/v1/undo-deploy" \\
      -H "Authorization: Bearer $TOKEN"
  env:
    PANEL: \${{ secrets.CONVEX_SELF_HOSTED_URL }}
    TOKEN: \${{ secrets.CONVEX_SELF_HOSTED_ADMIN_KEY }}`

export function CiDeploy({ instance }: { instance: Instance }) {
  const [me, setMe] = useState<Me | null>(null)
  const [tokens, setTokens] = useState<Token[]>([])
  const [access, setAccess] = useState(false)
  const [secret, setSecret] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    async function load() {
      const [who, auth] = await Promise.all([call<Me>('GET', '/me'), call<{ mode?: string }>('GET', '/auth')])
      const list = who.tokens && who.scopes.includes('code:deploy') ? (await call<{ tokens: Token[] }>('GET', '/tokens')).tokens : []
      if (!live) return
      setTokens(list.filter((token) => token.instance === instance.uuid))
      setAccess(auth.mode === 'access')
      setMe(who)
    }
    load().catch((problem: Error) => live && setError(problem.message))
    return () => void (live = false)
  }, [instance.uuid])

  const act = async (work: () => Promise<void>) => {
    setPending(true)
    setError('')
    await work().catch((problem: Error) => setError(problem.message))
    setPending(false)
  }
  const create = () =>
    act(async () => {
      const taken = new Set(tokens.map((token) => token.name))
      const base = `${instance.name.replace(/[^\w .:@-]/g, '-').slice(0, 40)} deploy`
      const name = taken.has(base) ? `${base} ${Date.now().toString(36)}` : base
      const made = await call<{ token: string; record: Token }>('POST', '/tokens', { name, scopes: ['code:deploy'], instance: instance.uuid, expires: `${DAYS}d` })
      setTokens((old) => [...old, made.record])
      setSecret(made.token)
    })
  const revoke = (token: Token) => {
    if (!confirm(`Revoke ${token.name}? Workflows that use it can no longer deploy.`)) return
    void act(async () => {
      await call('DELETE', `/tokens/${token.id}?by=id`)
      setTokens((old) => old.filter((entry) => entry.id !== token.id))
      setSecret('')
      toasts.add({ title: `${token.name} revoked` })
    })
  }

  const allowed = me?.tokens && me.scopes.includes('code:deploy')
  return (
    <Panel title="Deploy from CI" description="GitHub gets a token that only deploys code to this instance, not its admin key. Each deploy is kept, and your workflow can undo its own.">
      <Hold id="ci" ready={Boolean(me) || Boolean(error)} min={ROOM} className="grid gap-4">
        {error && <Banner size="sm" variant="error" title={error} />}
        {!me && !error && <Rows count={2} />}
        {me && !me.tokens && <p className="text-sm text-kumo-subtle">Set API_TOKENS=true on the panel and redeploy it to turn this on.</p>}
        {me?.tokens && !allowed && <p className="text-sm text-kumo-subtle">Only owners can create deploy tokens.</p>}
        {allowed && (
          <>
            {tokens.length > 0 && (
              <ul className="divide-y divide-kumo-hairline rounded-lg border border-kumo-hairline text-sm">
                {tokens.map((token) => (
                  <li key={token.id} className="flex items-center gap-3 px-3 py-2.5">
                    <KeyIcon size={16} className="shrink-0 text-kumo-subtle" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{token.name}</span>
                      <span className="block text-xs text-kumo-subtle">
                        {token.lastUsedAt ? `Used ${ago(token.lastUsedAt)}` : 'Not used yet'} · {token.expiresAt <= Date.now() ? 'Expired' : 'Expires'} {day(token.expiresAt)}
                      </span>
                    </span>
                    <Button size="sm" disabled={pending} onClick={() => revoke(token)}>Revoke</Button>
                  </li>
                ))}
              </ul>
            )}
            {secret ? (
              <div className="grid gap-4">
                <div className="grid gap-2 rounded-lg border border-kumo-hairline p-3">
                  <p className="text-sm font-medium">1. Copy the token. It is shown only now.</p>
                  <div className="flex items-center gap-2">
                    <input className="min-w-0 flex-1 rounded border border-kumo-hairline bg-transparent px-2 py-1.5 font-mono text-sm" aria-label="New deploy token" type="password" readOnly value={secret} onFocus={(event) => event.target.select()} />
                    <CopyButton size="sm" copy={() => navigator.clipboard.writeText(secret)}>Copy token</CopyButton>
                  </div>
                </div>
                <p className="text-sm font-medium">2. Store both values in your repository. The second command asks for the token.</p>
                <CopyBlock text={`gh secret set CONVEX_SELF_HOSTED_URL --body '${window.location.origin}'\ngh secret set CONVEX_SELF_HOSTED_ADMIN_KEY`} />
              </div>
            ) : (
              <Button className="w-fit" variant={tokens.length ? 'secondary' : 'primary'} icon={<KeyIcon />} loading={pending} onClick={create}>
                Create a deploy token
              </Button>
            )}
            {(secret || tokens.length > 0) && (
              <details open={Boolean(secret)}>
                <summary className="cursor-pointer text-sm font-medium">{secret ? '3. ' : ''}Add the steps to your workflow</summary>
                <div className="mt-3 grid gap-3">
                  <CopyBlock lang="yaml" text={workflowOf(instance.url ?? 'https://your-app.example.com')} />
                  <p className="text-xs text-kumo-subtle">If your workflow builds the app with --cmd, set the address of the instance for that build yourself. Convex would fill in the panel's.</p>
                </div>
              </details>
            )}
            {access && (secret || tokens.length > 0) && (
              <Banner size="sm" variant="alert" title="Cloudflare Access stops GitHub before it reaches the panel" description="Add an Access application with a Bypass policy for these paths of the panel: /api/deploy2/*, /api/get_config_hashes and /api/v1/undo-deploy. The panel still checks the token on each request." />
            )}
          </>
        )}
      </Hold>
    </Panel>
  )
}
