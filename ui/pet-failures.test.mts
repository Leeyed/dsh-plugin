import assert from 'node:assert/strict'
import test from 'node:test'
import { clearFailuresOnNativeNavigation, createNativeFailures, petMood, petTerminalKey } from './pet-failures.mts'

test('failure sprite takes precedence over concurrent running sessions', () => {
  assert.equal(petMood({ error: 1 }), 'fallen')
  assert.equal(petMood({ running: 2, error: 2 }), 'fallen')
  assert.equal(petMood({ attention: 1, running: 2, error: 1 }), 'attention')
})

test('native failure can be cleared and a later failure has a new identity', () => {
  const store = createNativeFailures()
  store.fail('a', 'first')
  const first = store.getSnapshot()
  store.clear('a')
  assert.equal(store.getSnapshot().has('a'), false)
  store.fail('a', 'second')
  const original = first.get('a'), replacement = store.getSnapshot().get('a')
  assert.ok(original && replacement)
  assert.equal(replacement.message, 'second')
  assert.notEqual(replacement.revision, original.revision)
})

test('a replacement failure is unread even when a session stays failed', () => {
  const store = createNativeFailures()
  const task = () => ({ key: 'native:a', state: 'error', ...store.getSnapshot().get('a') })
  store.fail('a', 'first')
  const seen = new Set([petTerminalKey(task())])
  store.fail('a', 'second')
  assert.equal(seen.has(petTerminalKey(task())), false)
  assert.notEqual(petTerminalKey(task()), petTerminalKey({ ...task(), state: 'done' }))
  assert.equal(petTerminalKey({ ...task(), state: 'running' }), null)
})

test('opening a failed native session acknowledges only that failure', () => {
  const failures = createNativeFailures()
  failures.fail('first', 'failure')
  failures.fail('second', 'failure')
  let panel: string | null = 'direct-chat'
  const listeners: { panel?: (() => void) | null; sessions?: (() => void) | null } = {}
  const sessions: Parameters<typeof clearFailuresOnNativeNavigation>[0] = {
    getSnapshot: () => ({ byId: { first: { id: 'first', retainedBy: { mainView: 1 } } } }),
    subscribe: cb => { listeners.sessions = cb; return () => { listeners.sessions = null } },
  }
  const layout: Parameters<typeof clearFailuresOnNativeNavigation>[1] = {
    getSnapshot: () => ({ activePanelId: panel }),
    subscribe: cb => { listeners.panel = cb; return () => { listeners.panel = null } },
  }
  const stop = clearFailuresOnNativeNavigation(sessions, layout, failures)
  assert.equal(failures.getSnapshot().size, 2)
  panel = null
  assert.ok(listeners.panel)
  listeners.panel()
  assert.deepEqual([...failures.getSnapshot().keys()], ['second'])
  failures.fail('first', 'another failure while open')
  assert.ok(listeners.sessions)
  listeners.sessions()
  assert.equal(failures.getSnapshot().has('first'), true)
  stop()
  assert.equal(listeners.panel, null)
  assert.equal(listeners.sessions, null)
})
