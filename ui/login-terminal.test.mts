import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createLoginTerminalAttempt, createLoginTerminalModel } from './login-terminal.mts'

const access = { engineId: 'fixture-pty', loginId: 'fixture/login', terminalKey: 'synthetic-key' }
const root = '/api/direct-chat/engines/fixture-pty/login/fixture%2Flogin'
const success = () => new Response(null, { status: 204 })
const login = { ...access, status: 'waiting_auth', profileId: 'default', terminal: true as const }

function stream() {
  let writer: ReadableStreamDefaultController<Uint8Array> | undefined
  const body = new ReadableStream<Uint8Array>({ start: controller => { writer = controller } })
  assert.ok(writer)
  return { writer, response: new Response(body, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }) }
}

function fetchRequests(t: TestContext, respond: (path: string, signal?: AbortSignal | null) => Response | Promise<Response>) {
  const requests: { path: string; body: unknown; keepalive?: boolean }[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.ok(path.startsWith(root + '/'))
    assert.equal(init.credentials, 'same-origin')
    assert.equal(init.method, 'POST')
    assert.equal(init.cache, 'no-store')
    assert.equal(init.redirect, 'error')
    assert.equal(typeof init.body, 'string')
    requests.push({ path: path.slice(root.length), body: JSON.parse(String(init.body)), keepalive: init.keepalive })
    return respond(path.slice(root.length), init.signal)
  })
  return requests
}

test('PTY mount replay attaches once with fitted dimensions and serializes writes and resizes', async t => {
  const { response, writer } = stream()
  const first = Promise.withResolvers<Response>()
  let inputCount = 0
  const requests = fetchRequests(t, path => path === '/terminal' ? response : ++inputCount === 1 ? first.promise : success())
  const model = createLoginTerminalModel(access, () => assert.fail('Unexpected disconnect'))
  model.resize(92, 34)
  model.mount()()
  const unmount = model.mount()
  await setImmediate()
  assert.deepEqual(requests.map(item => item.body), [{ terminalKey: access.terminalKey, cols: 92, rows: 34 }])
  assert.equal(model.getSnapshot().environment.scrollback, 0)
  model.write('first')
  model.resize(90, 31)
  model.resize(90, 31)
  model.write('second')
  await setImmediate()
  assert.deepEqual(requests.map(item => item.path), ['/terminal', '/input'])
  first.resolve(success())
  await setImmediate()
  assert.deepEqual(requests.slice(1).map(item => item.body), [
    { terminalKey: access.terminalKey, action: 'write', data: 'first' },
    { terminalKey: access.terminalKey, action: 'resize', cols: 90, rows: 31 },
    { terminalKey: access.terminalKey, action: 'write', data: 'second' },
  ])
  writer.close()
  await setImmediate()
  assert.equal(model.getStatus(), 'awaiting-result')
  model.write('ignored')
  unmount()
  model.mount()
  model.refresh()
  model.connect()
  await setImmediate()
  assert.equal(requests.filter(item => item.path === '/terminal').length, 1)
  assert.equal(requests.length, 4)
})

test('PTY output decodes streamed UTF-8, waits for acknowledgement and relinquishes each frame', async t => {
  const { response, writer } = stream()
  fetchRequests(t, () => response)
  const model = createLoginTerminalModel(access, () => assert.fail('Unexpected disconnect'))
  model.mount()
  const bytes = new TextEncoder().encode('\u4f60')
  writer.enqueue(bytes.slice(0, 1))
  writer.enqueue(bytes.slice(1))
  writer.enqueue(new TextEncoder().encode('\x1b[0m'))
  writer.close()
  await setImmediate()
  assert.deepEqual(model.getSnapshot().render, { revision: 1, frame: { type: 'output', data: '\u4f60' } })
  model.acknowledge(1)
  assert.equal(model.getSnapshot().render, undefined)
  await setImmediate()
  assert.deepEqual(model.getSnapshot().render, { revision: 2, frame: { type: 'output', data: '\x1b[0m' } })
  model.acknowledge(2)
  await setImmediate()
  assert.equal(model.getSnapshot().render, undefined)
  assert.equal(model.getSnapshot().writable, false)
  assert.equal(model.getStatus(), 'awaiting-result')
})

test('input failure drops queued data and reports a disconnect once; server errors are never rendered', async t => {
  const { response } = stream()
  const first = Promise.withResolvers<Response>()
  const requests = fetchRequests(t, path => path === '/terminal' ? response : first.promise)
  let disconnected = 0
  const model = createLoginTerminalModel(access, () => { disconnected++ })
  model.mount()
  await setImmediate()
  model.write('first')
  model.write('discarded')
  first.resolve(new Response('synthetic server details', { status: 500 }))
  await setImmediate()
  assert.equal(disconnected, 1)
  assert.equal(model.getStatus(), 'disconnected')
  assert.equal(model.getSnapshot().render, undefined)
  assert.equal(model.getSnapshot().error, undefined)
  assert.deepEqual(requests.map(item => item.path), ['/terminal', '/input'])
})

test('waiting input is bounded by both UTF-8 bytes and operation count', async t => {
  const requests = fetchRequests(t, () => assert.fail('Overflow before mounting must not connect'))
  for (const overflow of [
    (model: ReturnType<typeof createLoginTerminalModel>) => { model.write('\u4f60'.repeat(22_000)) },
    (model: ReturnType<typeof createLoginTerminalModel>) => { for (let i = 0; i < 257; i++) model.write('x') },
  ]) {
    let disconnected = 0
    const model = createLoginTerminalModel(access, () => { disconnected++ })
    overflow(model)
    assert.equal(model.getStatus(), 'disconnected')
    assert.equal(disconnected, 1)
    model.mount()
  }
  await setImmediate()
  assert.equal(requests.length, 0)
})

test('closing before the start response cancels the late job without ever attaching', async t => {
  const requests = fetchRequests(t, () => success())
  const attempt = createLoginTerminalAttempt(access.engineId, null)
  attempt.close()
  assert.equal(attempt.accept(login, () => assert.fail('Unexpected disconnect')), null)
  attempt.close()
  await setImmediate()
  assert.deepEqual(requests, [{ path: '/cancel', body: {}, keepalive: true }])
})

test('the attempt returns a key-free login and finishing does not issue cancellation', async t => {
  const requests = fetchRequests(t, () => success())
  const attempt = createLoginTerminalAttempt(access.engineId, null)
  const session = attempt.accept({ ...login, authUrl: 'https://example.invalid', needsCode: true }, () => {})
  assert.ok(session)
  assert.deepEqual(session.login, {
    engineId: access.engineId, loginId: access.loginId, profileId: 'default', status: 'waiting_auth', terminal: true,
  })
  attempt.finish()
  attempt.close()
  session.model.mount()
  await setImmediate()
  assert.deepEqual(requests, [])
})
