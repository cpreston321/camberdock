// An S3 bucket in memory, path-style, enough for Bun's S3Client: put, get, head, delete and list.
export function fakeS3() {
  const objects = new Map<string, { body: Uint8Array; modified: number }>()
  const state = { corruptReads: false, failDeletes: false, failManifestReads: false, delayManifestReads: 0 }
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url)
      const [, bucket, ...rest] = url.pathname.split('/')
      const key = decodeURIComponent(rest.join('/'))
      if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
        const prefix = url.searchParams.get('prefix') ?? ''
        const contents = [...objects]
          .filter(([name]) => name.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, object]) => `<Contents><Key>${name}</Key><LastModified>${new Date(object.modified).toISOString()}</LastModified><Size>${object.body.length}</Size><ETag>"e"</ETag></Contents>`)
          .join('')
        return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${bucket}</Name><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`, { headers: { 'content-type': 'application/xml' } })
      }
      if (req.method === 'PUT') {
        objects.set(key, { body: new Uint8Array(await req.arrayBuffer()), modified: Date.now() })
        return new Response('', { headers: { etag: '"e"' } })
      }
      if (state.failDeletes && req.method === 'DELETE') return new Response('<Error><Code>InternalError</Code></Error>', { status: 500, headers: { 'content-type': 'application/xml' } })
      if (key.endsWith('.zip.json') && req.method !== 'PUT') {
        await new Promise((resolve) => setTimeout(resolve, state.delayManifestReads))
        if (state.failManifestReads) return new Response('<Error><Code>InternalError</Code></Error>', { status: 500, headers: { 'content-type': 'application/xml' } })
      }
      const object = objects.get(key)
      if (!object) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404, headers: { 'content-type': 'application/xml' } })
      if (req.method === 'DELETE') return objects.delete(key), new Response(null, { status: 204 })
      const body = state.corruptReads && key.endsWith('.zip') ? object.body.map((byte, i) => (i === 40 ? byte ^ 1 : byte)) : object.body
      if (req.method === 'HEAD') return new Response(null, { headers: { 'content-length': String(body.length), etag: '"e"', 'last-modified': new Date(object.modified).toUTCString() } })
      return new Response(body, { headers: { 'content-length': String(body.length) } })
    },
  })
  const env = { BACKUP_S3_BUCKET: 'backups', BACKUP_S3_ENDPOINT_URL: `http://127.0.0.1:${server.port}`, BACKUP_S3_ACCESS_KEY_ID: 'id', BACKUP_S3_SECRET_ACCESS_KEY: 'secret-key-value' }
  return { server, objects, state, env, put: (key: string, body: Uint8Array | string, modified = Date.now()) => objects.set(key, { body: typeof body === 'string' ? new TextEncoder().encode(body) : body, modified }) }
}
