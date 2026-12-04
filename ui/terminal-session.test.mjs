import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createPtyTerminalModel, createTerminal, createTerminalRetention, listTerminals } from './terminal-session.mjs'
import { terminalsToRestore } from './workspace-sidebar-storage.mjs'

function mockStream(t) {
  const previous = globalThis.EventSource
  const streams = []
  globalThis.EventSource = class {
    constructor(url) {
      const { searchParams } = new URL(url, 'http://localhost')
      assert.equal(searchParams.get('attach'), '1')
      assert.equal(searchParams.get('termId'), 'terminal:a')
      this.owner = searchParams.get('attachmentId')
      assert.ok(this.owner)
      streams.push(this)
    }
    send(frame) { this.onmessage({ data: JSON.stringify(frame) }) }
    close() { this.closed = true }
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.EventSource
    else globalThis.EventSource = previous
  })
  return streams
}

const info = { id: 'terminal:a', title: 'bash', state: 'running', cols: 80, rows: 24 }

test('the terminal follows ownership changes, preserves output and reattaches with a fresh identity', t => {
  const streams = mockStream(t)
  const titles = []
  const model = createPtyTerminalModel('session', info.id, '/tmp', title => titles.push(title))
  const detach = model.mount()
  const [initial] = streams
  assert.equal(model.getSnapshot().writable, false)
  initial.send({ type: 'snapshot', info: { ...info, controllerId: initial.owner }, screen: 'screen' })
  assert.equal(model.getSnapshot().writable, true)
  assert.deepEqual(titles, ['bash'])
  const snapshot = model.getSnapshot().render
  initial.send({ type: 'output', data: 'a' })
  initial.send({ type: 'output', data: 'b' })
  assert.equal(model.getSnapshot().render, snapshot)
  model.acknowledge(snapshot.revision)
  assert.deepEqual(model.getSnapshot().render.frame, { type: 'output', data: 'ab' })
  initial.send({ type: 'state', info: { ...info, controllerId: 'other-window' } })
  assert.equal(model.getSnapshot().writable, false)

  model.connect()
  const [, next] = streams
  assert.equal(initial.closed, true)
  assert.notEqual(next.owner, initial.owner)
  initial.send({ type: 'state', info: { ...info, controllerId: initial.owner } })
  assert.equal(model.getSnapshot().phase, 'connecting')
  next.send({ type: 'missing' })
  assert.equal(next.closed, true)
  assert.equal(model.getSnapshot().issue, 'missingTerminal')
  assert.equal(model.getSnapshot().info, undefined)
  assert.equal(streams.length, 2)
  detach()
})

test('terminal input and resizes send in order, and a rejected attachment drops queued input', async t => {
  const [requests, completions] = [[], []]
  t.mock.method(globalThis, 'fetch', (_url, options) => new Promise(resolve => {
    requests.push(JSON.parse(options.body))
    completions.push(resolve)
  }))
  const streams = mockStream(t)
  const model = createPtyTerminalModel('session', info.id)
  const detach = model.mount()
  const [stream] = streams
  stream.send({ type: 'snapshot', info: { ...info, controllerId: stream.owner } })
  model.resize(90, 30)
  model.resize(90, 30)
  model.resize(80, 24)
  model.write('first')
  model.write('pending')
  await setImmediate()
  assert.deepEqual(requests.map(({ action, cols }) => [action, cols]), [['resize', 90]])
  completions.shift()({ ok: true })
  await setImmediate()
  assert.equal(requests.at(-1).cols, 80)
  completions.shift()({ ok: true })
  await setImmediate()
  assert.deepEqual(requests.at(-1), { action: 'write', termId: info.id, attachmentId: stream.owner, data: 'first' })
  completions.shift()({ ok: false, status: 409 })
  await setImmediate()
  assert.equal(model.getSnapshot().writable, false)
  assert.equal(requests.length, 3)
  detach()
})

test('explicit creation and discovery use distinct endpoints and only add missing tab identities', async t => {
  const requests = []
  const terminals = [info, { ...info, id: 'terminal:b' }]
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options])
    return new Response(JSON.stringify(options.method === 'POST' ? { terminal: info } : { terminals }))
  })
  assert.deepEqual(await createTerminal('session/a', info.id), info)
  assert.deepEqual(await listTerminals('session/a'), terminals)
  assert.deepEqual(JSON.parse(requests[0][1].body), { action: 'create', termId: info.id })
  assert.equal(requests[0][0], '/api/direct-chat/sessions/session%2Fa/terminal')
  assert.equal(requests[1][0], '/api/direct-chat/sessions/session%2Fa/terminal?list=1')
  const tabs = { 'tab1': { kind: 'terminal', contentId: info.id } }
  assert.deepEqual(terminalsToRestore([...terminals, terminals[1]], tabs), [terminals[1]])
  assert.deepEqual(terminalsToRestore(terminals, tabs, ['terminal:b']), [])
})

test('leases renew per session and release when the last tab disappears', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const sent = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    sent.push([url, JSON.parse(options.body)])
    return { ok: true }
  })
  const retention = createTerminalRetention()
  retention.start()
  retention.set('session', [info.id, 'terminal:b'])
  await setImmediate()
  assert.deepEqual(sent.map(([, { termIds }]) => termIds), [[info.id, 'terminal:b']])
  t.mock.timers.tick(45_000)
  await setImmediate()
  assert.deepEqual(sent[1], sent[0])
  retention.set('session', [])
  await setImmediate()
  assert.deepEqual(sent[2][1], { ...sent[0][1], termIds: [] })
  t.mock.timers.tick(45_000)
  await setImmediate()
  assert.equal(sent.length, 3)
  retention.dispose()
})
