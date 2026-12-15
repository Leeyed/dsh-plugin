import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  isNativeDshSession, manualHandoffPayload, manualHandoffSourceForMessage,
  loadManualHandoffOptions, manualHandoffOptionsRequest, manualHandoffOverrides, manualHandoffTargets,
  manualMessageIssue, manualMessageText, retainManualTargetId, sendManualHandoff,
} from './manual-handoff.mts'

test('selects the complete ordinary user or assistant text without implicit content', () => {
  const text = '  Keep the original spacing.\nAnd the complete second line.  '
  assert.equal(manualMessageText({ role: 'user', text, attachments: [{ name: 'ignored.png' }] }), text)
  assert.equal(manualMessageText({ role: 'assistant', text, thought: 'ignored', tools: [{ id: 'ignored' }] }), text)
  assert.equal(manualMessageIssue({ role: 'system', text: 'hidden' }), 'empty')
  assert.equal(manualMessageIssue({ role: 'assistant', text: ' \n ' }), 'empty')
})

test('matches the server safety boundary for envelopes, native paths, and CLI command tokens', () => {
  assert.equal(manualMessageIssue({ role: 'user', text: ' \n<conversation_handoff>\nsecret' }), 'envelope')
  assert.equal(manualMessageIssue({ role: 'user', text: 'Review this\nAttached files (local paths):\n/tmp/a.txt' }), 'attachments')
  assert.equal(manualMessageIssue({ role: 'assistant', text: '  /review src' }), 'command')
  assert.equal(manualMessageIssue({ role: 'assistant', text: '/model:fast' }), 'command')
  assert.equal(manualMessageIssue({ role: 'assistant', text: 'Use /review only as prose.' }), '')
})

test('filters only unusable sessions and keeps CLI sessions routed through a dsh provider', () => {
  const rows = [
    { id: 'source', engine: 'claude', cwd: '/source' },
    { id: 'dsh-provider', engine: 'codex', cwd: '/target', account: { kind: 'dsh' }, profileId: 'dsh:team' },
    { id: 'native-engine', engine: 'native', cwd: '/native' },
    { id: 'native-flag', engine: 'codex', cwd: '/native', native: true },
    { id: 'busy-target', engine: 'claude', cwd: '/busy', busy: true },
    { id: 'archived', engine: 'agy', cwd: '/old', archived: true },
    { id: 'child', engine: 'agy', cwd: '/child', parentId: 'parent' },
    { id: 'readonly', engine: 'claude', cwd: '/readonly', readOnly: true },
  ]
  assert.equal(isNativeDshSession(rows[1]), false)
  assert.equal(isNativeDshSession(rows[2]), true)
  assert.deepEqual(manualHandoffTargets(rows, 'source').map(row => row.id), ['dsh-provider', 'busy-target'])
  assert.equal(retainManualTargetId(rows, 'source', ''), '')
  assert.equal(retainManualTargetId(rows, 'source', 'busy-target'), 'busy-target')
})

test('matches message attribution by normalized delivery ID', () => {
  const source = { id: 'source', title: 'Source session', engine: 'codex' }
  const entries = [
    { deliveryId: 'first', source: { id: 'another-source' } },
    { deliveryId: 'second', source },
    { deliveryId: 'without-source' },
  ]
  assert.equal(manualHandoffSourceForMessage({ deliveryId: 'second' }, entries), source)
  assert.equal(manualHandoffSourceForMessage({ deliveryId: 'missing' }, entries), undefined)
  assert.equal(manualHandoffSourceForMessage({ deliveryId: 'without-source' }, entries), undefined)
  assert.equal(manualHandoffSourceForMessage({ taskId: 'second', kind: 'task' }, entries), undefined)
})

test('builds the exact send-only API payload', () => {
  const input: Parameters<typeof manualHandoffPayload>[0] & { target: { ignored: boolean }; returnTaskId: string } = {
    sourceSessionId: 'source',
    messageIndex: 4,
    role: 'assistant',
    text: 'Review complete',
    target: { id: 'target', engine: 'codex', cwd: '/repo', ignored: true },
    requestId: '11111111-1111-4111-8111-111111111111',
    returnTaskId: 'ignored',
  }
  assert.deepEqual(manualHandoffPayload(input), {
    sourceSessionId: 'source',
    messageIndex: 4,
    role: 'assistant',
    text: 'Review complete',
    targetSessionId: 'target',
    targetEngine: 'codex',
    targetCwd: '/repo',
    requestId: input.requestId,
  })
  const reviewed = manualHandoffPayload({...input,composedText:'Please review this change'})
  assert.equal(reviewed.text,'Please review this change')
  assert.equal(reviewed.sourceText,input.text)
})

test('posts message handoff with same-origin JSON and preserves server failures for retry', async ({ mock }) => {
  const payload = { requestId: '11111111-1111-4111-8111-111111111111' }
  const request = mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof fetch>) => Response.json({
    deliveryId: 'delivery', sessionId: 'target', engine: 'codex',
  }, { status: 202 }))
  assert.deepEqual(await sendManualHandoff(payload), { deliveryId: 'delivery', sessionId: 'target', engine: 'codex' })
  assert.deepEqual(request.mock.calls[0].arguments, ['/api/direct-chat/handoff/message', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
  }])

  request.mock.mockImplementation(async () => Response.json({
    error: 'Target session is busy', code: 'handoff_target_busy',
  }, { status: 409 }))
  await assert.rejects(sendManualHandoff(payload), {
    message: 'Target session is busy', code: 'handoff_target_busy', status: 409,
  })
  assert.equal(request.mock.callCount(), 2)
})

test('requests native select options with the exact destination and abort signal', async ({ mock }) => {
  const target = { engine: 'codex', cwd: '/Repo/Sample', newSession: { profileId: 'local:1', configId: 'custom' } }
  const payload = manualHandoffOptionsRequest('request', target)
  assert.deepEqual(payload, { requestId: 'request', engine: 'codex', cwd: '/Repo/Sample', profileId: 'local:1', configId: 'custom' })
  assert.deepEqual(manualHandoffOptionsRequest('request', { ...target, newSession: { configId: 'default' } }), {
    requestId: 'request', engine: 'codex', cwd: '/Repo/Sample', configId: 'default',
  })
  const model = { value: 'native:model', name: 'Native model' }
  const permission = { value: 'native-permission', name: 'Permission label' }
  const request = mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof fetch>) => Response.json({ options: [
    { id: 'arbitrary-model-id', type: 'select', category: 'model', currentValue: 'native:model',
      options: [{ name: 'Models', options: [model] }] },
    { id: 'mode', type: 'select', currentValue: 'not-in-list', options: [permission] },
    { id: 'effort', type: 'select', category: 'thought_level', options: [model] },
    { id: 'unsupported', type: 'boolean', category: 'mode' },
  ] }))
  const { signal } = new AbortController()
  assert.deepEqual(await loadManualHandoffOptions(payload, signal), {
    model: { currentValue: 'native:model', groups: [{ name: 'Models', choices: [model] }] },
    permission: { currentValue: 'not-in-list', groups: [{ choices: [permission] }] },
  })
  assert.deepEqual(request.mock.calls[0].arguments, ['/api/direct-chat/handoff/message/options', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
    body: JSON.stringify(payload), signal,
  }])
  request.mock.mockImplementation(async () => Response.json({ error: 'Probe unavailable' }, { status: 409 }))
  await assert.rejects(loadManualHandoffOptions(payload, signal), { message: 'Probe unavailable', status: 409 })
})

test('sends only explicit native values and blocks stale or invalid selections', () => {
  const snapshot = { controls: {
    model: { currentValue: 'fast', groups: [{ choices: [{ value: 'fast' }] }] },
    permission: { groups: [{ choices: [{ value: 'plan' }] }] },
  } }
  const selection = { snapshot, model: 'fast', permission: 'plan' }
  assert.deepEqual(manualHandoffOverrides(snapshot, null), {})
  assert.deepEqual(manualHandoffOverrides(snapshot, { ...selection, model: '' }), { permission: 'plan' })
  assert.equal(manualHandoffOverrides(null, selection), undefined)
  assert.equal(manualHandoffOverrides({ ...snapshot }, selection), undefined)
  assert.equal(manualHandoffOverrides(snapshot, { ...selection, permission: 'Plan label' }), undefined)
  const target = { engine: 'codex', cwd: '/repo', newSession: { configId: 'default' } }
  const input: Parameters<typeof manualHandoffPayload>[0] = {
    sourceSessionId: 'source', role: 'user', text: 'message', requestId: 'request', target,
  }
  const defaults = manualHandoffPayload(input)
  assert.ok('newSession' in defaults)
  assert.deepEqual(defaults.newSession, { configId: 'default' })
  target.newSession = { ...target.newSession, ...manualHandoffOverrides(snapshot, selection) }
  const explicit = manualHandoffPayload(input)
  assert.ok('newSession' in explicit)
  assert.deepEqual(explicit.newSession, { configId: 'default', model: 'fast', permission: 'plan' })
})
