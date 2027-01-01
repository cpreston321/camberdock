import { expect, test } from 'bun:test'
import { type AddressInfo, connect, createServer } from 'node:net'
import { egress, isPublic } from '../server/builder'

test('only public addresses are public', () => {
  for (const ip of ['10.0.1.5', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '', '::1', '999.1.1.1', '2130706433']) expect(isPublic(ip)).toBe(false)
  for (const ip of ['104.16.0.1', '172.32.0.1', '100.128.0.1', '11.0.0.1', '8.8.8.8']) expect(isPublic(ip)).toBe(true)
})

test('a build gets out to public TLS addresses and nowhere else', async () => {
  const web = createServer((socket) => socket.on('data', (data) => socket.end(`got ${data}`)))
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve))
  const dialled: string[] = []
  const names: Record<string, string> = { 'registry.npmjs.org': '104.16.0.1', 'coolify': '10.0.1.2', 'rebind.example': '169.254.169.254' }
  const way = egress(async (host) => names[host] ?? host, (ip) => (dialled.push(ip), connect((web.address() as AddressInfo).port, '127.0.0.1')))
  await new Promise<void>((resolve) => way.listen(0, '127.0.0.1', resolve))
  const say = (text: string, then = '') =>
    new Promise<string>((resolve) => {
      let seen = ''
      const socket = connect((way.address() as AddressInfo).port, '127.0.0.1', () => socket.write(text))
      socket.on('data', (data) => {
        seen += data
        if (then && seen.includes('200 Connected')) socket.write(then), (then = '')
      })
      socket.on('close', () => resolve(seen))
      socket.on('error', () => resolve(seen))
    })
  const ask = (where: string) => say(`CONNECT ${where} HTTP/1.1\r\nhost: x\r\n\r\n`, 'hello')
  expect(await ask('registry.npmjs.org:443')).toContain('got hello')
  for (const where of ['coolify:443', 'rebind.example:443', '127.0.0.1:443', '104.16.0.1:22', 'registry.npmjs.org:80', '[::1]:443']) expect(await ask(where)).toContain('403')
  expect(await say('GET http://coolify:8080/ HTTP/1.1\r\n\r\n')).toContain('403')
  expect(dialled).toEqual(['104.16.0.1'])
  way.close()
  web.close()
})
