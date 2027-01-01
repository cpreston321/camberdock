import type { Bundle } from './bundle'
import { BACKED_UP, ENV_MUTATING, ENV_SECRETS, ENV_VALUES, FILES } from './catalog'
import type { UuidMap } from './restore'

export type Service = { uuid: string; name: string }
export type MapSuggestion = { map: UuidMap; matched: { from: string; to: string; name: string }[]; missing: { uuid: string; name: string }[]; ambiguous: { uuid: string; name: string; candidates: string[] }[] }

// Matches each old instance to a new Coolify service by exact name. Anything unclear is left for a person.
export function suggestMap(bundle: Bundle, services: Service[]): MapSuggestion {
  const byName = new Map<string, string[]>()
  for (const service of services) byName.set(service.name, [...(byName.get(service.name) ?? []), service.uuid])
  const result: MapSuggestion = { map: {}, matched: [], missing: [], ambiguous: [] }
  const taken = new Set<string>()
  for (const entry of bundle.fleet) {
    const candidates = byName.get(entry.name) ?? []
    if (candidates.length === 1 && !taken.has(candidates[0])) {
      taken.add(candidates[0])
      result.map[entry.uuid] = candidates[0]
      result.matched.push({ from: entry.uuid, to: candidates[0], name: entry.name })
    } else if (candidates.length > 1) result.ambiguous.push({ uuid: entry.uuid, name: entry.name, candidates })
    else result.missing.push({ uuid: entry.uuid, name: entry.name })
  }
  return result
}

export async function coolifyServices(baseUrl: string, token: string, fetcher: typeof fetch = fetch): Promise<Service[]> {
  const res = await fetcher(`${baseUrl.replace(/\/$/, '')}/api/v1/services`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`Coolify answered ${res.status} when listing services`)
  const list = (await res.json()) as any[]
  return (Array.isArray(list) ? list : []).filter((row) => row?.uuid && row?.name).map((row) => ({ uuid: String(row.uuid), name: String(row.name) }))
}

// A starting .env for the replacement panel. Recorded values are filled in, secrets are left blank for the
// person to fetch from where they keep them, and anything that changes instances on its own starts off.
export function envTemplate(bundle: Bundle): string {
  const lines = [`# Camberdock recovery. Made from the configuration backup of ${new Date(bundle.createdAt).toISOString()}.`, '# Fill in every blank secret before starting the panel. Restrict this file to the operator.', '']
  lines.push('# Secrets: never stored in a backup. Fetch them from your password manager.')
  for (const name of ENV_SECRETS) if (bundle.env.secrets[name]) lines.push(`${name}=`)
  lines.push('', '# Recorded settings')
  for (const name of ENV_VALUES) {
    const value = bundle.env.values[name]
    if (value === undefined) continue
    if (ENV_MUTATING.includes(name) && (value === 'true' || value === 'execute')) lines.push(`# Was ${value}. Set it back once the fleet checks out.`, `${name}=${value === 'execute' ? 'preview' : 'false'}`)
    else lines.push(`${name}=${/[\s#"']/.test(value) ? JSON.stringify(value) : value}`)
  }
  return `${lines.join('\n')}\n`
}

const when = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'

// The ordered steps to bring the fleet back on a new server, written for the person doing it.
export function recoveryGuide(bundle: Bundle, file: string): string {
  const servers = Object.keys(JSON.parse(bundle.files['servers.json']?.content ?? '{}'))
  const apps = JSON.parse(bundle.files['applications.json']?.content ?? '{"applications":[]}').applications ?? []
  const backups = new Map(bundle.backups.map((entry) => [entry.uuid, entry]))
  const offsiteOn = Boolean(bundle.env.values.BACKUP_S3_BUCKET)
  const absent = bundle.left.filter((entry) => BACKED_UP.includes(entry.name))
  const out: string[] = []
  const step = (title: string, ...body: string[]) => out.push(`## ${out.filter((line) => line.startsWith('## ')).length + 1}. ${title}`, '', ...body, '')
  out.push(`# Fleet recovery from ${file}`, '', `Backup made ${when(bundle.createdAt)} by Camberdock ${bundle.panelVersion}. It names ${bundle.fleet.length} instance(s).`, '')

  step('Prepare the replacement server',
    'Install Coolify, add the server and create the `coolify` network. Point DNS at the new server only after the instances answer.',
    ...(servers.length ? [`The old panel had settings for ${servers.length} server(s). Coolify gives a new server a new uuid, so set their capacity again under Servers.`] : []))
  step('Write the panel environment',
    `Run \`bun server/cli/config-backup.ts env ${file} > camberdock.env\`. It fills in recorded settings and leaves these secrets blank:`,
    ...ENV_SECRETS.filter((name) => bundle.env.secrets[name]).map((name) => `- \`${name}\``),
    '', 'Automation that changes instances on its own starts off. Do not start the panel yet.')
  step('Recreate the instances in Coolify',
    'Create each instance with the same name, so the map in the next step can find it. Use the same image tag and domains:',
    ...bundle.fleet.map((entry) => `- **${entry.name}** (was \`${entry.uuid}\`)${entry.tag ? `, tag \`${entry.tag}\`` : ''}${entry.url ? `, ${entry.url}` : ''}${entry.domains?.length ? `, also at ${entry.domains.join(', ')}` : ''}${entry.stopped ? '. It was stopped; recreate it only if you still need it.' : ''}`),
    ...(apps.length ? ['', `${apps.length} application(s) group these instances. Their settings come back with the restore.`] : []))
  step('Map old instances to new ones',
    `With \`COOLIFY_API_URL\` and \`COOLIFY_TOKEN\` set, run \`bun server/cli/config-backup.ts map ${file} --out map.json\`. Check every pair it lists. Add any it could not match by hand: \`{ "<old uuid>": "<new uuid>" }\`.`)
  step('Restore the configuration with the panel stopped',
    `Run \`bun server/cli/config-backup.ts restore ${file} --map map.json\` and read the plan. Then run it again with \`--apply\`.`,
    'Nothing that was running or queued comes back. Scheduled runs whose time has passed are dropped. Automatic upgrades, restarts, resizing, storage cleanup, fixes, git deploys and previews stay off.',
    ...(absent.length ? ['', 'Not in this backup, so set these up again:', ...absent.map((entry) => `- \`${entry.name}\`: ${FILES[entry.name].label}. ${entry.why}`)] : []))
  step('Start the panel and bring back the data',
    offsiteOn
      ? 'Start the panel and open Protection. Under off-site recovery, restore each instance from its folder in the bucket into the new instance. Every restore is checked against its checksum and compared table by table.'
      : 'Off-site backups were not set up, so instance data only exists where the old server kept it. Copy `/data/backups/<old uuid>/` from it if you can, then restore from the Backups tab.',
    ...bundle.fleet.map((entry) => {
      const newest = backups.get(entry.uuid)
      if (!newest) return `- **${entry.name}**: no checked backup was recorded. Look in the bucket folder \`${entry.uuid}/\`.`
      return `- **${entry.name}**: folder \`${entry.uuid}/\`, newest checked backup \`${newest.name}\` from ${when(newest.createdAt)}${newest.offsite ? ', copied off-site' : ', **not** copied off-site'}${newest.restoreTested ? ', restore tested' : ''}. sha256 \`${newest.sha256.slice(0, 16)}…\``
    }))
  step('Check the fleet, then resume automation',
    'Wait for every instance to show healthy, deploy functions and set their environment variables (a backup does not hold them), and check the status page and alerts.',
    'Then stop the panel, run `bun server/cli/config-backup.ts resume`, set the variables noted in the environment file back, and start it again. Or turn each automation back on under Automation.')
  return out.join('\n')
}
