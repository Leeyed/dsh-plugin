import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manualHandoffPayload, manualHandoffTargets, retainManualTargetId } from './manual-handoff.mts'
import { nativeAssistantHandoffSource, selectNativeAssistantHandoff, selectNativeHandoffOrigin } from './native-message-handoff.ts'

const text = { kind: 'text', text: '  First paragraph  ' } as const
const candidate = { seq: 17, messageId: 'message-a', blocks: [text] }

test('native assistant selection uses durable identity and only the original prose blocks', () => {
  assert.deepEqual(nativeAssistantHandoffSource({ ...candidate, blocks: [
    text, { kind: 'reasoning', text: 'not prose' },
    { kind: 'text', text: 'Second paragraph.' },
  ] }), {
    nativeMessage: { seq: 17, messageId: 'message-a' }, role: 'assistant',
    text: '  First paragraph  Second paragraph.',
  })
  for (const unsupported of [
    { ...candidate, messageId: undefined }, { ...candidate, messageId: '' },
    { ...candidate, seq: 16.1 }, { ...candidate, interrupted: true as const },
    { ...candidate, blocks: [{ kind: 'other', block: { type: 'file' } }, text] as const },
    { ...candidate, blocks: [text, { kind: 'tool-call', callId: 'call', name: 'tool', argsRaw: '{}' }] as const },
    ...['  ', '/review src', '<conversation_handoff>\nPayload', 'Visible\nAttached files (local paths):\n/tmp/file']
      .map(text => ({ ...candidate, blocks: [{ kind: 'text', text }] as const })),
  ]) assert.equal(nativeAssistantHandoffSource(unsupported), undefined)
})

test('native recipient attribution claims only marked durable user rows and passes ordinary rows on', () => {
  const origin = { id: 'cli-source', engine: 'codex', title: 'Review' }
  const source = { directChatHandoff: { source: origin } }
  assert.deepEqual(selectNativeHandoffOrigin({ kind: 'user', source }), origin)
  assert.deepEqual(selectNativeHandoffOrigin({ kind: 'user', source: {
    directChatHandoff: { source: { ...origin, title: 1 } },
  } }), { id: 'cli-source', engine: 'codex' })
  assert.equal(selectNativeHandoffOrigin({ kind: 'steering', source }), null)
  for (const invalid of [null, {}, { principal: { kind: 'share-viewer' } },
    { directChatHandoff: { source: { id: 'cli-source' } } }]) {
    assert.equal(selectNativeHandoffOrigin({ kind: 'user', source: invalid }), null)
  }
})

test('slot message identity resolves the closing durable event, not the turn boundary or a duplicate', () => {
  const turn = (messageId: string, seq: number, reason = 'completed') => ({
    end: { data: { reason: { kind: reason } } },
    data: { get: (key: string) => key === 'turn-tail' ? {
      seq: seq + 3, closing: { finalNode: { ...candidate, seq, messageId } },
    } : undefined },
  })
  const snapshot = { timeline: { turns: new Map([
    [1, turn('other', 3)], [2, turn('chosen', 17)], [3, turn('aborted', 27, 'aborted')],
    [4, turn('duplicate', 34)], [5, turn('duplicate', 42)],
  ]) } } satisfies Parameters<typeof selectNativeAssistantHandoff>[0]
  assert.deepEqual(selectNativeAssistantHandoff(snapshot, 'chosen')?.nativeMessage, { seq: 17, messageId: 'chosen' })
  for (const id of ['aborted', 'unknown', 'duplicate']) assert.equal(selectNativeAssistantHandoff(snapshot, id), undefined)
})

test('native source payload replaces the CLI index and does not offer turn scope', () => {
  const nativeMessage = { seq: 17, messageId: 'message-a' }
  const input = { sourceSessionId: 'source', nativeMessage, role: 'assistant' as const, text: 'message',
    target: { id: 'target', engine: 'codex', cwd: '/repo' }, requestId: 'request' }
  assert.deepEqual(manualHandoffPayload({ ...input, messageIndex: 42, scope: 'turnText' }), {
    sourceSessionId: 'source', nativeMessage, role: 'assistant', text: 'message',
    targetSessionId: 'target', targetEngine: 'codex', targetCwd: '/repo', requestId: 'request',
  })
})

test('existing native destinations keep raw API IDs and are only eligible from CLI', () => {
  const cli = { id: 'same', engine: 'codex', cwd: '/repo' }
  const native = { id: 'native:same', nativeSessionId: 'same', engine: 'native', native: true, busy: true, cwd: '/repo' }
  const rows = [cli, native, { ...native, id: 'native:archived', nativeSessionId: 'archived', archived: true },
    { ...native, id: 'invalid' }, { ...native, id: 'native:unmarked', nativeSessionId: 'unmarked', native: false }]
  assert.deepEqual(manualHandoffTargets(rows, 'cli-source'), [cli, native])
  assert.deepEqual(manualHandoffTargets(rows, 'same'), [native])
  assert.deepEqual(manualHandoffTargets(rows, 'native:same'), [cli])
  assert.equal(retainManualTargetId(rows, 'cli-source', native.id), native.id)
  assert.equal(retainManualTargetId(rows, 'native:other', native.id), '')
  const payload = manualHandoffPayload({
    sourceSessionId: 'cli-source', messageIndex: 0, role: 'user', text: 'message', target: native, requestId: 'request',
  })
  assert.deepEqual(payload, {
    sourceSessionId: 'cli-source', messageIndex: 0, role: 'user', text: 'message',
    targetSessionId: 'same', targetEngine: 'native', targetCwd: '/repo', requestId: 'request',
  })
})
