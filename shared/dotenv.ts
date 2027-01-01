export type Dotenv = {
  entries: { name: string; value: string }[]
  /** Lines that cannot be read for certain. Save nothing from a text that has any: a value may be cut short. */
  problems: string[]
}

const ASSIGN = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=(.*)$/
const QUOTED = { '"': /^"((?:\\[\s\S]|[^"\\])*)"/, "'": /^'([^']*)'/ }
const ESCAPES: Record<string, string> = { n: '\n', r: '\r', '"': '"', '\\': '\\' }

/**
 * The text of a .env file. Single quotes keep a value as it is, double quotes read \n, \r, \" and \\,
 * and either may span lines. Problems name the line and the variable, never the value.
 */
export function parseDotenv(text: string): Dotenv {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/)
  const entries = new Map<string, string>()
  const problems: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(#|$)/.test(lines[i])) continue
    const line = i + 1
    const match = lines[i].match(ASSIGN)
    if (!match) {
      problems.push(`Line ${line} is not KEY=value. Put a value that spans lines in quotes.`)
      continue
    }
    const [, name, rest] = match
    const start = rest.trimStart()
    const quote = start[0]
    if (quote === '"' || quote === "'") {
      const tail = [start, ...lines.slice(i + 1)].join('\n')
      const found = tail.match(QUOTED[quote])
      if (!found) {
        // Where the value ends is unknown, so nothing after it can be read either.
        problems.push(`Line ${line}: the quote that opens ${name} is never closed.`)
        break
      }
      i += found[0].split('\n').length - 1
      if (!/^\s*(#.*)?$/.test(tail.slice(found[0].length).split('\n', 1)[0])) problems.push(`Line ${line}: ${name} has text after its closing quote.`)
      else entries.set(name, quote === "'" ? found[1] : found[1].replace(/\\([nr"\\])/g, (_, char: string) => ESCAPES[char]))
    } else if (rest.startsWith('#')) {
      problems.push(`Line ${line}: put ${name} in quotes if its value starts with #.`)
    } else entries.set(name, rest.replace(/\s#.*$/, '').trim())
  }
  return { entries: [...entries].map(([name, value]) => ({ name, value })), problems }
}
