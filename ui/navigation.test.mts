import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createNavigation } from './navigation.mts'
import { draftConfigKey } from './composer-draft.mts'

function localStorage(): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  const values = new Map<string, string>()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
}

function activeDraft(navigation: ReturnType<typeof createNavigation>) {
  const target = navigation.getSnapshot()
  return navigation.draftFor(target, target.engine)
}

test('sessions restore their own text, command and attachments after navigation', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  const attachment = { id: 0, file: new File(['test'], 'test.txt') }
  navigation.open('first')
  const first = activeDraft(navigation)
  first.setText('  first question\n')
  first.setCommand('plan')
  first.setAttachments([attachment])

  navigation.open('second')
  assert.equal(activeDraft(navigation).getSnapshot().text, '')
  activeDraft(navigation).setText('second question')
  navigation.open('first')
  assert.deepEqual(activeDraft(navigation).getSnapshot(), {
    text: '  first question\n', command: 'plan', attachments: [attachment], sending: false, error: '',
  })

  const reloaded = createNavigation(() => {}, storage)
  assert.equal(reloaded.getSnapshot().id, 'first')
  assert.deepEqual(activeDraft(reloaded).getSnapshot(), {
    text: '  first question\n', command: 'plan', attachments: [], sending: false, error: '',
  })
  reloaded.open('second')
  assert.equal(activeDraft(reloaded).getSnapshot().text, 'second question')
})

test('new-session drafts are independent for each engine and workspace', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  navigation.open('existing')
  navigation.start('codex', '/one')
  const first = activeDraft(navigation)
  first.setText('codex one')
  first.setCommand('plan')
  navigation.start('claude', '/one')
  activeDraft(navigation).setText('claude one')
  navigation.start('codex', '/two')
  assert.equal(activeDraft(navigation).getSnapshot().text, '')
  activeDraft(navigation).setText('codex two')
  navigation.start('codex', '/one')
  assert.equal(activeDraft(navigation), first)

  const reloaded = createNavigation(() => {}, storage)
  assert.equal(reloaded.getSnapshot().engine, 'codex')
  assert.equal(reloaded.getSnapshot().cwd, '/one')
  assert.equal(activeDraft(reloaded).getSnapshot().text, 'codex one')
  assert.equal(activeDraft(reloaded).getSnapshot().command, 'plan')
  reloaded.start('claude', '/one')
  assert.equal(activeDraft(reloaded).getSnapshot().text, 'claude one')
  reloaded.start('codex', '/two')
  assert.equal(activeDraft(reloaded).getSnapshot().text, 'codex two')
})

test('group drafts keep separate composer state and ordinary starts clear the group', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  navigation.start('codex', '/project')
  activeDraft(navigation).setText('ordinary draft')
  navigation.start('codex', '/project', 'review')
  const review = navigation.getSnapshot()
  assert.equal(review.groupId, 'review')
  assert.equal(activeDraft(navigation).getSnapshot().text, '')
  activeDraft(navigation).setText('review draft')

  const reloaded = createNavigation(() => {}, storage)
  assert.equal(reloaded.getSnapshot().groupId, 'review')
  assert.equal(activeDraft(reloaded).getSnapshot().text, 'review draft')
  navigation.start('codex', '/project', 'planning')
  assert.equal(activeDraft(navigation).getSnapshot().text, '')
  navigation.start('codex', '/project')
  assert.equal(navigation.getSnapshot().groupId, undefined)
  assert.equal(activeDraft(navigation).getSnapshot().text, 'ordinary draft')
  navigation.open('late-session', review)
  assert.equal(navigation.getSnapshot().id, undefined)
})

test('switching a grouped CLI draft moves its input only to the same group and workspace', () => {
  const navigation = createNavigation(() => {}, localStorage())
  navigation.start('claude', '/project')
  activeDraft(navigation).setText('ordinary')
  navigation.start('codex', '/project', 'review')
  const source = navigation.getSnapshot()
  const draft = activeDraft(navigation)
  const attachment = { id: 1, file: new File([], 'group.txt') }
  draft.setText('  grouped prompt\n')
  draft.setCommand('plan')
  draft.setAttachments([attachment])

  navigation.switchDraftEngine(source, 'codex', 'claude', '/project/')

  const switched = navigation.getSnapshot()
  assert.equal(switched.groupId, 'review')
  assert.equal(switched.cwd, '/project')
  assert.deepEqual(activeDraft(navigation).getSnapshot(), {
    text: '  grouped prompt\n', command: 'plan', attachments: [attachment], sending: false, error: '',
  })
  assert.equal(draft.getSnapshot().text, '')
  navigation.switchDraftEngine(switched, 'claude', 'agy', '/other')
  assert.equal(navigation.getSnapshot().groupId, undefined)
  assert.equal(activeDraft(navigation).getSnapshot().text, '')
  navigation.start('claude', '/project')
  assert.equal(activeDraft(navigation).getSnapshot().text, 'ordinary')
  navigation.open('saved')
  const saved = navigation.getSnapshot()
  activeDraft(navigation).setText('session input')
  navigation.switchDraftEngine(switched, 'claude', 'agy')
  navigation.switchDraftEngine(saved, 'claude', 'agy')
  assert.equal(navigation.getSnapshot(), saved)
  assert.equal(activeDraft(navigation).getSnapshot().text, 'session input')
})

test('switching before the first turn can move the matching allocated session draft only', () => {
  const navigation = createNavigation(()=>{},null)
  navigation.open('empty')
  const source = activeDraft(navigation)
  const file = new File(['data'],'draft.txt')
  source.setAttachments([{id:0,file}])
  const target = navigation.getSnapshot()
  navigation.switchDraftEngine(target,'codex','claude','/project','another')
  assert.equal(navigation.getSnapshot(),target)
  navigation.switchDraftEngine(target,'codex','claude','/project','empty')
  assert.equal(activeDraft(navigation).getSnapshot().attachments[0].file,file)
  assert.equal(source.getSnapshot().attachments.length,0)
})

test('engine switching preserves occupied destination text and attachments', () => {
  const navigation = createNavigation(() => {}, null)
  navigation.start('claude', '/project', 'review')
  const destination = activeDraft(navigation)
  destination.setText('keep this')
  const file = new File([], 'keep.txt')
  destination.setAttachments([{ id: 2, file }])
  navigation.start('codex', '/project', 'review')
  const source = activeDraft(navigation)
  source.setText('keep this too')
  source.setCommand('plan')
  navigation.switchDraftEngine(navigation.getSnapshot(), 'codex', 'claude')
  assert.equal(activeDraft(navigation), destination)
  assert.equal(destination.getSnapshot().text, 'keep this')
  assert.deepEqual(destination.getSnapshot().attachments, [{ id: 2, file }])
  assert.equal(source.getSnapshot().text, 'keep this too')
  assert.equal(source.getSnapshot().command, 'plan')
  assert.equal(destination.getSnapshot().command, null)
})

test('engine switching does not copy a draft being sent or merge into a staged command', () => {
  const navigation = createNavigation(() => {}, null)
  navigation.start('codex','/project')
  const source = activeDraft(navigation)
  source.setAttachments([{id:0,file:new File(['data'],'photo.png')}])
  const settle = source.beginSend()!
  navigation.switchDraftEngine(navigation.getSnapshot(),'codex','claude')
  assert.equal(activeDraft(navigation).getSnapshot().attachments.length,0)
  settle(false)
  activeDraft(navigation).setCommand('plan')
  navigation.start('codex','/project')
  navigation.switchDraftEngine(navigation.getSnapshot(),'codex','claude')
  assert.equal(activeDraft(navigation).getSnapshot().attachments.length,0)
  assert.equal(source.getSnapshot().attachments.length,1)
})

test('a send stays pending across navigation and its receipt settles only that draft', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  navigation.open('first')
  const first = activeDraft(navigation)
  const attachment = { id: 0, file: new File(['test'], 'test.txt') }
  first.setText('send me')
  first.setCommand('plan')
  first.setAttachments([attachment])
  const reject = first.beginSend()
  assert(reject)
  navigation.open('second')
  const second = activeDraft(navigation)
  second.setText('keep me')
  navigation.open('first')
  assert.equal(activeDraft(navigation).getSnapshot().sending, true)
  assert.equal(activeDraft(navigation).beginSend(), undefined)
  reject(false, 'retry')
  assert.deepEqual(first.getSnapshot(), {
    text: 'send me', command: 'plan', attachments: [attachment], sending: false, error: 'retry',
  })
  const accept = first.beginSend()
  assert(accept)
  navigation.open('second')
  accept(true)
  assert.equal(first.getSnapshot().text, '')
  assert.equal(first.getSnapshot().command, null)
  assert.deepEqual(first.getSnapshot().attachments, [])
  assert.equal(second.getSnapshot().text, 'keep me')
  const reloaded = createNavigation(() => {}, storage)
  reloaded.open('first')
  assert.equal(activeDraft(reloaded).getSnapshot().text, '')
})

test('accepting a first message after navigation refreshes history without changing the current selection', () => {
  const refreshed: boolean[] = []
  const navigation = createNavigation(() => refreshed.push(true), localStorage())
  navigation.start('codex', '/one')
  const source = navigation.getSnapshot()
  const draft = activeDraft(navigation)
  draft.setText('first prompt')
  const accept = draft.beginSend()
  assert(accept)
  navigation.open('another')
  accept(true)
  navigation.open('created', source)
  assert.equal(navigation.getSnapshot().id, 'another')
  assert.equal(draft.getSnapshot().text, '')
  assert.equal(refreshed.length, 1)
})

test('new sessions default to the last created agent without being overwritten by browsing history', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  assert.equal(navigation.getSnapshot().engine, undefined)

  navigation.start('codex', '/one')
  assert.equal(navigation.getSnapshot().engine, 'codex')

  // Browsing an existing session must not forget or overwrite the remembered engine.
  navigation.open('existing-claude-session')
  assert.equal(navigation.getSnapshot().id, 'existing-claude-session')

  navigation.start(undefined, '/two')
  assert.equal(navigation.getSnapshot().engine, 'codex')
  assert.equal(navigation.getSnapshot().cwd, '/two')

  // Explicit engine selection updates the remembered engine, and survives reload.
  navigation.start('agy', '/two')
  navigation.open('another-session')
  const reloaded = createNavigation(() => {}, storage)
  reloaded.start()
  assert.equal(reloaded.getSnapshot().engine, 'agy')

  // Deleting the active session falls back to the remembered engine when none is given.
  reloaded.open('doomed')
  reloaded.forget(new Set(['doomed']), { engine: 'claude' })
  assert.equal(reloaded.getSnapshot().engine, 'agy')
})

test('deleting a session removes its saved draft and ignores a late receipt', () => {
  const storage = localStorage()
  const navigation = createNavigation(() => {}, storage)
  navigation.open('deleted')
  const draft = activeDraft(navigation)
  draft.setText('old draft')
  const settle = draft.beginSend()
  assert(settle)
  navigation.forget(new Set(['deleted']), { engine: 'codex', cwd: '/one' })
  assert.equal(navigation.getSnapshot().id, undefined)
  assert.equal(navigation.getSnapshot().engine, 'codex')
  assert.equal(navigation.preferredEngine([{ id: 'codex' }]), undefined)
  settle(false, 'late error')
  assert.equal(draft.getSnapshot().error, '')
  const reloaded = createNavigation(() => {}, storage)
  assert.equal(reloaded.getSnapshot().id, undefined)
  reloaded.open('deleted')
  assert.equal(activeDraft(reloaded).getSnapshot().text, '')
})

test('native new-chat entry restores only an available preference and honors switching back', () => {
  const navigation = createNavigation(() => {}, localStorage())
  const engines = [{ id: 'claude' }, { id: 'codex' }]
  assert.equal(navigation.preferredEngine(engines), undefined)
  navigation.start('codex')
  navigation.open('claude-history')
  assert.equal(navigation.preferredEngine(engines), 'codex')
  assert.equal(navigation.preferredEngine([{ id: 'codex', status: { installed: false } }]), undefined)
  assert.equal(navigation.preferredEngine([]), undefined)
  navigation.selectNative()
  assert.equal(navigation.preferredEngine(engines), undefined)
})
test('named configuration preferences are scoped like new drafts, retaining the ungrouped key', () => {
  const ordinary = draftConfigKey('codex', '/repo')
  const review = draftConfigKey('codex', '/repo', 'review')
  assert.equal(ordinary, JSON.stringify(['codex', '/repo']))
  assert.notEqual(ordinary, review)
  assert.notEqual(review, draftConfigKey('codex', '/repo', 'planning'))
  assert.notEqual(review, draftConfigKey('claude', '/repo', 'review'))
  assert.notEqual(review, draftConfigKey('codex', '/other', 'review'))
})
