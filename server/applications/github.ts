import type { PullRequest, PullSnapshot } from './model'

export const PULL_PAGE = 100
export const PULL_PAGES = 30

// Shapes pass through unchecked: the service refuses the whole read if any entry is incomplete.
export function toPull(raw: any): PullRequest {
  return {
    number: raw?.number,
    state: raw?.state,
    headSha: raw?.head?.sha,
    headRef: raw?.head?.ref,
    headRepo: raw?.head?.repo === null ? null : raw?.head?.repo?.full_name,
    labels: Array.isArray(raw?.labels) ? raw.labels.map((label: any) => label?.name) : raw?.labels,
    updatedAt: Date.parse(raw?.updated_at) || 0,
    title: String(raw?.title ?? ''),
  }
}

// Every open pull request, all pages, plus a direct read of each previewed one, so a preview's state never
// depends on where it fell in the pages. Any failure throws; nothing partial is returned.
export async function readPullRequests(github: (path: string) => Promise<unknown>, repo: string, tracked: number[]): Promise<PullSnapshot> {
  const open: PullRequest[] = []
  for (let page = 1; ; page++) {
    if (page > PULL_PAGES) throw new Error(`${repo} has more than ${PULL_PAGE * PULL_PAGES} open pull requests, more than previews read`)
    const list = await github(`/repos/${repo}/pulls?state=open&sort=created&direction=asc&per_page=${PULL_PAGE}&page=${page}`)
    if (!Array.isArray(list)) throw new Error('GitHub did not return a list of pull requests')
    open.push(...list.map(toPull))
    if (list.length < PULL_PAGE) break
  }
  const direct: Record<number, PullRequest> = {}
  for (const number of tracked) direct[number] = toPull(await github(`/repos/${repo}/pulls/${number}`))
  return { open, tracked: direct }
}

// ---- Opt-in writes: a commit status per preview deploy and one pull request comment kept up to date.
export const STATUS_CONTEXT = 'camberdock/preview'
export const COMMENT_MARK = '<!-- camberdock-preview -->'
export type PreviewEvent = 'deploying' | 'ready' | 'failed' | 'removed'
export type GithubSend = (method: 'POST' | 'PATCH', path: string, body: unknown) => Promise<any>

const STATUS_STATE: Record<Exclude<PreviewEvent, 'removed'>, 'pending' | 'success' | 'failure'> = { deploying: 'pending', ready: 'success', failed: 'failure' }

export function statusPayload(event: Exclude<PreviewEvent, 'removed'>, sha: string, siteUrl: string | null, detail?: string) {
  const text = event === 'deploying' ? `Deploying ${sha.slice(0, 7)} to the preview` : event === 'ready' ? `Preview runs ${sha.slice(0, 7)}` : `Preview deploy failed${detail ? `: ${detail}` : ''}`
  return { state: STATUS_STATE[event], context: STATUS_CONTEXT, description: text.length > 140 ? `${text.slice(0, 137)}...` : text, ...(siteUrl && event === 'ready' ? { target_url: siteUrl } : {}) }
}

// Addresses, the commit and the expiry only. Nothing from the instance's variables or keys goes in a comment.
export function commentBody(input: { app: string; pr: number; event: PreviewEvent; apiUrl: string; siteUrl: string; sha: string | null; expiresAt: number | null; detail?: string }) {
  const commit = input.sha ? `\`${input.sha.slice(0, 7)}\`` : 'no commit yet'
  const heading = {
    deploying: `Preview for #${input.pr} is deploying ${commit}`,
    ready: `Preview for #${input.pr} runs ${commit}`,
    failed: `Preview for #${input.pr} could not deploy ${commit}`,
    removed: `Preview for #${input.pr} was removed`,
  }[input.event]
  const lines = [COMMENT_MARK, `**${input.app}**: ${heading}`, '']
  if (input.event !== 'removed') {
    lines.push('| | |', '| --- | --- |', `| Convex API | ${input.apiUrl} |`, `| HTTP actions | ${input.siteUrl} |`)
    if (input.expiresAt) lines.push(`| Removed if idle after | ${new Date(input.expiresAt).toISOString().slice(0, 16).replace('T', ' ')} UTC |`)
    lines.push('')
  }
  if (input.detail) lines.push(input.event === 'failed' ? `Error: ${input.detail}` : input.detail, '')
  lines.push('<sub>Posted by Camberdock. The preview is an empty instance: no production data or secrets.</sub>')
  return lines.join('\n')
}

// One writer per panel. Errors carry githubStatus so a deleted comment can be posted again.
export function githubWriter(api: string, token: string, request: typeof fetch = fetch): GithubSend {
  return async (method, path, body) => {
    if (!/^\/repos\/[\w.-]+\/[\w.-]+\/(statuses\/[0-9a-f]{40}|issues\/\d+\/comments|issues\/comments\/\d+)$/.test(path)) throw new Error(`Not posting to ${path}: only statuses and pull request comments are written`)
    const res = await request(`${api}${path}`, {
      method,
      redirect: 'error',
      headers: { accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'camberdock', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) {
      const hint = res.status === 401 ? '. GITHUB_TOKEN was refused' : res.status === 403 || res.status === 404 ? '. Check GITHUB_TOKEN may write commit statuses and pull request comments on this repository' : ''
      throw Object.assign(new Error(`GitHub answered ${res.status}${hint}`), { githubStatus: res.status })
    }
    return res.status === 204 ? null : res.json()
  }
}
