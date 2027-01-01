import { join } from 'node:path'

const root = join(import.meta.dir, '..')

// Starts server.ts and resolves once it answers. The panel picks its own port and prints it: a port found
// free beforehand can be taken by another test file before the panel binds it.
export async function startServer(env: Record<string, string>, stderr: 'inherit' | 'ignore' = 'inherit') {
  const started = Date.now()
  const proc = Bun.spawn([process.execPath, '--preload', './tests/loopback.ts', 'server.ts'], { cwd: root, stdout: 'pipe', stderr, env: { PATH: process.env.PATH!, PORT: '0', ...env } })
  let output = ''
  let listening!: (port: string | null) => void
  const port = new Promise<string | null>((resolve) => (listening = resolve))
  void (async () => {
    const decoder = new TextDecoder()
    for await (const chunk of proc.stdout) {
      output = (output + decoder.decode(chunk, { stream: true })).slice(-4000)
      const found = /^Camberdock (?:demo )?on :(\d+)/m.exec(output)
      if (found) listening(found[1])
    }
    listening(null)
  })()
  const timer = setTimeout(() => listening(null), 20_000)
  const found = await port
  clearTimeout(timer)
  if (!found) {
    proc.kill()
    throw new Error(`The panel did not start in ${Date.now() - started} ms (exit code ${proc.exitCode}). It printed: ${output || 'nothing'}`)
  }
  return { url: `http://127.0.0.1:${found}`, proc, stop: () => (proc.kill(), proc.exited) }
}
