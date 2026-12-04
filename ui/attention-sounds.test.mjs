import assert from 'node:assert/strict'
import test from 'node:test'
import { createAttentionSounds } from './attention-sounds.mjs'

test('EVA claims each actionable approval once, and resolving it invalidates queued audio', () => {
  const events = new EventTarget()
  const notices = []
  events.addEventListener('direct-chat:attention-sound', e => { notices.push(e.detail); e.preventDefault() })
  const sync = createAttentionSounds(events)
  const item = { kind: 'direct', id: 'a', state: 'attention', elicitations: [], permissions: [] }
  const approval = id => ({ id, options: [{}] })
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
  const item = { kind: 'direct', id: 'a', permissions: [], elicitations: [], updatedAt: 10 }
  assert.equal(sync([{ ...item, state: 'done' }]), null)
  assert.equal(sync([{ ...item, state: 'attention', elicitations: [{}] }]), 'attention')
  assert.equal(sync([{ ...item, state: 'attention', permissions: [{ id: 'approval', options: [{}] }] }]), 'attention')
  sync([{ ...item, state: 'running' }])
  assert.equal(sync([]), null)
  sync([{ ...item, state: 'running' }])
  assert.equal(sync([{ ...item, state: 'done' }]), 'done')
  assert.equal(sync([{ ...item, state: 'done' }]), null)
})
