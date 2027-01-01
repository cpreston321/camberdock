const env = (key: string, fallback = '') => process.env[key] || fallback

function minutes(value: string) {
  const list = value.split(',').map((part) => Number(part.trim()))
  if (!list.length || list.some((n) => !Number.isFinite(n) || n <= 0)) throw new Error('BACKUP_RETRY_MINUTES is a comma-separated list of minutes, like 15,60,240')
  return list.map((n) => n * 60_000)
}

export const protection = {
  retryDelays: minutes(env('BACKUP_RETRY_MINUTES', '15,60,240')),
  maxAgeHours: Number(env('BACKUP_MAX_AGE_HOURS', '26')),
  // A disposable Convex backend that restore tests may overwrite. Never one of the fleet.
  verifyUrl: env('BACKUP_VERIFY_URL').replace(/\/$/, ''),
  verifyAdminKey: env('BACKUP_VERIFY_ADMIN_KEY'),
  verifyEveryDays: Number(env('BACKUP_VERIFY_EVERY_DAYS', '7')),
  planMinutes: Number(env('RECOVERY_PLAN_MINUTES', '60')),
}
if (!(protection.maxAgeHours > 0)) throw new Error('BACKUP_MAX_AGE_HOURS must be a positive number of hours')
if (Boolean(protection.verifyUrl) !== Boolean(protection.verifyAdminKey)) throw new Error('Set both BACKUP_VERIFY_URL and BACKUP_VERIFY_ADMIN_KEY, or neither')
if (!(protection.verifyEveryDays >= 0)) throw new Error('BACKUP_VERIFY_EVERY_DAYS must be 0 or more')
if (!(protection.planMinutes > 0)) throw new Error('RECOVERY_PLAN_MINUTES must be positive')
