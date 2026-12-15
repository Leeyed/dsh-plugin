import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { EngineRegistryConfig } from '../engines/registry-types.mjs'
import { savedSession } from './session-db-fixture.mts'

const plugin = fileURLToPath(new URL('../', import.meta.url))

function record(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected a JSON object')
  return value as Record<string, unknown>
}

function rows(value: unknown) {
  assert.ok(Array.isArray(value), 'expected a JSON array')
  return value.map(record)
}

async function fixture(t: TestContext, prepare: (root: string) => Promise<NonNullable<EngineRegistryConfig['engineModules']>>, llm?: {
  listProviders: () => { id: string; name: string }[]
  listModels: () => { id: string; name: string }[]
  stream?(options: {model: string}): AsyncIterable<unknown>
}) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-external-engine-'))
  const home = join(root, 'home')
  const paths = { HOME: home, DSH_HOME: join(home, '.dsh'), CLAUDE_CONFIG_DIR: join(home, '.claude') }
  const previous = Object.keys(paths).map(key => [key, process.env[key]] as const)
  let dispose: (() => Promise<unknown>) | undefined
  let handler: RequestListener | undefined
  const server = createServer((req, res) => {
    assert.ok(handler, 'Direct Chat registered an HTTP handler')
    handler(req, res)
  })
  const requests = new AbortController()
  t.after(async () => {
    requests.abort()
    try {
      await dispose?.()
    } finally {
      try {
        if (server.listening) {
          const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
          server.closeAllConnections()
          await closed
        }
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  const engineModules = await prepare(root)
  await mkdir(home, { recursive: true })
  Object.assign(process.env, paths)
  const entry = new URL('../index.mjs', import.meta.url)
  entry.searchParams.set('fixture', root)
  const { apply } = await import(entry.href)
  apply({
    llm,
    effect(fn: () => () => Promise<unknown>) { dispose = fn() },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route: { handler: RequestListener }) { handler = route.handler; return () => {} } },
  }, { engines: [], engineModules })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const request = (path: string, options: RequestInit = {}) => fetch(`http://127.0.0.1:${address.port}/api/direct-chat${path}`, {
    ...options,
    signal: AbortSignal.any([requests.signal, AbortSignal.timeout(5_000)]),
  })
  async function json(status: number, path: string, data?: object, method = 'POST') {
    const response = await request(path, data === undefined ? undefined : {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    })
    const payload = await response.json()
    assert.equal(response.status, status, `${path}: ${JSON.stringify(payload)}`)
    return record(payload)
  }
  return { root, request, json, unmount: () => { const close = dispose; dispose = undefined; return close?.() } }
}

test('profile discovery accepts synchronous auth results and isolates synchronous probe errors', async t => {
  const { json, root } = await fixture(t, async root => {
    const file = join(root, 'profiles.mjs')
    await writeFile(file, `let failing = false
      export const engine = { id: 'profiles', label: 'Profiles', start() { throw Error('not needed') },
        configProfiles: () => [{ id: 'config:other', name: 'Other', kind: 'config' }],
        authStatus() {
          if (failing) throw Error('Unavailable')
          return { authenticated: true, account: 'Fixture' }
        } }
      export function fail() { failing = true }`)
    return [file]
  })
  const profiles = async () => rows((await json(200, '/engines/profiles/profiles')).profiles)
  assert.deepEqual((await profiles()).map(item => item.account), ['Fixture', 'Fixture'])
  const module: { fail(): void } = await import(pathToFileURL(join(root, 'profiles.mjs')).href)
  module.fail()
  assert.deepEqual((await profiles()).map(item => item.account), [undefined, undefined])
})

test('external CLI can hand off text without advertising an unavailable summary', async t => {
  const { json, request, root } = await fixture(t, async () => [join(plugin, 'examples', 'echo-engine.mts')])
  const source = await json(201, '/sessions', { engine: 'echo', cwd: root })
  await echoTurn(request, json, `/sessions/${source.id}`, 'Transfer this text')
  const input = { sourceEngine: 'echo', sourceSessionId: source.id, targetEngine: 'native' }
  const preview = await json(200, '/handoff/preview', input)
  assert.match(String(preview.previewPrompt), /Transfer this text/)
  assert.equal(preview.canSummarize, false)
  await json(409, '/handoff/create', { ...input, summarize: true })
  await json(201, '/handoff/create', input)
})

test('an isolated profile with a reserved DSH ID cannot start native login', async t => {
  const profileId = 'dsh:reserved'
  const { json } = await fixture(t, async root => {
    const store = join(root, 'home', '.dsh', 'direct-chat')
    await mkdir(store, { recursive: true })
    await writeFile(join(store, 'profiles.json'), JSON.stringify({ example: { list: [{ id: profileId, kind: 'isolated' }] } }))
    const file = join(root, 'example.mjs')
    await writeFile(file, `export const engine = { id:'example', label:'Example', start() {},
      loginSpec: { bin: process.execPath, args: ['-e', 'process.exit(0)'] } }`)
    return [file]
  })
  await json(409, '/engines/example/login/start', { profileId })
})

test('a missing account cannot grant the default account extra readable roots', async t => {
  const id = globalThis.crypto.randomUUID()
  const { root, json } = await fixture(t, async root => {
    const file = join(root, 'roots.mjs')
    const store = join(root, 'home', '.dsh', 'direct-chat')
    const cwd = join(root, 'workspace')
    const plans = join(root, 'plans')
    await Promise.all([store, cwd, plans].map(dir => mkdir(dir, { recursive: true })))
    await writeFile(join(cwd, 'work.txt'), 'working')
    await writeFile(join(plans, 'plan.txt'), 'default')
    await writeFile(join(store, `${id}.json`), JSON.stringify({ id, cwd, engine: 'roots', profileId: 'removed',
      messages: [{ role: 'user', text: 'A saved conversation' }] }))
    await writeFile(file, `export const engine = { id: 'roots', label: 'Roots', start() {},
      readableRoots: () => [${JSON.stringify(plans)}] }`)
    return [file]
  })
  const preview = (status: number, path: string) => json(status, `/sessions/${id}/file?${new URLSearchParams({ path })}`)
  assert.equal((await preview(200, 'work.txt')).text, 'working')
  await preview(403, join(root, 'plans', 'plan.txt'))
})

test('a broken deletion probe disables deletion without breaking the session list', async t => {
  const { json, root, request } = await fixture(t, async root => {
    const file = join(root, 'broken-probe.mjs')
    const echo = JSON.stringify(new URL('../examples/echo-engine.mts', import.meta.url).href)
    await writeFile(file, `import {engine as echo} from ${echo}
      export const engine = { ...echo, supportsDelete() { throw Error('Probe failed') },
        deleteSession() { throw Error('Unreachable') } }`)
    return [file]
  })
  const created = await json(201, '/sessions', { engine: 'echo', cwd: root })
  await echoTurn(request, json, `/sessions/${created.id}`, 'visible')
  const found = rows((await json(200, '/sessions')).sessions).find(row => row.id === created.id)
  assert.equal(record(found?.actions).delete, false)
  await json(409, `/sessions/${created.id}`, { confirmId: created.id }, 'DELETE')
})

// Network chunks can split an SSE frame or coalesce several, including the opening comment.
function dataReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let buffer = ''
  const decoder = new TextDecoder()
  return async () => {
    for (;;) {
      const end = buffer.indexOf('\n\n')
      if (end >= 0) {
        const frame = buffer.slice(0, end + 2)
        buffer = buffer.slice(end + 2)
        if (frame.startsWith(':')) continue
        return frame
      }
      const { done, value } = await reader.read()
      assert.ok(!done, 'SSE stream closed before the next event')
      buffer += decoder.decode(value, {stream:true})
    }
  }
}

test('a child status change alone updates the global sidebar stream', async t => {
  const { root, request, json } = await fixture(t, async root => {
    const file = join(root, 'agent.mjs')
    await writeFile(file, `export let emit
      export const engine = { id:'agent', label:'Agent', start(options) {
        emit = options.emit
        return { id:'parent', options:[], close() {} }
      } }`)
    return [file]
  })
  const session = await json(201, '/sessions', { engine: 'agent', cwd: root })
  const adapter: { emit(type: string, data: object): void } = await import(pathToFileURL(join(root, 'agent.mjs')).href)
  const stream = await request('/status')
  assert.equal(stream.status, 200)
  const reader = stream.body!.getReader()
  const read = dataReader(reader)
  try {
    await read()
    const change = (status: string) => adapter.emit('agent', { id: 'task', name: 'Task', status })
    change('running')
    const running = await read()
    assert.ok(running.includes(String(session.id)))
    assert.match(running, /"state":"running"/)
    change('completed')
    assert.match(await read(), /"sessions":\[\]/)
  } finally { await reader.cancel() }
})

test('native worker hints refresh a cached index once and live timing follows the current run', {timeout:5000}, async t => {
  const { root, request, json } = await fixture(t, async root => {
    const file = join(root, 'worker.mjs')
    await writeFile(file, `export let emit, calls = 0, visible = false
      export function spawn() { visible = true; for (let i = 0; i < 6; i++) emit('agentIndexChanged', {}) }
      export const engine = { id:'agent', label:'Agent', start(options) {
        emit = options.emit
        return { id:'parent', options:[], close() {} }
      }, history: { list() { calls++; return visible ? [{ remoteId:'worker', nativeParent:'parent',
        status:'running', cwd:${JSON.stringify(root)} }] : [] }, messages: () => [] } }`)
    return [file]
  })
  const session = await json(201, '/sessions', { engine:'agent', cwd:root })
  const adapter: { calls:number; spawn():void; emit(type:string,data:object):void } = await import(pathToFileURL(join(root,'worker.mjs')).href)
  const path = `/sessions/${session.id}`
  const agents = async () => rows((await json(200, path)).agents)
  assert.deepEqual(await agents(), [])
  const reader = (await request(`${path}/events`)).body!.getReader()
  try {
    await reader.read()
    const before = adapter.calls
    adapter.spawn()
    let events = ''
    while (!events.includes('native:worker')) events += new TextDecoder().decode((await reader.read()).value)
    assert.match(events, /"type":"agents"/)
    assert.equal(adapter.calls, before + 1)
    const change = (status:string, startedAt?:number) => adapter.emit('agent', {id:'worker',name:'Worker',status,startedAt})
    change('running', 12345)
    change('in_progress')
    assert.equal((await agents())[0].startedAt, 12345)
    change('completed')
    assert.equal((await agents())[0].startedAt, undefined)
    const restart = Date.now()
    change('running')
    assert.ok(Number((await agents())[0].startedAt) >= restart)
  } finally { await reader.cancel() }
})

test('live agent events reach an open child by agent id without granting turn control', async t => {
  const { root, request, json } = await fixture(t, async root => {
    const file = join(root, 'worker.mjs')
    await writeFile(file, `export let emit
      export const engine = { id:'agent', label:'Agent', start(options) {
        emit = options.emit
        return { id:'parent', options:[], close() {} }
      }, history: { list: () => [{ remoteId:'parent/worker', agentId:'worker', nativeParent:'parent',
        resumable:false, cwd:${JSON.stringify(root)} }], messages: () => [] } }`)
    return [file]
  })
  const session = await json(201, '/sessions', { engine:'agent', cwd:root })
  const adapter: { emit(type:string, data:object):void } = await import(pathToFileURL(join(root, 'worker.mjs')).href)
  const parent = () => json(200, `/sessions/${session.id}`)
  const [agent] = rows((await parent()).agents)
  assert.equal(agent.status, 'unknown')
  const path = `/sessions/${agent.sessionId}`
  const stream = await request(`${path}/events`)
  const reader = stream.body!.getReader()
  const read = dataReader(reader)
  try {
    assert.match(await read(), /"observedAgentStatus":"unknown"/)
    const emit = (status:string, detail?:string) => adapter.emit('agent', { id:'worker', name:'Task', status, detail })
    for (const status of ['running','waiting','in_progress','failed']) {
      emit(status)
      assert.equal(await read(), `data: ${JSON.stringify({type:'observedAgentStatus',data:status})}\n\n`)
      assert.equal(rows((await parent()).agents)[0].status, status)
      const child = await json(200, path)
      assert.equal(child.observedAgentStatus, status)
      assert.equal(child.busy, false)
      assert.equal(record(child.capabilities).readOnly, true)
      emit(status, 'progress only')
    }
  } finally { await reader.cancel() }
})

test('unmount stops polling child tasks even when the last turn left one running', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { root, request, json, unmount } = await fixture(t, async root => {
    const file = join(root, 'children.mjs')
    const echo = JSON.stringify(new URL('../examples/echo-engine.mts', import.meta.url).href)
    await writeFile(file, `import { engine as echo } from ${echo}
      export let calls = 0
      export const engine = { ...echo, start: options => echo.start({ ...options, resumeId: 'parent' }),
        history: { list: () => [{ remoteId: 'child', nativeParent: 'parent', cwd: ${JSON.stringify(root)} }],
          messages: () => [], childActivity() { calls++; return {status:'running'} } } }`)
    return [file]
  })
  const counter: { calls: number } = await import(pathToFileURL(join(root, 'children.mjs')).href)
  const session = await json(201, '/sessions', { engine: 'echo', cwd: root })
  await echoTurn(request, json, `/sessions/${session.id}`, 'poll')
  const tick = async () => {
    t.mock.timers.tick(5_000)
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  const before = counter.calls
  await tick()
  assert.ok(counter.calls > before)
  await unmount()
  const stopped = counter.calls
  await tick()
  assert.equal(counter.calls, stopped)
})

test('unmount waits for the native writer before another process can take over', async t => {
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
  const { root, json, unmount } = await fixture(t, async root => {
    const file = join(root, 'delayed.mjs')
    await writeFile(file, `export const signals = {}; export const engine = { id: 'delayed', label: 'Delayed',
      start() { return { id:'native-id', options:[], async close() { signals.enter(); await signals.gate } } } }`)
    const { signals } = await import(pathToFileURL(file).href)
    Object.assign(signals, { enter: entered.resolve, gate: gate.promise })
    return [file]
  })
  await json(201, '/sessions', {engine:'delayed', cwd:root})
  let released = false
  const done = Promise.resolve(unmount()).then(() => { released = true })
  await entered.promise
  await new Promise<void>(resolve => setImmediate(resolve))
  try { assert.equal(released, false, 'adapter is still closing') } finally { gate.resolve(); await done }
})

test('a terminal resume command stays hidden until an errored writer has exited', async t => {
  const gate = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>()
  const { json } = await fixture(t, async root => {
    const file = join(root, 'writer.mjs')
    await writeFile(file, `export const signals = {}; export const engine = { id:'writer', label:'Writer',
      terminalResumeArgs:({remoteId})=>['writer','resume',remoteId],
      history:{list:()=>[{remoteId:'one',cwd:${JSON.stringify(root)},createdAt:1,updatedAt:1}],
        messages:()=>[{role:'user',text:'First'}]},
      start:({resumeId})=>({id:resumeId, options:[], prompt(){throw Error('Fixture failure')},
        async close(){ signals.enter(); await signals.gate }}) }`)
    const { signals } = await import(pathToFileURL(file).href)
    Object.assign(signals, { enter: closing.resolve, gate: gate.promise })
    return [file]
  })
  const row = async () => rows((await json(200, '/sessions')).sessions)[0]
  const original = await row()
  assert.equal(original.resumeCommand, 'writer resume one')
  try {
    await json(202, `/sessions/${original.id}/prompt`, {text:'Fail and close'})
    await closing.promise
    assert.equal((await row()).resumeCommand, undefined)
  } finally { gate.resolve() }
  assert.equal((await row()).resumeCommand, 'writer resume one')
})

async function echoTurn(
  request: Awaited<ReturnType<typeof fixture>>['request'],
  json: Awaited<ReturnType<typeof fixture>>['json'],
  session: string,
  text: string,
  reply = text,
) {
  const stream = await request(`${session}/events`)
  assert.equal(stream.status, 200)
  assert.match(stream.headers.get('content-type') ?? '', /^text\/event-stream/)
  assert.ok(stream.body)
  const reader = stream.body.getReader()
  try {
    assert.deepEqual(await json(202, `${session}/prompt`, { text }), { accepted: true })
    const decoder = new TextDecoder()
    let pending = '', echoed = false, done = false
    while (!done) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false, 'SSE ended before turn completion')
      pending += decoder.decode(chunk.value, { stream: true })
      const frames = pending.split('\n\n')
      pending = frames.pop() ?? ''
      for (const frame of frames) {
        if (!frame.startsWith('data: ')) continue
        const event = JSON.parse(frame.slice(6))
        assert.notEqual(event.type, 'error', JSON.stringify(event.data))
        if (event.type === 'message' && event.data.message.role === 'assistant') {
          assert.equal(event.data.message.text, reply)
          echoed = true
        }
        if (event.type === 'done') {
          assert.equal(event.data.stopReason, 'end_turn')
          done = true
        }
      }
    }
    assert.ok(echoed, 'the assistant reply was streamed')
  } finally {
    await reader.cancel().catch(() => {})
  }
}

test('a standalone TypeScript engine compiles, chats, and switches compatible env profiles over HTTP', async t => {
  const { root, request, json } = await fixture(t, async root => {
    const project = join(root, 'external')
    await mkdir(join(project, 'node_modules'), { recursive: true })
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'external-echo', private: true, type: 'module' }))
    await symlink(plugin, join(project, 'node_modules', 'dsh-direct-chat'), 'dir')
    await copyFile(join(plugin, 'examples', 'echo-engine.mts'), join(project, 'echo-engine.mts'))
    await writeFile(join(project, 'profiled-echo-engine.mts'), `
      import type { EngineDefinition } from 'dsh-direct-chat/engine-types'
      import { engine as echo } from './echo-engine.mjs'
      export const engine = {
        ...echo,
        sharedHistoryEnv: ['ECHO_ACCOUNT'] as const,
        async start(context: Parameters<typeof echo.start>[0]) {
          const account = context.env?.ECHO_ACCOUNT
          // Simulate a target that opens a different native conversation instead of resuming.
          const session = await echo.start(account === 'wrong-id' ? { ...context, resumeId: undefined } : context)
          return account ? { ...session, prompt: (text: string) => session.prompt(account + ': ' + text) } : session
        },
      } satisfies EngineDefinition
    `)
    await writeFile(join(project, 'registration.mts'), `
      import { createEngineRegistry } from 'dsh-direct-chat/registry'
      import { engine } from './profiled-echo-engine.mjs'
      const registry = createEngineRegistry({ engines: [] })
      const unregister: () => void = registry.register(engine)
      // @ts-expect-error: untyped JS is checked at runtime; TS authors must implement the session lifecycle
      registry.register({ id: 'bad', label: 'Bad', start() {} })
    `)
    const tsc = join(plugin, 'node_modules', 'typescript', 'bin', 'tsc')
    const compiled = spawnSync(process.execPath, [
      tsc, '--strict', '--module', 'NodeNext', '--target', 'ES2022',
      '--lib', 'ES2022,DOM', '--noEmitOnError', '--outDir', 'dist', 'registration.mts',
    ], { cwd: project, encoding: 'utf8', timeout: 30_000 })
    assert.ifError(compiled.error)
    assert.equal(compiled.status, 0, `${compiled.stdout}${compiled.stderr}`)
    return [join(project, 'dist', 'profiled-echo-engine.mjs')]
  })
  const project = join(root, 'external')

  const [echo, ...other] = rows((await json(200, '/engines')).engines)
  assert.deepEqual(other, [])
  assert.equal(echo.id, 'echo')
  assert.equal(echo.label, 'Echo')
  assert.equal(echo.capabilities, undefined)
  for (const capability of ['canCheckUpdate', 'canUpdate', 'canLogout', 'canLogin', 'canMultiOAuth']) {
    assert.equal(echo[capability], false, capability)
  }
  const created = await json(201, '/sessions', { engine: 'echo', cwd: project })
  assert.equal(created.engine, 'echo')
  assert.deepEqual(created.options, [])
  const session = `/sessions/${created.id}`
  assert.equal((await json(400, `${session}/prompt`, {
    text: 'Unsupported image', attachments: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }],
  })).error, 'Unsupported attachment type')

  const text = 'Hello from a standalone TypeScript engine.'
  await echoTurn(request, json, session, text)

  const completed = await json(200, session)
  assert.equal(completed.busy, false)
  assert.equal(completed.error, undefined)
  assert.equal(completed.canFork, false)
  const capabilities = record(completed.capabilities)
  assert.equal(capabilities.steer, false)
  assert.equal(capabilities.image, undefined)
  assert.deepEqual(rows(completed.messages).map(({ role, text }) => ({ role, text })), [
    { role: 'user', text }, { role: 'assistant', text },
  ])
  const { sessions } = await json(200, '/sessions')
  const row = rows(sessions).find(({ id }) => id === created.id)
  assert.ok(row, 'the completed Echo session is listed')
  assert.equal(record(row.actions).delete, false)
  assert.equal(row.archiveMode, 'unsupported')
  assert.equal(row.resumeCommand, undefined)
  assert.equal((await json(409, `${session}/fork`, {})).code, 'fork_unsupported')
  assert.match(String((await json(409, `${session}/archive`, { archived: true })).error), /does not support native archiving/)
  assert.match(String((await json(409, session, { confirmId: created.id }, 'DELETE')).error), /does not support native deletion/)

  const createProfile = async (name: string, env: Record<string, string>) => {
    const { profiles } = await json(200, '/engines/echo/profiles', { action: 'create', kind: 'env', name, env })
    const profile = rows(profiles).find(profile => profile.name === name && profile.kind === 'env')
    assert.ok(typeof profile?.id === 'string', `${name} was created`)
    return profile.id
  }
  const profileId = await createProfile('Alternate Echo', { ECHO_ACCOUNT: 'alternate' })
  const wrongId = await createProfile('Wrong native conversation', { ECHO_ACCOUNT: 'wrong-id' })
  const unknownKey = await createProfile('Undeclared override', { ECHO_ACCOUNT: 'alternate', ECHO_UNKNOWN: 'fixture' })
  const sibling = `/sessions/${(await json(201, '/sessions', { engine: 'echo', cwd: project })).id}`
  await echoTurn(request, json, sibling, 'Other session before switching')
  const siblingBefore = await json(200, sibling)
  const binding = async () => {
    const { profileId, remoteId } = record(JSON.parse(savedSession(
      join(root, 'home', '.dsh', 'direct-chat'), String(created.id),
    )))
    return { profileId, remoteId }
  }
  const original = await binding()
  assert.equal(original.profileId, 'default')
  assert.ok(original.remoteId)

  const switched = await json(200, `${session}/account`, { profileId })
  assert.equal(switched.id, created.id)
  assert.equal(record(switched.account).id, profileId)
  assert.deepEqual(switched.messages, completed.messages)
  const alternate = { profileId, remoteId: original.remoteId }
  assert.deepEqual(await binding(), alternate)
  await echoTurn(request, json, session, 'After switching', 'alternate: After switching')
  const beforeFailure = await json(200, session)
  const choices = rows(record(beforeFailure.account).choices)
  assert.ok(choices.some(choice => choice.id === wrongId), 'the declared key is eligible before the resume attempt')
  assert.ok(!choices.some(choice => choice.id === unknownKey), 'an undeclared key is not eligible')
  assert.match(String((await json(409, `${session}/account`, { profileId: unknownKey })).error), /cannot continue the conversation/)
  assert.match(String((await json(409, `${session}/account`, { profileId: wrongId })).error), /could not continue this conversation/)
  const afterFailure = await json(200, session)
  assert.equal(record(afterFailure.account).id, profileId)
  assert.deepEqual(afterFailure.messages, beforeFailure.messages)
  assert.deepEqual(await binding(), alternate)
  await echoTurn(request, json, session, 'After failed switch', 'alternate: After failed switch')
  assert.deepEqual(await binding(), alternate)

  const siblingAfter = await json(200, sibling)
  assert.equal(record(siblingAfter.account).id, 'default')
  assert.deepEqual(siblingAfter.messages, siblingBefore.messages)
  await echoTurn(request, json, sibling, 'Other session after switching')
})

test('private hooks and reused built-in IDs cannot grant DSH access to an external module', async t => {
  const profileId = 'dsh:fixture'
  const forgedProfileId = 'dsh:forged'
  const configProfileId = 'config:ordinary'
  const savedId = globalThis.crypto.randomUUID()
  const { root, request, json } = await fixture(t, async root => {
    const store = join(root, 'home', '.dsh', 'direct-chat')
    await mkdir(store, { recursive: true })
    await writeFile(join(store, `${savedId}.json`), JSON.stringify({ id: savedId, remoteId: 'saved',
      engine: 'codex', cwd: root, profileId, dshModel: 'fixture-model', options: [],
      messages: [{ role: 'assistant', text: 'Saved while DSH was available.' }] }))
    const echo = JSON.stringify(new URL('../examples/echo-engine.mts', import.meta.url).href)
    return Promise.all(Object.entries({
      claude: `dshProtocol:'anthropic-messages', dshClient:{id:'claude',wire:'claude'}, dshLaunchOptions() { return {} },`,
      codex: `configProfiles() { return ${JSON.stringify([
        { id: forgedProfileId, name: 'Forged DSH', kind: 'config' },
        { id: configProfileId, name: 'Ordinary config', kind: 'config' },
      ])} },`,
      'external-hook': 'dshLaunchOptions() { throw new Error("Unexpected DSH launch for an unknown protocol") },',
    }).map(async ([id, methods]) => {
      const file = join(root, `${id}.mjs`)
      await writeFile(file, `import { engine as echo } from ${echo}; export const engine = { ...echo, id: ${JSON.stringify(id)}, ${methods} };`)
      return file
    }))
  }, {
    listProviders: () => [{ id: 'fixture', name: 'Fixture DSH' }],
    listModels: () => [{ id: 'fixture-model', name: 'Fixture model' }],
  })
  const engines = rows((await json(200, '/engines')).engines)
  const profiles = (id: string) => {
    const engine = engines.find(engine => engine.id === id)
    assert.ok(engine, `registered fixture ${id}`)
    return rows(engine.profiles)
  }
  await t.test('a saved DSH binding stays readable but cannot run on native credentials', async () => {
    const session = `/sessions/${savedId}`
    assert.match(String((await json(409, `${session}/prompt`, { text: 'Do not switch accounts' })).error), /DSH connection source/)
    const snapshot = await json(200, session)
    assert.equal(record(snapshot.account).id, profileId)
    assert.deepEqual(rows(snapshot.messages).map(row => row.text), ['Saved while DSH was available.'])
  })

  await t.test('configProfiles cannot publish a reserved DSH ID', async () => {
    const listed = {
      '/engines': profiles('codex'),
      '/engines/codex/profiles': rows((await json(200, '/engines/codex/profiles')).profiles),
    }
    for (const [path, profiles] of Object.entries(listed)) {
      assert.ok(profiles.some(profile => profile.id === configProfileId), `${path}: ordinary config is listed`)
    }
    assert.deepEqual(Object.entries(listed).filter(([, profiles]) =>
      profiles.some(profile => profile.id === forgedProfileId)).map(([path]) => path), [], 'endpoints listing a forged DSH ID')
  })

  for (const id of ['claude', 'codex', 'external-hook']) {
    await t.test(id, async () => {
      await json(400, '/sessions', { engine: id, cwd: root, profileId })
      assert.ok(!profiles(id).some(profile => profile.kind === 'dsh' || profile.id === profileId))
      const created = await json(201, '/sessions', { engine: id, cwd: root })
      assert.equal(record(created.account).id, 'default')
      await echoTurn(request, json, `/sessions/${created.id}`, `Ordinary chat with ${id}`)
    })
  }
})

test('an explicit module grant provides only a revocable local connection for the declared protocol', async t => {
  const calls: string[] = []
  const profileId = 'dsh:fixture'
  const {root,json} = await fixture(t, async root => {
    const file = join(root,'agent.mjs')
    const echo = JSON.stringify(new URL('../examples/echo-engine.mts', import.meta.url).href)
    await writeFile(file, `import {engine as echo} from ${echo}
      export let current
      let fail = true
      export const engine = {...echo,id:'custom',dshProtocol:'anthropic-messages',
        dshLaunchOptions(){throw Error('Private launch hook should not be invoked')},
        start(input) {
          if (input.env || input.claudeDsh || !input.dsh || 'revoke' in input.dsh) throw Error('Unexpected launch capabilities')
          current = input.dsh
          if (fail) { fail = false; throw Error('Fixture startup failed') }
          return echo.start(input)
        }}
      export async function send(path) {
        if (new URL(current.baseUrl).hostname !== '127.0.0.1') throw Error('Not loopback')
        const response = await fetch(current.baseUrl+path, {method:'POST',headers:{'x-api-key':current.token,'content-type':'application/json'},
          body:JSON.stringify({model:'wrong',max_tokens:10,messages:[{role:'user',content:'test'}]})})
        await response.text()
        return response.status
      }`)
    return [{path:file,dsh:{engineId:'custom',protocol:'anthropic-messages'}}]
  }, {
    listProviders:()=>[{id:'fixture',name:'Fixture'}],listModels:()=>[{id:'first',name:'First'},{id:'second',name:'Second'}],
    async *stream({model}) {calls.push(model); yield {type:'finish',reason:{kind:'stop'}}},
  })
  const agent = await import(pathToFileURL(join(root,'agent.mjs')).href)
  const input = {engine:'custom',cwd:root,profileId,dshModel:'second'}
  await json(500,'/sessions',input)
  assert.equal(await agent.send('/v1/messages'),401)
  const created = await json(201,'/sessions',input)
  assert.equal(record(created.account).id,profileId)
  assert.equal(rows((await json(200,'/engines')).engines).find(row=>row.id==='custom')?.dshProtocol,'anthropic-messages')
  assert.equal(agent.current.protocol,'anthropic-messages')
  assert.equal(agent.current.controls.model,'second')
  assert.ok(!JSON.stringify(created).includes(agent.current.token))
  const saved = savedSession(join(root,'home','.dsh','direct-chat'),String(created.id))
  assert.ok(!saved.includes(agent.current.token))
  assert.equal(record(JSON.parse(saved)).dshModel,'second')
  assert.equal(await agent.send('/v1/responses'),404)
  assert.equal(await agent.send('/v1/messages'),200)
  assert.deepEqual(calls,['second'])
  await json(200,'/engines/custom/profiles',{action:'setDisabled',profileId,disabled:true})
  assert.equal(await agent.send('/v1/messages'),401)
})
