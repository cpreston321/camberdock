// Runs in its own container without any network. The panel reaches it through two sockets in a shared folder: one to
// send a Convex backend and start or stop it, one to talk to that backend. App code and copies of real data run
// here, so it holds no secrets and reaches nothing.
import { type Subprocess } from 'bun'
import { chmod, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'

const dir = process.env.SANDBOX_DIR ?? '/sandbox'
const bin = join(dir, 'bin')
const data = join(dir, 'data')
const sockets = process.env.SANDBOX_SOCKETS ?? '/run/sandbox'
const backendPort = Number(process.env.SANDBOX_BACKEND_PORT ?? 3210)
// A panel that goes away must not leave a copy of anyone's data behind.
const IDLE_MS = Number(process.env.SANDBOX_IDLE_MINUTES ?? 45) * 60_000
const KEEP = 2
const NAME = /^[\w.-]{1,80}$/

let child: Subprocess<'ignore', 'pipe', 'pipe'> | null = null
let output = ''
let touched = Date.now()
const json = (body: unknown, status = 200) => Response.json(body, { status })

async function stop() {
  const running = child
  child = null
  if (!running) return
  running.kill('SIGINT')
  const timer = setTimeout(() => running.kill('SIGKILL'), 10_000)
  await running.exited
  clearTimeout(timer)
}
const wipe = () => rm(data, { recursive: true, force: true })

async function start(body: { version: string; name: string; secret: string; origin: string; site: string; keep?: boolean }) {
  if (!NAME.test(body.version) || !NAME.test(body.name) || !/^[0-9a-f]{64}$/.test(body.secret)) return json({ error: 'Bad request' }, 400)
  const file = join(bin, body.version)
  if (!(await Bun.file(file).exists())) return json({ error: 'That version is not here' }, 404)
  await stop()
  if (!body.keep) await wipe()
  await mkdir(join(data, 'tmp'), { recursive: true })
  output = ''
  // The dead proxy is a second lock on the door: there is no network to begin with.
  const args = ['--instance-name', body.name, '--instance-secret', body.secret, '--port', String(backendPort), '--site-proxy-port', String(backendPort + 1), '--convex-origin', body.origin, '--convex-site', body.site, '--convex-http-proxy', 'http://127.0.0.1:9', '--disable-beacon', '--local-storage', join(data, 'storage'), join(data, 'db.sqlite3')]
  const running = Bun.spawn([file, ...args], { cwd: data, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: data, TMPDIR: join(data, 'tmp'), MALLOC_ARENA_MAX: '2', DISABLE_METRICS_ENDPOINT: 'true' } })
  child = running
  for (const stream of [running.stdout, running.stderr])
    void (async () => {
      const decoder = new TextDecoder()
      for await (const chunk of stream) output = (output + decoder.decode(chunk, { stream: true })).slice(-20_000)
    })()
  for (let i = 0; i < 240; i++) {
    if (running.exitCode !== null) return json({ error: `The backend stopped (${running.exitCode})`, output: output.slice(-1500) }, 500)
    if (await fetch(`http://127.0.0.1:${backendPort}/version`, { signal: AbortSignal.timeout(1000) }).then((res) => res.ok, () => false)) return json({ ok: true })
    await Bun.sleep(250)
  }
  return json({ error: 'The backend did not answer within a minute', output: output.slice(-1500) }, 500)
}

async function store(name: string, body: ReadableStream | null) {
  if (!NAME.test(name) || !body) return json({ error: 'Bad request' }, 400)
  await mkdir(bin, { recursive: true })
  const part = join(bin, `.${name}.part`)
  await Bun.write(part, new Response(body))
  await chmod(part, 0o755)
  await rename(part, join(bin, name))
  const all = await Promise.all((await readdir(bin)).filter((entry) => !entry.startsWith('.')).map(async (entry) => ({ entry, at: (await stat(join(bin, entry))).mtimeMs })))
  for (const { entry } of all.sort((a, b) => b.at - a.at).slice(KEEP)) await rm(join(bin, entry), { force: true })
  return json({ ok: true })
}

await stop()
await wipe()
setInterval(() => {
  if (Date.now() - touched > IDLE_MS && child) void stop().then(wipe)
}, 60_000)
process.on('SIGTERM', () => void stop().then(wipe).finally(() => process.exit(0)))

for (const name of ['control.sock', 'backend.sock']) await rm(join(sockets, name), { force: true })
Bun.serve({
  unix: join(sockets, 'control.sock'),
  maxRequestBodySize: 1024 ** 3,
  idleTimeout: 120,
  async fetch(req) {
    const [, route, name] = new URL(req.url).pathname.split('/')
    if (route === 'health') return json({ ok: true })
    touched = Date.now()
    if (route === 'bin' && req.method === 'GET') return json({ here: NAME.test(name) && (await Bun.file(join(bin, name)).exists()) })
    if (route === 'bin' && req.method === 'PUT') return store(name, req.body)
    if (route === 'start' && req.method === 'POST') return start((await req.json()) as Parameters<typeof start>[0])
    if (route === 'touch' && req.method === 'POST') return json({ running: Boolean(child) })
    if (route === 'stop' && req.method === 'POST') {
      await stop()
      if (name !== 'keep') await wipe()
      return json({ ok: true })
    }
    return json({ error: 'Not found' }, 404)
  },
})
createServer((outside) => {
  const inside = connect(backendPort, '127.0.0.1')
  touched = Date.now()
  for (const [from, to] of [[outside, inside], [inside, outside]] as const) {
    from.on('error', () => to.destroy())
    from.on('close', () => to.destroy())
    from.pipe(to)
  }
}).listen(join(sockets, 'backend.sock'))
console.log('Sandbox ready')
