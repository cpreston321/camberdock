import { atLeast, isRole, type Role } from './scopes'

// Cloudflare Access identifies people by email, which compares case-insensitively. OIDC subjects are opaque
// identifiers the provider compares exactly, so "abc" and "ABC" can be two different people.
export type IdentityKind = 'email' | 'subject'
export type TeamRoles = { kind: IdentityKind; byIdentity: Map<string, Role>; fallback: Role | null }

const normalise = (kind: IdentityKind, identity: string) => (kind === 'email' ? identity.toLowerCase() : identity)

// TEAM_ROLES="alice@example.com=owner,bob@example.com=operator,*=viewer"
export function parseTeamRoles(raw: string, kind: IdentityKind = 'email'): TeamRoles | null {
  if (!raw.trim()) return null
  const byIdentity = new Map<string, Role>()
  const original = new Map<string, string>()
  let fallback: Role | null = null
  for (const entry of raw.split(',').map((part) => part.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf('=')
    const who = entry.slice(0, at).trim()
    const role = entry.slice(at + 1).trim()
    if (at < 1 || !who || !isRole(role)) throw new Error(`TEAM_ROLES entry "${entry}" must look like name=viewer|operator|owner`)
    if (who === '*') {
      if (fallback) throw new Error('TEAM_ROLES lists "*" more than once')
      if (role === 'owner') throw new Error('TEAM_ROLES cannot make "*" an owner: that gives everyone who signs in full control. Name each owner.')
      fallback = role
      continue
    }
    if (who.includes('*')) throw new Error(`TEAM_ROLES entry "${entry}": "*" works only on its own, as the default for everyone else. Patterns are not supported.`)
    const key = normalise(kind, who)
    const earlier = original.get(key)
    if (earlier !== undefined)
      throw new Error(`TEAM_ROLES lists "${who}" more than once${earlier !== who ? ` (as "${earlier}" too; ${kind === 'email' ? 'emails ignore case' : 'subjects are exact'})` : ''}. Give each identity one role.`)
    original.set(key, who)
    byIdentity.set(key, role)
  }
  if (![...byIdentity.values()].includes('owner')) throw new Error('TEAM_ROLES must name at least one owner')
  return { kind, byIdentity, fallback }
}

// Without TEAM_ROLES every signed-in identity keeps the full access it had before roles existed.
// A shared panel password cannot tell people apart, so it always maps to owner.
export function roleFor(roles: TeamRoles | null, user: string): Role | null {
  if (!roles || user === '') return 'owner'
  return roles.byIdentity.get(normalise(roles.kind, user)) ?? roles.fallback
}

const OWNER_ONLY_ACTIONS = new Set(['admin-key', 'env', 'dashboard', 'clone', 'settings', 'domains', 'rebuild', 'rollback', 'source', 'deploy', 'code', 'sizing'])
const OPERATOR_POSTS = new Set(['restart', 'stop', 'start', 'backups', 'resize', 'dns', 'r2-fix'])
const VIEWER_GETS = new Set(['metrics', 'deploys'])

// The minimum role for an internal panel route. Anything not listed needs owner, so a new route fails closed.
export function requiredRole(method: string, pathname: string): Role {
  const [, , resource, uuid, action, step, operation] = pathname.split('/')
  const get = method === 'GET'
  if (resource === 'me' && get) return 'viewer'
  if (get && ['state', 'stream', 'changelog', 'policy'].includes(resource ?? '') && !uuid) return 'viewer'
  if (get && ['doctor', 'storage'].includes(resource ?? '') && !uuid) return 'operator'
  if (resource === 'updates' && method === 'POST') return 'operator'
  // An error text can quote the app's data, so this needs the same role as the logs.
  if (get && resource === 'functions' && !uuid) return 'operator'
  if (get && resource === 'upkeep' && !uuid) return 'viewer'
  if (get && resource === 'upkeep' && uuid === 'cleanup' && !action) return 'operator'
  if (resource === 'instances' && uuid && action) {
    if (get && (VIEWER_GETS.has(action) || action === 'settings') && !step) return 'viewer'
    if (get && (action === 'logs' || action === 'source' || action === 'code' || action === 'functions') && !step) return 'operator'
    if (OWNER_ONLY_ACTIONS.has(action)) return 'owner'
    if (action === 'backups' && !step) return get ? 'operator' : method === 'POST' ? 'operator' : 'owner'
    if (action === 'backups' && step && operation) return 'owner'
    if (method === 'POST' && OPERATOR_POSTS.has(action) && !step) return 'operator'
  }
  return 'owner'
}

export const allowed = (role: Role, method: string, pathname: string) => atLeast(role, requiredRole(method, pathname))
