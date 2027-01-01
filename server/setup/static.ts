import { join } from 'node:path'
import { PAGE_HEADERS } from '../auth/guard'

const APP_FILES = new Set(['/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'])

const takesBrotli = (accept: string) => accept.split(',').some((part) => /^\s*br\s*(;\s*q=(1|0\.\d*[1-9]).*)?$/.test(part))

// A built script or style, or null when there is none by that name. The build leaves a brotli copy next to
// each one, compressed harder than a proxy does it per request.
export async function serveAsset(publicDir: string, pathname: string, accept: string | null): Promise<Response | null> {
  if (!/^\/assets\/[\w.-]+$/.test(pathname)) return null
  const asset = Bun.file(join(publicDir, pathname))
  if (!(await asset.exists())) return null
  const headers = { 'content-type': asset.type, 'cache-control': 'public, max-age=31536000, immutable', vary: 'accept-encoding' }
  const packed = Bun.file(join(publicDir, `${pathname}.br`))
  if (takesBrotli(accept ?? '') && (await packed.exists())) return new Response(packed, { headers: { ...headers, 'content-encoding': 'br' } })
  return new Response(asset, { headers })
}

// The same rules server.ts uses for the built page, for the wizard and the demo, which run without it.
export async function serveStatic(publicDir: string, pathname: string, accept: string | null = null): Promise<Response> {
  const asset = await serveAsset(publicDir, pathname, accept)
  if (asset) return asset
  if (pathname.startsWith('/assets/')) return new Response('Not found', { status: 404 })
  if (APP_FILES.has(pathname)) return new Response(Bun.file(join(publicDir, pathname)), { headers: { 'cache-control': 'public, max-age=3600' } })
  const page = Bun.file(join(publicDir, 'index.html'))
  if (!(await page.exists())) return new Response('The panel page is not built. Run bun run build.', { status: 503 })
  return new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...PAGE_HEADERS } })
}
