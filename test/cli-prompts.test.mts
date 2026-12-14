import assert from 'node:assert/strict'
import { test } from 'node:test'
import { approvalPrompt, elicitationPrompt, type CliPromptEmit, type ElicitationResponse } from '../server/cli-prompts.mts'

function captureEvents() {
  const events: Parameters<CliPromptEmit>[] = []
  const emit: CliPromptEmit = (...event) => { events.push(event) }
  return { events, emit }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('approval emits the original options, deduplicates native IDs, and answers once by generated ID', () => {
  const { events, emit } = captureEvents()
  const prompt = approvalPrompt(emit)
  const replies: boolean[] = []
  const toolCall = { title: 'Synthetic tool', rawInput: { value: 1 }, toolCallId: 'supplied' }
  prompt.ask(1, toolCall, value => replies.push(value))
  prompt.ask(1, {}, () => assert.fail('duplicate callback'))
  prompt.ask('1', {}, value => replies.push(value))

  assert.equal(events.length, 2)
  const [first, second] = events
  assert.ok(first[0] === 'permission' && second[0] === 'permission')
  const { toolCallId } = first[1].toolCall
  const otherId = second[1].toolCall.toolCallId
  assert.match(toolCallId, uuid)
  assert.match(otherId, uuid)
  assert.notEqual(toolCallId, otherId)
  assert.deepEqual(first[1], {
    toolCall: { ...toolCall, toolCallId },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  })
  assert.equal(toolCall.toolCallId, 'supplied')
  assert.throws(() => prompt.answer('missing', 'allow_once'), { message: 'Invalid permission decision' })
  assert.throws(() => prompt.answer(toolCallId, null), { message: 'Invalid permission decision' })
  prompt.answer(toolCallId, 'allow-once')
  assert.throws(() => prompt.answer(toolCallId, 'allow-once'), { message: 'Permission request has expired' })
  prompt.answer(otherId, 'reject-once')
  prompt.clear()
  assert.deepEqual(replies, [true, false])
  assert.equal(events.length, 2)
})

test('approval forget is silent; clear rejects pending requests even after a callback throws', () => {
  const { events, emit } = captureEvents()
  const prompt = approvalPrompt(emit)
  const replies: boolean[] = []
  prompt.ask('forgotten', {}, () => assert.fail('forgotten callback'))
  const [event] = events
  assert.equal(event[0], 'permission')
  assert.ok(event[0] === 'permission')
  prompt.forget('forgotten')
  prompt.forget('forgotten')
  assert.equal(events.length, 1)
  assert.throws(() => prompt.answer(event[1].toolCall.toolCallId, 'allow-once'), { message: 'Permission request has expired' })

  prompt.ask('forgotten', {}, value => {
    replies.push(value)
    throw new Error('synthetic closed transport')
  })
  prompt.ask('another', {}, value => replies.push(value))
  prompt.clear()
  prompt.clear()
  assert.deepEqual(replies, [false, false])
  assert.equal(events.length, 3)
})

test('elicitation forwards each valid response as-is and rejects invalid actions without consuming the request', () => {
  const { events, emit } = captureEvents()
  const prompt = elicitationPrompt(emit)
  const replies: ElicitationResponse[] = []
  const payload = { id: 'supplied', mode: 'form', requestedSchema: { type: 'object' } }
  const responses = [
    { action: 'accept', content: { sample: 'value' }, extra: true },
    { action: 'decline', content: null },
    { action: 'cancel' },
  ] satisfies ElicitationResponse[]

  for (const response of responses) {
    const count = events.length
    prompt.ask('request', payload, value => replies.push(value))
    prompt.ask('request', {}, () => assert.fail('duplicate callback'))
    assert.equal(events.length, count + 1)
    const event = events[count]
    assert.ok(event[0] === 'elicitation')
    const { id } = event[1]
    assert.match(id, uuid)
    assert.deepEqual(event[1], { ...payload, id })
    for (const invalid of [undefined, null, {}, { action: 'Accept' }]) {
      assert.throws(() => prompt.answer(id, invalid), { message: 'Unknown elicitation action' })
    }
    prompt.answer(id, response)
    assert.equal(replies.at(-1), response)
    assert.throws(() => prompt.answer(id, response), { message: 'Elicitation request has expired' })
    assert.equal(events.length, count + 1)
  }
  assert.equal(payload.id, 'supplied')
  assert.deepEqual(replies, responses)
})

test('elicitation forget emits resolved once without replying; clear cancels without emitting resolved', () => {
  const { events, emit } = captureEvents()
  const prompt = elicitationPrompt(emit)
  const replies: ElicitationResponse[] = []
  prompt.ask(7, {}, () => assert.fail('forgotten callback'))
  const [event] = events
  assert.ok(event[0] === 'elicitation')
  prompt.forget('7')
  prompt.forget(7)
  prompt.forget(7)
  assert.deepEqual(events, [event, ['elicitation_resolved', { id: event[1].id }]])
  assert.throws(() => prompt.answer(event[1].id, { action: 'accept' }), { message: 'Elicitation request has expired' })

  prompt.ask(7, {}, value => replies.push(value))
  prompt.clear()
  prompt.clear()
  assert.deepEqual(replies, [{ action: 'cancel' }])
  assert.deepEqual(events.map(([type]) => type), ['elicitation', 'elicitation_resolved', 'elicitation'])
})

test('clear removes all old entries before callbacks, so a reentrant request survives', () => {
  const { events, emit } = captureEvents()
  const prompt = elicitationPrompt(emit)
  const replies: ElicitationResponse[] = []
  prompt.ask('first', {}, value => {
    replies.push(value)
    prompt.ask('second', {}, reply => replies.push(reply))
  })
  prompt.ask('second', {}, value => replies.push(value))
  prompt.clear()
  assert.deepEqual(replies, [{ action: 'cancel' }, { action: 'cancel' }])
  assert.equal(events.length, 3)
  const [old, replacement] = events.slice(1)
  assert.ok(old[0] === 'elicitation' && replacement[0] === 'elicitation')
  assert.throws(() => prompt.answer(old[1].id, { action: 'accept' }), { message: 'Elicitation request has expired' })
  prompt.answer(replacement[1].id, { action: 'accept' })
  assert.deepEqual(replies, [{ action: 'cancel' }, { action: 'cancel' }, { action: 'accept' }])
})

test('a throwing answer callback propagates the error after consuming its request', () => {
  const { events, emit } = captureEvents()
  const prompt = approvalPrompt(emit)
  const failure = new Error('synthetic response failure')
  prompt.ask('request', {}, () => { throw failure })
  const [event] = events
  assert.ok(event[0] === 'permission')
  const { toolCallId } = event[1].toolCall
  assert.throws(() => prompt.answer(toolCallId, 'allow-once'), error => error === failure)
  assert.throws(() => prompt.answer(toolCallId, 'allow-once'), { message: 'Permission request has expired' })
})
