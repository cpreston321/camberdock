// Installs and bundles code from repositories, in a container of its own without a network. One build per life: it
// ends when the build does, and Docker starts it again with nothing left running. The code runs as a user who can
// reach neither the sockets nor this process. Its only ways out are the two the panel opens: public addresses over
// TLS, and the one instance being deployed to.
import { existsSync } from 'node:fs'
import { chmod, rm } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join, normalize } from 'node:path'

const sockets = process.env.BUILDER_SOCKETS ?? '/run/builder'
const home = process.env.BUILDER_WORK ?? '/work'
// Empty only in tests, which run without root.
const user = process.env.BUILDER_USER ?? '65532'
const convexCli = process.env.CONVEX_CLI ?? 'convex'
const LIFE_MS = Number(process.env.BUILDER_LIFE_MINUTES ?? 25) * 60_000
const KEPT = 1_000_000

const work = join(home, 'build')
const project = join(work, 'source')
const as = (cmd: string[]) => (user ? ['setpriv', `--reuid=${user}`, `--regid=${user}`, '--clear-groups', '--no-new-privs', '--', ...cmd] : cmd)
const json = (body: unknown, status = 200) => Response.json(body, { status })
// Docker waits longer and longer before it starts a container again that keeps ending within ten seconds.
const RESTS_MS = Number(process.env.BUILDER_REST_SECONDS ?? 10.5) * 1000
const born = Date.now()
const end = async () => {
  if (user) await Bun.spawn(as(['sh', '-c', 'kill -9 -1']), { cwd: '/', stdout: 'ignore', stderr: 'ignore' }).exited
  setTimeout(() => process.exit(0), Math.max(50, RESTS_MS - (Date.now() - born)))
}

function port(name: string): Promise<number> {
  const server = createServer((inside) => {
    const outside = connect(join(sockets, name))
    for (const [from, to] of [[inside, outside], [outside, inside]] as const) {
      from.on('error', () => to.destroy())
      from.on('close', () => to.destroy())
      from.pipe(to)
    }
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port)))
}
const [egress, target] = await Promise.all([port('egress.sock'), port('target.sock')])

async function tail(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let text = ''
  for await (const chunk of stream) text = (text + decoder.decode(chunk, { stream: true })).slice(-KEPT)
  return text
}

async function run(cmd: string[], cwd: string, extra: Record<string, string> = {}, stdin: ReadableStream | null = null) {
  const proxy = `http://127.0.0.1:${egress}`
  const proc = Bun.spawn(as(cmd), {
    cwd, stdin: stdin ?? 'ignore', stdout: 'pipe', stderr: 'pipe',
    env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: work, TMPDIR: work, CI: '1', HTTPS_PROXY: proxy, https_proxy: proxy, npm_config_https_proxy: proxy, NO_PROXY: '127.0.0.1,localhost', no_proxy: '127.0.0.1,localhost', ...extra },
  })
  const [out, err, code] = await Promise.all([tail(proc.stdout), tail(proc.stderr), proc.exited])
  return { code, out, err }
}

const LOCKS: [string, string[]][] = [
  ['bun.lock', ['bun', 'install', '--frozen-lockfile']],
  ['bun.lockb', ['bun', 'install', '--frozen-lockfile']],
  ['pnpm-lock.yaml', ['npm', 'exec', '-y', '--', 'pnpm@9', 'install', '--frozen-lockfile']],
  ['yarn.lock', ['npm', 'exec', '-y', '--', 'yarn@1', 'install', '--frozen-lockfile']],
  ['package-lock.json', ['npm', 'ci']],
]

let root = ''
async function source(req: Request, url: URL) {
  if (root || !req.body) return json({ error: 'This builder is in use' }, 409)
  const path = url.searchParams.get('path') ?? ''
  if (!/^[\w./-]{0,200}$/.test(path) || path.split('/').includes('..')) return json({ error: 'That is not a folder' }, 400)
  root = normalize(join(project, path))
  const unpacked = await run(['tar', '-xzf', '-', '--no-same-owner', '--strip-components=1'], project, {}, req.body)
  if (unpacked.code !== 0) return json({ error: `Could not unpack the code: ${unpacked.err.slice(-200)}` }, 422)
  // Asked as the code's own user, so a link out of the folder leads to nothing it could not read anyway.
  const there = async (name: string) => (await run(['test', '-f', join(root, name)], project)).code === 0
  if (!(await there('package.json'))) return json({ error: `No package.json in ${path || 'the repository root'}` }, 422)
  let install = ['npm', 'install']
  for (const [file, command] of LOCKS)
    if (await there(file)) {
      install = command
      break
    }
  const installed = await run(install, root)
  if (installed.code !== 0) return json({ error: `Installing dependencies failed: ${(installed.err || installed.out).trim().slice(-300)}` }, 422)
  const own = join(root, 'node_modules', '.bin', 'convex')
  return json({ installedWith: install.find((part) => /^(pnpm|yarn)@/.test(part)) ?? install[0], convex: (await run(['test', '-x', own], project)).code === 0 ? own : convexCli })
}

async function convex(req: Request) {
  const { args, key, cli } = (await req.json()) as { args: string[]; key: string; cli: string }
  if (!root || !Array.isArray(args)) return json({ error: 'Send the code first' }, 409)
  return json(await run([cli, ...args.map(String)], root, { CONVEX_SELF_HOSTED_URL: `http://127.0.0.1:${target}`, CONVEX_SELF_HOSTED_ADMIN_KEY: String(key) }))
}

// What the build before left on the volume belongs to its user, so it is removed as that user.
await Bun.spawn(as(['sh', '-c', 'chmod -R u+rwx "$1" 2>/dev/null; rm -rf "$1"; mkdir -p "$1/source"', 'sh', work]), { cwd: '/', stdout: 'ignore', stderr: 'inherit' }).exited
if (!existsSync(project)) throw new Error(`${project} could not be made`)

const life = crypto.randomUUID()
const control = join(sockets, 'control.sock')
await rm(control, { force: true })
Bun.serve({
  unix: control,
  maxRequestBodySize: 512 * 1024 ** 2,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/health') return json({ life, free: !root })
    if (url.pathname === '/source' && req.method === 'PUT') {
      setTimeout(() => process.exit(1), LIFE_MS)
      return source(req, url)
    }
    if (url.pathname === '/convex' && req.method === 'POST') return convex(req)
    if (url.pathname === '/end' && req.method === 'POST') {
      await end()
      return json({ ok: true })
    }
    return json({ error: 'Not found' }, 404)
  },
})
await chmod(control, 0o660)
process.on('SIGTERM', () => process.exit(0))
console.log('Builder ready')
