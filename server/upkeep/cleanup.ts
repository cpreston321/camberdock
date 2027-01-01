import { createHash, randomBytes } from 'node:crypto'
import type { CleanupItem, CleanupPlan, CleanupResult } from '../../shared/upkeep'

// The subset of Docker's /images/json and /containers/json?all=true the planner reads.
export type DockerImage = { Id: string; RepoTags?: string[] | null; RepoDigests?: string[] | null; Created: number; Size?: number; Labels?: Record<string, string> | null }
export type DockerContainer = { Id: string; Names?: string[]; Image: string; ImageID: string; State: string; Created: number; Labels?: Record<string, string> | null }

// Why something must stay. Every list is checked; anything matching one is kept and shown with the reason.
export type Protection = {
  // Instance ids Coolify or the panel still know about, or that a move, rebuild, rollback, recovery or backup involves.
  uuids: Map<string, string>
  // Images an instance can roll back to, the image a rollout tested, and similar.
  imageIds: Map<string, string>
  // repo:tag references instances start from, such as the :latest the compose file names.
  tags: Map<string, string>
  // Commit of the newest Convex release, which the next upgrade will use.
  latestCommit: string | null
}

export type PlanInput = {
  images: DockerImage[]
  containers: DockerContainer[]
  // Only images from these repositories and containers named by these templates are ever considered.
  repos: string[]
  containerTemplate: string
  protection: Protection
  minAgeDays: number
  now: number
}

type Kept = CleanupPlan['kept'][number]
const NONE = '<none>:<none>'
const REVISION = 'org.opencontainers.image.revision'
const shortId = (id: string) => id.replace(/^sha256:/, '').slice(0, 12)
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export function templatePattern(template: string): RegExp {
  if (!template.includes('{uuid}')) throw new Error('The container template has no {uuid}')
  return new RegExp(`^${template.split('{uuid}').map(escape).join('([a-z0-9]{8,64})')}$`)
}

const repoOfRef = (ref: string) => (ref.includes('@') ? ref.slice(0, ref.indexOf('@')) : ref.slice(0, ref.lastIndexOf(':')))
const nameOf = (container: DockerContainer) => (container.Names?.[0] ?? '').replace(/^\//, '')
const isLatest = (latest: string | null, revision: string | undefined) => Boolean(latest && revision && revision.length >= 7 && (latest.startsWith(revision) || revision.startsWith(latest)))
const fingerprintOf = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

// Pure: decides from a snapshot of Docker and of what the panel protects. Anything unclear is kept.
export function planCleanup(input: PlanInput): { candidates: CleanupItem[]; kept: Kept[] } {
  const candidates: CleanupItem[] = []
  const kept: Kept[] = []
  const minAgeMs = input.minAgeDays * 86_400_000
  const repos = new Set(input.repos)
  const pattern = templatePattern(input.containerTemplate)
  const { protection } = input

  const usedBy = new Map<string, string[]>()
  for (const container of input.containers) usedBy.set(container.ImageID, [...(usedBy.get(container.ImageID) ?? []), nameOf(container)])

  for (const container of input.containers) {
    const name = nameOf(container)
    const match = name.match(pattern)
    if (!match) continue
    const uuid = match[1]
    const created = container.Created * 1000
    const base = { id: container.Id, kind: 'container' as const, ref: name, bytes: null, created }
    const named = container.Image.startsWith('sha256:') ? null : repoOfRef(/[:@][^/]*$/.test(container.Image) ? container.Image : `${container.Image}:latest`)
    const image = input.images.find((entry) => entry.Id === container.ImageID)
    const convex = (named && repos.has(named)) || [...(image?.RepoTags ?? []), ...(image?.RepoDigests ?? [])].some((ref) => ref !== NONE && repos.has(repoOfRef(ref)))
    const keep = (protectedBy: string) => kept.push({ ...base, reason: 'Backend container', protectedBy })
    if (!['exited', 'created', 'dead'].includes(container.State)) keep(`It is ${container.State || 'in an unknown state'}`)
    else if (protection.uuids.has(uuid)) keep(protection.uuids.get(uuid)!)
    else if (!convex) keep(`Runs ${container.Image}, not a Convex backend image`)
    else if (input.now - created < minAgeMs) keep(`Created less than ${input.minAgeDays} days ago`)
    else
      candidates.push({
        ...base,
        reason: `Stopped backend container for ${uuid}, which no Coolify service, move, rebuild, backup or recovery uses`,
        fingerprint: fingerprintOf(['container', container.Id, container.State, container.ImageID, uuid]),
      })
  }

  for (const image of input.images) {
    const tags = (image.RepoTags ?? []).filter((tag) => tag !== NONE)
    const digests = image.RepoDigests ?? []
    const refs = [...tags, ...digests]
    if (!refs.length || !refs.some((ref) => repos.has(repoOfRef(ref)))) continue
    const created = image.Created * 1000
    const base = { id: image.Id, kind: 'image' as const, ref: tags[0] ?? digests[0] ?? shortId(image.Id), bytes: image.Size ?? null, created }
    const keep = (protectedBy: string) => kept.push({ ...base, reason: 'Convex backend image', protectedBy })
    const foreign = refs.find((ref) => !repos.has(repoOfRef(ref)))
    const tagged = tags.find((tag) => protection.tags.has(tag))
    const users = usedBy.get(image.Id)
    if (foreign) keep(`Also known as ${foreign}`)
    else if (users?.length) keep(`Used by container ${users.join(', ')}`)
    else if (protection.imageIds.has(image.Id)) keep(protection.imageIds.get(image.Id)!)
    else if (tagged) keep(protection.tags.get(tagged)!)
    else if (isLatest(protection.latestCommit, image.Labels?.[REVISION])) keep('Newest Convex release, used by the next upgrade')
    else if (input.now - created < minAgeMs) keep(`Built less than ${input.minAgeDays} days ago`)
    else
      candidates.push({
        ...base,
        reason: `No container uses it and no instance can roll back to it${image.Labels?.[REVISION] ? ` (commit ${image.Labels[REVISION].slice(0, 10)})` : ''}`,
        fingerprint: fingerprintOf(['image', image.Id, [...refs].sort()]),
      })
  }
  return { candidates, kept }
}

export type CleanupDeps = {
  snapshot: () => Promise<{ images: DockerImage[]; containers: DockerContainer[] }>
  // Read fresh each time. Throws when anything it needs (Coolify, the panel's own lists) cannot be read.
  protection: () => Promise<Protection>
  // Why nothing may be removed right now, such as a running job.
  blocked: () => string | null
  repos: () => string[]
  containerTemplate: string
  minAgeDays: number
  executeEnabled: boolean
  imageId: (ref: string) => Promise<string | null>
  removeImageRef: (ref: string) => Promise<void>
  removeContainer: (id: string) => Promise<void>
  // Docker's own view of one container right before it is removed.
  inspectContainer: (id: string) => Promise<{ State?: { Status?: string; Running?: boolean } } | null>
  now?: () => number
  planTtlMs?: number
}

export function createCleanup(deps: CleanupDeps) {
  const now = deps.now ?? Date.now
  const ttl = deps.planTtlMs ?? 10 * 60_000
  const plans = new Map<string, CleanupPlan>()
  let running = false

  async function fresh() {
    const [{ images, containers }, protection] = await Promise.all([deps.snapshot(), deps.protection()])
    const repos = deps.repos()
    if (!repos.length) throw Object.assign(new Error('No Convex backend repository is known yet, so nothing can be matched'), { status: 409 })
    return { ...planCleanup({ images, containers, repos, containerTemplate: deps.containerTemplate, protection, minAgeDays: deps.minAgeDays, now: now() }), images, containers }
  }

  async function preview(): Promise<CleanupPlan> {
    for (const [id, plan] of plans) if (plan.expiresAt <= now()) plans.delete(id)
    const { candidates, kept } = await fresh()
    const createdAt = now()
    const plan: CleanupPlan = {
      planId: randomBytes(9).toString('base64url'),
      createdAt,
      expiresAt: createdAt + ttl,
      candidates,
      kept,
      blocked: deps.blocked(),
      executeEnabled: deps.executeEnabled,
      minAgeDays: deps.minAgeDays,
    }
    if (plans.size >= 32) plans.delete(plans.keys().next().value!)
    plans.set(plan.planId, plan)
    return plan
  }

  // Checks everything a second time: the plan must be recent, each chosen item must still be a candidate with
  // the same fingerprint, and each container is inspected again right before it goes.
  async function execute(input: { planId: unknown; ids: unknown; confirm: unknown }, log: (line: string) => void = () => {}): Promise<CleanupResult> {
    const fail = (message: string, status = 400): never => {
      throw Object.assign(new Error(message), { status })
    }
    if (!deps.executeEnabled) fail('Cleanup is preview only. Set UPKEEP_CLEANUP=execute on the panel to allow removal.', 403)
    const plan = typeof input.planId === 'string' ? plans.get(input.planId) : undefined
    if (!plan) fail('That preview is unknown. Preview again.', 409)
    if (plan!.expiresAt <= now()) {
      plans.delete(plan!.planId)
      fail('That preview is too old. Preview again.', 409)
    }
    const ids = Array.isArray(input.ids) ? [...new Set(input.ids.filter((id): id is string => typeof id === 'string'))] : []
    if (!ids.length) fail('Choose at least one item')
    const planned = new Map(plan!.candidates.map((item) => [item.id, item]))
    const unknown = ids.filter((id) => !planned.has(id))
    if (unknown.length) fail('Some chosen items were not in the preview')
    if (input.confirm !== `remove ${ids.length}`) fail(`Type "remove ${ids.length}" to confirm`)
    const blocked = deps.blocked()
    if (blocked) fail(blocked, 409)
    if (running) fail('A cleanup is already running', 409)
    running = true
    plans.delete(plan!.planId)
    try {
      const recheck = await fresh()
      const current = new Map(recheck.candidates.map((item) => [item.id, item]))
      const result: CleanupResult = { removed: [], skipped: [] }
      // Containers first: an image a removed container used is left for the next preview.
      const ordered = ids.map((id) => planned.get(id)!).sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'container' ? -1 : 1))
      for (const item of ordered) {
        const skip = (reason: string) => {
          result.skipped.push({ id: item.id, ref: item.ref, reason })
          log(`${item.ref}: kept. ${reason}`)
        }
        const again = current.get(item.id)
        if (!again) {
          const keptNow = recheck.kept.find((entry) => entry.id === item.id)
          skip(keptNow ? keptNow.protectedBy : 'It is gone or changed since the preview')
          continue
        }
        if (again.fingerprint !== item.fingerprint) {
          skip('It changed since the preview')
          continue
        }
        const stillBlocked = deps.blocked()
        if (stillBlocked) {
          skip(stillBlocked)
          continue
        }
        try {
          if (item.kind === 'container') {
            const state = (await deps.inspectContainer(item.id))?.State
            if (!state) {
              skip('Docker no longer knows it')
              continue
            }
            if (state.Running || !['exited', 'created', 'dead'].includes(state.Status ?? '')) {
              skip(`It is ${state.Status ?? 'running'} now`)
              continue
            }
            await deps.removeContainer(item.id)
          } else {
            const image = recheck.images.find((entry) => entry.Id === item.id)!
            const tags = (image.RepoTags ?? []).filter((tag) => tag !== NONE)
            // Untagging one name at a time never forces: Docker refuses if a container picked the image up meanwhile.
            for (const ref of tags.length ? tags : [item.id]) {
              if (await deps.imageId(ref) !== item.id) throw new Error('Image reference changed since preview')
              if (deps.blocked()) throw new Error('Fleet is now busy')
              await deps.removeImageRef(ref)
            }
          }
          result.removed.push(item.id)
          log(`${item.ref}: removed.`)
        } catch (error) {
          skip(`Docker refused: ${(error as Error).message}`)
        }
      }
      return result
    } finally {
      running = false
    }
  }

  return { preview, execute, plan: (id: string) => plans.get(id) ?? null }
}

export type Cleanup = ReturnType<typeof createCleanup>
