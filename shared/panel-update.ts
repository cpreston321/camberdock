export type UpdateNote = { title: string; text: string }
// `ask`: this release needs someone to read `before` first, so it never installs itself.
export type PanelRelease = { version: string; builtAt: string | null; notes: UpdateNote[]; before: string[] }
export type PanelUpdate = {
  current: string
  // Whether this server can switch the panel by itself (camberdock's helper is installed).
  helper: boolean
  auto: boolean
  quietHour: number
  next: PanelRelease | null
  phase: 'none' | 'available' | 'ready' | 'switching' | 'failed'
  problem: string | null
  waitingFor: string | null
  // Shown once after a new version started, until dismissed.
  arrived: { from: string; at: number; notes: UpdateNote[] } | null
}

const parse = (version: string) => {
  const match = version.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/)
  return match ? { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4]?.split('.') ?? null } : null
}

/** Semantic version order. Something that is no version is never newer. */
export function isNewer(candidate: string, than: string): boolean {
  const a = parse(candidate)
  const b = parse(than)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] > b.numbers[i]
  if (!a.pre || !b.pre) return !a.pre && Boolean(b.pre)
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const [x, y] = [a.pre[i], b.pre[i]]
    if (x === undefined || y === undefined) return y === undefined
    if (x === y) continue
    const [nx, ny] = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (nx && ny) return Number(x) > Number(y)
    return nx === ny ? x > y : ny
  }
  return false
}

/** One version's part of the changelog, heading included. Empty when it has none. */
export function sectionOf(changelog: string, version: string): string[] {
  const lines = changelog.split('\n')
  const from = lines.findIndex((line) => line.startsWith('## ') && line.slice(3).trim().split(/\s/)[0].replace(/^v/, '') === version)
  if (from < 0) return []
  const end = lines.findIndex((line, i) => i > from && line.startsWith('## '))
  return lines.slice(from, end < 0 ? undefined : end)
}

/** One version's part of the changelog. Bullets become notes, except those under "Before you update". */
export function readNotes(changelog: string, version: string): Pick<PanelRelease, 'notes' | 'before'> {
  const notes: UpdateNote[] = []
  const before: string[] = []
  let warning = false
  const plain = (text: string) => text.replace(/\s*See \[[^\]]*\]\([^)]*\)\.?/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '').trim()
  for (const line of sectionOf(changelog, version).slice(1)) {
    if (line.startsWith('### ')) warning = /before you update/i.test(line)
    const bullet = line.match(/^- (.+)$/)?.[1]
    if (!bullet) continue
    if (warning) {
      before.push(plain(bullet).slice(0, 400))
      continue
    }
    const bold = bullet.match(/^\*\*(.+?)\*\*[:.]?\s*(.*)$/)
    const [first, ...rest] = plain(bullet).split(/(?<=\.)\s/)
    notes.push(bold ? { title: plain(bold[1]).slice(0, 120), text: plain(bold[2]).slice(0, 600) } : { title: first.replace(/\.$/, '').slice(0, 200), text: rest.join(' ').slice(0, 600) })
  }
  return { notes: notes.slice(0, 40), before: before.slice(0, 10) }
}
