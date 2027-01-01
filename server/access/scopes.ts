export const SCOPES = [
  'fleet:read',
  'events:read',
  'jobs:read',
  'metrics:read',
  'logs:read',
  'backups:read',
  'backups:create',
  'instances:operate',
  'instances:upgrade',
  'code:deploy',
] as const
export type Scope = (typeof SCOPES)[number]

export const ROLES = ['viewer', 'operator', 'owner'] as const
export type Role = (typeof ROLES)[number]

const VIEWER: Scope[] = ['fleet:read', 'events:read', 'jobs:read', 'metrics:read']
const OPERATOR: Scope[] = [...VIEWER, 'logs:read', 'backups:read', 'backups:create', 'instances:operate']
export const ROLE_SCOPES: Record<Role, readonly Scope[]> = { viewer: VIEWER, operator: OPERATOR, owner: [...SCOPES] }

export const isScope = (value: unknown): value is Scope => typeof value === 'string' && (SCOPES as readonly string[]).includes(value)
export const isRole = (value: unknown): value is Role => typeof value === 'string' && (ROLES as readonly string[]).includes(value)
export const roleRank = (role: Role) => ROLES.indexOf(role)
export const atLeast = (role: Role, needed: Role) => roleRank(role) >= roleRank(needed)

export function parseScopes(input: unknown): Scope[] {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[\s,]+/).filter(Boolean)
  const unknown = list.filter((scope) => !isScope(scope))
  if (unknown.length) throw Object.assign(new Error(`Unknown scope: ${unknown.join(', ')}. Known: ${SCOPES.join(', ')}`), { status: 400 })
  if (!list.length) throw Object.assign(new Error('Give at least one scope'), { status: 400 })
  // Such a token is bound to one instance. The other scopes reach every instance, so the two do not mix.
  if (list.includes('code:deploy') && new Set(list).size > 1) throw Object.assign(new Error('code:deploy stands alone: a deploy token can do nothing else'), { status: 400 })
  return [...new Set(list as Scope[])].sort()
}
