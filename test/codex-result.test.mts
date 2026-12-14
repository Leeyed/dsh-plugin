import assert from 'node:assert/strict'
import test from 'node:test'
import { codexResult } from '../server/codex-result.mts'

type Dependencies = Parameters<typeof codexResult>[0]
type Turn = Parameters<ReturnType<typeof codexResult>>[1]
type Request = Parameters<Dependencies['elicitations']['ask']>

const acceptImplementation = { action: 'accept', content: { decision: 'implement' } } as const
const overflow = { codexErrorInfo: 'contextWindowExceeded' }
const compaction = (status: string) => ({ sessionUpdate: 'tool_call_update', toolCallId: 'compact-1', title: 'Compact context', status })
const start = (text: string) => ['start', [{ type: 'text', text, text_elements: [] }]]

function fixture(state: Partial<Turn> = {}, hooks: Partial<Pick<Dependencies, 'switchToDefault' | 'startTurn' | 'interrupt'>> = {}) {
  const result = Promise.withResolvers<{ stopReason: string }>()
  const turn: Turn = { id: 'turn-1', result, usage: {}, items: new Map(), streamed: new Set(), ...state }
  const calls: unknown[] = []
  let request: Request | undefined
  let planMode = true
  const handle = codexResult({
    usage: {
      flush: owner => { assert.equal(owner, turn); calls.push('flush') },
      finishSegment: (owner, failed) => { assert.equal(owner, turn); calls.push(['segment', failed]) },
      publishFooter: owner => { assert.equal(owner, turn); assert.equal(turn.finished, undefined); calls.push('footer') },
    },
    publish: event => calls.push(event),
    update: (type, text) => calls.push([type, text]),
    elicitations: { ask: (...args) => { assert.equal(turn.awaitingPlanDecision, true); request = args; calls.push('ask') } },
    isPlanMode: () => planMode,
    switchToDefault: async () => { calls.push('switch'); await hooks.switchToDefault?.(); planMode = false },
    startTurn: async (owner, input) => { assert.equal(owner, turn); calls.push(['start', input]); await hooks.startTurn?.(owner, input) },
    interrupt: async owner => { assert.equal(owner, turn); calls.push('interrupt'); await hooks.interrupt?.(owner) },
  })
  return {
    turn, calls, done: result.promise,
    handle: (nativeTurn: Parameters<typeof handle>[0]) => handle(nativeTurn, turn),
    request: () => { assert.ok(request); return request },
  }
}

test('Codex publishes compaction before flushing and prioritizes cancellation and interruption', async () => {
  for (const [status, cancelled] of [['completed', true], ['interrupted', false]] as const) {
    const run = fixture({ cancelled, command: 'compact', compactionItem: 'compact-1', planText: 'Plan' })
    assert.equal(run.handle({ status, error: overflow }), undefined)
    assert.equal(run.turn.finished, true)
    assert.deepEqual(await run.done, { stopReason: 'cancelled' })
    assert.deepEqual(run.calls, [compaction('failed'), 'flush'])
  }
  const run = fixture({ command: 'compact', compactionItem: 'compact-1' })
  run.handle({ status: 'completed' })
  assert.deepEqual(await run.done, { stopReason: 'end_turn' })
  assert.deepEqual(run.calls, [compaction('completed'), 'flush', ['segment', false], 'footer'])
})

test('Codex completed ordinary turns win over errors, but errored commands can hit the context limit', async () => {
  const ordinary = fixture()
  ordinary.handle({ status: 'completed', error: overflow })
  assert.deepEqual(await ordinary.done, { stopReason: 'end_turn' })
  assert.deepEqual(ordinary.calls, ['flush', ['segment', true], 'footer'])

  const command = fixture({ command: 'compact', commandError: overflow, compactionItem: 'compact-1' })
  command.handle({ status: 'completed', error: null })
  assert.equal(command.turn.finished, true)
  assert.deepEqual(await command.done, { stopReason: 'max_tokens' })
  assert.deepEqual(command.calls, [compaction('failed'), 'flush'])
})

test('Codex errors prefer native errors and retain command prefixes and trimmed details', async () => {
  const review = fixture({ command: 'review', commandError: overflow, reviewOutput: 'review text' })
  review.handle({ status: 'completed', error: { message: '  review error  ', additionalDetails: 'ignored' } })
  await assert.rejects(review.done, { message: 'Codex review failed: review error' })
  assert.equal(review.turn.finished, true)
  assert.deepEqual(review.calls, ['flush'])

  const compact = fixture({ command: 'compact', commandError: { message: '  ', additionalDetails: '  details  ' } })
  compact.handle({ status: 'failed' })
  await assert.rejects(compact.done, { message: 'Codex context compaction failed: details' })
  const ordinary = fixture()
  ordinary.handle({ status: 'failed' })
  await assert.rejects(ordinary.done, { message: 'Codex turn failed' })
})

test('Codex review fallback text follows usage accounting and precedes the footer', async () => {
  for (const reviewText of [false, true]) {
    const run = fixture({ command: 'review', reviewText, reviewOutput: 'review text', planText: '  ' })
    run.handle({ status: 'completed' })
    assert.deepEqual(await run.done, { stopReason: 'end_turn' })
    assert.deepEqual(run.calls, ['flush', ['segment', false], ...(reviewText ? [] : [['agent_message_chunk', 'review text']]), 'footer'])
  }
})

test('Codex waits for a plan decision; staying ends the turn and pending cancellation skips the footer', async () => {
  for (const cancelled of [false, true]) {
    const run = fixture({ planText: '  # Plan  ' })
    assert.equal(run.handle({ status: 'completed' }), undefined)
    assert.deepEqual(run.calls, ['flush', ['segment', false], 'ask'])
    assert.equal(run.turn.finished, undefined)
    const [id, payload, respond] = run.request()
    assert.equal(id, 'plan-turn-1')
    assert.equal(payload.kind, 'plan-review')
    assert.equal(payload.planText, '  # Plan  ')
    run.turn.cancelled = cancelled
    await respond(cancelled ? acceptImplementation : { action: 'accept', content: { decision: 'stay' } })
    assert.equal(run.turn.awaitingPlanDecision, false)
    assert.equal(run.turn.finished, true)
    assert.deepEqual(await run.done, { stopReason: cancelled ? 'cancelled' : 'end_turn' })
    assert.deepEqual(run.calls.slice(3), cancelled ? [] : ['footer'])
  }
})

test('Codex resets follow-up state and gives trimmed feedback priority over implementation', async () => {
  for (const feedback of ['', '  Revise the plan.  ']) {
    const items: Turn['items'] = new Map([['item-1', { id: 'item-1', type: 'plan' }]])
    const streamed = new Set(['item-1'])
    const run = fixture({ planText: 'Plan', starting: { id: 'turn-1' }, items, streamed, reviewText: true }, {
      startTurn: async turn => {
        assert.equal(turn.awaitingPlanDecision, false)
        assert.equal(turn.id, undefined)
        assert.equal(turn.starting, undefined)
        assert.equal(turn.planText, undefined)
        assert.equal(turn.reviewText, false)
        assert.equal(turn.items, items)
        assert.equal(turn.streamed, streamed)
        assert.equal(items.size, 0)
        assert.equal(streamed.size, 0)
      },
    })
    run.handle({ status: 'completed' })
    await run.request()[2]({ action: 'accept', content: { decision: 'implement', decision_other: feedback } })
    assert.deepEqual(run.calls.slice(3), feedback ? [start('Revise the plan.')] : ['switch', start('Implement the plan.')])
    assert.equal(run.turn.finished, undefined)
    // A later native completion settles the follow-up and publishes the footer.
    run.turn.id = 'turn-2'
    run.handle({ status: 'completed' })
    assert.deepEqual(await run.done, { stopReason: 'end_turn' })
    assert.deepEqual(run.calls.slice(-3), ['flush', ['segment', false], 'footer'])
  }
})

test('Codex cancellation during the awaited mode switch prevents a follow-up turn', async () => {
  const switching = Promise.withResolvers<void>()
  const run = fixture({ planText: 'Plan', starting: { id: 'turn-1' } }, { switchToDefault: () => switching.promise })
  run.handle({ status: 'completed' })
  const decision = run.request()[2](acceptImplementation)
  assert.deepEqual(run.calls.slice(3), ['switch'])
  assert.equal(run.turn.id, undefined)
  assert.equal(run.turn.starting, undefined)
  assert.equal(run.turn.finished, undefined)
  run.turn.cancelled = true
  switching.resolve()
  await decision
  assert.deepEqual(await run.done, { stopReason: 'cancelled' })
  assert.deepEqual(run.calls.slice(3), ['switch'])
})

test('Codex cancellation during start waits to interrupt until the new turn has started', async () => {
  const starting = Promise.withResolvers<void>()
  const run = fixture({ planText: 'Plan' }, {
    startTurn: async turn => { await starting.promise; turn.id = 'turn-2' },
    interrupt: async turn => { assert.equal(turn.id, 'turn-2') },
  })
  run.handle({ status: 'completed' })
  const decision = run.request()[2]({ action: 'accept', content: { decision_other: 'Revise' } })
  run.turn.cancelled = true
  assert.deepEqual(run.calls.slice(3), [start('Revise')])
  starting.resolve()
  await decision
  assert.deepEqual(run.calls.slice(3), [start('Revise'), 'interrupt'])
  assert.equal(run.turn.finished, undefined)
  run.handle({ status: 'interrupted' })
  assert.deepEqual(await run.done, { stopReason: 'cancelled' })
})

test('Codex rejects the result when an awaited continuation operation fails', async () => {
  for (const phase of ['switchToDefault', 'startTurn', 'interrupt'] as const) {
    const pending = Promise.withResolvers<void>()
    const error = new Error(`${phase} failed`)
    const run = fixture({ planText: 'Plan' }, {
      startTurn: async turn => { if (phase === 'interrupt') turn.cancelled = true },
      [phase]: () => pending.promise,
    })
    run.handle({ status: 'completed' })
    const decision = run.request()[2](phase === 'switchToDefault' ? acceptImplementation : { action: 'accept', content: { decision_other: 'Revise' } })
    const rejected = assert.rejects(run.done, err => err === error)
    pending.reject(error)
    await decision
    await rejected
    assert.equal(run.turn.finished, true)
    assert.equal(run.turn.awaitingPlanDecision, false)
    assert.deepEqual(run.calls.slice(3), phase === 'switchToDefault' ? ['switch'] : [start('Revise'), ...(phase === 'interrupt' ? ['interrupt'] : [])])
  }
})
