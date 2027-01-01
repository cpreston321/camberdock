import { afterEach, describe, expect, test } from 'bun:test'
import { createElement } from '../web/node_modules/react'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server'
import { EnvironmentsTab, NewApplication, PreviewsTab, TemplateEditor } from '../web/src/Applications'
import { keep } from '../web/src/api'
import Monitoring, { Browser, StorageHistory, StorageSection } from '../web/src/Monitoring'
import { UpdateDialog } from '../web/src/PanelUpdate'
import Protection from '../web/src/Protection'
import { Rehearsals } from '../web/src/Rehearsals'
import { DockerCleanup, Releases, UpgradeWindows } from '../web/src/Schedule'
import Servers, { MoveDialog, OrderDialog } from '../web/src/Servers'
import { SetupWizard } from '../web/src/SetupWizard'
import { TokenSettings } from '../web/src/TokenSettings'
import { Trends } from '../web/src/Trends'
import { deferred, type Element, failure, mount, serve } from './web-harness'

const realFetch = globalThis.fetch
const open: { unmount(): void }[] = []
const show = (...args: Parameters<typeof mount>) => {
  const view = mount(...args)
  open.push(view)
  return view
}
afterEach(() => {
  for (const view of open.splice(0)) view.unmount()
  globalThis.fetch = realFetch
})

const label = (text: string | RegExp) => (element: Element) => typeof element.props.label === 'string' && (typeof text === 'string' ? element.props.label === text : text.test(element.props.label))
const children = (text: string) => (element: Element) => [element.props.children].flat().join('') === text
const named = (name: string) => (element: Element) => typeof element.type === 'function' && element.type.name === name
const type = (element: Element, value: string) => element.props.onChange({ target: { value } })
const submit = (view: ReturnType<typeof mount>) => view.find((element) => element.type === 'form').props.onSubmit({ preventDefault() {} })
const noop = () => {}

describe('applications', () => {
  test('a project list that cannot load says why', async () => {
    serve(() => failure('Coolify is unreachable'))
    const view = show(NewApplication, { listing: { templates: [] }, busy: false, onStarted: noop })
    await view.settle()
    expect(view.text()).toContain('Coolify is unreachable')
  })

  test('grouping posts a stage that is still free, and never an instance that is taken', async () => {
    const calls = serve(() => ({}))
    const state = { instances: [{ uuid: 'a', name: 'A' }, { uuid: 'b', name: 'B' }], jobs: [] }
    const app = { id: 'app', name: 'App', templateId: 't', environments: [] as object[] }
    const props = (current: typeof app) => ({ app: current, listing: { applications: [current], templates: [], presets: [] }, state, busy: false, reload: noop, onRemoved: noop })
    const view = show(EnvironmentsTab, props(app))
    view.find(label('Instance')).props.onValueChange('a')
    await view.settle()
    view.set(props({ ...app, environments: [{ uuid: 'a', name: 'A', stage: 'production' }] }))
    expect(view.find(label('Instance')).props.value).toBe('')
    expect(view.find(label('As')).props.value).toBe('development')
    view.find(label('Instance')).props.onValueChange('b')
    await view.settle()
    view.find(children('Group')).props.onClick()
    await view.settle()
    expect(calls[0].body).toEqual({ uuid: 'b', stage: 'development' })
  })

  test('previews without a label do not ask for one', () => {
    const previews = { enabled: true, label: '', ttlHours: 24, maxActive: 3, github: {} }
    const view = show(PreviewsTab, { app: { environments: [], previews }, busy: false, reload: noop, git: true, githubWrite: false })
    expect(view.text()).toContain('Open a pull request.')
    expect(view.text()).not.toContain('preview label')
  })

  test('template variables drop the space after = and matching quotes', async () => {
    const calls = serve(() => ({}))
    const stages = Object.fromEntries(['production', 'development', 'preview'].map((name) => [name, { limits: {} }]))
    const view = show(TemplateEditor, { template: { id: 't', name: 'T', description: '', stages, env: {} }, onClose: noop, onSaved: noop })
    type(view.find((element) => element.type === 'textarea'), 'LOG_LEVEL = info\nMAIL="help@example.com"\nODD="half\nNOTE=a # b')
    await view.settle()
    await submit(view)
    expect(calls[0].body.env).toEqual({ LOG_LEVEL: 'info', MAIL: 'help@example.com', ODD: '"half', NOTE: 'a # b' })
  })
})

describe('monitoring', () => {
  const checks = (tls: boolean) => ({ tls, http: [], websocket: false, websocketPath: '/api/sync', database: false, storage: false, restarts: false })
  const config = (instances: object, extra: object = {}) => ({
    channels: [],
    instances,
    thresholds: { tlsDays: 14 },
    disk: false,
    digest: { enabled: false, hour: 8 },
    storageScanDaily: false,
    forwardEvents: false,
    repeatHours: 12,
    ...extra,
  })
  const answer = (value: object) => ({ config: value, results: [], deliveries: [], uptime: {}, database: {}, disk: { samples: [] }, capabilities: {}, maintenance: [] })
  const page = (server: { config: object }) => {
    const calls = serve(({ method, body }) => answer(method === 'POST' ? body : server.config))
    keep('/monitoring', answer(server.config))
    const view = show(Monitoring, { state: { instances: [] }, section: 'settings', loading: null })
    return { calls, view }
  }

  test('a refresh carries a moved instance into an untouched form', async () => {
    const server = { config: config({ old: checks(true) }) }
    const { view } = page(server)
    await view.settle()
    server.config = config({ new: checks(true) })
    view.set({ state: { instances: [] }, section: 'settings', loading: null })
    await view.settle(600)
    expect(view.find(named('SettingsSection')).props.draft.instances).toEqual({ new: checks(true) })
    expect(view.text()).not.toContain('Unsaved changes')
  })

  test('Save keeps what was typed and what changed on the server meanwhile', async () => {
    const server = { config: config({ old: checks(true) }) }
    const { view, calls } = page(server)
    await view.settle()
    const settings = view.find(named('SettingsSection'))
    settings.props.setDraft({ ...settings.props.draft, repeatHours: 3, channels: [{ kind: 'slack', name: 'Mine', url: 'https://mine', to: '', enabled: true }] })
    await view.settle()
    // No refresh has run since the move and the other tab's channel.
    server.config = config({ new: checks(true) }, { disk: true, channels: [{ id: 'c1', kind: 'discord', name: 'Theirs', enabled: true, urlHint: 'x' }] })
    await view.find(children('Save')).props.onClick()
    const sent = calls.find((call) => call.method === 'POST')!.body
    expect(sent.instances).toEqual({ new: checks(true) })
    expect(sent.disk).toBe(true)
    expect(sent.repeatHours).toBe(3)
    expect(sent.channels.map((channel: { name: string }) => channel.name)).toEqual(['Mine', 'Theirs'])
    expect(sent.channels[0].url).toBe('https://mine')
  })

  test('a failed storage history is an error, not an empty history', async () => {
    serve(() => failure('boom'))
    const view = show(StorageSection, { buckets: false })
    await view.settle()
    expect(view.text()).toContain('boom')
    expect(view.all(named('StorageHistory'))).toHaveLength(0)
  })

  test('an unchanged size is not reported as growth', () => {
    const points = [30, 0].map((days) => ({ at: Date.now() - days * 86_400_000, total: 5e8, owners: { a: 5e8 } }))
    const html = renderToStaticMarkup(createElement(StorageHistory, { points }))
    expect(html).toContain('No change since')
    expect(html).not.toContain('+1 KB')
  })

  test('a late page of one folder does not land in another', async () => {
    const more = deferred()
    const listing = (prefix: string, objects: string[], next?: string) => ({ bucket: 'b', buckets: ['b'], prefix, prefixes: prefix === 'a/' ? ['a/sub/'] : [], objects: objects.map((key) => ({ key, size: 1, modified: 1 })), next })
    serve(({ path }) => (path.includes('cursor') ? more.promise : path.includes('sub') ? listing('a/sub/', ['a/sub/x']) : listing('a/', ['a/1'], 'c1')))
    const view = show(Browser)
    await view.settle()
    view.find(children('Load more')).props.onClick()
    view.find((element) => element.type === 'button' && JSON.stringify(element.props.children).includes('sub/')).props.onClick()
    await view.settle()
    more.resolve(listing('a/', ['a/2'], 'c2'))
    await view.settle()
    expect(view.text()).toContain('x')
    expect(view.all((element) => element.props['aria-label']?.startsWith('Download')).map((element) => element.props['aria-label'])).toEqual(['Download a/sub/x'])
  })
})

test('the update dialog promises no automatic install for a release that needs hands', () => {
  const update = (before: string[], phase = 'ready') => ({ update: { current: '1', auto: true, helper: true, quietHour: 3, phase, next: { version: '2', before, notes: [] } }, onClose: noop, onChanged: noop })
  expect(show(UpdateDialog, update([])).text()).toContain('when nothing is running')
  for (const view of [show(UpdateDialog, update(['Set X.'])), show(UpdateDialog, update([], 'failed'))]) {
    expect(view.text()).toContain('does not install by itself')
    expect(view.text()).not.toContain('when nothing is running')
  }
})

test('a stopped instance that needs attention shows why', () => {
  keep('/protection', {
    settings: { offsite: false, retryMinutes: [], nightlyHour: 2 },
    instances: [{ uuid: 'b', name: 'beta', stopped: true, age: { level: 'ok' }, schedule: {}, lastRestoreTest: { ok: false, detail: 'two tables are missing', at: 1 } }],
  })
  const html = renderToStaticMarkup(createElement(Protection, { loading: null }))
  expect(html).toContain('two tables are missing')
  expect(html).toContain('#/i/b/backups')
  expect(html).toMatch(/<details[^>]* open=""/)
})

test('a rehearsal load that succeeds clears the old error', async () => {
  let ok = false
  serve(() => (ok ? { available: true, rehearsals: [] } : failure('boom')))
  const props = (jobs: object[]) => ({ instance: { uuid: 'r' }, jobs, latest: null })
  const view = show(Rehearsals, props([]))
  await view.settle()
  expect(view.text()).toContain('boom')
  ok = true
  view.set(props([{ id: '1', kind: 'Rehearse restore', status: 'done' }]))
  await view.settle()
  expect(view.text()).not.toContain('boom')
})

describe('schedule', () => {
  test('one instance behind takes a singular verb', () => {
    const view = show(Releases, { view: { releases: [], latest: { commit: 'abc', built: '2026-01-01', checkedAt: 1 }, behind: [{ name: 'prod' }], unknown: [] }, canCheck: false, onChanged: noop })
    expect(view.text()).toContain('1 instance runs an older commit')
  })

  test('quiet hour advice names a quieter hour of the day, not the weekly window', () => {
    const hourOfDay = Array.from({ length: 24 }, (_, hour) => ([1, 2, 3].includes(hour) ? 0.1 + hour / 100 : hour === 4 ? 0.3 : 0.9))
    const windows = { picks: [{ startHour: 4, hours: 2 }], hourOfDay, quietHour: { hour: 4, rank: 4, load: 0.3 }, signals: [], instances: [], hours: 2, confidence: 'high' }
    const view = show(UpgradeWindows, { view: windows, hours: '2', onHours: noop })
    expect(view.text().replace(/\s+/g, ' ')).toContain('Consider moving it to 01:00 UTC')
  })

  test('cleanup with no known size says so', async () => {
    serve(() => ({ planId: 'p', expiresAt: Date.now() + 60_000, executeEnabled: false, candidates: [{ id: '1', ref: 'x', kind: 'container', bytes: null, reason: 'gone' }], kept: [] }))
    const view = show(DockerCleanup)
    view.find((element) => Boolean(element.props.actions)).props.actions.props.onClick()
    await view.settle()
    expect(view.text().replace(/\s+/g, ' ')).toContain('size unknown')
    expect(view.text()).not.toContain('0 MB')
  })
})

describe('servers', () => {
  const server = (uuid: string, instances: string[]) => ({ uuid, name: uuid, settings: {}, capacity: { cpus: null, memory: null, reserved: 0 }, load: { memory: 0, cpus: 0, instances: 0, unlimited: [] }, instances: instances.map((id) => ({ uuid: id, name: id, stopped: false })) })
  const listing = { servers: [server('one', ['i'])], migrations: [], refreshedAt: 1 }
  const state = { instances: [{ uuid: 'i', name: 'I', stopped: false }], jobs: [] }
  const catalog = { plans: [{ id: 'small', name: 'Small', prices: { firstChargeCents: 500, monthlyCents: 500, currency: 'EUR', term: 'Monthly' } }, { id: 'big', name: 'Big', prices: { firstChargeCents: 900, monthlyCents: 900, currency: 'EUR', term: 'Monthly' } }], regions: [{ id: 'eu', name: 'EU' }], images: [{ id: 'u', name: 'Ubuntu' }] }
  const quoted = (id: string, cents: number) => ({ ok: true, checks: [], quote: { id, provider: 'p', planName: 'Small', regionName: 'EU', hostname: 'h.example.com', expiresAt: Date.now() + 60_000, price: { firstChargeCents: cents, monthlyCents: cents, currency: 'EUR', term: 'Monthly' } } })
  const status = { providers: [{ id: 'p', label: 'P', configured: true }, { id: 'q', label: 'Q', configured: true }], paidActions: true, requests: [] }

  const dialog = async (plan: () => unknown) => {
    const calls = serve(({ path }) => (path.includes('catalog') ? catalog : path.endsWith('/plan') ? plan() : {}))
    const view = show(OrderDialog, { status, onClose: noop, onOrdered: noop })
    await view.settle()
    type(view.find(label('Server name')), 'h.example.com')
    await view.settle()
    const quote = () => view.find(children('Get quote')).props.onClick()
    const box = () => view.find(label(/^I authorise/))
    const order = () => view.find((element) => 'pending' in element.props && 'onClose' in element.props)
    return { calls, view, quote, box, order }
  }

  test('a tick and the typed name do not carry to a new quote', async () => {
    let next = quoted('q1', 500)
    const { view, quote, box, order } = await dialog(() => next)
    await quote()
    await view.settle()
    box().props.onCheckedChange(true)
    type(view.find(label(/^Type h/)), 'h.example.com')
    await view.settle()
    expect(order().props.disabled).toBe(false)
    next = quoted('q2', 900)
    await quote()
    await view.settle()
    expect(box().props.checked).toBe(false)
    expect(view.find(label(/^Type h/)).props.value).toBe('')
    expect(order().props.disabled).toBe(true)
  })

  test('a tick made while a re-quote is in flight does not authorise the new price', async () => {
    const later = deferred()
    let next: unknown = quoted('q1', 500)
    const { view, quote, box, order, calls } = await dialog(() => next)
    await quote()
    await view.settle()
    next = later.promise
    const second = quote()
    await view.settle()
    box().props.onCheckedChange(true)
    type(view.find(label(/^Type h/)), 'h.example.com')
    later.resolve(quoted('q2', 900))
    await second
    await view.settle()
    expect(box().props.checked).toBe(false)
    expect(order().props.disabled).toBe(true)
    await submit(view)
    expect(calls.at(-1)!.body.acknowledgeCents).toBeNull()
  })

  test('a quote that returns after the form or provider changed is dropped', async () => {
    for (const change of [(view: ReturnType<typeof mount>) => view.find(label('Plan')).props.onValueChange('big'), (view: ReturnType<typeof mount>) => view.find(label('Provider')).props.onValueChange('q')]) {
      const later = deferred()
      const { view, quote } = await dialog(() => later.promise)
      const asked = quote()
      change(view)
      await view.settle()
      later.resolve(quoted('q1', 500))
      await asked
      await view.settle()
      expect(view.all(label(/^I authorise/))).toHaveLength(0)
    }
  })

  test('picking the same provider again keeps the chosen plan', async () => {
    const { view } = await dialog(() => null)
    const before = view.find(label('Plan')).props.value
    view.find(label('Provider')).props.onValueChange(view.find(label('Provider')).props.value)
    await view.settle()
    expect(before).toBeTruthy()
    expect(view.find(label('Plan')).props.value).toBe(before)
  })

  test('a move plan for inputs that changed during the check is dropped', async () => {
    const later = deferred()
    serve(() => later.promise)
    const view = show(MoveDialog, { state, servers: [server('one', ['i']), server('two', [])], onClose: noop, onStarted: noop })
    await view.settle()
    const asked = view.find(children('Check plan')).props.onClick()
    type(view.find(label('Temporary API address')), 'other.example.com')
    later.resolve({ ok: true, checks: [] })
    await asked
    await view.settle()
    expect(view.find((element) => element.props.label === 'Prepare copy').props.disabled).toBe(true)
  })

  test('a failed poll keeps the server orders and says they are not updating', async () => {
    const request = { id: 'r', state: 'booting' }
    let down = false
    serve(({ path }) => (path.startsWith('/provisioning') ? (down && path === '/provisioning' ? failure('boom') : { ...status, requests: [request] }) : path === '/servers' ? listing : failure('no memory')))
    const view = show(Servers, { state: { instances: [], jobs: [] }, loading: null })
    await view.settle()
    down = true
    // The next poll, run now: the order dialog closing reloads them.
    view.find(named('OrderRow')).props.onDismiss()
    await view.settle()
    expect(view.all(named('OrderRow'))).toHaveLength(1)
    expect(view.text()).toContain('Not updating: boom')
  })

  test('right-sizing says when memory cannot be read', async () => {
    serve(({ path }) => (path === '/servers' ? listing : path === '/memory' ? failure('no memory') : status))
    const view = show(Servers, { state: { instances: [], jobs: [] }, section: 'sizing', loading: null })
    await view.settle()
    expect(view.text()).toContain('no memory')
  })
})

test('a save that fails without findings shows its own error, not the last findings', async () => {
  let saves = 0
  serve(({ path }) => {
    if (path.endsWith('/current')) return { values: { COOLIFY_API_URL: 'http://coolify:8080' }, secrets: { COOLIFY_TOKEN: true }, locked: [], findings: [], savedFile: false }
    if (path.endsWith('/coolify')) return { ok: true, version: '4', convex: [] }
    if (path.endsWith('/save')) return saves++ ? failure('EACCES') : failure('invalid', 400, { findings: [{ level: 'error', message: 'password is too short' }] })
    return {}
  })
  // The wizard reads a setup code from the address bar.
  Object.assign(globalThis, { location: { hash: '', search: '', pathname: '/' } })
  const view = show(SetupWizard, { onDemo: noop })
  const form = () => view.find((element) => element.type === 'form')
  type(view.find(label('Setup code')), 'abcd')
  await view.settle()
  await form().props.onSubmit({ preventDefault() {} })
  await view.settle()
  const start = async () => {
    await form().props.onSubmit({ preventDefault() {} })
    await view.settle()
    return view.find((element) => element.type === 'form')
  }
  const shown = async () => JSON.stringify((await start()).props.children, (key, value) => (key === '_owner' || key === '_store' ? undefined : value))
  expect(await shown()).toContain('password is too short')
  const second = await shown()
  expect(second).toContain('EACCES')
  expect(second).not.toContain('password is too short')
  Reflect.deleteProperty(globalThis, 'location')
})

test('API tokens are not called off when their list failed to load', async () => {
  serve(({ path }) => (path === '/me' ? { tokens: true, scopes: [] } : failure('boom')))
  const view = show(TokenSettings)
  await view.settle()
  expect(view.text()).toContain('boom')
  expect(view.text()).not.toContain('API_TOKENS')
})

test('leaving 30d shows loading, not an empty history, while samples load', async () => {
  const wait = deferred()
  serve(({ path }) => (path.includes('metrics') ? wait.promise : failure('none')))
  const view = show(Trends, { uuid: 't' })
  const range = (value: string) => view.find((element) => Array.isArray(element.props.tabs)).props.onValueChange(value)
  range('30d')
  await view.settle()
  range('24h')
  await view.settle()
  expect(view.text()).not.toContain('A sample is taken')
})
