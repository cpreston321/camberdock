import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveFile } from '../server/services/save'
import { blockingJob, clashingJob, MAX_JOBS } from '../shared/jobs'

const running = (...scope: string[]) => ({ status: 'running', scope })

test('jobs clash when they share an instance or either needs the whole fleet', () => {
  expect(clashingJob([running('a')], ['b'])).toBeUndefined()
  expect(clashingJob([running('a')], ['a', 'b'])).toBeDefined()
  expect(clashingJob([running('a')])).toBeDefined()
  expect(clashingJob([{ status: 'running' }], ['a'])).toBeDefined()
  expect(clashingJob([{ status: 'done' }], ['a'])).toBeUndefined()
})

test('only so many run side by side, however unrelated', () => {
  const jobs = Array.from({ length: MAX_JOBS }, (_, n) => running(`i${n}`))
  expect(blockingJob(jobs.slice(1), ['z'])).toBeUndefined()
  expect(blockingJob(jobs, ['z'])).toBeDefined()
  expect(clashingJob(jobs, ['z'])).toBeUndefined()
})

test('saves of one file land whole and in order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'save-'))
  try {
    const file = join(dir, 'state.json')
    await Promise.all(Array.from({ length: 30 }, (_, n) => saveFile(file, JSON.stringify({ n, pad: 'x'.repeat((30 - n) * 5000) }))))
    expect(JSON.parse(await readFile(file, 'utf8')).n).toBe(29)
    expect(await readdir(dir)).toEqual(['state.json'])
    await expect(saveFile(join(dir, 'missing', 'x'), '1')).rejects.toThrow()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
