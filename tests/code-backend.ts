import { brotliDecompressSync } from 'node:zlib'
import { hashOf } from '../server/code/packages'
import type { CodeModule } from '../shared/code'

export const module = (path: string, source: string, from?: string, environment = 'isolate'): CodeModule => ({ path, source, sourceMap: from ? JSON.stringify({ sources: ['../node_modules/convex/src/server/schema.ts', from] }) : null, environment })

// A backend that takes pushes like Convex does: what start_push checked is only live after finish_push.
export function fakeBackend() {
  type Live = { modules: CodeModule[]; components: { path: string; modules: CodeModule[] }[]; at: number }
  const state = { live: { modules: [], components: [], at: 0 } as Live, schemaStatus: { type: 'complete' } as object, dropFunction: false, pushes: [] as any[], finished: 0, reads: 0, env: ['API_KEY'], unmounted: false }
  const functionsOf = (modules: CodeModule[]) => modules.filter((entry) => entry.path !== 'convex.config.js' && entry.path !== 'schema.js').map((entry) => [entry.path, { functions: [{ name: 'run', udfType: 'Query', visibility: { kind: 'public' } }] }])
  const listed = (modules: CodeModule[]) => [...functionsOf(modules), ...modules.filter((entry) => entry.path === 'convex.config.js' || entry.path === 'schema.js').map((entry) => [entry.path, { functions: [] }])]
  const schemaOf = (modules: CodeModule[]) => modules.find((entry) => entry.path === 'schema.js')?.source
  let waiting: Live | null = null
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname.replace('/api/', '')
      const raw = new Uint8Array(await req.arrayBuffer())
      const body = JSON.parse((req.headers.get('content-encoding') === 'br' ? brotliDecompressSync(raw) : Buffer.from(raw)).toString())
      const { live } = state
      if (body.adminKey !== 'key') return new Response('no', { status: 403 })
      if (req.headers.get('authorization') !== 'Convex key') return new Response('no', { status: 403 })
      if (path === 'get_config_hashes') return Response.json({ moduleHashes: live.modules.map((entry) => ({ path: entry.path, hash: hashOf(entry) })), nodeVersion: null })
      if (path === 'get_config') return state.reads++, Response.json({ config: { functions: 'convex/' }, modules: live.modules, udfServerVersion: '1.52.0' })
      if (path === 'query') {
        const parts = live.components.map((component, index) => ({ id: `c${index}`, ...component }))
        const value = {
          '_system/frontend/deploymentEvents:lastPushEvent': { _creationTime: live.at },
          '_system/frontend/components:list': [{ id: 'root', state: 'active' }, ...parts.map(({ id }) => ({ id, state: 'active' })), ...(state.unmounted ? [{ id: 'gone', state: 'unmounted' }] : [])],
          '_system/frontend/modules:listForAllComponents': [[null, listed(live.modules)], ...parts.map(({ id, modules }) => [id, listed(modules)]), ...(state.unmounted ? [['gone', [['old.js', { functions: [] }]]]] : [])],
          '_system/frontend/getSchemas': { active: schemaOf(body.args.componentId ? parts.find(({ id }) => id === body.args.componentId)!.modules : live.modules) },
          '_system/cli/queryEnvironmentVariables': state.env.map((name) => ({ name, value: 'secret' })),
        }[body.path as string]
        return Response.json({ status: 'success', value })
      }
      if (path === 'deploy2/start_push') {
        state.pushes.push(body)
        const whole = (part: any) => [part.definition, part.schema, ...(part.changedModules ?? part.functions)].filter(Boolean)
        waiting = { modules: whole(body.appDefinition), components: body.componentDefinitions.map((part: any) => ({ path: part.definitionPath, modules: whole(part) })), at: Date.now() }
        const analysis = Object.fromEntries([{ path: '', modules: waiting.modules }, ...waiting.components].map((part) => [part.path, { functions: state.dropFunction ? {} : Object.fromEntries(functionsOf(part.modules)) }]))
        return Response.json({ analysis, schemaChange: 'change' })
      }
      if (path === 'deploy2/wait_for_schema') return Response.json(state.schemaStatus)
      if (path === 'deploy2/finish_push') return state.finished++, (state.live = waiting!), Response.json({})
      return new Response('unknown', { status: 404 })
    },
  })
  return { state, server, url: `http://127.0.0.1:${server.port}` }
}
