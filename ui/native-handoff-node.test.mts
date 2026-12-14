import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readNativeHandoffSource } from './native-handoff-node.ts'

test('native handoff chat nodes recognize only the Direct Chat event marker', () => {
  assert.equal(readNativeHandoffSource(undefined), null)
  assert.equal(readNativeHandoffSource({ kind: 'user', handoffId: 'other' }), null)
  assert.deepEqual(readNativeHandoffSource({
    kind: 'direct-chat:handoff', handoffId: 'fixture', sourceEngine: 'claude',
    sourceSessionId: 'source-session', sourceTitle: 'Fixture title',
  }), {
    handoffId: 'fixture', source: { id: 'fixture', engine: 'claude', sessionId: 'source-session', title: 'Fixture title' },
  })
})

test('an older native handoff marker can still resolve by handoff ID without a source', () => {
  assert.deepEqual(readNativeHandoffSource({ kind: 'direct-chat:handoff', handoffId: 'older' }), {
    handoffId: 'older', source: undefined,
  })
})
