import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import type { EngineOption } from '../engines/types.mjs'
import {
  changedHandoffOptions, deliverManualHandoff, handoffOptions, selectedHandoffOptions, verifyHandoffOptions,
  type MessageDeliveryDependencies, type MessageDeliverySession, type MessageDestinationDraft,
} from '../server/message-delivery.mts'
import type { NativeSendLink } from '../server/session-identity.mjs'
import type { Delivery, SessionRecord } from '../server/session-storage.mjs'
import { turnMessageText } from '../server/turn-reply.mts'

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const cwd = '/fixture/destination'
const text = '  Verbatim message\nwith trailing space.  '
const nativeId = 'native-destination'
const legacyDigest = (fingerprint: readonly unknown[]) => createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex')

type Session = MessageDeliverySession & { busy?: boolean; pendingTools?: boolean; runningAgents?: boolean }
function session(id: string, engine: string, fields: Partial<SessionRecord> = {}): Session {
  return { record: { id, engine, cwd, createdAt: 1, updatedAt: 1, messages: [], queue: [], ...fields }, permissions: new Map(), elicitations: new Map() }
}

function fixture() {
  const source = session(uuid(1), 'codex', { cwd: '/fixture/source', title: 'Original title', messages: [{ role: 'user', text }] })
  const target = session(uuid(2), 'claude')
  const alias = `local-${'a'.repeat(32)}`
  const sessions = new Map([source, target].map(s => [s.record.id, s]))
  const nativeSends = new Map<string, NativeSendLink & { digest: string }>()
  const nativeResult = { engine: 'native' as const, sessionId: nativeId, deliveryId: uuid(8) }
  const started: { session: Session; text: string; receipt: Delivery }[] = []
  const created: MessageDestinationDraft[] = []
  const lookups: [id: string, refresh: boolean | undefined][] = []
  const savedNative: [requestId: string, entry: NativeSendLink & { digest: string }][] = []
  const failures: unknown[] = []
  const drains: string[] = []
  const nativeSources: unknown[][] = []
  const nativeDeliveries: Parameters<MessageDeliveryDependencies<Session>['deliverNative']>[0][] = []
  const deps: MessageDeliveryDependencies<Session> = {
    sessions, nativeSends,
    rememberNativeSend(requestId, entry) { savedNative.push([requestId, entry]); nativeSends.set(requestId, entry) },
    async lookup(id, refresh) { lookups.push([id, refresh]); return sessions.get(id === alias ? source.record.id : id) },
    hasEngine: engine => engine === 'codex' || engine === 'claude',
    requireWritable() {}, displayTitle: row => row.title, activeSession: s => Boolean(s.busy),
    hasRunningAgents: s => Boolean(s.runningAgents), hasPendingTools: s => Boolean(s.pendingTools),
    requireSessionConfig() {}, checkAgyLaunchHistory() {},
    async startPrompt(s, prompt, confirm) {
      const receipt = confirm()
      const receipts = s.record.manualHandoffs ??= []
      receipts.push(receipt)
      started.push({ session: s, text: prompt, receipt })
    },
    drainQueue: s => { drains.push(s.record.id) }, queueFailure: (_s, error) => { failures.push(error) },
    async resolveNativeSource(...args) {
      nativeSources.push(args)
      return { source: { id: args[0], engine: 'native', cwd: '/fixture/native', title: 'Native fixture' }, check() {} }
    },
    async deliverNative(input) {
      nativeDeliveries.push(input)
      input.checkSource()
      input.beforeInsert()
      return nativeResult
    },
    listNativeWorkspaces: () => [{ path: cwd + '/', sessionIds: [nativeId] }],
    hasPendingNativeHandoff: () => false,
  }
  const createDestination = async (input: MessageDestinationDraft) => {
    created.push(input)
    const draft = session(uuid(3), input.engine, { cwd: input.cwd })
    sessions.set(draft.record.id, draft)
    return draft
  }
  const input = { sourceSessionId: alias, targetSessionId: target.record.id, targetCwd: cwd,
    targetEngine: target.record.engine, requestId: uuid(4), messageIndex: 0, role: 'user', text }
  return { source, target, sessions, nativeSends, nativeResult, savedNative, lookups, started, created, failures, drains,
    nativeSources, nativeDeliveries, deps, createDestination, input }
}

function option(id: string, currentValue: string, ...values: string[]): EngineOption {
  return { id, name: id, type: 'select', currentValue, options: values.map(value => ({ value, name: value })) }
}

test('edited sends bind both the original and the reviewed body, delivering only the latter', async () => {
  const f = fixture()
  const input = {...f.input, sourceText:text, text:'Please review the implementation.\n'}
  const send = (changes: object = {}) => deliverManualHandoff({...input,...changes},f.createDestination,f.deps)
  for (const composedText of [' ', null, '/clear', '<conversation_handoff>hidden', 'Attached files (local paths):\nfile']) {
    await assert.rejects(send({text:composedText}),{status:400})
    await assert.rejects(send({sourceText:composedText}),{status:400})
  }
  await assert.rejects(send({sourceText:'forged'}),{status:409})
  await assert.rejects(send({sourceText:undefined}),{status:409})
  const receipt = await send()
  assert.deepEqual(await send(),receipt)
  await assert.rejects(send({sourceText:'different'}),{status:409})
  await assert.rejects(send({text:'different'}),{status:409})
  assert.deepEqual(f.started.map(item=>item.text),[input.text])
  assert.equal(JSON.stringify(f.started[0].receipt).includes(input.text.trim()),false)
  assert.equal(f.source.record.messages[0].text,text)
  await send({requestId:uuid(12),targetSessionId:nativeId,targetEngine:'native'})
  assert.equal(f.nativeDeliveries[0].text,input.text)
})

test('selects only live model and permission choices, rereading modes after model configuration', () => {
  const model = { ...option('engine-model', 'first'), category: 'model', options: [{ group: 'fixture', name: 'Fixture', options: [{ value: 'second', name: 'Second' }] }] }
  let mode = option('mode', 'ask', 'ask')
  const adapter = { get options() { return [option('other', 'hidden'), model, mode] } }
  const selection = { model: 'second', permission: 'auto' }
  assert.deepEqual(handoffOptions(adapter), [model, mode])
  assert.deepEqual(handoffOptions(null), [])
  const choices = selectedHandoffOptions(adapter, selection)
  assert.deepEqual(choices.next().value, { option: model, value: 'second' })
  model.currentValue = 'second'
  mode = option('mode', 'ask', 'ask', 'auto')
  assert.deepEqual(choices.next().value, { option: mode, value: 'auto' })
  assert.throws(() => verifyHandoffOptions(adapter, selection), { status: 409, code: 'handoff_options_changed' })
  mode.currentValue = 'auto'
  assert.doesNotThrow(() => verifyHandoffOptions(adapter, selection))
  assert.throws(() => [...selectedHandoffOptions(adapter, { permission: 'removed' })], changedHandoffOptions())
})

test('retains the existing direct fingerprint, resolves aliases and returns the receipt without dispatching twice', async () => {
  const f = fixture()
  const result = await deliverManualHandoff(f.input, f.createDestination, f.deps)
  assert.deepEqual(f.lookups, [[f.input.sourceSessionId, undefined], [f.target.record.id, true]])
  assert.equal(f.started.length, 1)
  const [{ receipt, text: sent, session: target }] = f.started
  assert.equal(target, f.target)
  assert.equal(sent, text)
  assert.equal(receipt.digest, legacyDigest([f.source.record.id, 0, 'user', text, null]))
  assert.equal(receipt.deliveryId, result.deliveryId)
  assert.equal(receipt.sourceMessageIndex, 0)
  assert.deepEqual(receipt.source, { id: f.source.record.id, engine: 'codex', cwd: f.source.record.cwd, title: 'Original title' })
  f.source.record.messages[0].text = 'edited after send'
  assert.deepEqual(await deliverManualHandoff({ ...f.input, sourceSessionId: f.source.record.id }, f.createDestination, f.deps), result)
  const conflict = { status: 409, message: 'This request was already used for another message' }
  await assert.rejects(deliverManualHandoff({ ...f.input, text: text.trim() }, f.createDestination, f.deps), conflict)
  const other = session(uuid(9), 'claude')
  f.sessions.set(other.record.id, other)
  await assert.rejects(deliverManualHandoff({ ...f.input, targetSessionId: other.record.id }, f.createDestination, f.deps), conflict)
  assert.equal(f.started.length, 1)
})

test('new destination fingerprints only append selected model and permission when supplied', async () => {
  const f = fixture()
  const { targetSessionId: _targetSessionId, ...base } = f.input
  for (const [i, selection, tail] of [
    [0, {}, [null, 'default']],
    [1, { profileId: 'profile', configId: 'custom', permission: 'auto' }, ['profile', 'custom', null, 'auto']],
    [2, { model: 'chosen' }, [null, 'default', 'chosen', null]],
  ] as const) {
    const input = { ...base, requestId: uuid(10 + i), newSession: selection }
    const create = async (data: MessageDestinationDraft) => {
      f.created.push(data)
      const draft = session(uuid(20 + i), data.engine, { cwd: data.cwd })
      draft.adapter = { options: [option('model', 'chosen', 'chosen'), option('mode', 'auto', 'auto')] }
      f.sessions.set(draft.record.id, draft)
      return draft
    }
    const result = await deliverManualHandoff(input, create, f.deps)
    assert.deepEqual(f.created.at(-1), { engine: 'claude', cwd, ...selection, draft: true })
    assert.equal(f.started.at(-1)?.receipt.digest, legacyDigest([f.source.record.id, 0, 'user', text, ['claude', cwd, ...tail]]))
    assert.deepEqual(await deliverManualHandoff(input, create, f.deps), result)
    await assert.rejects(deliverManualHandoff({ ...input, newSession: { ...selection, configId: 'elsewhere' } }, create, f.deps), { status: 409 })
  }
  assert.equal(f.created.length, 3)
  assert.equal(f.started.length, 3)
})

test('native-source and whole-turn delivery preserve their distinct locators and retry fingerprints', async () => {
  const f = fixture()
  const { messageIndex: _messageIndex, ...base } = f.input
  const locator = { seq: 3, messageId: 'native-msg', unused: 'ignored by fingerprint' }
  const native = { ...base, sourceSessionId: 'native-source', nativeMessage: locator, role: 'assistant' }
  const received = await deliverManualHandoff(native, f.createDestination, f.deps)
  assert.deepEqual(f.nativeSources, [['native-source', locator, 'assistant', text]])
  const receipt = f.started[0].receipt
  assert.deepEqual(receipt.nativeMessage, { seq: 3, messageId: 'native-msg' })
  assert.equal(receipt.sourceMessageIndex, undefined)
  assert.equal(receipt.digest, legacyDigest(['native-source', ['native', 3, 'native-msg'], 'assistant', text, null]))
  assert.deepEqual(await deliverManualHandoff(native, f.createDestination, f.deps), received)
  assert.equal(f.nativeSources.length, 1)

  f.source.record.messages.push({ role: 'assistant', phase: 'commentary', text: 'First' }, { role: 'assistant', phase: 'final_answer', text: 'Last' })
  const whole = { ...f.input, requestId: uuid(31), role: 'assistant', messageIndex: 2, scope: 'turnText', text: 'First\n\nLast' }
  await deliverManualHandoff(whole, f.createDestination, f.deps)
  assert.equal(f.started.at(-1)?.receipt.digest, legacyDigest([f.source.record.id, 2, 'assistant', whole.text, null, 'turnText']))
  await assert.rejects(deliverManualHandoff({ ...whole, scope: undefined }, f.createDestination, f.deps), { status: 409 })
})

test('native sends reserve only before insertion, recover reservations and reject a different target', async () => {
  const f = fixture()
  const input = { ...f.input, targetEngine: 'native', targetSessionId: nativeId }
  const uncertain = new Error('receipt lost')
  const first = { ...f.deps, async deliverNative(send: Parameters<typeof f.deps.deliverNative>[0]) {
    assert.equal(send.reconcileOnly, false)
    send.checkSource()
    send.beforeInsert()
    throw uncertain
  } }
  await assert.rejects(deliverManualHandoff(input, f.createDestination, first), error => error === uncertain)
  const entry = f.nativeSends.get(input.requestId)
  assert.deepEqual(entry, { sourceId: f.source.record.id, targetId: nativeId,
    digest: legacyDigest([f.source.record.id, 0, 'user', text, null, ['native', nativeId, cwd]]) })
  await assert.rejects(deliverManualHandoff({ ...input, targetSessionId: 'different' }, f.createDestination, f.deps), { status: 409 })
  assert.deepEqual(await deliverManualHandoff(input, f.createDestination, f.deps), f.nativeResult)
  assert.equal(f.nativeDeliveries[0].reconcileOnly, true)
  assert.equal(f.savedNative.length, 2)
  assert.deepEqual(f.savedNative[1], [input.requestId, { ...entry, result: f.nativeResult }])
  assert.deepEqual(await deliverManualHandoff(input, f.createDestination, f.deps), f.nativeResult)
  assert.equal(f.nativeDeliveries.length, 1)
})

test('native delivery checks the current workspace and pending handoff before reserving', async () => {
  const f = fixture()
  const input = { ...f.input, targetEngine: 'native', targetSessionId: nativeId }
  await assert.rejects(deliverManualHandoff(input, f.createDestination, { ...f.deps, listNativeWorkspaces: () => [] }),
    { status: 409, message: 'The destination is no longer in this workspace' })
  await assert.rejects(deliverManualHandoff(input, f.createDestination, { ...f.deps, hasPendingNativeHandoff: () => true }),
    { status: 409, message: 'Resolve the pending handoff before sending' })
  assert.equal(f.savedNative.length, 0)
  assert.equal(f.started.length, 0)
})

test('validation rejects malformed or unsafe requests before resolving or creating sessions', async () => {
  const f = fixture()
  for (const changes of [{ nativeMessage: null }, { returnTaskId: undefined }, { messageIndex: '0' }, { role: 'tool' },
    { scope: 'turnText' }, { requestId: 'invalid' }, { newSession: {} }, { targetEngine: 'native', newSession: {} }]) {
    await assert.rejects(deliverManualHandoff({ ...f.input, ...changes }, f.createDestination, f.deps), { status: 400, message: 'Invalid message handoff' })
  }
  const { targetSessionId: _targetSessionId, ...noTarget } = f.input
  for (const newSession of [null, [], { model: ' ' }, { profileId: 1 }, { extra: 'value' }]) {
    await assert.rejects(deliverManualHandoff({ ...noTarget, newSession }, f.createDestination, f.deps), { status: 400 })
  }
  for (const unsafe of [' <conversation_handoff>', 'prefix\nAttached files (local paths):\n/fixture/file', ' /compact now']) {
    await assert.rejects(deliverManualHandoff({ ...f.input, text: unsafe }, f.createDestination, f.deps), {
      status: 400, message: 'Choose an ordinary text message, not a CLI command or generated handoff',
    })
  }
  assert.deepEqual(f.lookups, [])
  assert.deepEqual(f.created, [])
})

for (const scope of [undefined, 'turnText'] as const) {
  test(`${scope ?? 'single message'} rejects standalone local attachment markers before looking up sessions`, async () => {
    const f = fixture()
    for (const marked of [
      'Review this\nAttached files (local paths):\n/fixture/file',
      'Review this\r\n\t Attached files (local paths): \t\r\n/fixture/file',
      'Review this\n  Attached files (local paths):',
    ]) {
      const message = { role: 'assistant', phase: 'final_answer', text: marked } as const
      f.source.record.messages = [message]
      assert.equal(turnMessageText([message], 0), undefined)
      const input = { ...f.input, role: message.role, text: marked, scope }
      await assert.rejects(deliverManualHandoff(input, f.createDestination, f.deps), {
        status: 400, message: 'Choose an ordinary text message, not a CLI command or generated handoff',
      })
    }
    assert.deepEqual(f.lookups, [])
    assert.deepEqual(f.started, [])
  })
}

test('both scopes forward ordinary references to the attachment label verbatim', async () => {
  const f = fixture()
  const ordinary = 'I mentioned Attached files (local paths): in the docs.\r\n' +
    '> Attached files (local paths):\r\nAttached files (local paths): is a literal label.'
  const message = { role: 'assistant', phase: 'final_answer', text: ordinary } as const
  f.source.record.messages = [message]
  assert.equal(turnMessageText([message], 0), ordinary)
  for (const [id, scope] of [[51, undefined], [52, 'turnText']] as const) {
    await deliverManualHandoff({ ...f.input, requestId: uuid(id), role: message.role, text: ordinary, scope }, f.createDestination, f.deps)
  }
  assert.deepEqual(f.started.map(send => send.text), [ordinary, ordinary])
})

test('rechecks source and destination after startup and yields only to a newly arrived local queue', async () => {
  const f = fixture()
  const queueItem = { id: 'queue', text: 'local only' }
  let waitingForConfig = true
  const late = { ...f.deps, async startPrompt(_s: Session, _prompt: string, confirm: () => Delivery) {
    assert.equal(waitingForConfig, false)
    f.target.record.queue.push(queueItem)
    confirm()
  }, requireSessionConfig() { waitingForConfig = false } }
  await assert.rejects(deliverManualHandoff(f.input, f.createDestination, late), { status: 409, code: 'handoff_target_busy' })
  assert.deepEqual(f.target.record.queue, [queueItem])
  assert.deepEqual(f.drains, [f.target.record.id])
  assert.deepEqual(f.failures, [])
  f.target.record.queue = []

  const failure = new Error('fixture startup failure')
  await assert.rejects(deliverManualHandoff(f.input, f.createDestination, { ...f.deps, async startPrompt() {
    f.target.record.queue.push(queueItem)
    throw failure
  } }), error => error === failure)
  assert.deepEqual(f.failures, [failure])
  f.target.record.queue = []

  await assert.rejects(deliverManualHandoff(f.input, f.createDestination, { ...f.deps, async startPrompt(_s, _text, confirm) {
    f.source.record.messages[0].text = 'source changed while opening'
    confirm()
  } }), { status: 409, message: 'The source message is busy or has changed' })
  assert.equal(f.target.record.manualHandoffs, undefined)
})

test('rejects a conflicting destination, active native alias and option changes at final admission', async () => {
  const f = fixture()
  f.target.nativeConflict = true
  await assert.rejects(deliverManualHandoff(f.input, f.createDestination, f.deps), { status: 409, code: 'handoff_target_conflict' })
  f.target.nativeConflict = false
  f.target.record.remoteId = 'shared-target'
  const alias = session(uuid(41), 'claude', { remoteId: f.target.record.remoteId })
  alias.adapter = { options: [] }
  f.sessions.set(alias.record.id, alias)
  await assert.rejects(deliverManualHandoff(f.input, f.createDestination, f.deps), { status: 409, code: 'handoff_target_busy' })
  const { targetSessionId: _targetSessionId, ...base } = f.input
  const newSession = { model: 'selected' }
  await assert.rejects(deliverManualHandoff({ ...base, newSession }, f.createDestination, f.deps), { status: 409, code: 'handoff_options_changed' })
  assert.deepEqual(f.started, [])
})
