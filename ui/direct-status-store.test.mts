import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createDirectStatusStore } from './direct-status-store.mts'

const pending = { id: 'new', source: { engine: 'cli', sessionId: 'source' }, createdAt: 1 }
const handoffs = { pending: { target: { ...pending, targetSessionId: 'target' } }, links: {} }

function fixture(t: TestContext) {
  const streams: Stream[] = []
  class Stream {
    onmessage?: (message: { data: string }) => void
    closed = false
    constructor() { streams.push(this) }
    close() { this.closed = true }
    send(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Stream })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  const store = createDirectStatusStore()
  const subscribe = () => {
    const stop = store.subscribe(() => {})
    t.after(stop)
    return stop
  }
  return { store, streams, subscribe }
}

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
