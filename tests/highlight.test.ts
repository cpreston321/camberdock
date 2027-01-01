import { expect, test } from 'bun:test'
import { workflowOf } from '../web/src/CiDeploy'
import { highlight } from '../web/src/highlight'

test('colored code is still the same text, in the colors of the panel', () => {
  for (const [text, lang] of [[workflowOf('https://a.example.com'), 'yaml'], ["# Run\nA='x|y' \\\n  npx convex deploy", 'shellscript']] as const) {
    const lines = highlight(text, lang)
    expect(lines.map((line) => line.map(({ content }) => content).join('')).join('\n')).toBe(text)
    const colors = new Set(lines.flat().map(({ color }) => color))
    expect(colors.size).toBeGreaterThan(2)
    for (const color of colors) expect(color).toStartWith('var(--code-')
  }
})
