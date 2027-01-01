import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { followExport } from '../server/backup/download'
import { type Download, downloadText, type WorkJob } from '../shared/work'
import { fakeTools, fakeWorld, jobById, removeTempDirs, startPanel, tempDir, touch } from './panel-harness'

afterAll(removeTempDirs)

describe('following an export', () => {
  const setup = async (expected?: number) => {
    const file = join(await tempDir(), 'a.part.zip')
    const lines: string[] = []
    const shown: (Download | undefined)[] = []
    let time = 0
    const follow = followExport({ file, expected, log: (line) => lines.push(line), show: (download) => shown.push(download), now: () => time })
    const at = async (minutes: number, size?: number) => {
      time = minutes * 60_000
      if (size !== undefined) await writeFile(file, new Uint8Array(size))
      await follow.look()
    }
    return { follow, lines, shown, at }
  }

  test('says Convex is still making it only while there is no file, and only once', async () => {
    const { follow, lines, shown, at } = await setup()
    await at(2)
    expect(lines).toEqual([])
    await at(3)
    await at(4)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('still making the export')
    expect(follow.downloading()).toBe(false)
    expect(shown).toEqual([])
    follow.stop()
  })

  test('a slow download that keeps moving is never called stuck', async () => {
    const { follow, lines, shown, at } = await setup(1000)
    for (let minute = 1; minute <= 9; minute++) await at(minute, minute * 100)
    expect(lines).toEqual([])
    expect(shown.at(-1)).toEqual({ bytes: 900, expected: 1000 })
    follow.stop()
    expect(shown.at(-1)).toBeUndefined()
  })

  test('one that stops moving is said once, and again when it moves', async () => {
    const { follow, lines, shown, at } = await setup(130_000)
    await at(1, 106_000)
    await at(2.9)
    expect(lines).toEqual([])
    await at(3)
    await at(5)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('has not moved for 2 minutes')
    expect(shown.at(-1)).toEqual({ bytes: 106_000, expected: 130_000, stalled: true })
    await at(6, 107_000)
    expect(lines[1]).toBe('The download is moving again.')
    expect(shown.at(-1)).toEqual({ bytes: 107_000, expected: 130_000 })
    follow.stop()
  })

  test('one larger than the last drops the size it no longer matches', async () => {
    const { follow, shown, at } = await setup(1000)
    await at(1, 1500)
    expect(shown.at(-1)).toEqual({ bytes: 1500 })
    follow.stop()
  })
})

test('a download in words', () => {
  const job = (download?: Download, status = 'running'): WorkJob => ({ id: 1, kind: 'Backup', target: 'shop', status, startedAt: 0, download })
  expect(downloadText(job())).toBeNull()
  expect(downloadText(job({ bytes: 106_102_784, expected: 129_754_071 }))).toBe('Downloading 106 of about 130 MB')
  expect(downloadText(job({ bytes: 2_340_000 }))).toBe('Downloading 2.3 MB')
  expect(downloadText(job({ bytes: 106e6, stalled: true }))).toBe('Download stalled at 106 MB')
  expect(downloadText(job({ bytes: 106e6 }, 'done'))).toBeNull()
})

describe('on the panel', () => {
  const world = fakeWorld()
  let panel: Awaited<ReturnType<typeof startPanel>>
  let tools: Awaited<ReturnType<typeof fakeTools>>
  beforeAll(async () => {
    world.addService('svc1', 'alpha')
    tools = await fakeTools()
    panel = await startPanel(world, tools.env)
    await panel.until((state) => state.instances[0]?.health.ok)
  })
  afterAll(async () => void (await panel.stop(), world.server.stop(true)))

  test('a running backup shows its download against the last one, and a finished one does not', async () => {
    const start = async () => (await panel.api('POST', '/instances/svc1/backups')).body.job as number
    await jobById(panel, await start())
    const [{ size }] = (await panel.api('GET', '/instances/svc1/backups')).body as any[]
    await touch(join(tools.dir, 'export-hang'))
    const id = await start()
    const of = (state: any) => state.jobs.find((job: any) => job.id === id)
    const state = await panel.until((next) => Boolean(of(next)?.download))
    expect(of(state).download).toEqual({ bytes: 'partial\n'.length, expected: size })
    await rm(join(tools.dir, 'export-hang'))
    const done = await jobById(panel, id)
    expect(done.status).toBe('failed')
    expect(done).not.toHaveProperty('download')
  })
})
