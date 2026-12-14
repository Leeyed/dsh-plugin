import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wireProtocol } from '../server/cli-wire-protocol.mjs'

const codex = wireProtocol('codex')
const claude = wireProtocol('claude')

function response(protocol: ReturnType<typeof wireProtocol>, input: unknown) {
  const decoded = protocol.decode(input)
  assert.equal(decoded.kind, 'response')
  return decoded
}

test('encodes requests with the original labels, ID types and envelopes', () => {
  assert.equal(codex.label, 'Codex')
  assert.equal(claude.label, 'Claude Code')
  assert.equal(codex.requestId(7), 7)
  assert.equal(claude.requestId(7), '7')
  assert.deepEqual(codex.encode(7, 'thread/read'), { id: 7, method: 'thread/read', params: undefined })
  assert.deepEqual(codex.encode('7', 'thread/read', { threadId: 'test' }), {
    id: '7', method: 'thread/read', params: { threadId: 'test' },
  })
  assert.deepEqual(claude.encode('7', 'initialize'), {
    type: 'control_request', request_id: '7', request: { subtype: 'initialize' },
  })
  assert.deepEqual(claude.encode(7, 'initialize', { subtype: 'override', flag: false }), {
    type: 'control_request', request_id: 7, request: { subtype: 'override', flag: false },
  })
})

test('preserves malformed messages and falsey response envelope routing', () => {
  for (const protocol of [codex, claude]) {
    for (const message of [null, undefined]) assert.throws(() => protocol.decode(message), TypeError)
    for (const message of [false, 0, '']) {
      assert.deepEqual(protocol.decode(message), { kind: 'notification', message })
    }
  }
  const codexNotification = { method: 'turn/started', id: 7, result: true }
  assert.deepEqual(codex.decode(codexNotification), { kind: 'notification', message: codexNotification })
  assert.equal(response(codex, { method: '', id: 7 }).id, 7)
  assert.equal(response(codex, true).id, undefined)

  for (const payload of [undefined, null, false, 0, '']) {
    const message = { type: 'control_response', response: payload }
    assert.deepEqual(claude.decode(message), { kind: 'notification', message })
  }
  const claudeNotification = { type: 'other', response: { request_id: '7' } }
  assert.deepEqual(claude.decode(claudeNotification), { kind: 'notification', message: claudeNotification })
  assert.equal(response(claude, { type: 'control_response', response: true }).id, undefined)
})

test('keeps unknown IDs uncoerced and preserves falsey successful results', () => {
  const unknownId = { unexpected: true }
  for (const [id, result] of [[undefined, undefined], ['unknown', false], [0, 0], [null, null], [unknownId, '']]) {
    const c = response(codex, { id, result, error: false })
    const a = response(claude, {
      type: 'control_response', response: { request_id: id, subtype: 'success', response: result, error: 'ignored' },
    })
    for (const decoded of [c, a]) {
      assert.equal(decoded.id, id)
      assert.equal(decoded.result, result)
      assert.equal(decoded.error('initialize'), undefined)
    }
  }
})

test('maps Codex rejections to safe method-specific errors', () => {
  const reasons = [
    ['this chat uses model provider SYNTHETIC_DETAIL which is no longer configured', 'codex_provider_missing', 409],
    ["cannot change this thread's model provider SYNTHETIC_DETAIL on resume", 'codex_provider_locked', 409],
    ['already has a live local writer', 'codex_session_in_use', 409],
    ['thread is archived', 'codex_session_archived', 409],
    ['thread not found', 'codex_session_missing', 404],
    ['invalid session id', 'codex_session_invalid', 400],
    ['failed to load persisted history', 'codex_session_unreadable', 409],
  ] as const
  for (const [message, code, status] of reasons) {
    const decoded = response(codex, { id: 7, error: { message: `${message}: SYNTHETIC_DETAIL` } })
    for (const method of ['thread/resume', 'thread/read']) {
      const error = decoded.error(method)
      assert.ok(error instanceof Error)
      assert.deepEqual({ ...error }, { code, status })
      assert.doesNotMatch(error.message, /SYNTHETIC_DETAIL/)
    }
  }

  const unrecognized = response(codex, { error: { message: 'SYNTHETIC_DETAIL' } })
  assert.equal(unrecognized.error('thread/read')?.message, 'Codex rejected thread/read')
  assert.equal(unrecognized.error('thread/resume')?.message, 'Codex could not reopen this conversation. Try opening it in Codex.')
  const malformed = response(codex, { error: 'SYNTHETIC_DETAIL' })
  const steering = malformed.error('turn/steer')
  assert.equal(steering?.message, 'Codex rejected steering the active turn')
  assert.deepEqual({ ...steering }, { status: 409 })
  assert.equal(malformed.error('thread/resume')?.message, 'Codex rejected thread/resume')
})

test('rejects Claude responses unless their nested subtype is success', () => {
  for (const subtype of [undefined, 'error', false]) {
    const decoded = response(claude, {
      type: 'control_response', response: { request_id: '7', subtype, error: 'SYNTHETIC_DETAIL' },
    })
    assert.equal(decoded.error('initialize')?.message, 'Claude Code rejected initialize')
  }
})
