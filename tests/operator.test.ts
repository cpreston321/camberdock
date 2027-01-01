import { expect, spyOn, test } from 'bun:test'
import { clientEnv, publicConfig, safeLink } from '../web/src/operator'
import { call, downloadBackup, type Instance, recall } from '../web/src/api'

test('client variables never include private credentials or paths', () => {
  expect(clientEnv({url:'https://cloud.example.com/path'}, 'expo')).toBe('EXPO_PUBLIC_CONVEX_URL=https://cloud.example.com\n')
  for (const value of ['javascript:alert(1)', 'https://test:secret@example.com', 'https://example.com/?token=secret', 'http://example.com']) expect(safeLink(value)).toBe('')
})
test('configuration export uses an explicit allowlist including nested limits', () => {
  const inst = {name:'demo', tag:'stable', env:{ password:'secret' }, limits:{backendMemory:'2G',key:'secret'},siteUrl:'https://share.example.com',url:'https://example.com?token=secret'} as unknown as Instance
  expect(JSON.stringify(publicConfig(inst))).not.toContain('secret')
  expect(publicConfig(inst).siteHost).toBe('share.example.com')
})

test('the Code tab is kept for the next visit, like the other tabs', async () => {
  const fetching = spyOn(globalThis, 'fetch').mockImplementation((async () => Response.json({ versions: [] })) as unknown as typeof fetch)
  try {
    await call('GET', '/instances/abc-123/code')
    expect(recall<object>('/instances/abc-123/code')).toEqual({ versions: [] })
  } finally {
    fetching.mockRestore()
  }
})
test('a downloaded backup is let go of again', async () => {
  const link = { href: '', download: '', click() {} }
  const before = globalThis.document
  globalThis.document = { createElement: () => link } as unknown as Document
  const fetching = spyOn(globalThis, 'fetch').mockImplementation((async () => new Response('zip', { headers: { 'content-type': 'application/zip' } })) as unknown as typeof fetch)
  const later = spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void) => (run(), 0)) as unknown as typeof setTimeout)
  const revoked = spyOn(URL, 'revokeObjectURL')
  try {
    await downloadBackup('abc', { name: 'a.zip' } as Parameters<typeof downloadBackup>[1])
    expect(link.href).toStartWith('blob:')
    expect(revoked).toHaveBeenCalledWith(link.href)
  } finally {
    for (const spy of [fetching, later, revoked]) spy.mockRestore()
    globalThis.document = before
  }
})
