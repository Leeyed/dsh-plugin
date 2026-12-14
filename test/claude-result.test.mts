import assert from 'node:assert/strict'
import test from 'node:test'
import { settleClaudeResult } from '../server/claude-result.mjs'

function settle(message: Parameters<typeof settleClaudeResult>[0], state: Partial<Omit<Parameters<typeof settleClaudeResult>[1], 'result'>> = {}) {
  const result = Promise.withResolvers<{ stopReason: string }>()
  const chunks: unknown[] = []
  settleClaudeResult(message, { ...state, result }, text => chunks.push(text))
  return { done: result.promise, chunks }
}

test('Claude cancellation and native stop reasons take priority over a result error', async () => {
  const error = { subtype: 'error_max_turns', is_error: true }
  assert.deepEqual(await settle({ ...error, stop_reason: 'refusal' }, { cancelled: true }).done, { stopReason: 'cancelled' })
  for (const stopReason of ['max_tokens', 'refusal']) {
    assert.deepEqual(await settle({ ...error, stop_reason: stopReason }).done, { stopReason })
  }
  assert.deepEqual(await settle(error).done, { stopReason: 'max_turn_requests' })
})

test('Claude error details are de-duplicated after redaction', async () => {
  const error = settle({ errors: ['Bearer token-two', '  network  ', null], result: 'network' }, { claudeError: 'Bearer token-one' })
  await assert.rejects(error.done, { message: 'Bearer [redacted] · network' })
  assert.deepEqual(error.chunks, [])
  await assert.rejects(settle({ subtype: 'success', is_error: true }).done, { message: 'Claude Code turn failed' })
})

test('Claude sends the final text only if it has not already streamed it', async () => {
  for (const hasText of [false, true]) {
    const { done, chunks } = settle({ subtype: 'success', result: 'hello' }, { hasText })
    assert.deepEqual(await done, { stopReason: 'end_turn' })
    assert.deepEqual(chunks, hasText ? [] : ['hello'])
  }
})
