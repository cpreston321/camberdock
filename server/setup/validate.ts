// Pure checks over an environment, with no side effects and no import of the live config, so the
// first-run wizard can run them before the panel can start. Every rule that makes server/config.ts
// throw must also be an error here, or a saved setup could crash-loop the container.

export type Env = Record<string, string | undefined>
export type Finding = { key: string; level: 'error' | 'warn'; message: string; fix?: string }

// What the wizard may write. Anything else is set in the deployment's own environment.
export const SETUP_KEYS = [
  'COOLIFY_API_URL',
  'COOLIFY_TOKEN',
  'COOLIFY_SERVER_UUID',
  'PANEL_PASSWORD',
  'CF_ACCESS_TEAM_DOMAIN',
  'CF_ACCESS_AUD',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_PROXIED',
  'SERVER_IP',
  'INSTANCE_STORAGE',
] as const
export type SetupKey = (typeof SETUP_KEYS)[number]
export const SECRET_KEYS: ReadonlySet<string> = new Set(['COOLIFY_TOKEN', 'PANEL_PASSWORD', 'CLOUDFLARE_API_TOKEN'])

const OIDC_KEYS = ['OIDC_ISSUER', 'OIDC_AUDIENCE', 'OIDC_JWKS_URL', 'OIDC_SUBJECTS']
const val = (env: Env, key: string) => env[key] ?? ''

export function normalizeCoolifyUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/api\/v1$/, '')
}

function httpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch {
    return null
  }
}

// Findings never quote a value: they are shown before sign-in exists, and some values are secrets.
export function validateEnv(env: Env): Finding[] {
  const out: Finding[] = []
  const error = (key: string, message: string, fix?: string) => out.push({ key, level: 'error', message, fix })
  const warn = (key: string, message: string, fix?: string) => out.push({ key, level: 'warn', message, fix })

  const coolifyUrl = val(env, 'COOLIFY_API_URL')
  if (!coolifyUrl) error('COOLIFY_API_URL', 'The Coolify API address is not set.', 'Use http://coolify:8080 when the panel runs on the Coolify host, or the HTTPS address of your Coolify.')
  else {
    const url = httpUrl(coolifyUrl)
    if (!url) error('COOLIFY_API_URL', 'The Coolify API address is not an http or https URL.')
    else {
      if (url.username || url.password) error('COOLIFY_API_URL', 'The Coolify API address must not contain a user name or password.')
      if (/\/api\/v1\/?$/.test(url.pathname)) warn('COOLIFY_API_URL', 'The address ends in /api/v1, which the panel adds itself.', 'Remove /api/v1 from the end.')
      if (url.protocol === 'http:' && !/^(coolify|localhost|127\.0\.0\.1|host\.docker\.internal)$/.test(url.hostname))
        warn('COOLIFY_API_URL', 'The token would travel unencrypted to a remote host.', 'Use https for a Coolify on another machine.')
    }
  }
  if (!val(env, 'COOLIFY_TOKEN')) error('COOLIFY_TOKEN', 'The Coolify API token is not set.', 'Create one in Coolify under Keys & Tokens with read, read:sensitive, write and deploy.')

  const team = val(env, 'CF_ACCESS_TEAM_DOMAIN')
  const aud = val(env, 'CF_ACCESS_AUD')
  const cloudflare = Boolean(team || aud)
  const oidc = OIDC_KEYS.some((key) => val(env, key))
  if (cloudflare && !(team && aud)) error(team ? 'CF_ACCESS_AUD' : 'CF_ACCESS_TEAM_DOMAIN', 'Cloudflare Access needs both the team domain and the application audience tag.')
  if (cloudflare && oidc) error('OIDC_ISSUER', 'Both Cloudflare Access and OIDC are set.', 'Choose one identity provider.')
  if (oidc) for (const key of OIDC_KEYS) if (!val(env, key)) error(key, `OIDC is partly set up: ${key} is missing.`)
  if (oidc) for (const key of ['OIDC_ISSUER', 'OIDC_JWKS_URL']) if (val(env, key) && !val(env, key).startsWith('https://')) error(key, `${key} must be an https address.`)
  if (oidc && val(env, 'OIDC_SUBJECTS') && !val(env, 'OIDC_SUBJECTS').split(',').some((s) => s.trim())) error('OIDC_SUBJECTS', 'OIDC_SUBJECTS lists no subject.')
  const accessOn = cloudflare || oidc
  const password = val(env, 'PANEL_PASSWORD')
  if (!accessOn && password.length < 16) error('PANEL_PASSWORD', password ? 'The panel password is shorter than 16 characters.' : 'No sign-in is set up.', 'Set a panel password of at least 16 characters, or use Cloudflare Access.')
  if (aud && !/^[0-9a-f]{64}$/i.test(aud)) warn('CF_ACCESS_AUD', 'The audience tag does not look like the 64-character tag Cloudflare shows.', 'Copy it from the Access application, Overview.')

  const storage = val(env, 'INSTANCE_STORAGE') || 'local'
  if (!['local', 'r2', 's3'].includes(storage)) error('INSTANCE_STORAGE', 'Storage for new instances must be local, r2 or s3.')

  const concurrency = Number(val(env, 'CHECK_CONCURRENCY') || 6)
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64) error('CHECK_CONCURRENCY', 'CHECK_CONCURRENCY must be a whole number from 1 to 64.')
  const every = Number(val(env, 'CHECK_INTERVAL_SECONDS') || 30)
  if (!Number.isFinite(every) || every < 1) error('CHECK_INTERVAL_SECONDS', 'CHECK_INTERVAL_SECONDS must be a number of at least 1.')

  const refresh = Number(val(env, 'COOLIFY_REFRESH_SECONDS') || 120)
  if (!Number.isFinite(refresh) || refresh < 0) error('COOLIFY_REFRESH_SECONDS', 'COOLIFY_REFRESH_SECONDS must be a number of at least 0.')

  const hour = val(env, 'BACKUP_HOUR')
  if (hour && hour !== 'off' && !(/^\d{1,2}$/.test(hour) && Number(hour) <= 23)) warn('BACKUP_HOUR', 'BACKUP_HOUR should be an hour from 0 to 23, or off.')

  const ip = val(env, 'SERVER_IP')
  if (ip && !/^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && !/^[0-9a-f:]+$/i.test(ip)) warn('SERVER_IP', 'SERVER_IP does not look like an IP address.')
  if (!val(env, 'CLOUDFLARE_API_TOKEN')) warn('CLOUDFLARE_API_TOKEN', 'No Cloudflare DNS token: new addresses must be pointed at the server by hand.')
  return out
}

export const hasErrors = (findings: Finding[]) => findings.some((finding) => finding.level === 'error')
