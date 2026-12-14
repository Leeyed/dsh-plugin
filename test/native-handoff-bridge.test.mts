import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createNativeHandoffBridge, type NativeHandoffHost, type NativeHandoffPayload } from '../server/native-handoff-bridge.mts'
import { createHandoffStore } from '../server/handoff-store.mjs'

type Registration = Parameters<NonNullable<NativeHandoffHost<string>['on']>>
type PreStep = Extract<Registration, ['agent/pre-step', ...unknown[]]>[1]
type Enter = Extract<Awaited<ReturnType<PreStep>>, { kind: 'enter' }>
const target = { id: 'target' }
const other = { id: 'other' }
const payload = (id: string, createdAt = 0): NativeHandoffPayload => ({
  id, createdAt, prompt: `fixture ${id}`, mode: 'full', source: { id, engine: 'codex', sessionId: `source-${id}`, title: id },
})
const userMessage = { id: 'user', role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } } satisfies Enter['messages'][number]

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-handoff-bridge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createHandoffStore(root)
  const registrations: Registration[] = []
  const disposed: Registration[0][] = []
  let id = 0
  let broadcasts = 0
  const bridge = createNativeHandoffBridge({ store, createMessageId: (): string => `message-${++id}`, broadcastGlobalStatus: () => { broadcasts++ } })
  const unregister = bridge.register({
    on(...registration) {
      registrations.push(registration)
      return () => { disposed.push(registration[0]) }
    },
  })
  const preStep = registrations.find(row => row[0] === 'agent/pre-step')?.[1]
  const receive = registrations.find(row => row[0] === 'session/event')?.[1]
  assert.ok(preStep && receive)
  return { root, store, bridge, registrations, disposed, unregister, preStep, receive, broadcasts: () => broadcasts }
}

test('staging prunes older entries, keeps the exact cutoff and broadcasts successful one-shot attachment', async t => {
  const { bridge, store, broadcasts } = await fixture(t)
  const cutoff = 10 * 60 * 1000
  t.mock.method(Date, 'now', () => cutoff + 1)
  const expired = payload('expired'), boundary = payload('boundary', 1), fresh = payload('fresh', cutoff + 1)
  bridge.stage(expired, 0)
  bridge.stage(boundary, 1)
  bridge.stage(fresh, cutoff + 1)
  assert.deepEqual(bridge.nativeHandoffSnapshot(), { pending: {}, links: {} })
  assert.throws(() => bridge.attach(expired.id, target.id), { status: 404, message: 'Handoff payload expired or not found' })
  assert.equal(broadcasts(), 0)
  const pending = bridge.attach(boundary.id, target.id)
  assert.deepEqual(pending, { ...boundary, targetSessionId: target.id })
  assert.deepEqual(bridge.nativeHandoffSnapshot().pending[target.id], { ...pending, stats: undefined })
  assert.throws(() => bridge.attach(boundary.id, other.id), { status: 404 })
  assert.equal(store.getPendingNative(other.id), null)
  assert.equal(broadcasts(), 1)
})

test('attach rejects an expired payload without a later stage or a write to the target', async t => {
  const { bridge, store, broadcasts } = await fixture(t)
  const staged = payload('staged', 100)
  const current = payload('current', 101)
  store.setPendingNative(target.id, current)
  bridge.stage(staged, staged.createdAt)
  const clock = t.mock.method(Date, 'now', () => staged.createdAt + 10 * 60 * 1000 + 1)
  assert.throws(() => bridge.attach(staged.id, target.id), { status: 404, message: 'Handoff payload expired or not found' })
  assert.equal(store.getPendingNative(target.id)?.id, current.id)
  assert.equal(broadcasts(), 0)
  clock.mock.restore()
  t.mock.method(Date, 'now', () => staged.createdAt)
  assert.throws(() => bridge.attach(staged.id, target.id), { status: 404 })
})

test('a failed pending write does not consume the staged handoff or broadcast', async t => {
  const { store, bridge, broadcasts } = await fixture(t)
  const pending = payload('staged')
  t.mock.method(Date, 'now', () => pending.createdAt)
  const blocked = join(store.root, 'pending-native.json')
  await mkdir(blocked, { recursive: true })
  bridge.stage(pending, pending.createdAt)
  assert.throws(() => bridge.attach(pending.id, target.id))
  assert.equal(broadcasts(), 0)
  await rm(blocked, { recursive: true })
  assert.equal(bridge.attach(pending.id, target.id)?.id, pending.id)
  assert.equal(broadcasts(), 1)
})

test('pre-step runs downstream first and only injects into an admitted nonempty step', async t => {
  const { bridge, store, registrations, preStep, broadcasts } = await fixture(t)
  assert.deepEqual(registrations.map(([name, , options]) => [name, options]), [
    ['agent/pre-step', { global: true, prepend: true }], ['session/event', { global: true }],
  ])
  const controller = new AbortController()
  const input = { agent: { session: target }, signal: controller.signal }
  const admitted: Enter = { kind: 'enter', messages: [userMessage], startsRequestSeries: true }
  const rejected = { kind: 'reject' } as const
  const empty: Enter = { kind: 'enter', messages: [] }
  assert.equal(await preStep(input, async () => admitted), admitted)
  const pending = payload('x'.repeat(200))
  store.setPendingNative(target.id, pending)
  assert.equal(await preStep(input, async () => rejected), rejected)
  assert.equal(await preStep(input, async () => empty), empty)
  assert.equal(await preStep({ agent: { session: other } }, async () => admitted), admitted)
  assert.equal(await preStep(input, async () => { controller.abort(); return admitted }), admitted)

  const result = await preStep({ agent: { session: target } }, async () => admitted)
  assert.equal(result.kind, 'enter')
  assert.equal(result.startsRequestSeries, true)
  assert.equal(result.messages[1], userMessage)
  assert.equal(admitted.messages.length, 1)
  assert.equal(Object.isFrozen(result.messages[0]), true)
  assert.deepEqual(result.messages[0], {
    id: 'message-1', role: 'user', content: [{ type: 'text', text: pending.prompt }],
    source: { kind: 'direct-chat:handoff', form: 'notice', handoffId: pending.id,
      summary: `Handoff from Codex: ${pending.source.title}`.slice(0, 120),
      sourceEngine: 'codex', sourceSessionId: pending.source.sessionId, sourceTitle: pending.source.title },
  })
  assert.equal(bridge.nativeHandoffSnapshot().pending[target.id].id, pending.id)
  assert.equal(broadcasts(), 0)
})

test('only a tracked user/message receipt from the same session clears its pending handoff', async t => {
  const { root, bridge, store, preStep, receive, broadcasts } = await fixture(t)
  const pending = payload('first')
  store.setPendingNative(target.id, pending)
  const result = await preStep({ agent: { session: target } }, async () => ({ kind: 'enter', messages: [userMessage] }))
  assert.equal(result.kind, 'enter')
  const data = result.messages[0]
  receive(other, { type: 'user/message', data })
  receive(target, { type: 'assistant/message', data })
  receive(target, { type: 'user/message', data: userMessage })
  receive(target, { type: 'user/message', data: null })
  assert.equal(store.getPendingNative(target.id)?.id, pending.id)
  assert.equal(store.getNativeLink(target.id), null)
  assert.equal(broadcasts(), 0)

  receive(target, { type: 'user/message', data })
  receive(target, { type: 'user/message', data })
  assert.deepEqual(bridge.nativeHandoffSnapshot(), { pending: {}, links: { [target.id]: pending.source } })
  const reopened = createHandoffStore(root)
  assert.equal(reopened.getPendingNative(target.id), null)
  assert.deepEqual(reopened.getNativeLink(target.id), pending.source)
  assert.equal(broadcasts(), 1)
})

for (const newerAlreadyCommitted of [false, true]) {
  test(`an older receipt cannot overwrite a newer ${newerAlreadyCommitted ? 'committed link' : 'pending handoff'}`, async t => {
    const { root, store, preStep, receive, broadcasts } = await fixture(t)
    const inject = () => preStep({ agent: { session: target } }, async () => ({ kind: 'enter', messages: [userMessage] }))
    const previous = payload('previous'), newer = payload('new')
    store.setNativeLink(target.id, previous.source)
    store.setPendingNative(target.id, payload('old'))
    const oldReceipt = await inject()
    assert.equal(oldReceipt.kind, 'enter')
    store.setPendingNative(target.id, newer)
    if (newerAlreadyCommitted) {
      const newReceipt = await inject()
      assert.equal(newReceipt.kind, 'enter')
      receive(target, { type: 'user/message', data: newReceipt.messages[0] })
    }

    receive(target, { type: 'user/message', data: oldReceipt.messages[0] })
    const reopened = createHandoffStore(root)
    assert.equal(reopened.getPendingNative(target.id)?.id, newerAlreadyCommitted ? undefined : newer.id)
    assert.deepEqual(reopened.getNativeLink(target.id), newerAlreadyCommitted ? newer.source : previous.source)
    assert.equal(broadcasts(), Number(newerAlreadyCommitted))
  })
}

test('cleanup unregisters both listeners and drops volatile state without touching persisted pending state', async t => {
  const { bridge, store, preStep, receive, unregister, disposed, broadcasts } = await fixture(t)
  store.setPendingNative(target.id, payload('pending'))
  bridge.stage(payload('staged'), 0)
  const result = await preStep({ agent: { session: target } }, async () => ({ kind: 'enter', messages: [userMessage] }))
  assert.equal(result.kind, 'enter')
  unregister()
  assert.deepEqual(disposed, ['agent/pre-step', 'session/event'])
  assert.throws(() => bridge.attach('staged', target.id), { status: 404 })
  receive(target, { type: 'user/message', data: result.messages[0] })
  assert.equal(store.getPendingNative(target.id)?.id, 'pending')
  assert.equal(store.getNativeLink(target.id), null)
  assert.equal(broadcasts(), 0)
  const noListeners = bridge.register({})
  noListeners()
})
