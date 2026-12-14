import assert from 'node:assert/strict'
import { test } from 'node:test'
import { switchSessionBinding } from '../server/session-binding-switch.mjs'

test('a failed commit closes only the candidate, discards events, and releases the native identity lock', async () => {
  const locks = new Set<string>()
  const closed: string[] = [], events: string[] = [], snapshots: string[] = []
  const previous = { close() { closed.push('old') } }
  const state = { record: { profileId: 'old' }, adapter: previous, bindingChange: null,
    importViewOnly: true, updates: [], codexLoginWarning: false }
  const alias = { ...state, record: { ...state.record } }
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const candidate = { close() { closed.push('candidate'); throw Error('secondary failure') } }
  let lateEvent: (() => void) | undefined
  const io = {
    currentProfileId: 'old', key: 'native-id', locks,
    async close(adapter: typeof previous, owner: string) {
      assert.equal(owner, adapter === previous ? 'old' : 'new')
      adapter.close()
    },
    prepare: () => ({
      async start(emit: (type: string, data: unknown) => void) {
        lateEvent = () => emit('late', {})
        emit('startup', {})
        started.resolve()
        await resume.promise
        return candidate
      },
      binding: () => ({ record: { profileId: 'new' }, launch: {} }),
    }),
    save(record: { profileId: string }, force: boolean) {
      assert.equal(record.profileId, 'new')
      assert.equal(force, true)
      assert.equal(state.record.profileId, 'old')
      throw Error('save failed')
    },
    emit(type: string) { events.push(type) },
    notify() { snapshots.push(state.record.profileId) },
  }
  const switching = switchSessionBinding(state, {profileId:'new'}, io)
  await started.promise
  try {
    await assert.rejects(switchSessionBinding(alias, {configId:'other'}, io), { status: 409 })
    assert.equal(alias.adapter, previous)
  } finally { resume.resolve() }
  await assert.rejects(switching, /save failed/)
  lateEvent?.()
  assert.deepEqual(closed, ['old', 'candidate'])
  assert.deepEqual(events, [])
  assert.deepEqual(snapshots, ['old','old'])
  assert.equal(state.record.profileId, 'old')
  assert.equal(state.importViewOnly, true)
  assert.equal(state.adapter, null)
  assert.equal(state.bindingChange, null)
  assert.equal(locks.size, 0)
})
