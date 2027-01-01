export type ConvexBuild = { commit: string; built: string }
type Check = { repo: string; found: ConvexBuild | null; error: string | null }

export const OFFICIAL_REPO = 'ghcr.io/convex/convex-backend'
const ACCEPT = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'

// Reads the commit behind the registry's `latest` tag from its manifest, without downloading the image.
async function newestBuild(registryUrl: string, repo: string): Promise<ConvexBuild> {
  const name = repo.replace(/^[^/]+\//, '')
  const get = async (path: string, token?: string) => {
    const res = await fetch(`${registryUrl}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), accept: ACCEPT }, signal: AbortSignal.timeout(20_000) }).catch((error: Error) => {
      throw new Error(error.name === 'TimeoutError' ? 'The image registry did not answer in time' : 'The image registry could not be reached')
    })
    if (!res.ok) throw new Error(`The registry answered ${res.status} for ${repo}${repo.includes('/get-convex/') ? '. Convex now publishes it as convex/convex-backend' : ''}`)
    return (await res.json()) as any
  }
  const { token } = await get(`/token?scope=repository:${name}:pull`)
  let manifest = await get(`/v2/${name}/manifests/latest`, token)
  if (manifest.manifests) {
    const arch = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const forHost = manifest.manifests.find((entry: any) => entry.platform?.architecture === arch) ?? manifest.manifests[0]
    manifest = await get(`/v2/${name}/manifests/${forHost.digest}`, token)
  }
  const image = await get(`/v2/${name}/blobs/${manifest.config.digest}`, token)
  const commit = image.config?.Labels?.['org.opencontainers.image.revision']
  if (!commit) throw new Error('The latest image does not say which commit it was built from')
  return { commit, built: image.created }
}

// Instances may use Convex's old image name next to the present one, so each name is asked on its own.
export function createImageChecks(registryUrl: string) {
  const checks = new Map<string, Check>()
  return {
    async run(inUse: string[]): Promise<{ newest: ConvexBuild | null; error: string | null }> {
      const round = await Promise.all(
        [...new Set([OFFICIAL_REPO, ...inUse])].map(async (repo): Promise<Check> => {
          try {
            return { repo, found: await newestBuild(registryUrl, repo), error: null }
          } catch (error) {
            return { repo, found: checks.get(repo)?.found ?? null, error: (error as Error).message }
          }
        }),
      )
      for (const check of round) checks.set(check.repo, check)
      const [newest] = round.filter((check) => !check.error).map((check) => check.found!).sort((a, b) => b.built.localeCompare(a.built))
      return { newest: newest ?? null, error: round[0].error }
    },
    // An instance can only move to a build published under the image name it uses.
    judge(repo: string, running: ConvexBuild | null, latest: ConvexBuild | null): { updateAvailable: boolean; updateProblem: string | null } {
      const check = checks.get(repo)
      if (!check) return { updateAvailable: false, updateProblem: null }
      const updateAvailable = Boolean(check.found && running && running.commit !== check.found.commit && running.built < check.found.built)
      const abandoned = !check.error && check.found && latest && check.found.commit !== latest.commit && check.found.built < latest.built
      return { updateAvailable, updateProblem: check.error ?? (abandoned ? `${repo} no longer gets the newest builds. Convex now publishes them as convex/convex-backend` : null) }
    },
  }
}
