import { eachLimit } from '../server/services/concurrency'

const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch() {
  await Bun.sleep(10)
  return new Response('demo')
}})
try {
  for (const count of [10, 50, 100]) {
    let peak = 0, active = 0
    const start = performance.now()
    await eachLimit(Array.from({length:count}), 6, async () => {
      peak = Math.max(++active, peak)
      await (await fetch(new URL('/version', server.url))).text()
      active--
    })
    console.log({ count, peak, elapsedMs: Math.round(performance.now()-start), rssMiB: Math.round(process.memoryUsage().rss/2**20) })
  }
} finally { server.stop(true) }
