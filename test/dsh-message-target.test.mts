import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deliverDshMessage } from '../server/dsh-message-target.mts'

type Input = Parameters<typeof deliverDshMessage>[1]
type LogEvent = { seq: number; type: string; data: unknown }
type Agent = NonNullable<ReturnType<NonNullable<Parameters<typeof deliverDshMessage>[0]['agents']>['get']>>

function fixture(id = 'session-target', inherited: readonly LogEvent[] = []) {
  const header = { id, cwd: '/workspace', origin: undefined as string | undefined }
  const log: LogEvent[] = [...inherited]
  let persisted = [...log]
  const session = { id, header, ownEvents: () => log.slice(inherited.length) }
  const inbox = { nextTurn: [] as unknown[], nextStep: [] as unknown[] }
  const calls: string[] = []
  const state = { phase: 'idle', lastTurn: 1, cold: false, durable: true, flushResult: true, flushFails: false, insertThrows: false }
  const agent: Agent = {
    id, session, inbox,
    runMaintenance(task) {
      if (state.phase !== 'idle') throw new Error('active work')
      state.phase = 'maintenance'
      return task(new AbortController().signal).finally(() => { state.phase = 'idle' })
    },
    followup(message) {
      assert.equal(state.phase, 'maintenance')
      calls.push('followup')
      log.push({ seq: log.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } })
      if (state.insertThrows) throw new Error('post-insert failure')
    },
  }
  const workspaceRegistry = { archivedSessionIds: [] as string[] }
  const ctx = {
    agents: { get: () => state.cold ? undefined : agent, turnBoundaryOf: () => ({ lastTurn: state.lastTurn }) },
    sessions: {
      get: () => session,
      async flush() {
        calls.push('flush')
        if (state.flushFails) throw new Error('flush failed')
        if (state.durable) persisted = [...log]
        return state.flushResult
      },
    },
    sessionController: { async resolveAgent() { if (state.cold) { calls.push('resume'); state.cold = false } return { agent } } },
    sessionPersistence: {
      async stat() { return { header } },
      async open(target: string, access: 'read') {
        assert.equal(target, id)
        assert.equal(access, 'read')
        return {
          inheritedEventCount: inherited.length,
          async read(seq = 0, length = Number.MAX_SAFE_INTEGER) { return { events: persisted.slice(seq, seq + length) } },
          async close() { calls.push('close') },
        }
      },
    },
    workspaceRegistry,
  }
  const input: Input = {
    targetSessionId: id, targetCwd: header.cwd, requestId: '01234567-0000-4000-8000-0123456789ab',
    digest: 'a'.repeat(64), text: 'Please review this.', source: { id: 'cli-source', engine: 'codex' },
    checkSource: () => { calls.push('checkSource') }, beforeInsert: () => { calls.push('reserve') },
  }
  return { ctx, input, state, header, inbox, log, calls, workspaceRegistry }
}

const busy = { status: 409, code: 'handoff_target_busy' }
const conflict = { status: 409, code: 'handoff_request_conflict' }
const uncertain = { status: 503, code: 'handoff_delivery_uncertain' }

test('reserves immediately before real inbox insertion and returns the durable message ID', async () => {
  const f = fixture()
  f.input.source = { ...f.input.source, id: f.input.targetSessionId, title: 'Verified CLI title' }
  const result = await deliverDshMessage(f.ctx, f.input)
  assert.deepEqual(f.calls, ['checkSource', 'reserve', 'followup', 'flush', 'close'])
  assert.deepEqual(f.log[0]?.data, { target: 'next-turn', start: 0, inserted: [{
    id: result.deliveryId, role: 'user', content: [{ type: 'text', text: f.input.text }],
    source: { kind: 'user', rpcId: f.input.requestId, directChatHandoff: {
      targetSessionId: f.input.targetSessionId, digest: f.input.digest, source: f.input.source,
    } },
  }] })
  assert.deepEqual(result, { sessionId: f.input.targetSessionId, engine: 'native', deliveryId: result.deliveryId })
  assert.deepEqual(await deliverDshMessage(f.ctx, { ...f.input, source: { ...f.input.source, title: 'Renamed' } }), result)
})

test('rejects driver, maintenance and either parked inbox before reserving', async () => {
  for (const phase of ['driving', 'maintenance', 'nextTurn', 'nextStep']) {
    const f = fixture()
    if (phase === 'nextTurn' || phase === 'nextStep') f.inbox[phase].push({})
    else f.state.phase = phase
    await assert.rejects(deliverDshMessage(f.ctx, f.input), busy)
    assert.deepEqual(f.calls, [])
  }
})

test('rejects a moved, subagent, archived or blank destination without inserting', async () => {
  for (const change of ['cwd', 'subagent', 'archived', 'blank']) {
    const f = fixture()
    if (change === 'cwd') f.header.cwd = '/different'
    if (change === 'subagent') f.header.origin = 'subagent'
    if (change === 'archived') f.workspaceRegistry.archivedSessionIds.push(f.input.targetSessionId)
    if (change === 'blank') f.state.lastTurn = 0
    await assert.rejects(deliverDshMessage(f.ctx, f.input), { status: 409, code: 'handoff_target_conflict' })
    assert.deepEqual(f.calls, [])
  }
})

test('honors source checks and synchronous reservations; aborts before reserving', async () => {
  const error = Object.assign(new Error('source changed or target already has pending work'), { status: 409 })
  const f = fixture()
  await assert.rejects(deliverDshMessage(f.ctx, { ...f.input, checkSource() { throw error } }), error)
  const abort = new AbortController()
  await assert.rejects(deliverDshMessage(f.ctx, { ...f.input, signal: abort.signal, checkSource() { abort.abort() } }),
    { status: 499, code: 'handoff_cancelled' })
  await assert.rejects(deliverDshMessage(f.ctx, { ...f.input, async beforeInsert() {} }),
    { status: 503, code: 'handoff_native_unavailable' })
  assert.deepEqual(f.calls, ['checkSource'])
})

test('an uncertain or lost receipt is replayed while busy, even after inbox removal', async () => {
  for (const mode of ['failed flush', 'false flush', 'no writer', 'throw after insert']) {
    const f = fixture()
    f.state.flushFails = mode === 'failed flush'
    f.state.flushResult = mode !== 'false flush'
    f.state.durable = mode !== 'no writer'
    f.state.insertThrows = mode === 'throw after insert'
    await assert.rejects(deliverDshMessage(f.ctx, f.input), uncertain)
    f.log.push({ seq: 1, type: 'agent/inbox/spliced', data: { removedCount: 1, inserted: [] } })
    Object.assign(f.state, { phase: 'running', flushFails: false, durable: true, flushResult: true })
    const result = await deliverDshMessage(f.ctx, f.input)
    assert.deepEqual(await deliverDshMessage(f.ctx, f.input), result)
    assert.equal(f.calls.filter(call => call === 'followup').length, 1)
    assert.equal(f.calls.filter(call => call === 'reserve').length, 1)
  }
})

test('cancellation after insertion does not interrupt durability confirmation', async () => {
  const f = fixture()
  const abort = new AbortController()
  const flush = f.ctx.sessions.flush
  f.ctx.sessions.flush = async () => { abort.abort(); return flush() }
  const receipt = await deliverDshMessage(f.ctx, { ...f.input, signal: abort.signal })
  assert.ok(abort.signal.aborted)
  assert.deepEqual(await deliverDshMessage(f.ctx, f.input), receipt)
  assert.equal(f.calls.filter(call => call === 'followup').length, 1)
})

test('a reserved request only reconciles: missing receipt does not resume or insert', async () => {
  const lost = fixture()
  lost.state.durable = false
  await assert.rejects(deliverDshMessage(lost.ctx, lost.input), uncertain)
  assert.ok(lost.calls.includes('reserve') && lost.calls.includes('followup'))
  for (const cold of [false, true]) {
    const f = fixture()
    f.state.cold = cold
    await assert.rejects(deliverDshMessage(f.ctx, { ...lost.input, reconcileOnly: true }), uncertain)
    assert.deepEqual(f.calls, cold ? ['close'] : [])
  }
  const f = fixture()
  const receipt = await deliverDshMessage(f.ctx, f.input)
  assert.deepEqual(await deliverDshMessage(f.ctx, { ...f.input, reconcileOnly: true }), receipt)
  assert.equal(f.calls.filter(call => call === 'followup').length, 1)
})

const closedTurn: LogEvent[] = [
  { seq: 0, type: 'turn/start', data: { turn: 1 } },
  { seq: 1, type: 'turn/end', data: { turn: 1 } },
]

test('cold journal receipts confirm for idle, archived, queued and open-turn targets without waking them', async () => {
  for (const mode of ['idle', 'archived', 'queued', 'open-turn']) {
    const f = fixture('session-target', closedTurn)
    const receipt = await deliverDshMessage(f.ctx, f.input)
    if (mode !== 'queued') {
      f.log.push({ seq: f.log.length, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
    }
    if (mode === 'open-turn') f.log.push({ seq: f.log.length, type: 'turn/start', data: { turn: 2 } })
    await f.ctx.sessions.flush()
    if (mode === 'archived') f.workspaceRegistry.archivedSessionIds.push(f.input.targetSessionId)
    f.state.cold = true
    f.state.flushFails = true
    f.calls.length = 0
    assert.deepEqual(await deliverDshMessage(f.ctx, { ...f.input, reconcileOnly: true }), receipt, mode)
    assert.equal(f.state.cold, true, mode)
    assert.deepEqual(f.calls, ['close'], mode)
  }
})

test('cold preflight rejects archived, blank, open-turn, queued and plugin-ineligible sessions without resuming', async () => {
  for (const mode of ['archived', 'blank', 'open-turn', 'next-turn', 'next-step', 'plugin']) {
    const seed = mode === 'blank' ? [] : mode === 'open-turn' ? closedTurn.slice(0, 1) : [...closedTurn]
    if (mode === 'next-turn' || mode === 'next-step') {
      seed.push({ seq: 2, type: 'agent/inbox/spliced', data: { target: mode, start: 0, inserted: [{ id: 'pending' }] } })
    }
    const f = fixture('session-target', seed)
    f.state.cold = true
    if (mode === 'archived') f.workspaceRegistry.archivedSessionIds.push(f.input.targetSessionId)
    const error = Object.assign(new Error('pending handoff'), { status: 409 })
    if (mode === 'plugin') f.input.checkSource = () => { throw error }
    await assert.rejects(deliverDshMessage(f.ctx, f.input), mode === 'plugin' ? (failure => failure === error)
      : mode.startsWith('next-') || mode === 'open-turn' ? busy : { status: 409, code: 'handoff_target_conflict' })
    assert.deepEqual(f.calls, ['close'])
  }
})

test('a cold idle target can resume, but source checks must still pass before reserving', async () => {
  const f = fixture('session-target', closedTurn)
  f.state.cold = true
  const error = Object.assign(new Error('source changed during resume'), { status: 409 })
  let checks = 0
  await assert.rejects(deliverDshMessage(f.ctx, { ...f.input, checkSource() { if (++checks === 2) throw error } }),
    failure => failure === error)
  assert.deepEqual(f.calls, ['close', 'resume'])
  await deliverDshMessage(f.ctx, f.input)
  assert.ok(f.calls.includes('followup'))
})

test('concurrent exact retries do not double-insert, and mismatched reuses fail closed', async () => {
  const f = fixture()
  const [first, second] = await Promise.all([deliverDshMessage(f.ctx, f.input), deliverDshMessage(f.ctx, f.input)])
  assert.deepEqual(second, first)
  for (const change of [{ text: 'Different.' }, { digest: 'b'.repeat(64) }, { source: { id: 'another-cli', engine: 'codex' } }]) {
    await assert.rejects(deliverDshMessage(f.ctx, { ...f.input, ...change }), conflict)
  }
  assert.equal(f.calls.filter(call => call === 'followup').length, 1)
})

test('an inherited receipt is not a destination receipt; the caller reservation refuses cross-target replay', async () => {
  const original = fixture()
  const reservations = new Map<string, string>()
  const bind = (input: Input) => () => {
    const binding = JSON.stringify([input.targetSessionId, input.digest])
    const previous = reservations.get(input.requestId)
    if (previous !== undefined && previous !== binding) throw Object.assign(new Error('different destination'), conflict)
    reservations.set(input.requestId, binding)
  }
  await deliverDshMessage(original.ctx, { ...original.input, beforeInsert: bind(original.input) })
  const fork = fixture('session-fork', original.log)
  await assert.rejects(deliverDshMessage(fork.ctx, { ...fork.input, beforeInsert: bind(fork.input) }), conflict)
  assert.deepEqual(fork.calls, ['checkSource'])
  assert.equal(fork.log.length, 1)
  fork.state.cold = true
  fork.calls.length = 0
  await assert.rejects(deliverDshMessage(fork.ctx, { ...fork.input, reconcileOnly: true }), uncertain)
  assert.deepEqual(fork.calls, ['close'])
})

test('rejects attachment/command wrappers and fails closed without required services', async () => {
  const { ctx, input } = fixture()
  for (const text of ['/permission ask', '<conversation_handoff>ctx', 'Attached files (local paths):\nfile']) {
    await assert.rejects(deliverDshMessage(ctx, { ...input, text }), { status: 400, code: 'handoff_invalid' })
  }
  await assert.rejects(deliverDshMessage({ ...ctx, sessionPersistence: undefined }, input),
    { status: 503, code: 'handoff_native_unavailable' })
  await assert.rejects(deliverDshMessage({ ...ctx, sessionPersistence: { ...ctx.sessionPersistence, async stat() { return undefined } } }, input),
    { status: 404, code: 'handoff_target_not_found' })
})
