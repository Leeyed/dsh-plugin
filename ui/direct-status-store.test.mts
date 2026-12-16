import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createDirectStatusStore } from './direct-status-store.mts'

const pending = { id: 'new', source: { engine: 'cli', sessionId: 'source' }, createdAt: 1 }
const handoffs = { pending: { target: { ...pending, targetSessionId: 'target' } }, links: {} }

function fixture(t: TestContext) {
  const streams: Stream[] = []
  class Stream extends EventTarget {
    onmessage?: (message: { data: string }) => void
    onerror?: () => void
    closed = false
    constructor() { super(); streams.push(this) }
    close() { this.closed = true }
    heartbeat() { this.dispatchEvent(new Event('heartbeat')) }
    send(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Stream })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  const store = createDirectStatusStore()
  const warn = t.mock.method(console, 'warn', () => {})
  const info = t.mock.method(console, 'info', () => {})
  const subscribe = (listener = () => {}) => {
    const stop = store.subscribe(listener)
    t.after(stop)
    return stop
  }
  return { store, streams, subscribe, warn, info }
}

test('a silent status stream reconnects without guessing which session is running', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { store, streams, subscribe, warn, info } = fixture(t)
  const listener = t.mock.fn()
  subscribe(listener)
  const first = streams[0]
  first.send({ sessions: [{ id: 'a', state: 'running' }], petEnabled: true, nativeHandoffs: handoffs })
  const snapshot = store.getSnapshot()
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(20_000)
    first.heartbeat()
  }
  assert.equal(streams.length, 1)
  assert.equal(listener.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 0)
  t.mock.timers.tick(60_000)
  assert.ok(first.closed)
  assert.match(warn.mock.calls[0].arguments[0], /heartbeat timeout/)
  assert.equal(streams.length, 2)
  assert.equal(store.getSnapshot(), snapshot)
  streams[1].send({ sessions: [{ id: 'b', state: 'running' }] })
  first.send({ sessions: [], completed: { id: 'a', at: 2 } })
  first.onerror?.()
  assert.deepEqual([...store.getSnapshot().byId.keys()], ['b'])
  assert.equal(store.getSnapshot().lastCompleted, null)
  assert.equal(info.mock.callCount(), 1)
  assert.equal(listener.mock.callCount(), 2)
  t.mock.timers.tick(30_000)
  first.heartbeat()
  t.mock.timers.tick(30_000)
  assert.equal(streams.length, 3)
})

test('diagnostics report an outage once and wait for a fresh snapshot to report recovery', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe, warn, info } = fixture(t)
  subscribe()
  streams[0].send({ sessions: [{ id: 'private-id', title: 'private-title', state: 'running' }] })
  streams[0].onerror?.()
  t.mock.timers.tick(3000)
  streams[1].onerror?.()
  t.mock.timers.tick(3000)
  streams[2].heartbeat()
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /connection error/)
  assert.equal(info.mock.callCount(), 0)
  streams[2].send({ sessions: [] })
  streams[2].send({ sessions: [] })
  assert.equal(info.mock.callCount(), 1)
  for (const call of [...warn.mock.calls, ...info.mock.calls]) {
    assert.doesNotMatch(JSON.stringify(call.arguments), /private-/)
  }
})

test('heartbeats cannot replace the initial snapshot or revive an unsubscribed stream', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe } = fixture(t)
  const stop = subscribe()
  t.mock.timers.tick(40_000)
  streams[0].heartbeat()
  streams[0].send({ sessions: null })
  t.mock.timers.tick(20_000)
  assert.equal(streams.length, 2)
  stop()
  assert.ok(streams[1].closed)
  t.mock.timers.tick(90_000)
  assert.equal(streams.length, 2)
})

test('errors and timeouts share one retry and the final unsubscribe cancels it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe } = fixture(t)
  const stop = subscribe()
  t.mock.timers.tick(59_000)
  streams[0].onerror?.()
  const stopOther = subscribe()
  t.mock.timers.tick(1_000)
  assert.equal(streams.length, 1)
  t.mock.timers.tick(2_000)
  assert.equal(streams.length, 2)
  stop()
  streams[1].onerror?.()
  stopOther()
  t.mock.timers.tick(90_000)
  assert.equal(streams.length, 2)
})

for (const source of ['stream', 'local', 'refresh']) {
  test(`an older handoff refresh cannot erase a newer ${source} result`, async t => {
    const { store, streams, subscribe } = fixture(t)
    subscribe()
    const slow = Promise.withResolvers<Response>()
    const request = t.mock.method(globalThis, 'fetch', () => slow.promise)
    const reading = store.refreshNativeHandoffs()
    if (source === 'stream') streams[0].send({ sessions: [], nativeHandoffs: handoffs })
    else if (source === 'local') store.setNativePending('target', pending)
    else {
      request.mock.mockImplementation(async () => Response.json(handoffs))
      await store.refreshNativeHandoffs()
    }
    slow.resolve(Response.json({ pending: {}, links: {} }))
    await reading
    assert.deepEqual(store.getSnapshot().nativeHandoffs, handoffs)
  })
}

test('a failed refresh does not discard an earlier successful response', async t => {
  const { store } = fixture(t)
  const slow = Promise.withResolvers<Response>()
  const request = t.mock.method(globalThis, 'fetch', () => slow.promise)
  const reading = store.refreshNativeHandoffs()
  request.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  await store.refreshNativeHandoffs()
  slow.resolve(Response.json(handoffs))
  await reading
  assert.deepEqual(store.getSnapshot().nativeHandoffs, handoffs)
})

test('closed status streams cannot overwrite a new subscription or duplicate completion signals', t => {
  const { store, streams, subscribe } = fixture(t)
  const stop = subscribe()
  stop()
  assert.ok(streams[0].closed)
  subscribe()
  streams[1].send({ sessions: [{ id: 'active', state: 'running' }], completed: { id: 'new', at: 1 } })
  const current = store.getSnapshot()
  assert.equal(current.byId.get('active')?.state, 'running')
  assert.equal(current.lastCompleted?.seq, 1)
  streams[0].send({ sessions: [], completed: { id: 'old', at: 0 } })
  assert.equal(store.getSnapshot(), current)
})
