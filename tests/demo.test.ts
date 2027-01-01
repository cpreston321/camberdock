import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDemo } from '../server/demo/fleet'
import { startServer } from './spawn'

const root = join(import.meta.dir, '..')
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('simulated fleet', () => {
  const realFetch = globalThis.fetch
  const outbound: string[] = []
  const demo = createDemo({ stepMs: 1 })
  beforeAll(() => {
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
      outbound.push(String(input instanceof Request ? input.url : input))
      throw new Error('The demo must not call out')
    }, { preconnect: () => {} }) as typeof fetch
  })
  afterAll(() => {
    globalThis.fetch = realFetch
    demo.stop()
  })
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await demo.handle(new Request(`http://demo/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))
    return { status: res.status, body: (await res.json().catch(() => null)) as any }
  }
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await sleep(5)
    expect(check()).toBe(true)
  }

  test('answers sign-in as demo mode, with a full fleet state', async () => {
    expect((await call('GET', '/auth')).body).toEqual({ mode: 'demo' })
    const state = (await call('GET', '/state')).body
    expect(state.demo).toBe(true)
    expect(state.instances.map((i: any) => i.name)).toEqual(['Atlas', 'Field notes', 'Harbor', 'Northwind', 'Relay', 'Studio'])
    for (const inst of state.instances) {
      expect(inst.url).toEndWith('.demo.invalid')
      for (const key of ['uuid', 'health', 'history', 'issues', 'limits', 'parts', 'backup', 'usage']) expect(inst).toHaveProperty(key)
    }
    expect(state.settings).toMatchObject({ storage: 'local', sizing: 'suggest' })
  })

  test('simulates a backup as a job that finishes and adds a backup', async () => {
    const before = (await call('GET', '/instances/1/backups')).body.length
    const { status, body } = await call('POST', '/instances/1/backups')
    expect(status).toBe(202)
    await until(() => demo.snapshot().jobs.find((job) => job.id === body.job)?.status === 'done')
    expect((await call('GET', '/instances/1/backups')).body.length).toBe(before + 1)
    expect(demo.snapshot().jobs.find((job) => job.id === body.job)!.log.at(-1)).toContain('nothing was changed')
  })

  test('simulates upgrade, restart, create and delete', async () => {
    await call('POST', '/upgrade', { tag: 'latest', uuids: ['1'] })
    await until(() => !demo.snapshot().instances.find((i) => i.uuid === '1')!.updateAvailable)
    await call('POST', '/instances/2/restart')
    expect(demo.snapshot().instances.find((i) => i.uuid === '2')!.health.ok).toBe(false)
    await until(() => demo.snapshot().instances.find((i) => i.uuid === '2')!.health.ok)
    expect((await call('POST', '/instances', { name: '!' })).status).toBe(400)
    await call('POST', '/instances', { name: 'Preview' })
    await until(() => demo.snapshot().instances.some((i) => i.name === 'Preview'))
    await call('DELETE', '/instances/5')
    await until(() => !demo.snapshot().instances.some((i) => i.uuid === '5'))
  })

  test('hands out an obviously fake admin key and says which pages are not simulated', async () => {
    expect((await call('GET', '/instances/0/admin-key')).body.adminKey).toContain('not-a-real')
    expect((await call('GET', '/changelog')).status).toBe(404)
    expect((await call('GET', '/instances/missing/backups')).status).toBe(404)
    expect((await call('POST', '/policy', { quietHour: 2 })).status).toBe(202)
  })

  test('answers every page the sidebar links to', async () => {
    for (const path of ['/applications', '/protection', '/protection/offsite', '/protection/recovery', '/schedule', '/functions', '/instances/1/functions?range=7d', '/instances/1/code', '/upkeep?hours=2', '/upkeep/cleanup', '/monitoring', '/servers', '/memory', '/memory/history/24h', '/costs', '/provisioning', '/storage', '/audit?q=', '/doctor']) expect({ path, status: (await call('GET', path)).status }).toEqual({ path, status: 200 })
    expect((await call('GET', '/audit?q=restart')).body).toHaveLength(1)
    expect((await call('GET', '/memory/history/7d/0')).body.instances).toHaveLength(1)
    const { body } = await call('POST', '/memory/capacity', { prodCount: 999, devCount: 0 })
    expect(body.placed.prod).toBe(body.totals.prod)
    expect(body.unplaced.why).toContain('main')
  })

  test('keeps storage sizes positive with many instances', async () => {
    for (const name of ['Seventh', 'Eighth']) await call('POST', '/instances', { name })
    await until(() => demo.snapshot().instances.some((i) => i.name === 'Eighth'))
    for (const folder of (await call('GET', '/storage')).body.folders) expect(Math.min(folder.bytes, folder.objects)).toBeGreaterThan(0)
  })

  test('skips and moves a scheduled run', async () => {
    const first = async () => (await call('GET', '/schedule')).body.occurrences.find((entry: any) => entry.key === key)
    const key = (await call('GET', '/schedule')).body.occurrences.at(-1).key
    await call('POST', '/schedule/skip', { key })
    expect((await first()).skipped).toBe(true)
    await call('POST', '/schedule/unskip', { key })
    const at = Date.now() + 3_600_000
    await call('POST', '/schedule/reschedule', { key, at })
    expect(await first()).toMatchObject({ skipped: false, moved: true, at })
  })

  test('streams state as server-sent events', async () => {
    const res = await demo.handle(new Request('http://demo/api/stream'))
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    const reader = res.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first.startsWith('data: ')).toBe(true)
    await reader.cancel()
  })

  test('made no outbound request', () => expect(outbound).toEqual([]))
})

test('the demo imports nothing that reaches a real service', async () => {
  const source = await readFile(join(root, 'server/demo/fleet.ts'), 'utf8')
  const imports = [...source.matchAll(/^import (?!type ).*from '([^']+)'/gm)].map((m) => m[1])
  expect(imports).toEqual(['../../shared/domains', '../../shared/monitoring', './pages'])
  const pages = await readFile(join(root, 'server/demo/pages.ts'), 'utf8')
  expect(pages.match(/^import .*/gm)!.filter((line) => !line.startsWith('import type '))).toEqual([])
  expect(pages).not.toMatch(/\bfetch\(/)
  expect(await readFile(join(root, 'shared/monitoring.ts'), 'utf8')).not.toMatch(/^import /m)
  expect(source).not.toMatch(/\bfetch\(/)
})

test('CAMBERDOCK_DEMO serves the simulated fleet without any configuration', async () => {
  const { url, proc } = await startServer({ CAMBERDOCK_DEMO: 'true', DATA_DIR: '/nonexistent' }, 'ignore')
  try {
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ ok: true, demo: true })
    expect(await (await fetch(`${url}/api/auth`)).json()).toEqual({ mode: 'demo' })
    expect((await (await fetch(`${url}/api/state`)).json()).instances).toHaveLength(6)
  } finally {
    proc.kill()
    await proc.exited
  }
}, 30_000)
