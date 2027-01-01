type StorageInstance = { name: string; compose: string; env: Record<string, string> }

export type S3Config = { endpoint: string; region: string; accessKeyId: string; secretAccessKey: string; buckets: string[]; exports: string }
const BUCKET_VARS = ['EXPORTS', 'SNAPSHOT_IMPORTS', 'MODULES', 'FILES', 'SEARCH'].map((kind) => `S3_STORAGE_${kind}_BUCKET`)

export function instanceStorage(inst: StorageInstance, defaults: Record<string, string | undefined>): S3Config {
  const setting = (key: string) => inst.env[key] ?? inst.compose.match(new RegExp(`${key}=([^\\s'"]+)`))?.[1] ?? defaults[key] ?? ''
  const buckets = BUCKET_VARS.map(setting)
  const config = {
    endpoint: setting('S3_ENDPOINT_URL'),
    region: setting('AWS_REGION') || 'auto',
    accessKeyId: setting('AWS_ACCESS_KEY_ID'),
    secretAccessKey: setting('AWS_SECRET_ACCESS_KEY'),
    buckets,
    exports: buckets[0],
  }
  const unresolved = [...buckets, config.endpoint, config.accessKeyId, config.secretAccessKey].some((value) => !value || value.includes('$'))
  if (unresolved) throw new Error(`Cannot read ${inst.name}'s S3 settings from Coolify. Set INSTANCE_AWS_ACCESS_KEY_ID, INSTANCE_AWS_SECRET_ACCESS_KEY and INSTANCE_S3_ENDPOINT_URL on the panel.`)
  return config
}

export function combinedStorage(instances: Iterable<StorageInstance>, defaults: Record<string, string | undefined>): S3Config {
  const configs = [...instances].flatMap((inst) => {
    try {
      return [instanceStorage(inst, defaults)]
    } catch {
      return []
    }
  })
  if (!configs.length) throw new Error('No instance has readable S3 settings. Set INSTANCE_AWS_* and INSTANCE_S3_ENDPOINT_URL on the panel.')
  return { ...configs[0], buckets: [...new Set(configs.filter((config) => config.endpoint === configs[0].endpoint).flatMap((config) => config.buckets))] }
}

// The R2 keys live once in Coolify team variables, and every instance refers to them.
export const STORAGE_VARS: Record<string, string> = { AWS_ACCESS_KEY_ID: 'R2_ACCESS_KEY_ID', AWS_SECRET_ACCESS_KEY: 'R2_SECRET_ACCESS_KEY', S3_ENDPOINT_URL: 'R2_ENDPOINT_URL' }

export function storageReferences(template: string, team: ReadonlySet<string> | null) {
  const used = Object.entries(STORAGE_VARS).filter(([key]) => template.includes(`\${${key}}`))
  return {
    readable: Boolean(team),
    missing: team ? used.filter(([, shared]) => !team.has(shared)).map(([, shared]) => shared) : [],
    env: Object.fromEntries(used.map(([key, shared]) => [key, `{{team.${shared}}}`])),
  }
}
