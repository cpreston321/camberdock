import { S3Client } from 'bun'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { backupName, collect, decodeBundle, describe, encodeBundle, type Opened } from '../config-backup/bundle'
import { ConfigCryptoError, keyProblem } from '../config-backup/crypto'
import { coolifyServices, envTemplate, recoveryGuide, suggestMap } from '../config-backup/recovery'
import { applyRestore, existingFiles, panelAlive, parseMap, planRestore, resumeAutomation } from '../config-backup/restore'
import { offsiteBackups, s3Store } from '../config-backup/scheduler'

const USAGE = `config-backup <command>

Backups of the panel's configuration and automation policies. The key comes from
CONFIG_BACKUP_KEY or --key-file, never from the command line.

  export [--out <file>]                Back up DATA_DIR now and verify the file
  verify <file>                        Decrypt and check every file in a backup
  inspect <file>                       What a backup holds: names and counts, no contents
  offsite list                         Configuration backups in BACKUP_S3_BUCKET
  offsite fetch <name|latest> [--out]  Download one and verify it
  env <file>                           A starting .env for a replacement panel, secrets blank
  guide <file>                         Step-by-step fleet recovery on a replacement server
  map <file> [--out map.json]          Match old instances to new Coolify services by name
  restore <file> [--map map.json] [--skip-tokens] [--apply]
                                       Show the restore plan; --apply writes it (panel stopped)
  resume                               Turn automation held by a restore back on (panel stopped)

Options: --data-dir <dir> (default: $DATA_DIR or ./data), --key-file <file>, --json, --force`

const { values: flags, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    'data-dir': { type: 'string' }, 'key-file': { type: 'string' }, out: { type: 'string' }, map: { type: 'string' },
    apply: { type: 'boolean' }, force: { type: 'boolean' }, 'skip-tokens': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  },
})
const [command, ...rest] = positionals
const dataDir = resolve(flags['data-dir'] ?? process.env.DATA_DIR ?? './data')
const when = (at: number) => new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
const fail = (message: string): never => {
  throw new Error(message)
}

async function key() {
  if (!flags['key-file'] && process.env.CONFIG_BACKUP_PLAINTEXT === 'true') return null
  const value = flags['key-file'] ? (await readFile(flags['key-file'], 'utf8')).replace(/\r?\n$/, '') : process.env.CONFIG_BACKUP_KEY ?? ''
  const problem = keyProblem(value)
  if (problem) fail(flags['key-file'] ? problem.replace('CONFIG_BACKUP_KEY', 'The key file') : problem)
  return value
}

async function openFile(file: string | undefined): Promise<Opened> {
  if (!file) fail('Give the backup file. Run with --help for usage.')
  const opened = decodeBundle(await readFile(file!), await key())
  if (opened.problems.length) fail(`${file} failed its checks:\n- ${opened.problems.join('\n- ')}`)
  return opened
}

function offsite() {
  const env = process.env
  const endpoint = env.BACKUP_S3_ENDPOINT_URL || env.INSTANCE_S3_ENDPOINT_URL
  const accessKeyId = env.BACKUP_S3_ACCESS_KEY_ID || env.INSTANCE_AWS_ACCESS_KEY_ID
  const secretAccessKey = env.BACKUP_S3_SECRET_ACCESS_KEY || env.INSTANCE_AWS_SECRET_ACCESS_KEY
  if (!env.BACKUP_S3_BUCKET || !endpoint || !accessKeyId || !secretAccessKey) fail('Set BACKUP_S3_BUCKET, BACKUP_S3_ENDPOINT_URL, BACKUP_S3_ACCESS_KEY_ID and BACKUP_S3_SECRET_ACCESS_KEY')
  return s3Store(new S3Client({ endpoint, accessKeyId, secretAccessKey, bucket: env.BACKUP_S3_BUCKET, region: 'auto' }) as any)
}

async function main() {
  if (!command || flags.help) return console.log(USAGE)

  if (command === 'export') {
    const bundle = await collect({ dataDir, env: process.env })
    const sealed = encodeBundle(bundle, await key())
    const out = resolve(flags.out ?? join(dataDir, 'config-backups', backupName(bundle.createdAt)))
    await mkdir(dirname(out), { recursive: true, mode: 0o700 })
    await writeFile(out, sealed, { mode: 0o600 })
    const check = decodeBundle(await readFile(out), await key())
    if (check.problems.length) fail(`Written, but it did not read back: ${check.problems.join('; ')}`)
    for (const entry of bundle.left) console.error(`Left out ${entry.name}: ${entry.why}`)
    console.error(`Backed up ${Object.keys(bundle.files).length} file(s) and ${bundle.fleet.length} instance(s). Verified by reading it back.`)
    return console.log(out)
  }

  if (command === 'verify' || command === 'inspect') {
    const { bundle } = await openFile(rest[0])
    const summary = describe(bundle)
    if (flags.json || command === 'inspect') return console.log(JSON.stringify(summary, null, 2))
    return console.log(`OK: made ${when(bundle.createdAt)}, ${summary.files.length} file(s), ${summary.instances} instance(s). Every file matches its checksum.`)
  }

  if (command === 'offsite') {
    const store = offsite()
    const keys = await offsiteBackups(store)
    const names = keys.map((key) => key.slice(key.indexOf('/') + 1))
    if (rest[0] === 'list') return console.log(names.length ? names.join('\n') : 'No configuration backups in the bucket.')
    if (rest[0] === 'fetch') {
      const name = rest[1] === 'latest' ? names[0] : rest[1]
      if (!name || !names.includes(name)) fail(rest[1] === 'latest' ? 'The bucket holds no configuration backup' : `No configuration backup named ${rest[1]} in the bucket`)
      const bytes = await store.read(keys[names.indexOf(name)]!)
      const out = resolve(flags.out ?? name)
      await writeFile(out, bytes, { mode: 0o600 })
      const check = decodeBundle(bytes, await key())
      if (check.problems.length) fail(`Downloaded to ${out}, but it failed its checks: ${check.problems.join('; ')}`)
      console.error(`Downloaded and checked ${name}, made ${when(check.bundle.createdAt)}.`)
      return console.log(out)
    }
    fail('Use offsite list or offsite fetch <name|latest>')
  }

  if (command === 'env') return process.stdout.write(envTemplate((await openFile(rest[0])).bundle))
  if (command === 'guide') return console.log(recoveryGuide((await openFile(rest[0])).bundle, basename(rest[0])))

  if (command === 'map') {
    const { bundle } = await openFile(rest[0])
    const url = process.env.COOLIFY_API_URL || fail('Set COOLIFY_API_URL to the new Coolify')
    const token = process.env.COOLIFY_TOKEN || fail('Set COOLIFY_TOKEN for the new Coolify')
    const suggestion = suggestMap(bundle, await coolifyServices(url, token))
    for (const pair of suggestion.matched) console.error(`${pair.name}: ${pair.from} → ${pair.to}`)
    for (const entry of suggestion.ambiguous) console.error(`${entry.name}: several services share this name (${entry.candidates.join(', ')}). Add the right one by hand.`)
    for (const entry of suggestion.missing) console.error(`${entry.name}: no service with this name yet. Create it, or leave it out on purpose.`)
    const text = JSON.stringify(suggestion.map, null, 2)
    if (flags.out) await writeFile(flags.out, `${text}\n`)
    return console.log(flags.out ? resolve(flags.out) : text)
  }

  if (command === 'restore') {
    const { bundle } = await openFile(rest[0])
    const map = flags.map ? parseMap(JSON.parse(await readFile(flags.map, 'utf8'))) : {}
    const plan = planRestore(bundle, { map, existing: await existingFiles(dataDir, bundle), skipTokens: flags['skip-tokens'] })
    const { contents: _, ...visible } = plan
    if (flags.json) console.log(JSON.stringify(visible, null, 2))
    else {
      console.log(`Restore of the configuration from ${when(bundle.createdAt)} into ${dataDir}\n`)
      console.log('Writes:')
      for (const entry of plan.write) console.log(`  ${entry.name}  ${entry.label}${entry.replaces ? ' (the current file is kept in pre-restore-*)' : ''}`)
      if (plan.moveAside.length) console.log('Moves aside, so nothing resumes:'), plan.moveAside.forEach((entry) => console.log(`  ${entry.name}  ${entry.why}`))
      if (plan.held.length) console.log('Held until you resume automation:'), plan.held.forEach((line) => console.log(`  ${line}`))
      if (plan.dropped.length) console.log('Dropped:'), plan.dropped.forEach((line) => console.log(`  ${line}`))
      const moved = Object.entries(plan.record.map).filter(([from, to]) => from !== to).length
      if (moved) console.log(`Maps ${moved} instance uuid(s) to their replacements.`)
      for (const warning of plan.warnings) console.log(`Warning: ${warning}`)
      for (const entry of plan.unmapped) console.log(`  not mapped: ${entry.name} (${entry.uuid})`)
    }
    if (!flags.apply) {
      if (await panelAlive(dataDir)) console.error('\nThe panel is running on this data directory. Stop it before applying.')
      return console.error('\nNothing was written. Run again with --apply to restore.')
    }
    const record = await applyRestore(dataDir, plan, { force: flags.force })
    console.error(`\nRestored.${record.aside ? ` Replaced files are in ${join(dataDir, record.aside)}.` : ''} Start the panel, check the fleet, then run resume.`)
    return
  }

  if (command === 'resume') {
    const { resumed, kept } = await resumeAutomation(dataDir, { force: flags.force })
    console.log(resumed.length ? `Turned back on: ${resumed.join(', ')}` : 'Nothing was held.')
    if (kept.length) console.log(`Left as you changed them since the restore: ${kept.join(', ')}`)
    return
  }

  fail(`Unknown command ${command}. Run with --help for usage.`)
}

main().catch((error: Error) => {
  console.error(error instanceof ConfigCryptoError || !process.env.DEBUG ? error.message : error.stack)
  process.exit(1)
})
