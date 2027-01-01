import { inMaintenance } from '../services/maintenance'
import { cfg, accessOn, verifyOidc } from '../config'
import { redactor } from '../services/redact'
import { convexToken, UNDO_PATH } from '../code/push'
import { handleV1, type Internal } from '../public/v1'
import { parseStatusConfig, statusHandler } from '../public/status'
import { allowed, parseTeamRoles, requiredRole, roleFor } from './roles'
import { ROLE_SCOPES } from './scopes'
import { isRevokeBy, looksLikeToken, type TokenIdentity, TokenStore } from './tokens'

export type InternalFor = (actor: string) => Internal

const tokensOn = process.env.API_TOKENS === 'true'
const teamRoles = parseTeamRoles(process.env.TEAM_ROLES ?? '', verifyOidc ? 'subject' : 'email')
export const panelRole = (user: string | null) => roleFor(teamRoles, user ?? '')
const statusConfig = parseStatusConfig(process.env)
export const tokens = new TokenStore(cfg.dataDir)
export const rolesOn = Boolean(teamRoles)
if (teamRoles && !accessOn) console.warn('TEAM_ROLES is ignored with a shared panel password: everyone who knows it is an owner. Use Cloudflare Access or OIDC.')

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const redact = redactor([cfg.password, cfg.coolifyToken, cfg.githubToken, cfg.cloudflareToken, cfg.backupSecret, (process.env.BACKUP_VERIFY_ADMIN_KEY ?? ''), cfg.alertWebhook, cfg.heartbeatUrl, ...Object.values(cfg.instanceEnv)])
const bearer = (req: Request) => req.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1] ?? ''

// Last line of defence for anything leaving through a token or the status page.
// Redacts each string on its own: the pattern rules run to the next space, which would swallow the rest of a JSON text.
const scrubValue = (value: unknown): unknown =>
  typeof value === 'string' ? redact(value) : Array.isArray(value) ? value.map(scrubValue) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrubValue(inner)])) : value
async function scrub(res: Response): Promise<Response> {
  if (!(res.headers.get('content-type') ?? '').includes('json')) return res
  return Response.json(scrubValue(await res.json()), { status: res.status, headers: res.headers })
}

let status: ReturnType<typeof statusHandler> | null = null

// Before sign-in, for paths outside /api: the opt-in public status page.
export async function publicRoutes(req: Request, url: URL, internal: InternalFor): Promise<Response | null> {
  if (!statusConfig.enabled) return null
  status ??= statusHandler(statusConfig, async () => {
    const res = await internal('status page')('GET', '/api/state')
    if (!res.ok) throw new Error('state unavailable')
    const { instances } = await res.json() as { instances: {uuid: string; health?: {checkedAt?: number}}[] }
    const cutoff = Date.now() - Math.max(120_000, cfg.checkSeconds * 3000)
    return instances.map(instance => ({
      ...instance,
      maintenance: inMaintenance(instance.uuid),
      health: (instance.health?.checkedAt ?? 0) >= cutoff ? instance.health : undefined,
    }))
  })
  return status(req, url)
}

// Before panel sign-in, for /api paths: API tokens. They work only on /api/v1, never on the panel's own routes,
// and a token never counts as a wrong panel password.
// The Convex CLI sends its key in a form of its own, and reaches only what deploys code.
export type Deploys = (who: TokenIdentity) => Promise<Response>
export async function tokenRoutes(req: Request, url: URL, internal: InternalFor, deploys: Deploys): Promise<Response | null> {
  const fromCli = convexToken(req)
  if (fromCli) {
    // The CLI prints `message`.
    const refuse = (message: string, status: number) => json({ code: 'BadAdminKey', message }, status)
    if (!tokensOn) return refuse('API tokens are turned off. Set API_TOKENS=true on the panel.', 404)
    const who = await tokens.verify(fromCli)
    return who ? deploys(who) : refuse('A valid deploy token is required', 401)
  }
  const isV1 = url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/')
  const presented = bearer(req)
  if (!isV1 && !looksLikeToken(presented)) return null
  if (!tokensOn) return json({ error: 'API tokens are turned off. Set API_TOKENS=true on the panel.' }, 404)
  if (!isV1) return json({ error: 'API tokens work only under /api/v1' }, 403)
  const who = looksLikeToken(presented) ? await tokens.verify(presented) : null
  if (!who) return json({ error: 'A valid API token is required' }, 401)
  if (url.pathname === UNDO_PATH) return deploys(who)
  try {
    return await scrub(await handleV1(req, url, who, internal(`token ${who.name}`)))
  } catch (error) {
    const { message, status } = error as Error & { status?: number }
    return json({ error: redact(message) }, status ?? 500)
  }
}

// After panel sign-in: team roles, plus the routes for the signed-in identity and token management.
export async function panelRoutes(req: Request, url: URL, user: string): Promise<Response | null> {
  const role = roleFor(teamRoles, user)
  if (!role) return json({ error: 'You are signed in, but have no role on this panel. Ask an owner to add you to TEAM_ROLES.' }, 403)
  const path = url.pathname
  if (path === '/api/me' && req.method === 'GET') return json({ user: user || null, role, scopes: ROLE_SCOPES[role], tokens: tokensOn, roles: Boolean(teamRoles) })
  if (path === '/api/tokens' || path.startsWith('/api/tokens/')) {
    if (role !== 'owner') return json({ error: 'Only owners manage API tokens' }, 403)
    if (!tokensOn) return json({ error: 'API tokens are turned off. Set API_TOKENS=true on the panel.' }, 404)
    try {
      const id = path.split('/')[3]
      if (!id && req.method === 'GET') return json({ tokens: await tokens.list() })
      if (!id && req.method === 'POST') {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>
        const created = await tokens.create({ name: body.name, scopes: body.scopes, expires: body.expires, instance: body.instance, createdBy: user || 'panel password', ceiling: role })
        return json({ ...created, note: 'Shown once. Store it now.' }, 201)
      }
      if (id && req.method === 'DELETE') {
        const by = url.searchParams.get('by') ?? undefined
        if (by !== undefined && !isRevokeBy(by)) return json({ error: 'by must be id or name' }, 400)
        const revoked = await tokens.revoke(decodeURIComponent(id), by)
        return revoked ? json({ ok: true, revoked: { id: revoked.id, name: revoked.name } }) : json({ error: 'No such token' }, 404)
      }
      return json({ error: 'Not found' }, 404)
    } catch (error) {
      const { message, status } = error as Error & { status?: number }
      return json({ error: message }, status ?? 500)
    }
  }
  if (!allowed(role, req.method, path)) return json({ error: `Your role (${role}) cannot do this. It needs ${requiredRole(req.method, path)}.` }, 403)
  return null
}
