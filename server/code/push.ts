// Lets CI deploy with a token instead of the admin key. The Convex CLI talks to the panel as if it were the backend:
// the panel checks the token, puts the real key in, and passes on only the calls a deploy makes.
import { brotliCompressSync, brotliDecompressSync, constants } from 'node:zlib'
import type { TokenIdentity } from '../access/tokens'
import type { CodeInstance, createCodeHistory } from './index'

// The CLI drops any path from the address it is given, so these sit at the root and the token says which instance is meant.
const CALLS = new Set(['get_config_hashes', 'deploy2/evaluate_push', 'deploy2/evaluate_schema', 'deploy2/start_push', 'deploy2/wait_for_schema', 'deploy2/finish_push', 'deploy2/report_push_completed'])
const MAX_BYTES = 100 * 1024 * 1024
const LONGEST = 600_000
// After start_push the CLI checks types, which takes minutes in a large app, before it calls again.
const IDLE = 5 * 60_000
// Cloudflare gives up on a request after 100 seconds.
const UNDO_WAIT = 80_000
export const UNDO_PATH = '/api/v1/undo-deploy'

type Log = (line: string) => void
type Session = { token: string; busy: number; seen: number; log: Log; end: (error?: Error) => void }
export type PushDeps = {
  find: (uuid: string) => CodeInstance | undefined
  adminKey: (uuid: string) => Promise<string>
  code: ReturnType<typeof createCodeHistory>
  startJob: (kind: string, inst: CodeInstance, work: (log: Log) => Promise<void>) => unknown
  redact: (text: string) => string
  idleMs?: number
}

const answer = (status: number, message: string, code = 'Camberdock') => Response.json({ code, message, error: message }, { status, headers: { 'cache-control': 'no-store' } })
const fail = (message: string, status: number) => Object.assign(new Error(message), { status })
/** The token in the header the Convex CLI sends, when it is one of the panel's. */
export const convexToken = (req: Request) => req.headers.get('authorization')?.match(/^Convex (sbk_\S+)$/)?.[1] ?? null

export function createPushes(deps: PushDeps) {
  const sessions = new Map<string, Session>()
  const idle = deps.idleMs ?? IDLE

  // Shows the deploy as a job, which also keeps backups, upgrades and other deploys of the instance out of its way.
  function open(inst: CodeInstance, who: TokenIdentity): Session {
    const running = sessions.get(inst.uuid)
    if (running) {
      if (running.token !== who.id || running.busy) throw fail(`Another deploy of ${inst.name} is running. Try again when it is done.`, 409)
      return running
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const early: string[] = []
    const session: Session = {
      token: who.id, busy: 0, seen: Date.now(), log: (line) => void early.push(line),
      end: (error) => {
        clearInterval(timer)
        if (sessions.get(inst.uuid) === session) sessions.delete(inst.uuid)
        error ? reject(error) : resolve()
      },
    }
    const timer = setInterval(() => {
      if (!session.busy && Date.now() - session.seen > idle) session.end(new Error('The deploy stopped halfway, so the backend did not switch. Nothing was changed.'))
    }, Math.min(idle, 10_000))
    try {
      deps.startJob('Deploy from CI', inst, (log) => {
        early.forEach(log)
        session.log = log
        return promise
      })
    } catch (error) {
      clearInterval(timer)
      throw error
    }
    sessions.set(inst.uuid, session)
    return session
  }

  async function forward(inst: CodeInstance, call: string, body: Record<string, unknown>, packed: boolean) {
    const key = await deps.adminKey(inst.uuid)
    const text = JSON.stringify({ ...body, adminKey: key })
    const res = await fetch(`${inst.url}/api/${call}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Convex ${key}`, ...(packed ? { 'content-encoding': 'br' } : {}) },
      body: packed ? brotliCompressSync(text, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } }) : text,
      signal: AbortSignal.timeout(LONGEST),
    })
    const reply = await res.text()
    return { ok: res.ok, status: res.status, reply: res.ok ? reply : deps.redact(reply.replaceAll(key, '[redacted]')) }
  }

  async function read(req: Request) {
    const raw = new Uint8Array(await req.arrayBuffer())
    const packed = req.headers.get('content-encoding') === 'br'
    let body: unknown
    try {
      body = JSON.parse((packed ? brotliDecompressSync(raw, { maxOutputLength: MAX_BYTES }) : Buffer.from(raw)).toString())
    } catch {}
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('That is not what the Convex CLI sends', 400)
    return { body: body as Record<string, unknown>, packed }
  }

  async function push(req: Request, call: string, inst: CodeInstance, who: TokenIdentity): Promise<Response> {
    const { body, packed } = await read(req)
    const changes = (call === 'deploy2/start_push' || call === 'deploy2/finish_push') && body.dryRun !== true
    // Only a deploy in progress is kept alive here. Without one, as after a restart of the panel, finish_push opens its own.
    const session = changes ? open(inst, who) : sessions.get(inst.uuid)?.token === who.id ? sessions.get(inst.uuid)! : null
    if (session) session.busy++
    try {
      const finishing = changes && call === 'deploy2/finish_push'
      const before = changes ? await deps.code.starting(inst, who.id).catch((error: Error) => (session!.log(`The code that runs now could not be kept, so this deploy cannot be undone: ${deps.redact(error.message)}`), null)) : null
      if (changes && !finishing) session!.log('Checking the new code. What runs now stays until every check passes.')
      const { ok, status, reply } = await forward(inst, call, body, packed)
      if (changes && !ok) session!.end(new Error(`${status < 500 ? 'The backend refused the code, so nothing was changed.' : `The backend answered ${status}. Look at the Code tab to see what runs.`} ${messageOf(reply)}`.trim()))
      if (call === 'deploy2/wait_for_schema' && ok && session && body.dryRun !== true) {
        const { type, tableName } = JSON.parse(reply) as { type?: string; tableName?: string | null }
        if (type === 'failed') session.end(new Error(`The data does not fit the new schema${tableName ? ` (table ${tableName})` : ''}. Nothing was changed.`))
        if (type === 'raceDetected') session.end(new Error('Another deploy took over. Nothing was changed.'))
      }
      if (finishing && ok) {
        const message = typeof body.message === 'string' ? deps.redact(body.message).slice(0, 200) : null
        session!.log(`${inst.name} runs the new code.${message ? ` ${message}.` : ''}`)
        await deps.code.deployed(inst, { token: who.id, by: who.name, message, before }).catch((error: Error) => session!.log(`The new code could not be kept: ${deps.redact(error.message)}`))
        session!.end()
      }
      return new Response(reply, { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
    } catch (error) {
      // Whether the backend took it is unknown when the line broke, so this does not say that nothing changed.
      if (changes) session!.end(new Error(`The deploy was cut off: ${deps.redact((error as Error).message)}. Look at the Code tab to see what runs.`))
      throw error
    } finally {
      if (session) {
        session.busy--
        session.seen = Date.now()
      }
    }
  }

  async function undo(inst: CodeInstance, who: TokenIdentity): Promise<Response> {
    if (sessions.has(inst.uuid)) throw fail(`A deploy of ${inst.name} is running. Try again when it is done.`, 409)
    const step = await deps.code.lastDeploy(inst, who.id)
    if (!step) return Response.json({ state: 'unchanged', message: 'The last deploy did not change any code, or is already undone.' })
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    deps.startJob('Undo deploy', inst, async (log) => {
      try {
        await deps.code.restore(inst, step.before, step.after, log)
        await deps.code.undone(inst, who.id)
        resolve()
      } catch (error) {
        reject(Object.assign(error as Error, { status: 409 }))
        throw error
      }
    })
    const done = await Promise.race([promise.then(() => true), Bun.sleep(UNDO_WAIT).then(() => false)])
    return done
      ? Response.json({ state: 'undone', message: `${inst.name} runs the code from before that deploy again.` })
      : Response.json({ state: 'running', message: 'The backend is still checking the data. Follow it in the panel under Activity.' }, { status: 202 })
  }

  /** `keepOpen` lifts the server's time limit for a request, once its token has proved right. */
  async function handle(req: Request, url: URL, who: TokenIdentity, keepOpen: () => void): Promise<Response> {
    const call = url.pathname.replace(/^\/api\//, '')
    const undoing = url.pathname === UNDO_PATH
    if (!who.scopes.includes('code:deploy') || !who.instance) return answer(403, 'This token cannot deploy code. Create one on the Code tab of the instance.')
    if (!undoing && !CALLS.has(call)) return answer(403, 'This token can only deploy code. Other commands need the admin key of the instance.')
    if (req.method !== 'POST') return answer(405, 'Method not allowed')
    const inst = deps.find(who.instance)
    if (!inst) return answer(404, 'The instance of this token is gone')
    if (!inst.ready || !inst.url) return answer(409, `${inst.name} has to be running`)
    keepOpen()
    try {
      return undoing ? await undo(inst, who) : await push(req, call, inst, who)
    } catch (error) {
      const { message, status } = error as Error & { status?: number }
      return answer(status ?? 502, deps.redact(message))
    }
  }
  return { handle }
}

function messageOf(reply: string) {
  try {
    const { message } = JSON.parse(reply)
    if (typeof message === 'string') return message.slice(0, 300)
  } catch {}
  return ''
}
