import { readFileSync } from 'node:fs'
import { cfg } from '../config'
import { coolify } from '../providers/coolify'
import { storageReferences, STORAGE_VARS } from '../../storage'

export function readTemplate() {
  const template = readFileSync(cfg.template, 'utf8')
  if (cfg.storage === 'local') {
    if (/S3_STORAGE_|AWS_ACCESS_KEY_ID|S3_ENDPOINT_URL/.test(template) || !template.includes('convex-data:/convex/data'))
      throw new Error('Local storage requires a dedicated /convex/data volume and no S3 settings')
  } else if (!Object.keys(STORAGE_VARS).every(key => template.includes('${' + key + '}'))) {
    throw new Error('Object storage template is missing credential references')
  }
  return template
}

export async function teamStorage() {
  const template = readTemplate()
  if (cfg.storage === 'local') return { readable: true, missing: [], env: {} as Record<string, string> }
  const team = await coolify<{key: string; value?: string | null}[]>('GET', '/team/envs').then((rows) => new Set(rows.filter(row => row.value === undefined || row.value?.trim()).map(row => row.key)), () => null)
  return storageReferences(template, team)
}
