import type { Instance } from './api'

export type Preferences = { favorite: boolean; tags: string[]; coolify?: string; dns?: string }

export function safeLink(raw?: string | null) {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return ''
    return url.href
  } catch { return '' }
}

export function clientEnv(instance: Pick<Instance, 'url'>, framework: 'next' | 'expo' | 'vite') {
  const url = safeLink(instance.url)
  if (!url) throw new Error('Set a public HTTPS backend address first.')
  const prefix = { next: 'NEXT_PUBLIC', expo: 'EXPO_PUBLIC', vite: 'VITE' }[framework]
  return prefix + '_CONVEX_URL=' + new URL(url).origin + '\n'
}

export function publicConfig(instance: Instance) {
  const {backendMemory, backendCpus, postgresMemory, postgresCpus} = instance.limits
  return {
    version: 1,
    name: instance.name,
    apiHost: safeLink(instance.url) ? new URL(instance.url!).hostname : null,
    siteHost: safeLink(instance.siteUrl) ? new URL(instance.siteUrl!).hostname : null,
    tag: instance.tag,
    limits: {backendMemory, backendCpus, postgresMemory, postgresCpus},
    sizing: instance.sizing?.mode ?? 'off',
  }
}
