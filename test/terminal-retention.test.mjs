import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { spawnTerminalProcess, TerminalRetention } from '../server/terminal-retention.mjs'

function fixture(t, overrides = {}) {
  let now = 0
  let activity = { state: 'idle', revision: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const inspect = t.mock.fn(async () => activity)
  const terminate = t.mock.fn(async () => {})
  const onError = t.mock.fn()
  const retention = new TerminalRetention({ inspect, terminate, onError, unattendedTimeoutMs: 30,
    activityPollIntervalMs: 10, cleanupRetryMs: 20, ...overrides })
  t.after(() => retention.dispose())
  return {
    retention, inspect, terminate, onError,
    activity(value) { activity = value },
    async advance(milliseconds, elapsed = milliseconds) {
      now += elapsed
      t.mock.timers.tick(milliseconds)
      await setImmediate()
    },
  }
}

test('an unattended terminal receives the full idle timeout after its last window hold ends', async t => {
  const h = fixture(t)
  const first = h.retention.hold()
  const second = h.retention.hold()
  await h.advance(100)
  first()
  first()
  await h.advance(100)
  assert.equal(h.inspect.mock.callCount(), 0)
  second()
  await h.advance(0)
  await h.advance(10)
  await h.advance(10)
  await h.advance(9)
  assert.equal(h.terminate.mock.callCount(), 0)
  await h.advance(1)
  assert.equal(h.retention.closed, true)
  assert.equal(h.retention.hold(), undefined)
  assert.equal(h.terminate.mock.callCount(), 1)
})

test('busy, unknown, and failed observations each restart the whole idle timeout', async t => {
  const h = fixture(t)
  for (const state of ['busy', 'unknown']) {
    h.activity({ state: 'idle', revision: 1 })
    await h.advance(10)
    await h.advance(10)
    h.activity({ state, revision: 1 })
    await h.advance(10)
    await h.advance(10)
    await h.advance(10)
    assert.equal(h.terminate.mock.callCount(), 0)
  }
  h.activity({ state: 'idle', revision: 1 })
  await h.advance(10)
  h.inspect.mock.mockImplementationOnce(async () => { throw new Error('Inspection unavailable') })
  await h.advance(10)
  await h.advance(10)
  await h.advance(10)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 0)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 1)
})

test('input and a returning window invalidate in-flight idle observations', async t => {
  const h = fixture(t)
  await h.advance(0)
  await h.advance(10)
  await h.advance(10)
  const pending = Promise.withResolvers()
  h.inspect.mock.mockImplementationOnce(() => pending.promise)
  await h.advance(10)
  const release = h.retention.hold()
  release()
  h.retention.invalidate()
  pending.resolve({ state: 'idle', revision: 1 })
  await setImmediate()
  for (let i = 0; i < 3; i++) await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 0)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 1)
})

test('a changed activity revision and a delayed poll restart the idle grace', async t => {
  const h = fixture(t)
  await h.advance(0)
  await h.advance(10)
  h.activity({ state: 'idle', revision: 2 })
  await h.advance(10)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 0)
  await h.advance(10, 100)
  await h.advance(10)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 0)
  await h.advance(10)
  assert.equal(h.terminate.mock.callCount(), 1)
})

test('failed termination keeps a terminal closed and retries cleanup once the retry is due', async t => {
  const h = fixture(t)
  h.terminate.mock.mockImplementationOnce(async () => { throw new Error('Cleanup failed') })
  const closing = h.retention.close()
  assert.equal(h.retention.close(), closing)
  await assert.rejects(closing, /Cleanup failed/)
  assert.equal(h.retention.hold(), undefined)
  await h.advance(19)
  assert.equal(h.terminate.mock.callCount(), 1)
  await h.advance(1)
  assert.equal(h.terminate.mock.callCount(), 2)
})

test('requests native shell activity and forwards only the native provider evidence', async () => {
  const done = Promise.withResolvers()
  const output = new PassThrough()
  const operations = []
  const handle = {
    output, done: done.promise,
    async write(data) { operations.push(['write', data]) },
    async resize(cols, rows) { operations.push(['resize', cols, rows]) },
    async terminate() { operations.push(['terminate']) },
    async inspectActivity() { return { state: 'busy', revision: 8 } },
  }
  const subprocess = {
    async spawnTerminal(spec) {
      assert.equal(spec.shellActivity, true)
      assert.deepEqual(spec.argv, ['/bin/bash', '-i'])
      assert.equal(spec.cwd, '/tmp')
      return handle
    },
  }
  const process = await spawnTerminalProcess({ get: () => subprocess }, () => assert.fail('unexpected legacy PTY'),
    { shellPath: '/bin/bash', cwd: '/tmp', cols: 80, rows: 24 })
  const events = []
  process.onData(data => events.push(data))
  const exited = new Promise(resolve => process.onExit(resolve))
  output.write(Buffer.from('终端'))
  assert.deepEqual(events, ['终端'])
  await process.write('command')
  await process.resize(100, 40)
  assert.deepEqual(await process.inspectActivity(), { state: 'busy', revision: 8 })
  await process.terminate()
  done.resolve({ exitCode: 0 })
  assert.deepEqual(await exited, { exitCode: 0 })
  assert.deepEqual(operations, [['write', 'command'], ['resize', 100, 40], ['terminate']])
})

test('a legacy PTY without native evidence never has an idle timer', async t => {
  let killed = 0
  const process = await spawnTerminalProcess({}, () => id => {
    assert.equal(id, 'node-pty')
    return { spawn: () => ({ kill: () => killed++ }) }
  }, { shellPath: '/bin/bash', cwd: '/tmp', cols: 80, rows: 24 })
  assert.equal(process.inspectActivity, undefined)
  const h = fixture(t, { inspect: process.inspectActivity, terminate: process.terminate })
  await h.advance(10_000)
  assert.equal(h.retention.closed, false)
  assert.equal(killed, 0)
  await h.retention.close()
  assert.equal(killed, 1)
})
