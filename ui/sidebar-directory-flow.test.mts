import assert from 'node:assert/strict'
import { test } from 'node:test'
import { connectSidebarChildren, sidebarActionsSlot, sidebarDirectorySlot, type DirectorySlots } from './sidebar-directory-flow.mts'

test('merged sidebar tracks the native directory picker and its injected services', () => {
  let winner: ReturnType<DirectorySlots['entriesOfSlot']>[number] | undefined
  let notify: (()=>void) | undefined
  let mounted: { options:Parameters<DirectorySlots['register']>[0]; component:unknown } | undefined
  const current = () => mounted
  const slots:DirectorySlots = {
    entriesOfSlot(name) {
      assert.equal(name, 'sidebar.workspaces.directoryFlow')
      return winner ? [winner] : []
    },
    subscribe(name, fn) { notify = fn; return () => { notify = undefined } },
    register(options, component) {
      assert.equal(options.name, sidebarDirectorySlot)
      assert.equal(mounted, undefined)
      mounted = { options, component }
      return () => { mounted = undefined }
    },
  }
  const dispose = connectSidebarChildren(slots, sidebarDirectorySlot)
  assert.equal(mounted, undefined)
  for (const kind of ['web', 'desktop']) {
    winner = { component: () => kind, inject: () => ({ kind }) }
    assert.ok(notify)
    notify()
    const entry = current()
    assert.ok(entry)
    assert.equal(entry.component, winner.component)
    assert.equal(entry.options.inject, winner.inject)
  }
  winner = undefined
  assert.ok(notify)
  notify()
  assert.equal(mounted, undefined)
  dispose()
  assert.equal(notify, undefined)
})

test('native row actions keep order, injection and one live registration per elected id', () => {
  const archive = { component: 'archive', options: { id: 'archive', order: 100 }, inject: () => ({}) }
  const pin = { component: 'pin', options: { id: 'pin', order: 200 }, inject: () => ({}) }
  let entries = [archive, pin]
  let refresh: () => void = () => assert.fail('not subscribed')
  const mounted = new Map<string, unknown>()
  const dispose = connectSidebarChildren({
    entriesOfSlot: () => entries,
    subscribe(name, fn) {
      assert.equal(name, 'sidebar.workspaces.session.row.action')
      refresh = fn
      return () => {}
    },
    register({ name, id, order, inject }, component) {
      assert.equal(name, sidebarActionsSlot)
      assert.ok(id && !mounted.has(id))
      assert.equal(order, id === 'pin' ? 200 : 100)
      assert.equal(inject, id === 'pin' ? pin.inject : archive.inject)
      mounted.set(id, component)
      return () => mounted.delete(id)
    },
  }, sidebarActionsSlot)
  refresh()
  assert.deepEqual([...mounted.values()], ['archive', 'pin'])
  entries = [{ ...pin, component: 'new pin' }]
  refresh()
  assert.deepEqual([...mounted.values()], ['new pin'])
  dispose()
  assert.equal(mounted.size, 0)
})
