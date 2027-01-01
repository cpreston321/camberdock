import { stat } from 'node:fs/promises'
import { cfg } from '../config'
import { singleFlight } from '../services/concurrency'
// Docker is reached through a restricting proxy over HTTP when DOCKER_HOST is set, otherwise through the socket.
export const dockerFetch = (path: string, init: RequestInit, timeout: number) =>
  fetch(`${cfg.dockerHost || 'http://docker'}${path}`, { ...init, ...(cfg.dockerHost ? {} : { unix: cfg.dockerSocket }), signal: AbortSignal.timeout(timeout) } as RequestInit)

let dockerSeen = { at: 0, ok: false }
export const canPull = singleFlight(async (): Promise<boolean> => {
  if (!cfg.dockerHost) return stat(cfg.dockerSocket).then((info) => info.isSocket(), () => false)
  if (Date.now() - dockerSeen.at > 60_000) dockerSeen = { at: Date.now(), ok: await dockerFetch('/_ping', {}, 5000).then((res) => res.ok, () => false) }
  return dockerSeen.ok
})

export async function docker<T = any>(method: string, path: string): Promise<T | null> {
  const res = await dockerFetch(path, { method }, 30_000)
  const text = await res.text()
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`Docker ${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`)
  return text ? JSON.parse(text) : ({} as T)
}

// Downloads an image through the server's Docker daemon, so the restart that follows finds it already there.
// `ref` is repo:tag or repo@sha256:digest.
export async function pullImage(ref: string, log: (line: string) => void) {
  const res = await dockerFetch(`/images/create?fromImage=${encodeURIComponent(ref)}`, { method: 'POST' }, 3_600_000)
  const lines = (await res.text()).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  const failure = lines.find((line) => line.error)?.error ?? (res.ok ? '' : (lines[0]?.message ?? `Docker answered ${res.status}`))
  if (failure) throw new Error(`Could not download ${ref}: ${failure}. No instance was touched.`)
  log(`${ref} is on the server. ${lines.at(-1)?.status ?? ''}`.trim())
}
