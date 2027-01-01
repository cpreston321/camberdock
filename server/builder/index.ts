import { chmod, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'

// The panel's side of the build container (supervisor.ts): it sends the code in, and is the only way out.

type Result = { code: number; out: string; err: string }
export type Build = { installedWith: string; convex: (args: string[], key: string) => Promise<Result>; close: () => Promise<void> }

const PRIVATE = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const
const number = (ip: string) => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0)
export const isPublic = (ip: string) => /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) && ip.split('.').every((part) => Number(part) < 256) && !PRIVATE.some(([base, bits]) => Math.floor(number(ip) / 2 ** (32 - bits)) === Math.floor(number(base) / 2 ** (32 - bits)))

const ASKS = /^CONNECT ([a-zA-Z0-9.-]{1,253}):443 HTTP\/1\.[01]\r\n/

/** Lets the build reach public addresses over TLS and nothing inside: not Coolify, not Docker, not this panel. */
export function egress(resolve: (host: string) => Promise<string> = async (host) => (await lookup(host, { family: 4 })).address, dial: (ip: string) => Socket = (ip) => connect(443, ip)): Server {
  return createServer((client) => {
    let head = Buffer.alloc(0)
    const refuse = (status: string) => client.end(`HTTP/1.1 ${status}\r\ncontent-length: 0\r\n\r\n`)
    const timer = setTimeout(() => client.destroy(), 15_000)
    client.on('error', () => client.destroy())
    client.on('close', () => clearTimeout(timer))
    const read = async (chunk: Buffer) => {
      head = Buffer.concat([head, chunk])
      const at = head.indexOf('\r\n\r\n')
      if (at < 0) return void (head.length > 8192 && client.destroy())
      client.off('data', read)
      client.pause()
      clearTimeout(timer)
      const host = head.toString('latin1', 0, at + 2).match(ASKS)?.[1]
      if (!host) return refuse('403 Only public addresses on port 443')
      // Connected to the address that was checked, so a name cannot point elsewhere a moment later.
      const ip = await resolve(host).catch(() => '')
      if (!isPublic(ip)) return refuse('403 Not a public address')
      const server = dial(ip)
      server.on('error', () => client.destroy())
      server.on('close', () => client.destroy())
      client.on('close', () => server.destroy())
      server.on('connect', () => {
        client.write('HTTP/1.1 200 Connected\r\n\r\n')
        const rest = head.subarray(at + 4)
        if (rest.length) server.write(rest)
        client.pipe(server)
        server.pipe(client)
        client.resume()
      })
    }
    client.on('data', read)
  })
}

const HOP = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'proxy-connection']
// Answers the build in the instance's name. On loopback, because Bun refuses a socket file when HOST is set, as Coolify does.
const forward = (base: string) =>
  Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 256 * 1024 ** 2,
    async fetch(req) {
      const url = new URL(req.url)
      const headers = new Headers(req.headers)
      for (const name of HOP) headers.delete(name)
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer()
      const res = await fetch(`${base.replace(/\/$/, '')}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(600_000) }).catch(() => null)
      if (!res) return new Response('The instance did not answer', { status: 502 })
      const back = new Headers(res.headers)
      for (const name of ['content-encoding', 'content-length', 'transfer-encoding', 'connection']) back.delete(name)
      return new Response(res.body, { status: res.status, headers: back })
    },
  })

export function createBuilder(sockets: string) {
  const control = join(sockets, 'control.sock')
  const available = () => existsSync(control)
  const ask = async (method: string, path: string, body?: BodyInit, ms = 1_200_000) => {
    const res = await fetch(`http://builder${path}`, { unix: control, method, body, signal: AbortSignal.timeout(ms) })
    const answer = (await res.json().catch(() => ({}))) as any
    if (!res.ok) throw new Error(answer.error ?? `The builder answered ${res.status}`)
    return answer
  }
  let last = ''
  let turn: Promise<void> = Promise.resolve()

  // A build that ended takes its container with it, so the next one waits for a life it has not seen.
  async function fresh() {
    for (let i = 0; i < 300; i++) {
      const health = await ask('GET', '/health', undefined, 2000).catch(() => null)
      if (health?.free && health.life !== last) return void (last = health.life)
      await Bun.sleep(250)
    }
    throw new Error('The build container is not ready. Look at the log of the builder container.')
  }

  async function start(archive: Blob, path: string, target: string): Promise<Omit<Build, 'close'> & { stop: () => Promise<void> }> {
    if (!available()) throw Object.assign(new Error('This panel has no build container, so it runs no code from repositories. See docs/operations.md.'), { status: 503 })
    await fresh()
    const [out, to] = [join(sockets, 'egress.sock'), join(sockets, 'target.sock')]
    await Promise.all([out, to].map((file) => rm(file, { force: true })))
    const way = egress()
    await new Promise<void>((resolve, reject) => way.once('error', reject).listen(out, resolve))
    const instance = forward(target)
    const door = createServer((inside) => {
      const answer = connect(instance.port!, '127.0.0.1')
      for (const [from, dest] of [[inside, answer], [answer, inside]] as const) {
        from.on('error', () => dest.destroy())
        from.on('close', () => dest.destroy())
        from.pipe(dest)
      }
    })
    await new Promise<void>((resolve, reject) => door.once('error', reject).listen(to, resolve))
    const stop = async () => {
      await ask('POST', '/end', undefined, 5000).catch(() => {})
      way.close()
      door.close()
      await instance.stop(true)
      await Promise.all([out, to].map((file) => rm(file, { force: true })))
    }
    try {
      await Promise.all([chmod(out, 0o660), chmod(to, 0o660)])
      const { installedWith, convex } = await ask('PUT', `/source?path=${encodeURIComponent(path)}`, archive)
      return { installedWith, convex: (args, key) => ask('POST', '/convex', JSON.stringify({ args, key, cli: convex })), stop }
    } catch (error) {
      await stop()
      throw error
    }
  }

  /** One at a time: the container holds one build, and the next waits until this one is closed. */
  async function open(archive: Blob, path: string, target: string): Promise<Build> {
    const before = turn
    let done!: () => void
    turn = new Promise<void>((resolve) => (done = resolve))
    await before
    try {
      const { stop, ...build } = await start(archive, path, target)
      let closed: Promise<void> | null = null
      return { ...build, close: () => (closed ??= stop().finally(done)) }
    } catch (error) {
      done()
      throw error
    }
  }

  return { available, open }
}
