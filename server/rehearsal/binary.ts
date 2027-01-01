// Takes the backend program out of a published Convex image, without Docker: finds the layer that holds it,
// checks that layer against its digest and unpacks the one file.
import { createHash } from 'node:crypto'
import { mkdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

const PROGRAM = 'convex/convex-local-backend'
const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
type Descriptor = { digest: string; size: number; platform?: { architecture: string } }

export async function fetchProgram(options: { registry: string; repo: string; reference: string; arch?: string; dir: string }): Promise<string> {
  const { registry, reference, dir } = options
  const arch = options.arch ?? (process.arch === 'arm64' ? 'arm64' : 'amd64')
  const name = options.repo.replace(/^[^/]+\//, '')
  const get = async (path: string, headers: Record<string, string>, ms = 20_000) => {
    const res = await fetch(`${registry}${path}`, { headers, signal: AbortSignal.timeout(ms) })
    if (!res.ok) throw new Error(res.status === 404 ? `The registry has no Convex image ${reference.slice(0, 12)}` : `The image registry answered ${res.status}`)
    return res
  }
  const { token } = (await (await get(`/token?scope=repository:${name}:pull`, {})).json()) as { token: string }
  const auth = { authorization: `Bearer ${token}` }
  let manifest = (await (await get(`/v2/${name}/manifests/${reference}`, { ...auth, accept: INDEX })).json()) as { manifests?: Descriptor[]; config?: Descriptor; layers?: Descriptor[] }
  if (manifest.manifests) {
    const mine = manifest.manifests.find((entry) => entry.platform?.architecture === arch)
    if (!mine) throw new Error(`That Convex image is not built for ${arch}`)
    manifest = await (await get(`/v2/${name}/manifests/${mine.digest}`, { ...auth, accept: INDEX })).json()
  }
  const config = (await (await get(`/v2/${name}/blobs/${manifest.config!.digest}`, auth)).json()) as { history?: { created_by?: string; empty_layer?: boolean }[] }
  const steps = (config.history ?? []).filter((step) => !step.empty_layer)
  const at = steps.findIndex((step) => /convex-local-backend/.test(step.created_by ?? '') && /COPY|ADD/.test(step.created_by ?? ''))
  // The history names the step; without it, the largest layers are the likely ones.
  const candidates = at >= 0 && steps.length === manifest.layers!.length ? [manifest.layers![at]] : [...manifest.layers!].sort((a, b) => b.size - a.size).slice(0, 4)
  await mkdir(dir, { recursive: true })
  for (const layer of candidates) {
    const file = join(dir, 'layer.tar.gz')
    const res = await get(`/v2/${name}/blobs/${layer.digest}`, auth, 300_000)
    await Bun.write(file, res)
    const hash = createHash('sha256')
    for await (const chunk of Bun.file(file).stream()) hash.update(chunk)
    if (`sha256:${hash.digest('hex')}` !== layer.digest) throw new Error('The downloaded Convex image does not match its checksum')
    const unpacked = Bun.spawn(['tar', '-xzf', file, '-C', dir, PROGRAM], { stdout: 'ignore', stderr: 'ignore' })
    const found = (await unpacked.exited) === 0
    await rm(file, { force: true })
    if (!found) continue
    const program = join(dir, 'program')
    await rename(join(dir, PROGRAM), program)
    return program
  }
  throw new Error('The Convex image does not hold the backend where it is expected')
}
