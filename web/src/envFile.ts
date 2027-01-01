export type Framework = 'vite' | 'next' | 'expo'
const prefixes = { vite: 'VITE', next: 'NEXT_PUBLIC', expo: 'EXPO_PUBLIC' }

export function clientVariables(framework: Framework, url: string, site?: string | null): [string, string][] {
  const prefix = prefixes[framework]
  const rows: [string, string][] = [[`${prefix}_CONVEX_URL`, url]]
  if (site) rows.push([`${prefix}_CONVEX_SITE_URL`, site])
  return rows
}

export function envFile(framework: Framework, url: string, site?: string | null, key?: string) {
  const rows = clientVariables(framework, url, site)
  if (key !== undefined) rows.push(['CONVEX_SELF_HOSTED_URL', url], ['CONVEX_SELF_HOSTED_ADMIN_KEY', key])
  return rows.map(([name, value]) => {
    if (!value || /[\s#$"'\x60\\\0]/.test(value)) throw new Error(`Cannot safely export ${name}. Check its value.`)
    return `${name}=${value}\n`
  }).join('')
}
