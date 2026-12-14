import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRouteProbeQueue } from '../server/dsh-route-probe-queue.mts'

function heldProbe() {
  const result = Promise.withResolvers<string>()
  const signals: AbortSignal[] = []
  return { signals, release: result.resolve, operation(signal: AbortSignal) {
    signals.push(signal)
    return result.promise
  } }
}

test('matching probes share work but an aborted waiter returns before the operation settles', async () => {
  const queue = createRouteProbeQueue<string>()
  const first = new AbortController(), second = new AbortController()
  const held = heldProbe()
  const a = queue.run('route', 'key-a', first.signal, held.operation)
  const b = queue.run('route', 'key-a', second.signal, held.operation)
  assert.equal(await queue.run('route', 'key-b', AbortSignal.abort(), held.operation), undefined)
  first.abort()
  assert.equal(await a, undefined)
  assert.equal(held.signals.length, 1)
  assert.equal(held.signals[0].aborted, false)
  held.release('endpoint')
  assert.equal(await b, 'endpoint')
  second.abort()
  assert.equal(held.signals[0].aborted, false)
})

test('replacement credentials abort old probes; late completion cannot evict the replacement', async () => {
  const queue = createRouteProbeQueue<string>()
  const { signal } = new AbortController()
  const old = heldProbe(), next = heldProbe()
  const a = queue.run('route', 'key-a', signal, old.operation)
  const b = queue.run('route', 'key-b', signal, next.operation)
  assert.equal(await a, undefined)
  assert.equal(old.signals[0].aborted, true)
  old.release('stale')
  await setImmediate()
  const shared = queue.run('route', 'key-b', signal, next.operation)
  assert.equal(next.signals.length, 1)
  next.release('fresh')
  assert.deepEqual(await Promise.all([b, shared]), ['fresh', 'fresh'])
})

test('at capacity, existing work is shared and cancelling a queued probe admits the next one', async () => {
  const queue = createRouteProbeQueue<string>()
  const { signal } = new AbortController()
  const gate = Promise.withResolvers<void>()
  const starts: number[] = []
  const run = (i: number, scope = signal) => queue.run(String(i), 'key', scope, async () => {
    starts.push(i)
    await gate.promise
    return String(i)
  })
  const queuedScope = new AbortController()
  const requests = Array.from({length:32}, (_, i) => run(i, i===4 ? queuedScope.signal : signal))
  const shared = run(31)
  assert.equal(await run(32), undefined)
  assert.deepEqual(starts, [0,1,2,3])
  queuedScope.abort()
  assert.equal(await requests[4], undefined)
  const admitted = run(32)
  assert.equal(await run(33), undefined)
  gate.resolve()
  const results = await Promise.all(requests)
  assert.deepEqual(starts, [0,1,2,3,...Array.from({length:28}, (_, i) => i+5)])
  assert.deepEqual(results, Array.from({length:32}, (_, i) => i===4 ? undefined : String(i)))
  assert.equal(await shared, '31')
  assert.equal(await admitted, '32')
})

test('the last waiter aborts active work, but cancel and clear do not recycle live execution slots', async () => {
  const queue = createRouteProbeQueue<string>()
  const last = new AbortController(), { signal } = new AbortController()
  const old = heldProbe(), queued = heldProbe(), next = heldProbe()
  const active = Array.from({length:4}, (_, i) => queue.run(String(i), 'key', i===0 ? last.signal : signal, old.operation))
  const pending = queue.run('next', 'key', signal, queued.operation)
  last.abort()
  assert.equal(old.signals[0].aborted, true)
  queue.cancel('1')
  assert.equal(old.signals[1].aborted, true)
  assert.equal(old.signals[2].aborted, false)
  queue.clear()
  assert.deepEqual(await Promise.all([...active,pending]), Array(5).fill(undefined))
  assert(old.signals.every(s => s.aborted))
  assert.equal(queued.signals.length, 0)
  const replacement = queue.run('0', 'key', signal, next.operation)
  assert.equal(next.signals.length, 0)
  const independent = createRouteProbeQueue<string>()
  assert.equal(await independent.run('0', 'key', signal, async () => 'other gateway'), 'other gateway')
  old.release('stale')
  await setImmediate()
  const shared = queue.run('0', 'key', signal, next.operation)
  assert.equal(next.signals.length, 1)
  next.release('fresh')
  assert.deepEqual(await Promise.all([replacement,shared]), ['fresh','fresh'])
})

test('failed probes release their slot and allow retry', async () => {
  const queue = createRouteProbeQueue<string>()
  const { signal } = new AbortController()
  assert.equal(await queue.run('route', 'key', signal, async () => { throw Error('unavailable') }), undefined)
  assert.equal(await queue.run('route', 'key', signal, async () => 'retry'), 'retry')
})
