import { readFile, rename, writeFile } from 'node:fs/promises'
import type { Release, ReleaseCategory, ReleaseRisk, ReleaseSummary } from '../../shared/upkeep'

export type Commit = { sha: string; title: string }

// First match wins, so a commit that is both a fix and a migration counts as a migration.
const RULES: [ReleaseCategory, RegExp][] = [
  ['dashboard', /^dashboard[:(]/i],
  ['breaking', /breaking|\bremove[sd]? (support|the|deprecated)|drop(s|ped)? support|no longer support|deprecat/i],
  ['migration', /migrat|schema version|database version|bump (the )?persistence|data format/i],
  ['security', /secur|\bcve\b|vulnerab|\bxss\b|csrf|sanitiz|escape .*input|privilege|exploit/i],
  ['storage', /storage|\bs3\b|postgres|mysql|sqlite|persistence|snapshot export|\bexport\b|\bimport\b|search index|vector|text index|retention/i],
  ['reliability', /\bfix|panic|crash|leak|deadlock|\brace\b|retry|timeout|hang|oom|out of memory/i],
  ['performance', /\bperf|faster|speed ?up|optimi[sz]|latency|throughput|\bcache|reduce (memory|cpu)/i],
  ['feature', /^(add|support|introduce|enable|allow|implement|new)\b|\badd(s|ed)? (support|a |an |new)/i],
]
const WEIGHT: Record<ReleaseCategory, number> = { breaking: 0, migration: 1, security: 2, storage: 3, reliability: 4, performance: 5, feature: 6, other: 7, dashboard: 8 }
const NAMES: Record<ReleaseCategory, [string, string]> = {
  breaking: ['breaking change', 'breaking changes'],
  migration: ['migration', 'migrations'],
  security: ['security fix', 'security fixes'],
  storage: ['storage change', 'storage changes'],
  reliability: ['fix', 'fixes'],
  performance: ['performance change', 'performance changes'],
  feature: ['feature', 'features'],
  dashboard: ['dashboard change', 'dashboard changes'],
  other: ['other change', 'other changes'],
}

export function categorize(title: string): ReleaseCategory {
  return RULES.find(([, pattern]) => pattern.test(title))?.[0] ?? 'other'
}

export function riskOf(counts: Partial<Record<ReleaseCategory, number>>): ReleaseRisk {
  if (counts.breaking || counts.migration) return 'high'
  if (counts.security || counts.storage) return 'medium'
  return 'low'
}

// Built from commit titles only. The UI says so and links the full comparison.
export function summarize(input: { from: string; to: string; total: number; url: string | null; commits: Commit[] }, maxHighlights = 8): ReleaseSummary {
  const tagged = input.commits.map((commit) => ({ ...commit, title: commit.title.split('\n')[0].trim(), category: categorize(commit.title.split('\n')[0]) }))
  const counts: Partial<Record<ReleaseCategory, number>> = {}
  for (const commit of tagged) counts[commit.category] = (counts[commit.category] ?? 0) + 1
  const order = (Object.keys(counts) as ReleaseCategory[]).filter((category) => category !== 'other' && category !== 'dashboard').sort((a, b) => WEIGHT[a] - WEIGHT[b])
  const total = Math.max(input.total, tagged.length)
  const parts = order.map((category) => `${counts[category]} ${NAMES[category][counts[category] === 1 ? 0 : 1]}`)
  const headline = !total ? 'No changes.' : `${total} commit${total === 1 ? '' : 's'}${parts.length ? `: ${parts.join(', ')}` : ''}.`
  const highlights = tagged
    .map((commit, index) => ({ commit, index }))
    .filter(({ commit }) => commit.category !== 'dashboard' && commit.category !== 'other')
    .sort((a, b) => WEIGHT[a.commit.category] - WEIGHT[b.commit.category] || a.index - b.index)
    .slice(0, maxHighlights)
    .map(({ commit }) => ({ sha: commit.sha, title: commit.title, category: commit.category }))
  return { from: input.from, to: input.to, total, read: tagged.length, counts, risk: riskOf(counts), headline, highlights, url: input.url }
}

// The commit most instances run is the base a release is compared with when no earlier release is known.
export function commonCommit(commits: (string | null | undefined)[]): string | null {
  const seen = new Map<string, number>()
  for (const commit of commits) if (commit && /^[0-9a-f]{7,40}$/.test(commit)) seen.set(commit, (seen.get(commit) ?? 0) + 1)
  return [...seen].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? null
}

export const sameCommit = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && (a.startsWith(b) || b.startsWith(a)))

export class ReleaseLog {
  private list: Release[] = []
  constructor(
    private file: string,
    private keep = 20,
  ) {}

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'))
      this.list = Array.isArray(parsed) ? parsed.filter((entry) => typeof entry?.commit === 'string') : []
    } catch {
      this.list = []
    }
    return this
  }

  private async save() {
    const temp = `${this.file}.tmp`
    await writeFile(temp, JSON.stringify(this.list, null, 2))
    await rename(temp, this.file)
  }

  all() {
    return [...this.list]
  }

  has(commit: string) {
    return this.list.some((entry) => sameCommit(entry.commit, commit))
  }

  // Newest first. Returns the release a new one should be compared with.
  async detect(commit: string, built: string, now = Date.now()): Promise<{ release: Release; previous: Release | null } | null> {
    if (this.has(commit)) return null
    const release: Release = { commit, built, detectedAt: now, summary: null, summaryError: null }
    const previous = this.list[0] ?? null
    this.list = [release, ...this.list].slice(0, this.keep)
    await this.save()
    return { release, previous }
  }

  async describe(commit: string, change: { summary: ReleaseSummary | null; summaryError: string | null }) {
    const entry = this.list.find((release) => release.commit === commit)
    if (!entry) return
    Object.assign(entry, change)
    await this.save()
  }

  missingSummary() {
    return this.list.filter((release) => !release.summary)
  }
}
