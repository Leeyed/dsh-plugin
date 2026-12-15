import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { spawnTerminalProcess, terminalShell, TerminalRetention } from '../server/terminal-retention.mjs'

test('terminal shell selection follows the execution host, including Windows without SHELL', () => {
  const cmd = 'C:\\Windows\\System32\\cmd.exe'
  const exists = (path: string) => [cmd, '/bin/bash', '/bin/zsh'].includes(path)
  assert.equal(terminalShell('win32', { ComSpec: cmd }, exists), cmd)
  assert.equal(terminalShell('win32', {}, exists), 'cmd.exe')
  assert.equal(terminalShell('darwin', { SHELL: '/bin/zsh' }, exists), '/bin/zsh')
  assert.equal(terminalShell('linux', { SHELL: '/missing', ComSpec: cmd }, exists), '/bin/bash')
})

type Activity = Awaited<ReturnType<NonNullable<TerminalRetention['inspect']>>>
type TerminalContext = Parameters<typeof spawnTerminalProcess>[0]

function fixture(t: TestContext, overrides: Partial<ConstructorParameters<typeof TerminalRetention>[0]> = {}) {
  let now = 0
  let activity: Activity = { state: 'idle', revision: 1 }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(performance, 'now', () => now)
  const inspect = t.mock.fn(async () => activity)
  const terminate = t.mock.fn(async () => {})
  const onError = t.mock.fn((_error: unknown) => {})
  const retention = new TerminalRetention({ inspect, terminate, onError, unattendedTimeoutMs: 30,
    activityPollIntervalMs: 10, cleanupRetryMs: 20, ...overrides })
  t.after(() => retention.dispose())
  return {
    retention, inspect, terminate, onError,
    activity(value: Activity) { activity = value },
    async advance(milliseconds: number, elapsed = milliseconds) {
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
  assert(first && second)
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
  for (const state of ['busy', 'unknown'] as const) {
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
  const pending = Promise.withResolvers<Activity>()
  h.inspect.mock.mockImplementationOnce(() => pending.promise)
  await h.advance(10)
  const release = h.retention.hold()
  assert(release)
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
  const done = Promise.withResolvers<{ exitCode: number | null }>()
  const output = new PassThrough()
  const operations: (['write', string] | ['resize', number, number] | ['terminate'])[] = []
  const handle = {
    output, done: done.promise,
    async write(data: string) { operations.push(['write', data]) },
    async resize(cols: number, rows: number) { operations.push(['resize', cols, rows]) },
    async terminate() { operations.push(['terminate']) },
    async inspectActivity(): Promise<Activity> { return { state: 'busy', revision: 8 } },
  }
  const subprocess: NonNullable<ReturnType<NonNullable<TerminalContext['get']>>> = {
    async spawnTerminal(spec) {
      assert.equal(spec.shellActivity, true)
      assert.deepEqual(spec.argv, ['/bin/bash', '-i'])
      assert.equal(spec.cwd, '/tmp')
      return handle
    },
  }
  const process = await spawnTerminalProcess({ get: () => subprocess }, () => assert.fail('unexpected legacy PTY'),
    { shellPath: '/bin/bash', cwd: '/tmp', cols: 80, rows: 24 })
  const events: string[] = []
  process.onData(data => events.push(data))
  const exited = new Promise(resolve => process.onExit(resolve))
  output.write(Buffer.from('终端'))
  assert.deepEqual(events, ['终端'])
  await process.write('command')
  await process.resize(100, 40)
  assert(process.inspectActivity)
  assert.deepEqual(await process.inspectActivity(), { state: 'busy', revision: 8 })
  await process.terminate()
  done.resolve({ exitCode: 0 })
  assert.deepEqual(await exited, { exitCode: 0 })
  assert.deepEqual(operations, [['write', 'command'], ['resize', 100, 40], ['terminate']])
})

test('Windows releases the legacy ConPTY worker exactly once after exit or close', {skip:process.platform !== 'win32'}, async () => {
  for (const explicit of [false,true]) {
    let stopped = 0, exited = false
    let finish: () => void = () => assert.fail('no exit listener')
    const terminal = await spawnTerminalProcess({}, () => () => ({spawn: () => ({
      onData() {}, write() {}, resize() {},
      onExit(listener) { finish = () => listener({exitCode:0}) },
      kill() { stopped++ },
    })}), {shellPath:'cmd.exe', cwd:process.cwd(), cols:80, rows:24})
    terminal.onExit(() => { exited = true })
    if (explicit) await terminal.terminate()
    finish()
    assert.equal(exited, true)
    assert.equal(stopped, 1)
  }
})

test('a legacy PTY without native evidence never has an idle timer', async t => {
  let killed = 0
  const process = await spawnTerminalProcess({}, () => id => {
    assert.equal(id, 'node-pty')
    const unexpected = () => assert.fail('unexpected legacy PTY operation')
    return { spawn: () => ({
      onData: unexpected, onExit: unexpected, write: unexpected, resize: unexpected,
      kill: () => { killed++ },
    }) }
  }, { shellPath: '/bin/bash', cwd: '/tmp', cols: 80, rows: 24 })
  assert.equal(process.inspectActivity, undefined)
  const h = fixture(t, { inspect: process.inspectActivity, terminate: process.terminate })
  await h.advance(10_000)
  assert.equal(h.retention.closed, false)
  assert.equal(killed, 0)
  await h.retention.close()
  assert.equal(killed, 1)
})
