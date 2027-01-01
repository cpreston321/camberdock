// Preloaded into every panel the tests start. On macOS, with many test files opening and closing servers at
// once, a request to a server bound to all addresses is now and then answered by another process.
const serve = Bun.serve
Bun.serve = ((options: any) => serve({ ...options, hostname: options.hostname ?? '127.0.0.1' })) as typeof Bun.serve
export {}
