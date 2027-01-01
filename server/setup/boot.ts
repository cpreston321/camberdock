import { join, resolve } from 'node:path'
import { createDemo } from '../demo/fleet'
import { serveStatic } from './static'
import { applySaved, readSaved } from './store'
import { hasErrors, SETUP_KEYS, validateEnv } from './validate'
import { createWizard, newSetupCode } from './wizard'

const root = join(import.meta.dir, '..', '..')
const publicDir = join(root, 'public')

// Only the panel process itself: tests, the CLI and scripts that import the config keep its plain errors.
const isPanel = () => resolve(Bun.main) === join(root, 'server.ts')

export function serveDemo(options: { port: number; hostname?: string; publicDir?: string }) {
  const demo = createDemo()
  const dir = options.publicDir ?? publicDir
  return Bun.serve({
    port: options.port,
    hostname: options.hostname,
    idleTimeout: 120,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/health') return Response.json({ ok: true, demo: true })
      if (url.pathname.startsWith('/api/')) return demo.handle(req)
      return serveStatic(dir, url.pathname, req.headers.get('accept-encoding'))
    },
  })
}

// Runs before server/config.ts reads anything. Resolves once the environment is complete; while it is
// not, it serves the setup wizard in place of the panel, and in demo mode it never resolves at all.
export async function firstRun(): Promise<void> {
  if (!isPanel()) return
  const port = Number(process.env.PORT || 3000)
  if (process.env.CAMBERDOCK_DEMO === 'true') {
    const demo = serveDemo({ port })
    console.log(`Camberdock demo on :${demo.port}. Simulated instances only: no Coolify, Cloudflare or other API is called.`)
    return new Promise(() => {})
  }
  const dataDir = process.env.DATA_DIR || './data'
  const locked = new Set(SETUP_KEYS.filter((key) => process.env[key]))
  try {
    const filled = applySaved(process.env, readSaved(dataDir))
    if (filled.length) console.log(`Using ${filled.length} setting${filled.length === 1 ? '' : 's'} saved by the setup wizard: ${filled.join(', ')}`)
  } catch (error) {
    console.error(`Could not read the saved setup in ${dataDir}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`)
  }
  if (process.env.SETUP_WIZARD === 'off' || !hasErrors(validateEnv(process.env))) return

  const preset = (process.env.SETUP_CODE ?? '').trim().toUpperCase()
  const code = preset.length >= 12 ? preset : newSetupCode()
  let done!: () => void
  const finished = new Promise<void>((resolve) => (done = resolve))
  const wizard = createWizard({ env: process.env, dataDir, code, publicDir, locked, onSaved: () => setTimeout(done, 300) })
  const server = Bun.serve({ port, idleTimeout: 120, maxRequestBodySize: 1024 ** 2, fetch: wizard.fetch })
  console.log(`Camberdock is not configured yet. Open the panel on :${port} to run first-run setup.`)
  console.log(preset.length >= 12 ? 'Setup code: the value of SETUP_CODE.' : `Setup code: ${code}`)
  for (const finding of validateEnv(process.env).filter((f) => f.level === 'error')) console.log(`  needs ${finding.key}: ${finding.message}`)
  await finished
  wizard.stop()
  await server.stop(true)
  delete process.env.SETUP_CODE
  console.log('Setup saved. Starting the panel.')
}
