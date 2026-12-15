import assert from 'node:assert/strict'
import { test } from 'node:test'
import { postChatSend } from './chat-api.mts'
import { chatSendTarget, type ChatSendAction } from './chat-send.mts'

const idle = { id: 'idle', engine: 'codex', cwd: '/tmp/review', title: 'Review', busy: false }
const busy = { ...idle, id: 'busy', busy: true }

test('only a single, idle candidate can be selected implicitly', () => {
  assert.equal(chatSendTarget([], ''), undefined)
  assert.equal(chatSendTarget([idle], ''), idle)
  assert.equal(chatSendTarget([busy], ''), undefined)
  assert.equal(chatSendTarget([idle, busy], ''), undefined)
  assert.equal(chatSendTarget([idle, busy], idle.id), idle)
  assert.equal(chatSendTarget([idle, busy], busy.id), undefined)
})

test('a disappearing or newly busy selection does not fall through to another target', () => {
  const other = { ...idle, id: 'other' }
  assert.equal(chatSendTarget([other], idle.id), undefined)
  assert.equal(chatSendTarget([{ ...idle, busy: true }, other], idle.id), undefined)
})

test('chat-send posts exact session-scoped actions without changing edited text', async t => {
  const actions = [
    { sourceSessionId: 'source', requestId: 'request', action: 'send', targetSessionId: idle.id, text: ' Edited\ntext. ', remember: false },
    { sourceSessionId: 'source', requestId: 'request', action: 'send', targetSessionId: idle.id, text: 'Edited text.', remember: true },
    { sourceSessionId: 'source', requestId: 'request', action: 'cancel' },
    { sourceSessionId: 'source', action: 'revoke', grantId: 'grant' },
  ] satisfies ChatSendAction[]
  const fetchStub = t.mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof fetch>) => Response.json({ ok: true }))
  for (const action of actions) await postChatSend(action)
  assert.equal(fetchStub.mock.callCount(), actions.length)
  for (const [index, call] of fetchStub.mock.calls.entries()) {
    const [url, init] = call.arguments
    assert.equal(url, '/api/direct-chat/handoff/chat-send')
    assert.equal(init?.method, 'POST')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json')
    assert.equal(typeof init.body, 'string')
    assert.deepEqual(JSON.parse(init.body as string), actions[index])
  }
})

test('chat-send requires ok:true and preserves HTTP errors for callers', async t => {
  const action = { sourceSessionId: 'source', requestId: 'request', action: 'cancel' } as const
  let response = Response.json({ ok: false })
  t.mock.method(globalThis, 'fetch', async () => response)
  await assert.rejects(postChatSend(action), /Invalid chat-send response/)
  response = Response.json({ code: 'target_busy' }, { status: 409 })
  await assert.rejects(postChatSend(action), { code: 'target_busy', status: 409 })
})
