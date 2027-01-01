import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Cloudflare Access as the panel set it up. Until someone has signed in through it once, the password keeps
// working too, so a mistake in Cloudflare cannot lock anyone out. After that only Access counts.
export type SavedAccess = { team: string; aud: string; host: string; emails: string[]; at: number; confirmedAt: number | null; routed?: boolean }

const accessFile = (dataDir: string) => join(dataDir, 'access.json')

export function readAccess(dataDir: string): SavedAccess | null {
  try {
    const saved = JSON.parse(readFileSync(accessFile(dataDir), 'utf8'))
    return typeof saved.team === 'string' && saved.team && typeof saved.aud === 'string' && saved.aud ? saved : null
  } catch (error) {
    // Anything but a missing file must stop the start: falling back to the password would open a door that was closed.
    if (existsSync(accessFile(dataDir))) throw new Error(`${accessFile(dataDir)} cannot be read: ${(error as Error).message}`)
    return null
  }
}

export function writeAccess(dataDir: string, saved: SavedAccess | null) {
  const file = accessFile(dataDir)
  if (!saved) return rmSync(file, { force: true })
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

// install.sh hands the panel this one file of Coolify's proxy, so it can add its own address without a login on the server.
export const canRoute = (file: string) => {
  try {
    return statSync(file).isFile()
  } catch {
    return false
  }
}

/** Written in place: the file is mounted by itself, so replacing it would leave the proxy with the old one. */
export function writeRoute(file: string, host: string | null) {
  if (host && !/^[a-z0-9.-]+$/.test(host)) throw new Error('Not a host name')
  const routes = host
    ? `# Written by Camberdock. Its own address, behind Cloudflare.
http:
  routers:
    camberdock-access:
      rule: 'Host(\`${host}\`)'
      entryPoints: [https]
      service: camberdock@docker
      tls:
        certResolver: letsencrypt
    # Not redirected: with Cloudflare's Flexible mode a redirect here would never end.
    camberdock-access-http:
      rule: 'Host(\`${host}\`)'
      entryPoints: [http]
      service: camberdock@docker
`
    : '# Camberdock writes its own address here.\n'
  writeFileSync(file, routes)
}
