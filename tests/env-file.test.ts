import { expect, test } from 'bun:test'
import { parseDotenv } from '../shared/dotenv'
import { envFile } from '../web/src/envFile'
const url = 'https://api.example.com'
for (const [framework, prefix] of [['vite', 'VITE'], ['next', 'NEXT_PUBLIC'], ['expo', 'EXPO_PUBLIC']] as const) {
  test(framework + ' downloads only public URLs by default', () => {
    expect(envFile(framework, url, url + '/site')).toBe(`${prefix}_CONVEX_URL=${url}\n${prefix}_CONVEX_SITE_URL=${url}/site\n`)
    expect(envFile(framework, url, null, 'test|abc')).toBe(`${prefix}_CONVEX_URL=${url}\nCONVEX_SELF_HOSTED_URL=${url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=test|abc\n`)
  })
}
test('reject unsafe values without printing them', () => {
  for (const value of ['x\nEXTRA=1', '$SECRET', 'x#y', '']) expect(() => envFile('vite', url, null, value)).toThrow('Cannot safely export CONVEX_SELF_HOSTED_ADMIN_KEY.')
})

const read = (text: string) => {
  const { entries, problems } = parseDotenv(text)
  expect(problems).toEqual([])
  return Object.fromEntries(entries.map((entry) => [entry.name, entry.value]))
}
test('a pasted .env: comments, export, spaces and the last of two names', () => {
  expect(read('\uFEFF# note\r\n\r\n  export A=1\r\nB = two words  # why\nC=a#b\nA=3')).toEqual({ A: '3', B: 'two words', C: 'a#b' })
})
test('a pasted .env: empty values stay empty, also before a comment', () => {
  expect(read('A=\nB= # nothing\nC=""\nD=\'\' # nothing\nE=  ')).toEqual({ A: '', B: '', C: '', D: '', E: '' })
})
test('a pasted .env: quotes are removed, also before a comment', () => {
  expect(read('A="abc" # prod\nB=\'x # y\'#z\nC= "  padded  "\nD="it\'s"')).toEqual({ A: 'abc', B: 'x # y', C: '  padded  ', D: "it's" })
})
test('a pasted .env: escapes are read inside double quotes only', () => {
  expect(read(String.raw`A="one\ntwo"` + '\n' + String.raw`B="{\"a\":\"c:\\new\"}"` + '\n' + String.raw`C='one\ntwo\'` + '\n' + String.raw`D="\d+"` + '\n' + String.raw`E=a\nb`))
    .toEqual({ A: 'one\ntwo', B: String.raw`{"a":"c:\new"}`, C: String.raw`one\ntwo` + '\\', D: String.raw`\d+`, E: String.raw`a\nb` })
})
test('a pasted .env: a quoted value may span lines', () => {
  const key = '-----BEGIN PRIVATE KEY-----\nMIIabc\nZm9vYmFy==\n-----END PRIVATE KEY-----'
  expect(read(`KEY="${key}" # signing\r\nJSON='{\n  "a": 1\n}'\nNEXT=1`.replace(/\n/g, '\r\n'))).toEqual({ KEY: key, JSON: '{\n  "a": 1\n}', NEXT: '1' })
})
test('a pasted .env: what cannot be read for certain is said, without the value', () => {
  const problems = (text: string) => parseDotenv(text).problems
  expect(problems('A="never\nB=2')).toEqual(['Line 1: the quote that opens A is never closed.'])
  expect(parseDotenv('A="never\nB=2').entries).toEqual([])
  expect(problems('A="se" cret"')).toEqual(['Line 1: A has text after its closing quote.'])
  expect(problems('A=1\nB=#secret')).toEqual(['Line 2: put B in quotes if its value starts with #.'])
  expect(problems('KEY=-----BEGIN KEY-----\nMIIabc\n-----END KEY-----')).toEqual([2, 3].map((line) => `Line ${line} is not KEY=value. Put a value that spans lines in quotes.`))
})
