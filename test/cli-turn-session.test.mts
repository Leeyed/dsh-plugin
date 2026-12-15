import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CANCELLED, cliTurnSession, type CliTurn } from '../server/cli-turn-session.mjs'

const done = { stopReason: 'end_turn' }
const defaults = {
  options: () => [{ id: 'mode', options: [{ value: 'plan' }] }],
  async configure() {}, async interrupt() {}, prompt() {},
}

test('configuring and prompting are mutually exclusive even while native requests are pending', async () => {
  const gate = Promise.withResolvers<void>()
  const { commands, getTurn } = cliTurnSession({ ...defaults, configure: () => gate.promise }, async () => {}, () => {})
  await assert.rejects(commands.configure('mode', 'unknown'), /Invalid chat configuration/)
  const configuring = commands.configure('mode', 'plan')
  await assert.rejects(commands.prompt('first'), /busy/)
  await assert.rejects(commands.configure('mode', 'plan'), /busy/)
  gate.reject(new Error('native failure'))
  await assert.rejects(configuring, /native failure/)
  const turn = commands.prompt('second')
  await assert.rejects(commands.prompt('third'), /busy/)
  await assert.rejects(commands.configure('mode', 'plan'), /busy/)
  getTurn()!.result.resolve(done)
  assert.deepEqual(await turn, done)
  assert.equal(getTurn(), undefined)
})

test('an unacknowledged cancel closes at the deadline and releases the pending turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let closed = 0, cleared = 0, interrupted = 0
  const session = cliTurnSession({ ...defaults, async interrupt() { interrupted++ } }, async () => {
    closed++
    session.onFailure(new Error('wire closed'))
  }, () => { cleared++ })
  const result = session.commands.prompt('one')
  await Promise.resolve()
  await session.commands.cancel()
  await session.commands.cancel()
  assert.equal(interrupted, 1)
  assert.equal(cleared, 1)
  t.mock.timers.tick(4999)
  assert.equal(closed, 0)
  t.mock.timers.tick(1)
  assert.deepEqual(await result, CANCELLED)
  assert.equal(closed, 1)
  await assert.rejects(session.commands.prompt('next'), /closed/)
})

test('a late interrupt error cannot close the next turn', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gate = Promise.withResolvers<void>()
  let closes = 0
  const session = cliTurnSession({ ...defaults, interrupt: () => gate.promise }, async () => { closes++ }, () => {})
  const first = session.commands.prompt('one')
  await Promise.resolve()
  const cancelled = session.commands.cancel()
  session.getTurn()!.result.resolve(CANCELLED)
  await first
  const second = session.commands.prompt('two')
  gate.reject(new Error('stale interrupt'))
  await cancelled
  t.mock.timers.tick(5000)
  assert.equal(closes, 0)
  session.getTurn()!.result.resolve(done)
  assert.deepEqual(await second, done)
})

test('abort during launch cancels; unexpected wire loss rejects with its original error', async () => {
  for (const abort of [true, false]) {
    const start = Promise.withResolvers<void>()
    const controller = new AbortController()
    const failure = new Error('fixture disconnect')
    let clearCount = 0
    const session = cliTurnSession({ ...defaults, prompt: () => start.promise }, async () => {
      session.onFailure(failure)
    }, () => { clearCount++ }, controller.signal)
    const result = session.commands.prompt('one')
    if (abort) controller.abort()
    else session.onFailure(failure)
    start.resolve()
    if (abort) assert.deepEqual(await result, CANCELLED)
    else await assert.rejects(result, error => error === failure)
    assert.ok(clearCount > 0)
    assert.equal(session.getTurn(), undefined)
    await assert.rejects(session.commands.prompt('next'), /closed/)
  }
})

test('closing a disconnected adapter cannot turn an in-flight failure into user cancellation', async () => {
  const session = cliTurnSession(defaults, async () => {}, () => {})
  const cleanup = session.commands.disconnected.then(()=>session.commands.close())
  const prompt = session.commands.prompt('launch')
  await Promise.resolve()
  const error = new Error('unexpected CLI exit')
  session.onFailure(error)
  await assert.rejects(prompt, reason => reason === error)
  await cleanup
})

test('steering delegates turn identity to the driver and validates the current media capability', async () => {
  const targets: (CliTurn | undefined)[] = []
  const capabilities = { image: false }
  const controller = new AbortController()
  const session = cliTurnSession({ ...defaults, capabilities, steer(_text, turn, _files, signal) {
    if (turn) assert.equal(signal, controller.signal)
    targets.push(turn)
  } }, async () => {}, () => {})
  const steer = session.commands.steer!
  const files = [{ type: 'image', name: 'test', mimeType: 'image/png', data: '' }] as const
  await assert.rejects(steer('', files), /attachment type/)
  await assert.rejects(steer(' '), /Enter a message/)
  await steer('before')
  const result = session.commands.prompt('one')
  capabilities.image = true
  await steer('', files, undefined, controller.signal)
  controller.abort()
  await assert.rejects(steer('after stop', [], undefined, controller.signal), { name: 'AbortError' })
  assert.deepEqual(targets, [undefined, session.getTurn()])
  session.getTurn()!.result.resolve(done)
  await result
  assert.equal('steer' in cliTurnSession(defaults, async () => {}, () => {}).commands, false)
})
