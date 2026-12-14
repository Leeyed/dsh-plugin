import assert from 'node:assert/strict'
import test from 'node:test'
import { createAttentionSounds, createNativeApprovalBridge, type AttentionSoundDetail } from './attention-sounds.mts'

function claimNotices(events: EventTarget) {
  const notices: AttentionSoundDetail[] = []
  events.addEventListener('direct-chat:attention-sound', event => {
    assert.ok(event instanceof CustomEvent)
    const detail: unknown = event.detail
    assert.ok(typeof detail === 'object' && detail !== null)
    assert.ok('source' in detail && detail.source === 'direct-chat')
    assert.ok('sessionId' in detail && typeof detail.sessionId === 'string')
    assert.ok('kind' in detail && (detail.kind === 'approval' || detail.kind === 'complete'))
    assert.ok('requestId' in detail && (detail.requestId === undefined || typeof detail.requestId === 'string' || typeof detail.requestId === 'number'))
    assert.ok('signal' in detail && detail.signal instanceof AbortSignal)
    notices.push({ source: detail.source, sessionId: detail.sessionId, kind: detail.kind, requestId: detail.requestId, signal: detail.signal })
    event.preventDefault()
  })
  return notices
}

test('EVA claims each actionable approval once, and resolving it invalidates queued audio', () => {
  const events = new EventTarget()
  const notices = claimNotices(events)
  const sync = createAttentionSounds(events)
  const item: Parameters<typeof sync>[0][number] = { kind: 'direct', id: 'a', state: 'attention', elicitations: [], permissions: [] }
  const approval = (id: string) => ({ id, options: [{}] })
  item.permissions = [approval('1')]
  assert.equal(sync([item]), null)
  sync([item])
  item.permissions = [approval('2')]
  sync([item])
  assert.deepEqual(notices.map(n => n.requestId), ['1','2'])
  assert.equal(notices[0].signal.aborted, true)
  sync([])
  assert.equal(notices[1].signal.aborted, true)
})

test('pet handles questions and unclaimed approvals; history and cancellation stay quiet', () => {
  const sync = createAttentionSounds(new EventTarget())
  const item: Omit<Extract<Parameters<typeof sync>[0][number], { kind: 'direct' }>, 'state'> =
    { kind: 'direct', id: 'a', permissions: [], elicitations: [], updatedAt: 10 }
  assert.equal(sync([{ ...item, state: 'done' }]), null)
  assert.equal(sync([{ ...item, state: 'attention', elicitations: [{}] }]), 'attention')
  assert.equal(sync([{ ...item, state: 'attention', permissions: [{ id: 'approval', options: [{}] }] }]), 'attention')
  sync([{ ...item, state: 'running' }])
  assert.equal(sync([]), null)
  sync([{ ...item, state: 'running' }])
  assert.equal(sync([{ ...item, state: 'done' }]), 'done')
  assert.equal(sync([{ ...item, state: 'done' }]), null)
})

test('native approval bridge publishes actionable approvals into uiSession and cleans them up on resolve or dispose', () => {
  const published = new Map<string, Parameters<Parameters<typeof createNativeApprovalBridge>[0]>[0]>()
  const bridge = createNativeApprovalBridge(interaction => {
    published.set(interaction.key, interaction)
    return () => { published.delete(interaction.key) }
  })
  bridge.sync([
    { id: 's1', state: 'attention', permissions: [{ id: 'p1', options: [{}] }, { id: 'p2', options: [] }] },
    { id: 's2', state: 'running', permissions: [{ id: 'p3', options: [{}] }] },
  ])
  assert.deepEqual([...published.values()], [{
    key: 'direct-chat:approval:s1:p1',
    kind: 'approval',
    sessionId: 'direct-chat:s1:p1',
    answerable: true,
  }])
  bridge.sync([{ id: 's1', state: 'running', permissions: [] }])
  assert.equal(published.size, 0)
  bridge.sync([{ id: 's1', state: 'attention', permissions: [{ id: 'p4', options: [{}] }] }])
  assert.equal(published.size, 1)
  bridge.dispose()
  assert.equal(published.size, 0)
})

test('foreground completion dispatches once, survives idle ticks, aborts on next turn, and deduplicates with background done', () => {
  const events = new EventTarget()
  const notices = claimNotices(events)
  const sync = createAttentionSounds(events, { nativeApprovalClaimed: () => true })

  // Approval claimed natively does not double-dispatch the custom event.
  assert.equal(sync([{ kind: 'direct', id: 's1', state: 'attention', elicitations: [], permissions: [{ id: 'p1', options: [{}] }] }]), null)
  assert.equal(notices.length, 0)

  // Foreground turn finishes: session leaves tasks (no unreadDone), explicit completed triggers complete once.
  sync([{ kind: 'direct', id: 's1', state: 'running', elicitations: [], permissions: [] }])
  assert.equal(sync([], { completed: { id: 's1', at: 100, seq: 1 } }), null)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].kind, 'complete')
  assert.equal(notices[0].sessionId, 's1')
  assert.equal(notices[0].signal.aborted, false)

  // Subsequent idle ticks keep the completion signal alive without re-dispatching.
  sync([], { completed: { id: 's1', at: 100, seq: 1 } })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].signal.aborted, false)

  // Starting a new turn aborts the previous completion signal.
  sync([{ kind: 'direct', id: 's1', state: 'running', elicitations: [], permissions: [] }], { completed: { id: 's1', at: 100, seq: 1 } })
  assert.equal(notices[0].signal.aborted, true)

  // Background turn finishes with BOTH state='done' and completed event: deduplicated into one notification.
  sync([{ kind: 'direct', id: 's1', state: 'done', updatedAt: 200, elicitations: [], permissions: [] }], { completed: { id: 's1', at: 200, seq: 2 } })
  assert.equal(notices.length, 2)
  assert.equal(notices[1].requestId, 200)
})
