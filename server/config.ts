import { join, resolve } from 'node:path'
import { readAccess, type SavedAccess } from './access/sign-in'
import { oidcVerifier } from './auth/oidc'
import { firstRun } from './setup/boot'

// Fills in settings saved by the first-run wizard, or serves the wizard until the environment is complete.
await firstRun()
const need = (key: string): string => {
  const value = process.env[key]
  if (!value) throw new Error(`Set ${key}`)
  return value
}
const opt = (key: string, fallback = ''): string => process.env[key] || fallback
const num = (key: string, fallback: number): number => Number(opt(key, String(fallback)))

export const cfg = {
  port: num('PORT', 3000),
  dataDir: resolve(opt('DATA_DIR', './data')),
  password: opt('PANEL_PASSWORD'),
  accessTeam: opt('CF_ACCESS_TEAM_DOMAIN').replace(/^https?:\/\//, '').replace(/\/$/, ''),
  accessAud: opt('CF_ACCESS_AUD'),
  accessCertsUrl: opt('CF_ACCESS_CERTS_URL'),
  // What install.sh follows, and the two folders it shares with its helper on the server.
  updateFollow: opt('CAMBERDOCK_FOLLOW'),
  updateIn: opt('UPDATE_IN_DIR', '/run/camberdock/ask'),
  updateOut: opt('UPDATE_OUT_DIR', '/run/camberdock/told'),
  // Coolify's proxy reads this one file, when install.sh shared it with the panel.
  routeFile: opt('PANEL_ROUTE_FILE', '/run/camberdock/route.yaml'),
  // Not COOLIFY_URL: Coolify sets that name itself, to the application's own public address.
  coolifyUrl: need('COOLIFY_API_URL').replace(/\/$/, ''),
  coolifyToken: need('COOLIFY_TOKEN'),
  serverUuid: opt('COOLIFY_SERVER_UUID'),
  destinationUuid: opt('COOLIFY_DESTINATION_UUID'),
  dockerSocket: opt('DOCKER_SOCKET', '/var/run/docker.sock'),
  dockerHost: opt('DOCKER_HOST').replace(/^tcp:/, 'http:').replace(/\/$/, ''),
  alertWebhook: opt('ALERT_WEBHOOK_URL'),
  heartbeatUrl: opt('HEARTBEAT_URL'),
  updateHours: num('UPDATE_CHECK_HOURS', 6),
  logCheckSeconds: num('LOG_CHECK_SECONDS', 300),
  githubToken: opt('GITHUB_TOKEN'),
  gitPollSeconds: num('GIT_POLL_SECONDS', 120),
  metricEverySeconds: num('METRIC_EVERY_SECONDS', 300),
  // The folder with the sockets of the container that installs and bundles repository code.
  builderSockets: opt('BUILDER_SOCKETS', '/run/builder'),
  // The folder with the sandbox's sockets. Without a sandbox container it stays empty and rehearsals are off.
  sandboxSockets: opt('SANDBOX_SOCKETS', '/run/sandbox'),
  functionInsights: opt('FUNCTION_INSIGHTS', 'true') === 'true',
  codeHistory: opt('CODE_HISTORY', 'true') === 'true',
  functionPollSeconds: Math.max(1, num('FUNCTION_POLL_SECONDS', 60)),
  exportLimitMinutes: num('EXPORT_LIMIT_MINUTES', 120),
  settleSeconds: num('RESTART_SETTLE_SECONDS', 20),
  postgresTemplate: opt('POSTGRES_CONTAINER_TEMPLATE', 'postgres-{uuid}'),
  backupHour: opt('BACKUP_HOUR', 'off') === 'off' ? -1 : num('BACKUP_HOUR', 3),
  backupRetentionDays: num('BACKUP_RETENTION_DAYS', 14),
  backupBucket: opt('BACKUP_S3_BUCKET'),
  backupEndpoint: opt('BACKUP_S3_ENDPOINT_URL', opt('INSTANCE_S3_ENDPOINT_URL')),
  backupKeyId: opt('BACKUP_S3_ACCESS_KEY_ID', opt('INSTANCE_AWS_ACCESS_KEY_ID')),
  backupSecret: opt('BACKUP_S3_SECRET_ACCESS_KEY', opt('INSTANCE_AWS_SECRET_ACCESS_KEY')),
  dashboardDir: resolve(opt('DASHBOARD_DIR', join(import.meta.dir, '..', 'dashboard'))),
  dashboardPort: num('DASHBOARD_PORT', 3001),
  dashboardUrl: opt('DASHBOARD_URL').replace(/\/$/, ''),
  upgradeWaitSeconds: num('UPGRADE_WAIT_SECONDS', 300),
  createWaitSeconds: num('CREATE_WAIT_SECONDS', 420),
  migrationSoakMinutes: num('MIGRATION_SOAK_MINUTES', 15),
  migrationDnsWaitSeconds: num('MIGRATION_DNS_WAIT_SECONDS', 900),
  serverRefreshSeconds: num('SERVER_REFRESH_SECONDS', 60),
  storageQuietDays: num('STORAGE_QUIET_DAYS', 7),
  cleanMinAgeHours: num('STORAGE_CLEAN_MIN_AGE_HOURS', 48),
  trashDays: num('STORAGE_TRASH_DAYS', 7),
  cleanEveryDays: num('STORAGE_CLEAN_EVERY_DAYS', 7),
  registryUrl: opt('REGISTRY_URL', 'https://ghcr.io').replace(/\/$/, ''),
  githubApi: opt('GITHUB_API_URL', 'https://api.github.com').replace(/\/$/, ''),
  githubRepo: opt('CONVEX_GITHUB_REPO', 'convex/convex-backend'),
  containerTemplate: opt('BACKEND_CONTAINER_TEMPLATE', 'backend-{uuid}'),
  imagesKept: num('IMAGES_KEPT', 5),
  // Docker cleanup only previews unless this is exactly "execute".
  upkeepCleanup: opt('UPKEEP_CLEANUP', 'preview') === 'execute',
  upkeepMinAgeDays: Math.max(1, num('UPKEEP_MIN_AGE_DAYS', 14)),
  cloudflareToken: opt('CLOUDFLARE_API_TOKEN'),
  cloudflareUrl: opt('CLOUDFLARE_API_URL', 'https://api.cloudflare.com/client/v4'),
  cloudflareProxied: opt('CLOUDFLARE_PROXIED', 'true') !== 'false',
  serverIp: opt('SERVER_IP'),
  streamMinutes: num('STREAM_MINUTES', 5),
  checkSeconds: num('CHECK_INTERVAL_SECONDS', 30),
  coolifyRefreshSeconds: num('COOLIFY_REFRESH_SECONDS', 120),
  failsBeforeRestart: num('FAILS_BEFORE_RESTART', 3),
  maxRestartsPerHour: num('MAX_RESTARTS_PER_HOUR', 3),
  autofix: opt('AUTOFIX') === 'true',
  databaseQueries: opt('DATABASE_QUERIES') === 'true',
  gitDeploys: opt('ALLOW_GIT_DEPLOYS') === 'true',
  autoPin: opt('AUTO_PIN') === 'true',
  dashboardUpdates: opt('DASHBOARD_AUTO_UPDATE') === 'true',
  concurrency: num('CHECK_CONCURRENCY', 6),
  storage: opt('INSTANCE_STORAGE', 'local'),
  backupKeep: num('BACKUP_KEEP', 5),
  generateKeyBin: opt('GENERATE_KEY_BIN', '/usr/local/bin/generate_key'),
  convexCli: opt('CONVEX_CLI', 'convex'),
  template: opt('COMPOSE_TEMPLATE', join(import.meta.dir, '..', opt('INSTANCE_STORAGE', 'local') === 'local' ? 'compose.local.yaml' : 'compose.template.yaml')),
  // Fallback S3 settings for an instance whose own cannot be read. New instances refer to Coolify team variables instead.
  instanceEnv: Object.fromEntries(
    ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'S3_ENDPOINT_URL']
      .map((key) => [key, opt(`INSTANCE_${key}`)] as const)
      .filter(([, value]) => value),
  ),
}
const cloudflare = Boolean(cfg.accessTeam || cfg.accessAud)
if (cloudflare && !(cfg.accessTeam && cfg.accessAud)) throw new Error('Set both CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD')
if (cfg.accessTeam && !cfg.accessTeam.includes('.')) cfg.accessTeam += '.cloudflareaccess.com'
const oidc = ['OIDC_ISSUER','OIDC_AUDIENCE','OIDC_JWKS_URL','OIDC_SUBJECTS'].some(key => opt(key))
if (cloudflare && oidc) throw new Error('Choose one identity provider')
export const verifyOidc = oidc ? oidcVerifier(need('OIDC_ISSUER'), need('OIDC_AUDIENCE'), need('OIDC_JWKS_URL'), need('OIDC_SUBJECTS').split(',').map(s => s.trim()).filter(Boolean)) : null
// Access the panel set up itself, which only counts when the environment names no identity provider.
export const ownAccess: { saved: SavedAccess | null } = { saved: null }
export let accessOn = cloudflare || oidc
export function useOwnAccess(saved: SavedAccess | null) {
  if (cloudflare || oidc) throw new Error('Sign-in is set in the environment of this deployment')
  ownAccess.saved = saved
  cfg.accessTeam = saved?.team ?? ''
  cfg.accessAud = saved?.aud ?? ''
  accessOn = Boolean(saved?.confirmedAt)
}
if (!accessOn) useOwnAccess(readAccess(cfg.dataDir))
if (!accessOn && cfg.password.length < 16) throw new Error('Set PANEL_PASSWORD to at least 16 characters, or set up Cloudflare Access')

if (!['local', 'r2', 's3'].includes(cfg.storage)) throw new Error('INSTANCE_STORAGE must be local, r2 or s3')
if (!Number.isSafeInteger(cfg.concurrency) || cfg.concurrency < 1 || cfg.concurrency > 64) throw new Error('CHECK_CONCURRENCY must be 1–64')
if (!Number.isFinite(cfg.checkSeconds) || cfg.checkSeconds < 1) throw new Error('Invalid CHECK_INTERVAL_SECONDS')
if (!Number.isFinite(cfg.coolifyRefreshSeconds) || cfg.coolifyRefreshSeconds < 0) throw new Error('Invalid COOLIFY_REFRESH_SECONDS')
