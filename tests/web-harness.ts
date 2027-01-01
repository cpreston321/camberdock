// Runs one component's hooks without a DOM: React's dispatcher is swapped for the length of a render,
// and the returned elements are read and clicked directly. Children are not rendered.
import React from '../web/node_modules/react'

const internals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE

export type Element = { type: any; props: any }
const isElement = (value: unknown): value is Element => Boolean(value) && typeof value === 'object' && '$$typeof' in (value as object) && 'props' in (value as object)

function walk(node: unknown, visit: (node: unknown) => void) {
  if (Array.isArray(node)) return node.forEach((child) => walk(child, visit))
  visit(node)
  if (isElement(node)) for (const [key, value] of Object.entries(node.props)) if (key === 'children' || Array.isArray(value) || isElement(value)) walk(value, visit)
}

export function mount(Component: (props: any) => any, first: object = {}) {
  let props: any = first
  let tree: unknown
  let cursor = 0
  let dirty = false
  let pending: (() => void)[] = []
  const slots: any[] = []
  const changed = (before: unknown[] | undefined, after: unknown[] | undefined) => !before || !after || after.some((value, at) => !Object.is(value, before[at]))
  const memo = (make: () => unknown, deps?: unknown[]) => {
    const at = cursor++
    if (!slots[at] || changed(slots[at].deps, deps)) slots[at] = { deps, value: make() }
    return slots[at].value
  }
  const effect = (run: () => any, deps?: unknown[]) => {
    const at = cursor++
    const before = slots[at]
    if (before && !changed(before.deps, deps)) return
    const slot = (slots[at] = { deps, cleanup: before?.cleanup })
    pending.push(() => {
      slot.cleanup?.()
      slot.cleanup = run()
    })
  }
  const state = (initial: unknown) => {
    const at = cursor++
    slots[at] ??= { value: typeof initial === 'function' ? initial() : initial }
    const slot = slots[at]
    return [
      slot.value,
      (next: any) => {
        const value = typeof next === 'function' ? next(slot.value) : next
        if (!Object.is(value, slot.value)) dirty = true
        slot.value = value
      },
    ]
  }
  const dispatcher = {
    useState: state,
    useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
    useMemo: memo,
    useCallback: (run: unknown, deps: unknown[]) => memo(() => run, deps),
    useEffect: effect,
    useLayoutEffect: effect,
    useId: () => memo(() => 'id', []),
    useContext: (context: any) => context._currentValue,
    useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  }
  const render = () => {
    cursor = 0
    dirty = false
    const before = internals.H
    internals.H = dispatcher
    try {
      tree = Component(props)
    } finally {
      internals.H = before
    }
    const effects = pending
    pending = []
    effects.forEach((run) => run())
  }
  const all = (match: (element: Element) => boolean) => {
    const found: Element[] = []
    walk(tree, (node) => isElement(node) && match(node) && found.push(node))
    return found
  }
  const find = (match: (element: Element) => boolean) => {
    const found = all(match)[0]
    if (!found) throw new Error('No such element')
    return found
  }
  render()
  return {
    all,
    find,
    // Every string in the tree, including titles and descriptions passed as props.
    text() {
      const parts: string[] = []
      walk(tree, (node) => {
        if (typeof node === 'string' || typeof node === 'number') parts.push(String(node))
        else if (isElement(node)) for (const key of ['title', 'description', 'label', 'placeholder']) if (typeof node.props[key] === 'string') parts.push(node.props[key])
      })
      return parts.join(' ')
    },
    set(next: object) {
      props = next
      render()
    },
    // Lets replies land and renders until nothing changes.
    async settle(ms = 5) {
      do {
        await Bun.sleep(ms)
        render()
      } while (dirty)
    },
    unmount() {
      for (const slot of slots) slot?.cleanup?.()
    },
  }
}

export type Call = { method: string; path: string; body: any }
export function serve(answer: (call: Call) => unknown) {
  const calls: Call[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const call = { method: init.method!, path: String(url).replace(/^\/api/, ''), body: init.body ? JSON.parse(String(init.body)) : undefined }
    calls.push(call)
    const reply = await answer(call)
    return reply instanceof Response ? reply : Response.json(reply ?? {})
  }) as typeof fetch
  return calls
}
export const failure = (error: string, status = 500, extra: object = {}) => Response.json({ error, ...extra }, { status })
export function deferred<T = unknown>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => (resolve = done))
  return { promise, resolve }
}
