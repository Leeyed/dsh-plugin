import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import * as api from './chat-api.mts'
import * as connectionMenu from './connection-menu.mts'
import type { CatalogEngine, EngineManagementProfile, EngineProfile } from './engine-catalog.mts'
import * as loginPopup from './login-popup.mts'
import * as loginTerminal from './login-terminal.mts'

const source = await readFile(new URL('./EngineSettings.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require', 'window'])

type Node = { tag: unknown; props: Record<string, unknown> }
type Effect = { deps: readonly unknown[]; setup: () => (() => void) | undefined; cleanup?: () => void }
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'tag' in value && 'props' in value &&
    typeof value.props === 'object' && value.props !== null
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  return isNode(value) ? [value, ...nodes(value.props.children)] : []
}

// Exercise the actual component and event callbacks without mounting a host or DOM.
function mount(profiles: readonly EngineProfile[], engine: Partial<CatalogEngine> = {}) {
  const window = new EventTarget()
  const state: unknown[] = []
  const refs: { current: unknown }[] = []
  const effects: Effect[] = []
  const pendingEffects: (() => void)[] = []
  let stateIndex = 0, refIndex = 0, effectIndex = 0
  const react = {
    useState(initial: unknown) {
      const index = stateIndex++
      if (!(index in state)) state[index] = initial
      return [state[index], (update: unknown) => { state[index] = typeof update === 'function' ? update(state[index]) : update }]
    },
    useRef(initial: unknown) {
      const index = refIndex++
      return refs[index] ?? (refs[index] = { current: initial })
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const index = effectIndex++
      const previous = effects[index]
      if (previous?.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return
      pendingEffects.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, setup: effect, cleanup: effect() }
      })
    },
    useId: () => 'fixture-heading',
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  const modules = new Map<string, unknown>([
    ['react', react], ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['@deepseek-ai/dsh-client-ui-primitives', new Proxy({}, { get: (_, tag) => tag })],
    ['./EngineHero.tsx', { EngineLogo: 'EngineLogo' }], ['./chat-api.mts', api],
    ['./connection-menu.mts', connectionMenu], ['./login-popup.mts', loginPopup],
    ['./login-terminal.mts', loginTerminal], ['./LoginTerminal.tsx', { LoginTerminal: 'LoginTerminal' }],
  ])
  const module: { exports: unknown } = { exports: {} }
  evaluate(module, module.exports, (name: string) => {
    assert.ok(modules.has(name), `Unexpected module: ${name}`)
    return modules.get(name)
  }, window)
  const exported = module.exports
  assert.ok(exported && typeof exported === 'object' && 'EngineSettings' in exported)
  const { EngineSettings } = exported
  assert.ok(typeof EngineSettings === 'function')
  const props: Parameters<typeof import('./EngineSettings.tsx').EngineSettings>[0] = {
    focusedEngine: 'claude', t: key => key,
    engineSource: {
      subscribe: () => () => false, getSnapshot: () => ({ status: 'ready', engines: [{ id: 'claude', label: 'Claude', dshProtocol:'anthropic-messages', profiles, ...engine }] }),
      refreshAfterChange: async () => {}, invalidate: async () => {}, runOperation: async (_id, _kind, action) => action(),
    },
  }
  const render = (focusedEngine: string | null = engine.id ?? 'claude') => {
    stateIndex = refIndex = effectIndex = 0
    const rendered: unknown = EngineSettings({ ...props, focusedEngine })
    for (const effect of pendingEffects.splice(0)) effect()
    return nodes(rendered)
  }
  return Object.assign(render, {
    unmount: () => { for (const effect of effects) effect.cleanup?.() },
    replay: () => {
      for (const effect of effects) effect.cleanup?.()
      for (const effect of effects) effect.cleanup = effect.setup()
    },
    pageHide: () => window.dispatchEvent(new Event('pagehide')),
  })
}

function byTag(tree: Node[], tag: string) {
  const node = tree.find(item => item.tag === tag)
  assert.ok(node, `Missing ${tag}`)
  return node
}

function button(tree: Node[], label: string) {
  const node = tree.find(item => item.tag === 'Button' && item.props.children === label)
  assert.ok(node, `Missing button: ${label}`)
  return node
}

function invoke(node: Node, name: string, ...args: unknown[]) {
  const cb = node.props[name]
  assert.ok(typeof cb === 'function')
  return cb(...args)
}

const apiRoot = '/api/direct-chat/engines'
const profileUrl = `${apiRoot}/claude/profiles`
function mockProfiles(t: TestContext, read: () => Response | Promise<Response>, write: (payload: unknown) => Response | Promise<Response>) {
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url === `${apiRoot}/all/login/active`) return Response.json({ login: null })
    assert.equal(url, profileUrl)
    if (init?.method !== 'POST') return read()
    assert.ok(typeof init.body === 'string')
    const payload: unknown = JSON.parse(init.body)
    return write(payload)
  })
}

const isolated: EngineProfile = { id: 'isolate', name: 'Fixture account', kind: 'isolated' }
function profileList(...profiles: EngineManagementProfile[]) { return Response.json({ profiles }) }

test('only the DSH provider group starts collapsed, including when it is the sole source', async t => {
  const provider: EngineProfile = { id: 'dsh:fixture', kind: 'dsh', name: 'Fixture provider' }
  mockProfiles(t, () => profileList(provider, isolated), () => assert.fail('Unexpected profile write'))
  for (const profiles of [[provider], [provider, isolated]]) {
    const render = mount(profiles)
    const tree = render()
    const group = byTag(tree, 'details')
    const content = nodes(group.props.children)
    assert.ok(!group.props.open)
    assert.equal(byTag(content, 'summary').props.children, 'engine.sources.dsh')
    assert.equal(byTag(content, 'strong').props.children, provider.name)
    assert.ok(!content.some(node => node.props.children === isolated.name))
    assert.equal(tree.some(node => node.props.children === isolated.name), profiles.length > 1)
    await setImmediate()
    render.unmount()
  }
})

test('the profile menu trigger is the visible anchor even when closed', async t => {
  mockProfiles(t, () => profileList(isolated), () => assert.fail('Unexpected profile write'))
  const render = mount([isolated])
  const menu = byTag(render(), 'Menu')
  assert.equal(menu.props.open, false)
  const [anchor] = nodes(menu.props.anchor)
  assert.ok(anchor, 'The closed menu must render an anchor')
  assert.equal(anchor.props['aria-label'], 'engineSettings.moreActions')
  invoke(anchor, 'onClick')
  assert.equal(byTag(render(), 'Menu').props.open, true)
  await setImmediate()
})

test('editing a named env profile posts empty assignments as deletions and preserves unrelated values', async t => {
  const envProfile = { id: 'env', kind: 'env', name: 'Fixture env' }
  const stored = new Map([['REMOVE', 'old'], ['CHANGE', 'old'], ['KEEP', 'untouched']])
  const requested: unknown[] = []
  const read = () => profileList({ ...envProfile, envKeys: [...stored.keys()] })
  mockProfiles(t, read, payload => {
    requested.push(payload)
    if (typeof payload === 'object' && payload !== null && 'env' in payload && typeof payload.env === 'object' && payload.env !== null) {
      for (const [key, value] of Object.entries(payload.env)) {
        if (value === '') stored.delete(key)
        else if (typeof value === 'string') stored.set(key, value)
      }
    }
    return read()
  })
  const render = mount([envProfile])
  render()
  await setImmediate()
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  invoke(byTag(render(), 'textarea'), 'onChange', { target: { value: '# comment\n REMOVE = \nCHANGE=left=right\nnot an assignment' } })
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  assert.deepEqual(requested, [{ action: 'update', profileId: 'env', env: { REMOVE: '', CHANGE: 'left=right' } }])
  assert.deepEqual([...stored], [['CHANGE', 'left=right'], ['KEEP', 'untouched']])
})

test('creating an env profile still omits empty assignments', async t => {
  const requested: unknown[] = []
  mockProfiles(t, () => profileList(), payload => { requested.push(payload); return profileList() })
  const render = mount([])
  const add = render().find(node => node.tag === 'Button' && Array.isArray(node.props.children) && node.props.children.includes('engineSettings.addEnv'))
  assert.ok(add)
  invoke(add, 'onClick')
  const form = render()
  invoke(byTag(form, 'input'), 'onChange', { target: { value: 'Fixture' } })
  invoke(byTag(form, 'textarea'), 'onChange', { target: { value: 'EMPTY=\nKEEP=yes' } })
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  assert.deepEqual(requested, [{ action: 'create', kind: 'env', name: 'Fixture', env: { KEEP: 'yes' } }])
})

test('editing a Claude provider still submits route, endpoint and auth style', async t => {
  const provider = { id: 'dsh:fixture', kind: 'dsh', name: 'Fixture provider', routePolicy: 'auto', authStyle: 'default' }
  const requested: unknown[] = []
  mockProfiles(t, () => profileList(provider), payload => { requested.push(payload); return profileList(provider) })
  const render = mount([provider])
  render()
  await setImmediate()
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  const control = (label: string) => {
    const node = render().find(item => item.tag === 'SegmentedControl' && item.props.label === label)
    assert.ok(node)
    return node
  }
  invoke(control('engineSettings.dshRoutePolicy'), 'onChange', 'direct')
  invoke(control('engineSettings.dshAuthStyle'), 'onChange', 'bearer')
  invoke(byTag(render(), 'Input'), 'onChange', { target: { value: '  http://127.0.0.1:12345  ' } })
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  assert.deepEqual(requested, [{ action: 'update', profileId: provider.id,
    routePolicy: 'direct', baseUrl: 'http://127.0.0.1:12345', authStyle: 'bearer' }])
})

test('a DSH profile warns about blocked routes without displaying its saved URL', async t => {
  const provider: EngineManagementProfile = { id: 'dsh:fixture', kind: 'dsh', name: 'Fixture provider',
    routePolicy: 'direct', routeBlocked: true, baseUrl: 'https://relay.example/path?token=fixture' }
  mockProfiles(t, () => profileList(provider, { ...isolated, routeBlocked: true }), () => assert.fail('Unexpected profile write'))
  const render = mount([provider])
  const isWarning = (node: Node) => node.tag === 'Tag' && node.props.tone === 'warning' &&
    node.props.children === 'engineSettings.dshRouteBlocked'
  assert.equal(render().filter(isWarning).length, 1)
  await setImmediate()
  const tree = render()
  assert.equal(tree.filter(isWarning).length, 1)
  assert.ok(tree.some(node => node.props.children === 'engineSettings.dshRouteBlockedHint'))
  assert.ok(!tree.some(node => node.props.children === provider.baseUrl))
  invoke(byTag(tree, 'Menu'), 'onSelect', 'edit')
  const form = render()
  const input = byTag(form, 'Input')
  assert.equal(input.props.type, 'password')
  const hint = form.find(node => node.props.children === 'engineSettings.dshDirectBaseUrlHint')
  assert.ok(hint?.props.id)
  assert.equal(input.props['aria-describedby'], hint.props.id)
  invoke(button(form, 'cancel'), 'onClick')
  assert.ok(render().some(isWarning))
})

test('a cross-origin DSH save shows a localized error and keeps the draft open', async t => {
  const provider = { id: 'dsh:fixture', kind: 'dsh', name: 'Fixture provider', routePolicy: 'direct' }
  const submittedUrl = 'https://relay.example/path?token=fixture'
  mockProfiles(t, () => profileList(provider), () => Response.json({ code: 'dsh_direct_origin', message: 'Origin mismatch' }, { status: 400 }))
  const render = mount([provider])
  render()
  await setImmediate()
  assert.ok(!render().some(node => node.props.children === 'engineSettings.dshRouteBlocked'))
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  invoke(byTag(render(), 'Input'), 'onChange', { target: { value: submittedUrl } })
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  const form = render()
  assert.equal(byTag(form, 'Input').props.value, submittedUrl)
  assert.ok(form.some(node => node.props.role === 'alert' && node.props.children === 'engineSettings.dshDirectOriginError'))
})

test('isolated account editing waits for management data and only submits the trimmed name', async t => {
  const read = Promise.withResolvers<Response>()
  const requested: unknown[] = []
  const details = { ...isolated, name: 'Managed name' }
  const renamed = { ...details, name: 'Renamed account' }
  mockProfiles(t, () => read.promise, payload => { requested.push(payload); return profileList(renamed) })
  const render = mount([isolated])
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  assert.ok(!render().some(node => node.props.children === 'engineSettings.saveProfile'), 'Cannot open an editor from summary data')
  assert.deepEqual(requested, [])
  read.resolve(profileList(details))
  await setImmediate()
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  const form = render()
  const name = byTag(form, 'Input')
  assert.equal(name.props.value, details.name)
  assert.ok(!form.some(node => node.props.children === 'engineSettings.advanced' || ['Switch', 'Checkbox'].includes(String(node.tag))))
  invoke(name, 'onChange', { target: { value: '  ' } })
  assert.equal(button(render(), 'engineSettings.saveProfile').props.disabled, true)
  invoke(byTag(render(), 'Input'), 'onChange', { target: { value: `  ${renamed.name}  ` } })
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  assert.deepEqual(requested, [{ action: 'update', profileId: isolated.id, name: renamed.name }])
  assert.ok(render().some(node => node.props.children === renamed.name))
})

test('a profile read started before a write cannot replace the committed management details', async t => {
  const oldRead = Promise.withResolvers<Response>()
  const requested: unknown[] = []
  const details = { ...isolated, name: 'Committed name' }
  mockProfiles(t, () => oldRead.promise, payload => { requested.push(payload); return profileList(details) })
  const render = mount([isolated])
  invoke(button(render(), 'engineSettings.setDefault'), 'onClick')
  await setImmediate()
  assert.ok(render().some(node => node.props.children === details.name))
  oldRead.resolve(profileList(isolated))
  await setImmediate()
  invoke(byTag(render(), 'Menu'), 'onSelect', 'edit')
  invoke(button(render(), 'engineSettings.saveProfile'), 'onClick')
  await setImmediate()
  assert.deepEqual(requested, [
    { action: 'setDefault', profileId: isolated.id },
    { action: 'update', profileId: isolated.id, name: details.name },
  ])
})

test('a failed write replaces the invalidated read with a fresh management request', async t => {
  const oldRead = Promise.withResolvers<Response>()
  const details = { ...isolated, name: 'Recovered details' }
  let reads = 0
  mockProfiles(t, () => reads++ === 0 ? oldRead.promise : profileList(details), () =>
    Response.json({ message: 'Fixture write failed' }, { status: 409 }))
  const render = mount([isolated])
  invoke(button(render(), 'engineSettings.setDefault'), 'onClick')
  await setImmediate()
  oldRead.resolve(profileList(isolated))
  await setImmediate()
  const tree = render()
  assert.equal(reads, 2)
  assert.ok(tree.some(node => node.props.children === details.name))
  assert.ok(tree.some(node => node.props.role === 'alert' && node.props.children === 'Fixture write failed'))
})

test('a slow profile read cannot overwrite a later read for the same engine', async t => {
  const oldRead = Promise.withResolvers<Response>()
  const latest = { ...isolated, name: 'Latest name' }
  let reads = 0
  mockProfiles(t, () => reads++ === 0 ? oldRead.promise : profileList(latest), () => assert.fail('Unexpected profile write'))
  const render = mount([isolated])
  render()
  render(null)
  render()
  await setImmediate()
  assert.ok(render().some(node => node.props.children === latest.name))
  oldRead.resolve(profileList(isolated))
  await setImmediate()
  assert.ok(render().some(node => node.props.children === latest.name), 'Only the latest read may replace management details')
  assert.equal(reads, 2)
})

test('profile mutations for one engine are sent in invocation order', async t => {
  const first = Promise.withResolvers<Response>()
  const received: unknown[] = []
  mockProfiles(t, () => profileList(isolated), payload => {
    received.push(payload)
    return received.length === 1 ? first.promise : profileList({ ...isolated, disabled: true })
  })
  const render = mount([isolated])
  render()
  await setImmediate()
  const tree = render()
  invoke(button(tree, 'engineSettings.setDefault'), 'onClick')
  invoke(byTag(tree, 'Menu'), 'onSelect', 'toggleDisabled')
  await setImmediate()
  assert.deepEqual(received, [{ action: 'setDefault', profileId: isolated.id }])
  first.resolve(profileList(isolated))
  await setImmediate()
  assert.deepEqual(received, [
    { action: 'setDefault', profileId: isolated.id },
    { action: 'setDisabled', profileId: isolated.id, disabled: true },
  ])
  assert.ok(render().some(node => node.props['data-disabled'] === true))
})

const ptyId = 'fixture-pty'
const ptyRoot = `${apiRoot}/${ptyId}/login`
const ptyPath = `${ptyRoot}/fixture-login`
const terminalLogin = { engineId: ptyId, loginId: 'fixture-login', profileId: isolated.id, status: 'waiting_auth', terminal: true }

function terminalFixture(t: TestContext, start: Promise<Response>, poll: () => Response, attach?: () => Response) {
  const requests: { url: string; init?: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url, init })
    if (url === `${apiRoot}/all/login/active`) return Response.json({ login: null })
    if (url === `${apiRoot}/${ptyId}/profiles`) return profileList(isolated)
    if (url === `${ptyRoot}/start`) return start
    if (url === ptyPath) return poll()
    if (url === `${ptyPath}/terminal` && attach) return attach()
    if (url === `${ptyPath}/cancel`) return Response.json({ ok: true })
    return assert.fail(`Unexpected fixture URL: ${url}`)
  })
  const render = mount([isolated], { id: ptyId, label: 'Fixture PTY', loginMode: 'terminal', canLogin: true })
  return { render, requests }
}

test('closing a pending terminal or leaving the page cancels a late start without a terminal attachment', async t => {
  for (const dismiss of ['close', 'pageHide', 'switch', 'unmount'] as const) {
    await t.test(dismiss, async t => {
      const start = Promise.withResolvers<Response>()
      const { render, requests } = terminalFixture(t, start.promise, () => assert.fail('Unexpected polling'))
      invoke(button(render(), 'engineSettings.login'), 'onClick')
      const modal = byTag(render(), 'LoginTerminal')
      assert.equal(modal.props.model, undefined)
      if (dismiss === 'close') invoke(modal, 'onClose')
      else if (dismiss === 'switch') render('other-engine')
      else render[dismiss]()
      start.resolve(Response.json({ ...terminalLogin, terminalKey: 'synthetic-key' }))
      await setImmediate()
      assert.equal(requests.filter(item => item.url === `${ptyRoot}/start`).length, 1)
      const cancel = requests.filter(item => item.url === `${ptyPath}/cancel`)
      assert.equal(cancel.length, 1)
      assert.equal(cancel[0]?.init?.keepalive, true)
      assert.equal(cancel[0]?.init?.body, '{}')
      assert.equal(requests.filter(item => item.url === `${ptyPath}/terminal`).length, 0)
      render.unmount()
    })
  }
})

test('an exclusive terminal survives effect replay and keyless polling until the server confirms completion', async t => {
  let pollsDone = false
  const fixture = terminalFixture(t, Promise.resolve(Response.json({
    ...terminalLogin, terminalKey: 'synthetic-key', authUrl: 'https://example.invalid', needsCode: true,
  })),
    () => Response.json({ ...terminalLogin, status: pollsDone ? 'done' : 'waiting_auth' }),
    () => new Response('', { headers: { 'Content-Type': 'text/plain' } }))
  const { render, requests } = fixture
  invoke(button(render(), 'engineSettings.login'), 'onClick')
  await setImmediate()
  const model = byTag(render(), 'LoginTerminal').props.model as loginTerminal.LoginTerminalModel
  render.replay()
  await setImmediate()
  assert.equal(byTag(render(), 'LoginTerminal').props.model, model)
  assert.equal(requests.some(item => item.url.endsWith('/cancel')), false)
  model.mount()()
  model.mount()
  await setImmediate()
  assert.equal(model.getStatus(), 'awaiting-result')
  const attachments = requests.filter(item => item.url === `${ptyPath}/terminal`)
  assert.equal(attachments.length, 1)
  assert.deepEqual(JSON.parse(String(attachments[0]?.init?.body)), { terminalKey: 'synthetic-key', cols: 80, rows: 24 })
  assert.ok(!render().some(node => ['a', 'form'].includes(String(node.tag))))
  pollsDone = true
  render.replay()
  await setImmediate()
  assert.ok(!render().some(node => node.tag === 'LoginTerminal'))
  assert.equal(requests.some(item => item.url.endsWith('/cancel')), false)
  render.unmount()
})

test('a terminal transport failure automatically cancels once and never displays the server response', async t => {
  const { render, requests } = terminalFixture(t, Promise.resolve(Response.json({ ...terminalLogin, terminalKey: 'synthetic-key' })),
    () => Response.json(terminalLogin), () => new Response('synthetic server detail', { status: 500 }))
  invoke(button(render(), 'engineSettings.login'), 'onClick')
  await setImmediate()
  const model = byTag(render(), 'LoginTerminal').props.model as loginTerminal.LoginTerminalModel
  model.mount()
  await setImmediate()
  const tree = render()
  assert.ok(tree.some(node => node.props.role === 'alert' && node.props.children === 'engineSettings.terminalDisconnected'))
  assert.ok(!tree.some(node => node.tag === 'LoginTerminal' || node.props.children === 'synthetic server detail'))
  render.unmount()
  await setImmediate()
  assert.equal(requests.filter(item => item.url === `${ptyPath}/cancel`).length, 1)
})

test('leaving the page with an attached terminal aborts the stream and cancels the job', async t => {
  const { render, requests } = terminalFixture(t, Promise.resolve(Response.json({ ...terminalLogin, terminalKey: 'synthetic-key' })),
    () => Response.json(terminalLogin), () => new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/plain' } }))
  invoke(button(render(), 'engineSettings.login'), 'onClick')
  await setImmediate()
  const model = byTag(render(), 'LoginTerminal').props.model as loginTerminal.LoginTerminalModel
  model.mount()
  await setImmediate()
  assert.equal(model.getStatus(), 'connected')
  render.pageHide()
  assert.ok(!render().some(node => node.tag === 'LoginTerminal'))
  render.unmount()
  const stream = requests.find(item => item.url === `${ptyPath}/terminal`)
  assert.equal(stream?.init?.signal?.aborted, true)
  assert.equal(requests.filter(item => item.url === `${ptyPath}/cancel`).length, 1)
})

test('an engine without loginMode keeps its browser sign-in link and code form', async t => {
  const root = `${apiRoot}/codex`
  const login = { engineId: 'codex', loginId: 'fixture-browser', profileId: isolated.id, status: 'waiting_auth',
    authUrl: 'https://example.invalid', needsCode: true }
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === `${apiRoot}/all/login/active`) return Response.json({ login: null })
    if (url === `${root}/profiles`) return profileList(isolated)
    if (url === `${root}/login/start` || url === `${root}/login/${login.loginId}`) return Response.json(login)
    return assert.fail(`Unexpected fixture URL: ${url}`)
  })
  const render = mount([isolated], { id: 'codex', label: 'Codex', canLogin: true })
  invoke(button(render(), 'engineSettings.login'), 'onClick')
  await setImmediate()
  const tree = render()
  assert.equal(byTag(tree, 'a').props.href, login.authUrl)
  assert.equal(byTag(tree, 'form').props.className, 'dchat-login-code-form')
  assert.ok(!tree.some(node => node.tag === 'LoginTerminal'))
  render.unmount()
})
