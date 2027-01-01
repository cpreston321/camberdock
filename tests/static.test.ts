import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { serveAsset } from '../server/setup/static'

describe('built files', () => {
  let dir: string
  const code = 'console.log("hello")'
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'static-'))
    await mkdir(join(dir, 'assets'))
    await writeFile(join(dir, 'assets/app.js'), code)
    await writeFile(join(dir, 'assets/app.js.br'), brotliCompressSync(code))
    await writeFile(join(dir, 'assets/plain.css'), 'a{}')
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  test('go out compressed to a browser that takes brotli, with the type of the original', async () => {
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => (await serveAsset(dir, new URL(req.url).pathname, req.headers.get('accept-encoding'))) ?? new Response('', { status: 404 }) })
    const res = await fetch(`http://127.0.0.1:${server.port}/assets/app.js`, { headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } })
    expect(res.headers.get('content-encoding')).toBe('br')
    expect(res.headers.get('content-type')).toContain('javascript')
    expect(res.headers.get('vary')).toBe('accept-encoding')
    expect(await res.text()).toBe(code)
    server.stop(true)
  })

  test('go out as they are when brotli is refused, not asked for, or was never built', async () => {
    for (const accept of [null, 'gzip', 'gzip, br;q=0', 'br;q=0.0']) expect((await serveAsset(dir, '/assets/app.js', accept))!.headers.get('content-encoding')).toBeNull()
    expect((await serveAsset(dir, '/assets/app.js', 'br;q=0.5'))!.headers.get('content-encoding')).toBe('br')
    expect((await serveAsset(dir, '/assets/plain.css', 'br'))!.headers.get('content-encoding')).toBeNull()
    expect(await serveAsset(dir, '/assets/missing.js', 'br')).toBeNull()
    expect(await serveAsset(dir, '/assets/../server.ts', 'br')).toBeNull()
  })
})
