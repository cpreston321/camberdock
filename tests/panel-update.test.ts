import { afterAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpdates, NOTES_LABEL } from '../server/updates'
import { isNewer, readNotes } from '../shared/panel-update'

const dirs: string[] = []
afterAll(() => Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))))
const CHANGELOG = `# Changelog

## Unreleased

- Not yet.

## 0.4.0

- **Faster backups**: several run \`side by side\`. See [docs](docs/x.md).
- Pages keep their place. Going back is instant.

## 0.3.0

- Old.
`

async function world(options: { follow?: string; helper?: boolean; changelog?: string; hour?: number; busy?: string | null } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'update-'))
  dirs.push(root)
  const [dataDir, inDir, outDir] = ['data', 'in', 'out'].map((name) => join(root, name))
  for (const dir of [dataDir, inDir, outDir]) await mkdir(dir)
  if (options.helper !== false) await writeFile(join(outDir, 'helper'), '1')
  await writeFile(join(root, 'CHANGELOG.md'), CHANGELOG)
  const state = { now: Date.UTC(2026, 11, 24, options.hour ?? 12), busy: options.busy ?? null, version: '0.4.0', changelog: options.changelog ?? CHANGELOG, events: [] as string[], down: false }
  const registry = async (input: any) => {
    const path = new URL(String(input)).pathname
    if (state.down) return new Response('no', { status: 503 })
    if (path === '/token') return Response.json({ token: 't' })
    if (path.endsWith('/manifests/latest')) return Response.json({ manifests: [{ digest: 'sha256:x', platform: { architecture: process.arch === 'arm64' ? 'arm64' : 'amd64' } }] })
    if (path.endsWith('/manifests/sha256:x')) return Response.json({ config: { digest: 'sha256:c' } })
    return Response.json({ created: '2026-12-22T00:00:00Z', config: { Labels: { 'org.opencontainers.image.version': state.version, [NOTES_LABEL]: Buffer.from(state.changelog).toString('base64') } } })
  }
  const start = async (version: string) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ version }))
    const updates = createUpdates({
      dataDir, root, inDir, outDir, follow: options.follow ?? 'ghcr.io/acme/camberdock:latest', registryUrl: 'https://ghcr.test', quietHour: () => 4, busy: () => state.busy,
      record: (_, text) => state.events.push(text), save: (path, text) => writeFile(path, text), changed: () => {}, fetcher: registry as typeof fetch, now: () => state.now,
    })
    await updates.begin()
    return updates
  }
  const asked = async () => {
    const word = await readFile(join(inDir, 'request'), 'utf8').catch(() => '')
    await rm(join(inDir, 'request'), { force: true })
    return word
  }
  const tell = (status: string, version: string, reason = '') => writeFile(join(outDir, 'status.json'), JSON.stringify({ state: status, version, reason, at: Math.floor(state.now / 1000) }))
  return { state, start, asked, tell }
}

test('orders versions, prereleases before their release', () => {
  const ascending = ['0.3.0-beta.1', '0.3.0-beta.2', '0.3.0-beta.10', '0.3.0', '0.3.1', '0.10.0', '1.0.0']
  for (let i = 1; i < ascending.length; i++) {
    expect(isNewer(ascending[i], ascending[i - 1])).toBe(true)
    expect(isNewer(ascending[i - 1], ascending[i])).toBe(false)
  }
  expect(isNewer('0.3.0', '0.3.0')).toBe(false)
  expect(isNewer('latest', '0.3.0')).toBe(false)
})

test('reads one release from the changelog', () => {
  expect(readNotes(CHANGELOG, '0.4.0')).toEqual({ notes: [{ title: 'Faster backups', text: 'several run side by side.' }, { title: 'Pages keep their place', text: 'Going back is instant.' }], before: [] })
  expect(readNotes('## 0.5.0\n\n### Before you update\n\n- Set `X` first.\n\n### New\n\n- **Y**: z.', '0.5.0')).toEqual({ notes: [{ title: 'Y', text: 'z.' }], before: ['Set X first.'] })
  expect(readNotes(CHANGELOG, '9.9.9')).toEqual({ notes: [], before: [] })
})

describe('updating by itself', () => {
  test('downloads first, waits for the quiet hour and for jobs, then switches once', async () => {
    const { state, start, asked, tell } = await world()
    const updates = await start('0.3.0')
    await updates.tick()
    expect(updates.view()).toMatchObject({ phase: 'available', next: { version: '0.4.0' } })
    expect(await asked()).toBe('download')
    await updates.tick()
    expect(await asked()).toBe('')
    await tell('downloaded', '0.4.0')
    await updates.tick()
    expect(updates.view().phase).toBe('ready')
    expect(await asked()).toBe('')
    state.now = Date.UTC(2026, 11, 25, 4, 1)
    state.busy = 'Backup of alpha is running.'
    await updates.tick()
    expect(await asked()).toBe('')
    state.busy = null
    await updates.tick()
    expect(await asked()).toBe('switch')
    expect(updates.switching()).toBe(true)
    state.now += 60_000
    await updates.tick()
    expect(await asked()).toBe('')
  })

  test('shows what arrived after the switch, until it is seen', async () => {
    const { start, tell } = await world()
    await start('0.3.0')
    await tell('done', '0.4.0')
    const updates = await start('0.4.0')
    expect(updates.view()).toMatchObject({ phase: 'none', arrived: { from: '0.3.0', notes: [{ title: 'Faster backups' }, {}] } })
    await updates.handle('POST', 'seen', {})
    expect((await start('0.4.0')).view().arrived).toBeNull()
  })

  test('does not try a version again that failed here, but a person can', async () => {
    const { state, start, asked, tell } = await world({ hour: 4 })
    await tell('downloaded', '0.4.0')
    const first = await start('0.3.0')
    await first.tick()
    expect(await asked()).toBe('switch')
    state.now += 90_000
    await tell('failed', '0.4.0', 'It did not start.')
    const again = await start('0.3.0')
    await again.tick()
    expect(again.view()).toMatchObject({ phase: 'failed', problem: 'It did not start.', arrived: null })
    expect(await asked()).toBe('')
    expect(state.events.filter((text) => text.includes('did not start'))).toHaveLength(1)
    // A refused try leaves the version marked, so the clock does not pick it up later.
    state.busy = 'Backup of alpha is running.'
    await expect(again.handle('POST', 'start', {})).rejects.toThrow('can start when it is done')
    state.busy = null
    expect(again.view().phase).toBe('failed')
    await again.tick()
    expect(await asked()).toBe('')
    await again.handle('POST', 'start', {})
    expect(await asked()).toBe('switch')
    // The next release is a new chance.
    await tell('failed', '0.4.0')
    state.version = '0.4.1'
    const later = await start('0.3.0')
    await later.tick()
    expect(later.view()).toMatchObject({ phase: 'available', next: { version: '0.4.1' } })
  })

  test('never installs a release by itself that needs reading first', async () => {
    const { start, asked, tell } = await world({ hour: 4, changelog: '## 0.4.0\n\n### Before you update\n\n- Set X.' })
    await tell('downloaded', '0.4.0')
    const updates = await start('0.3.0')
    await updates.tick()
    expect(updates.view().next?.before).toEqual(['Set X.'])
    expect(await asked()).toBe('')
  })

  test('off, skipped, pinned or without its helper, it leaves the panel alone', async () => {
    const off = await world({ hour: 4 })
    await off.tell('downloaded', '0.4.0')
    const updates = await off.start('0.3.0')
    await updates.handle('POST', 'auto', { on: false })
    await updates.tick()
    expect(await off.asked()).toBe('')
    await updates.handle('POST', 'skip', {})
    expect(updates.view()).toMatchObject({ next: null, phase: 'none' })
    const pinned = await world({ hour: 4, follow: '' })
    const quiet = await pinned.start('0.3.0')
    await quiet.tick()
    expect(quiet.view()).toMatchObject({ next: null, helper: false })
    const bare = await world({ hour: 4, helper: false })
    const manual = await bare.start('0.3.0')
    await manual.tick()
    expect(manual.view()).toMatchObject({ helper: false, next: { version: '0.4.0' } })
    expect(await bare.asked()).toBe('')
    await expect(manual.handle('POST', 'start', {})).rejects.toThrow('sudo camberdock update')
  })

  test('a registry that is down changes nothing, and a failed download is not a failed version', async () => {
    const { state, start, tell } = await world()
    state.down = true
    const updates = await start('0.3.0')
    await updates.tick()
    expect(updates.view()).toMatchObject({ next: null, phase: 'none' })
    state.down = false
    await updates.handle('POST', 'check', {})
    await updates.handle('POST', 'start', {})
    state.now += 60_000
    await tell('unavailable', '', 'The new version could not be downloaded.')
    await updates.tick()
    expect(updates.view()).toMatchObject({ phase: 'available', problem: 'The new version could not be downloaded.' })
  })
})

test('the image label holds the same section the panel reads, also under a "v" heading', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'release-notes-'))
  try {
    for (const file of ['scripts/release-notes.ts', 'shared/panel-update.ts']) await Bun.write(join(dir, file), Bun.file(join(import.meta.dir, '..', file)))
    await Bun.write(join(dir, 'package.json'), '{"version":"0.4.0"}')
    await Bun.write(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## v0.4.0\n\n### Before you update\n\n- Set `X` first.\n\n- **Y**: z.\n\n## v0.3.0\n\n- Old.\n')
    const proc = Bun.spawn(['bun', 'scripts/release-notes.ts'], { cwd: dir, stdout: 'pipe' })
    const label = Buffer.from(await new Response(proc.stdout).text(), 'base64').toString()
    expect(readNotes(label, '0.4.0').before).toEqual(['Set X first.', 'Y: z.'])
    expect(label).not.toContain('Old')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
