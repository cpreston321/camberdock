// Every top-level entry of DATA_DIR, by what a configuration backup does with it.
//   config: what people chose. Backed up and restored.
//   record: history that explains the fleet (which commit was live). Backed up and restored, never acted on.
//   runnable: work in flight or waiting to run. Never backed up. A restore moves any copy aside, because the
//     panel would resume it on start: a rebuild journal deletes a service, a queued job restarts an instance.
//   runtime: counters, caches, logs and instance data. Never backed up.
export type FileClass = 'config' | 'record' | 'runnable' | 'runtime'

export const FILES: Record<string, { class: FileClass; label: string }> = {
  'auto-wake.json': { class: 'runnable', label: 'Wake permissions tied to the original development hosts' },
  'rehearsals.json': { class: 'runtime', label: 'Past rehearsals' },
  'releases.json': { class: 'runtime', label: 'Release cache' },
  'provisioning.json': { class: 'runtime', label: 'Provider order journal local to this server' },
  'costs.json': { class: 'config', label: 'Resource rates' },
  'setup-steps.json': { class: 'config', label: 'Skipped setup steps' },
  'policy.json': { class: 'config', label: 'Automation policy' },
  'automation.json': { class: 'config', label: 'Rollout pacing and guard' },
  'schedule-overrides.json': { class: 'config', label: 'Skipped and moved scheduled runs' },
  'maintenance.json': { class: 'config', label: 'Maintenance windows' },
  'sizing.json': { class: 'config', label: 'Sizing mode per instance' },
  'held.json': { class: 'config', label: 'Instances held on their version' },
  'sources.json': { class: 'config', label: 'Git sources' },
  'prefixes.json': { class: 'config', label: 'Storage folder per instance' },
  'servers.json': { class: 'config', label: 'Server settings' },
  'applications.json': { class: 'config', label: 'Applications and templates' },
  'monitoring.json': { class: 'config', label: 'Monitoring checks and notification channels' },
  'api-tokens.json': { class: 'config', label: 'API tokens (hashes only)' },
  'memory.json': { class: 'config', label: 'Memory alert settings' },
  'deploys.json': { class: 'record', label: 'Images each instance ran' },
  'code-deploys.json': { class: 'record', label: 'Code deployed to each instance' },
  'rebuilds.json': { class: 'record', label: 'Finished storage rebuilds' },
  'queue.json': { class: 'runnable', label: 'Job queue' },
  'rollout.json': { class: 'runnable', label: 'Rollout in progress' },
  'rebuild-in-progress.json': { class: 'runnable', label: 'Rebuild journal' },
  'migrations.json': { class: 'runnable', label: 'Moves between servers' },
  'protection.json': { class: 'runnable', label: 'Backup retries and the nightly run in progress' },
  'recovery-plans.json': { class: 'runnable', label: 'Off-site recovery plans' },
  'jobs.json': { class: 'runnable', label: 'Recent jobs' },
  'fixes.json': { class: 'runnable', label: 'Automatic fix attempts' },
  'monitoring-state.json': { class: 'runtime', label: 'Monitoring state' },
  'memory-history.json': { class: 'runtime', label: 'Memory history' },
  'panel-update.json': { class: 'runtime', label: 'Panel updates on this server' },
  // Tied to this server's address. A restored panel starts with its own sign-in.
  'access.json': { class: 'runtime', label: 'Cloudflare Access the panel set up' },
  // Holds the setup wizard's secrets in plain text. A backup records which were set, never their values.
  'setup.env': { class: 'runtime', label: 'Setup wizard values' },
  'api-tokens-usage.json': { class: 'runtime', label: 'API token last use' },
  'api-tokens.json.lock': { class: 'runtime', label: 'API token lock' },
  'job-times.json': { class: 'runtime', label: 'How long jobs take' },
  'power.json': { class: 'runtime', label: 'Last restarts and stops' },
  'history.json': { class: 'runtime', label: 'Health history' },
  'events.jsonl': { class: 'runtime', label: 'Event log' },
  'audit.jsonl': { class: 'runtime', label: 'Audit log' },
  'storage.json': { class: 'runtime', label: 'Storage scan' },
  'storage-history.jsonl': { class: 'runtime', label: 'Storage history' },
  'dashboard.json': { class: 'runtime', label: 'Dashboard release' },
  'last-nightly.txt': { class: 'runtime', label: 'Last nightly run' },
  'last-storage-clean.txt': { class: 'runtime', label: 'Last storage cleanup' },
  'config-restore.json': { class: 'runtime', label: 'Last configuration restore' },
  'backups': { class: 'runtime', label: 'Instance backups' },
  'recovery': { class: 'runtime', label: 'Recovery downloads' },
  'metrics': { class: 'runtime', label: 'Metrics' },
  'functions': { class: 'runtime', label: 'Function insights' },
  'code-history': { class: 'runtime', label: 'Deployed function code' },
  'code': { class: 'runtime', label: 'Code checkouts' },
  'cli-project': { class: 'runtime', label: 'Convex CLI workspace' },
  'dashboard': { class: 'runtime', label: 'Dashboard files' },
  'config-backups': { class: 'runtime', label: 'Configuration backups' },
}

// Temporary files a job leaves while it runs, and the panel's own atomic-write temporaries.
const TRANSIENT = [/^move-env-/, /^env-value-/, /^copy-/, /\.tmp$/, /^\.restore-/, /^pre-restore-/, /^\./]

export function classify(name: string): FileClass | 'transient' | 'unknown' {
  const known = FILES[name]
  if (known) return known.class
  return TRANSIENT.some((pattern) => pattern.test(name)) ? 'transient' : 'unknown'
}

export const BACKED_UP = Object.keys(FILES).filter((name) => FILES[name].class === 'config' || FILES[name].class === 'record')
export const RUNNABLE = Object.keys(FILES).filter((name) => FILES[name].class === 'runnable')

// Panel variables. Values of the first list are recorded so a replacement server can be set up the same way.
// Only the presence of the second is recorded: their values never enter a backup.
export const ENV_VALUES = [
  'COOLIFY_API_URL', 'COOLIFY_SERVER_UUID', 'COOLIFY_DESTINATION_UUID', 'SERVER_IP',
  'CF_ACCESS_TEAM_DOMAIN', 'CF_ACCESS_AUD', 'CF_ACCESS_CERTS_URL', 'OIDC_ISSUER', 'OIDC_JWKS_URL', 'OIDC_AUDIENCE', 'OIDC_SUBJECTS', 'TEAM_ROLES',
  'INSTANCE_STORAGE', 'INSTANCE_S3_ENDPOINT_URL', 'BACKUP_S3_BUCKET', 'BACKUP_S3_ENDPOINT_URL',
  'BACKUP_HOUR', 'BACKUP_RETENTION_DAYS', 'BACKUP_KEEP', 'BACKUP_VERIFY_URL', 'BACKUP_VERIFY_EVERY_DAYS', 'BACKUP_MAX_AGE_HOURS', 'BACKUP_RETRY_MINUTES', 'RECOVERY_PLAN_MINUTES',
  'CONFIG_BACKUP_PLAINTEXT', 'CONFIG_BACKUP_HOURS', 'CONFIG_BACKUP_KEEP', 'CONFIG_BACKUP_OFFSITE', 'CONFIG_BACKUP_OFFSITE_KEEP',
  'CHECK_INTERVAL_SECONDS', 'COOLIFY_REFRESH_SECONDS', 'CHECK_CONCURRENCY', 'FAILS_BEFORE_RESTART', 'MAX_RESTARTS_PER_HOUR',
  'AUTOFIX', 'AUTO_PIN', 'DATABASE_QUERIES', 'ALLOW_GIT_DEPLOYS', 'DASHBOARD_AUTO_UPDATE', 'DASHBOARD_URL',
  'CLOUDFLARE_PROXIED', 'API_TOKENS', 'PUBLIC_STATUS', 'PUBLIC_STATUS_INSTANCES', 'PUBLIC_STATUS_TITLE',
  'MIGRATION_SOAK_MINUTES', 'MIGRATION_DNS_WAIT_SECONDS', 'SERVER_REFRESH_SECONDS', 'UPDATE_CHECK_HOURS',
  'AUTO_WAKE', 'FUNCTION_INSIGHTS', 'FUNCTION_POLL_SECONDS', 'CODE_HISTORY', 'IMAGES_KEPT', 'UPKEEP_CLEANUP', 'UPKEEP_MIN_AGE_DAYS',
  'LOG_CHECK_SECONDS', 'EXPORT_LIMIT_MINUTES', 'GIT_POLL_SECONDS', 'METRIC_EVERY_SECONDS', 'STORAGE_QUIET_DAYS', 'BACKEND_CONTAINER_TEMPLATE',
  'PROVISION_PAID', 'PROVISION_COOLIFY_KEY_UUID', 'PROVISION_SSH_PUBLIC_KEY', 'PROVISION_MAX_CHARGE', 'PROVISION_WAIT_MINUTES', 'PROVISION_POLL_SECONDS',
  'COST_CURRENCY', 'COST_CPU_CORE_MONTH', 'COST_MEMORY_GB_MONTH', 'COST_MIN_COVERAGE', 'COST_WINDOW_DAYS',
]
export const ENV_SECRETS = [
  'COOLIFY_TOKEN', 'PANEL_PASSWORD', 'INSTANCE_AWS_ACCESS_KEY_ID', 'INSTANCE_AWS_SECRET_ACCESS_KEY', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY',
  'BACKUP_VERIFY_ADMIN_KEY', 'CLOUDFLARE_API_TOKEN', 'GITHUB_TOKEN', 'ALERT_WEBHOOK_URL', 'HEARTBEAT_URL', 'CONFIG_BACKUP_KEY',
  'AUTO_WAKE_SECRET', 'HETZNER_API_TOKEN', 'HOSTINGER_API_TOKEN', 'HOSTINGER_PAYMENT_METHOD_ID',
]
// Variables that let the panel change instances on its own. A recovery starts with them off.
export const ENV_MUTATING = ['AUTOFIX', 'AUTO_PIN', 'ALLOW_GIT_DEPLOYS', 'DASHBOARD_AUTO_UPDATE', 'AUTO_WAKE', 'PROVISION_PAID', 'UPKEEP_CLEANUP']

export function captureEnv(env: Record<string, string | undefined>) {
  const values: Record<string, string> = {}
  for (const name of ENV_VALUES) if (env[name]) values[name] = env[name]!
  const secrets: Record<string, boolean> = {}
  for (const name of ENV_SECRETS) secrets[name] = Boolean(env[name])
  return { values, secrets }
}
