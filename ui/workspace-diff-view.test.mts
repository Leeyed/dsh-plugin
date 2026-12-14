import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWorkspaceTabDetails } from './workspace-sidebar-storage.mts'
import { workspaceFileLocation, appendReviewQuote, createWorkspaceDiffController, workspaceSessionKey, workspaceTabMenuGroup } from './workspace-diff-view.mts'

test('restoring damaged tab details keeps valid siblings and drops invalid preview fields', () => {
  const file = { requested: { path: 'file.ts', line: 4, attachmentId: 'one' } }
  const plan = { requested: { planKey: 'p', title: 'Title', markdown: '# Intro' } }
  const tree = { location: { path: '', folders: [], root: true, token: 2 } }
  const saved = { file, plan, tree, bad: { requested: { path: 7 }, title: 'ok', location: { path: '', folders: [1] } },
    invalidPlan: { requested: { ...plan.requested, markdown: {} }, url: 12, title: [] } }
  const storage = () => ({ getItem: () => JSON.stringify(saved), setItem() {} })
  const state = createWorkspaceTabDetails('session', storage).getSnapshot()
  assert.deepEqual(state, { file, plan, tree, bad: { title: 'ok' } })
})

test('unbound tabs stay in memory only', () => {
  const state = createWorkspaceTabDetails(undefined, () => assert.fail('accessed persistent storage'))
  state.update('test', { location: null })
  assert.deepEqual(state.getSnapshot(), { test: { location: null } })
})

test('a delayed workspace lookup cannot override a line link, a closed sidebar or a new binding', async () => {
  const panel = createWorkspaceDiffController()
  const target = { id: 'one', cwd: '/repo' }
  panel.bindTarget(target)
  for (const action of ['line', 'close', 'switch']) {
    panel.openGuide()
    const pending = Promise.withResolvers<{ kind: 'directory'; path: string }>()
    const opening = panel.openPath(target.id, 'slow', undefined, () => pending.promise)
    if (action === 'line') await panel.openPath(target.id, 'main.ts', 4, () => assert.fail('unexpected lookup'))
    if (action === 'close') panel.close()
    if (action === 'switch') panel.bindTarget({ ...target, cwd: '/other' })
    const latest = panel.getSnapshot()
    pending.resolve({ kind: 'directory', path: 'slow' })
    await opening
    assert.equal(panel.getSnapshot(), latest)
    if (action === 'line') assert.deepEqual(latest.file?.requested, { path: 'main.ts', line: 4 })
  }
})

test('an unopened session starts closed and ignores a stale target release', () => {
  const diff = createWorkspaceDiffController()
  const first = { id: 'fixture-1', cwd: '/first' }
  const second = { id: 'fixture-2', cwd: '/second' }
  const releaseFirst = diff.bindTarget(first)
  diff.toggle()
  const releaseSecond = diff.bindTarget(second)
  releaseFirst()
  assert.deepEqual(diff.getSnapshot(), { open: false, view: 'changes', target: second, file: null, layoutSeat: false })
  releaseSecond()
  assert.deepEqual(diff.getSnapshot(), { open: false, view: 'changes', target: null, file: null, layoutSeat: false })
  diff.close()
  assert.deepEqual(diff.getSnapshot(), { open: false, view: 'changes', target: null, file: null, layoutSeat: false })
})

test('file previews open beside the active workspace and the files entry returns to its tree', () => {
  const panel = createWorkspaceDiffController()
  const target = { id: 'first', cwd: '/first' }
  panel.bindTarget(target)
  const requested = { path: 'src/main.ts', line: 18 }
  panel.openFile('unknown-session', requested)
  assert.equal(panel.getSnapshot().open, false)
  panel.openFile(target.id, requested)
  assert.deepEqual(panel.getSnapshot().file, { ...target, requested })
  assert.equal(panel.getSnapshot().view, 'files')
  assert.equal(panel.getSnapshot().open, true)
  panel.toggleFiles()
  assert.equal(panel.getSnapshot().file, null)
  assert.equal(panel.getSnapshot().open, true)
  panel.toggleFiles()
  assert.equal(panel.getSnapshot().open, false)
})

test('opening changes preserves the active file until the workspace changes', () => {
  const panel = createWorkspaceDiffController()
  const target = { id: 'first', cwd: '/first' }
  const release = panel.bindTarget(target)
  panel.openFile(target.id, { path: 'image.png', attachmentId: 'image' })
  panel.toggle()
  assert.equal(panel.getSnapshot().view, 'changes')
  const request = panel.getSnapshot().file?.requested
  assert.ok(request && 'attachmentId' in request)
  assert.equal(request.attachmentId, 'image')
  panel.bindTarget({ id: 'next', cwd: '/next' })
  release()
  assert.equal(panel.getSnapshot().file, null)
  assert.equal(panel.getSnapshot().target?.id, 'next')
  panel.browseFiles()
  assert.equal(panel.getSnapshot().view, 'files')
  assert.equal(panel.getSnapshot().open, true)
})

test('review references preserve the existing draft and only reach the current target', () => {
  const panel = createWorkspaceDiffController()
  const format = (index:number) => `## User Comment ${index}\nCaptured hunk`
  let draft = 'Check this too.\n'
  const current = { id: 'first', cwd: '/first', addReviewToInput: (quote:typeof format) => {
    draft = appendReviewQuote(draft, quote)
    return true
  } }
  const release = panel.bindTarget(current)
  assert.equal(panel.addReviewToInput(current, format), true)
  assert.equal(draft, 'Check this too.\n\n## User Comment 1\nCaptured hunk')
  assert.equal(panel.addReviewToInput(current, format), true)
  assert.ok(draft.endsWith('\n\n## User Comment 2\nCaptured hunk'))
  panel.bindTarget({ id: 'first', cwd: '/another' })
  assert.equal(panel.addReviewToInput(current, format), false)
  release()
  assert.ok(!draft.includes('User Comment 3'))
})

test('sidebar layouts are isolated by session and workspace', () => {
  const target = { id: 'session', cwd: '/first' }
  assert.equal(workspaceSessionKey({ ...target }), workspaceSessionKey(target))
  assert.notEqual(workspaceSessionKey({ ...target, cwd: '/second' }), workspaceSessionKey(target))
  assert.notEqual(workspaceSessionKey({ ...target, id: 'other' }), workspaceSessionKey(target))
  assert.notEqual(workspaceSessionKey(null), workspaceSessionKey(target))
})

test('tab menu bulk actions stay in the captured pane and ignore moved or closed tabs', () => {
  const surface = { layout: { nodes: {
    left: { tabs: ['first', 'selected', 'last'] },
    right: { tabs: ['terminal'] },
  } } }
  assert.deepEqual(workspaceTabMenuGroup(surface, 'left', 'selected'), { others: ['first', 'last'], right: ['last'] })
  assert.deepEqual(workspaceTabMenuGroup(surface, 'right', 'terminal'), { others: [], right: [] })
  assert.equal(workspaceTabMenuGroup(surface, 'right', 'selected'), null)
  assert.equal(workspaceTabMenuGroup(surface, 'left', 'closed'), null)
})

test('plan previews open the right sidebar for the bound session and ignore blank or mismatched requests', () => {
  const panel = createWorkspaceDiffController()
  const target = { id: 'session-1', cwd: '/repo' }
  panel.bindTarget(target)
  panel.openPlan('other', { key: 'plan-1', title: 'Plan', markdown: '# Step 1' })
  assert.equal(panel.getSnapshot().open, false)
  panel.openPlan(target.id, { key: 'plan-1', title: 'Plan', markdown: '   ' })
  assert.equal(panel.getSnapshot().open, false)
  panel.openPlan(target.id, { key: 'plan-1', title: 'Rollout Plan', markdown: '# Step 1\n\n- Go' })
  assert.equal(panel.getSnapshot().open, true)
  assert.equal(panel.getSnapshot().view, 'plan')
  assert.deepEqual(panel.getSnapshot().file, {
    ...target,
    requested: { planKey: 'plan-1', title: 'Rollout Plan', markdown: '# Step 1\n\n- Go' },
  })
})

test('terminal recovery opens only the active session and honors a saved sidebar hide', () => {
  const data = new Map<string,string>()
  const storage = () => ({
    getItem: (key:string) => data.get(key),
    setItem: (key:string, value:string) => data.set(key, value),
  })
  const first = { id: 'first', cwd: '/first' }
  const second = { id: 'second', cwd: '/second' }
  const firstKey = workspaceSessionKey(first)
  const secondKey = workspaceSessionKey(second)
  const panel = createWorkspaceDiffController(storage)
  panel.bindTarget(first)
  panel.revealRestoredTerminals(secondKey)
  assert.equal(panel.getSnapshot().open, false)

  panel.revealRestoredTerminals(firstKey)
  assert.equal(panel.getSnapshot().open, true)
  panel.bindTarget(second)
  assert.equal(panel.getSnapshot().open, false)
  panel.bindTarget(first)
  assert.equal(panel.getSnapshot().open, true)

  panel.close()
  const reloaded = createWorkspaceDiffController(storage)
  reloaded.bindTarget(first)
  reloaded.revealRestoredTerminals(firstKey)
  assert.equal(reloaded.getSnapshot().open, false)
  reloaded.bindTarget({ ...first, cwd: '/other' })
  reloaded.revealRestoredTerminals(workspaceSessionKey(reloaded.getSnapshot().target))
  assert.equal(reloaded.getSnapshot().open, true)
})

test('switching before session metadata arrives restores only the destination sidebar', () => {
  const panel = createWorkspaceDiffController()
  const first = { id: 'a', cwd: '/repo' }
  const second = { id: 'b', cwd: '/repo' }
  panel.bindTarget(first)
  panel.openGuide()
  panel.bindTarget(second)
  panel.toggleFiles()
  const release = panel.bindTarget(first)
  assert.equal(panel.getSnapshot().view, 'guide')
  release()
  panel.bindTarget(null)
  assert.equal(panel.getSnapshot().open, false)
  assert.equal(panel.knownCwd(second.id), second.cwd)
  panel.bindTarget(second)
  assert.equal(panel.getSnapshot().open, true)
  assert.equal(panel.getSnapshot().view, 'files')
})

test('locating a preview expands only folders inside the session workspace', () => {
  assert.deepEqual(workspaceFileLocation('/repo', '/repo/src/ui/view.js'), { path: 'src/ui/view.js', folders: ['src', 'src/ui'] })
  assert.deepEqual(workspaceFileLocation('C:/repo', 'C:\\repo\\src\\a.txt'), { path: 'src/a.txt', folders: ['src'] })
  assert.deepEqual(workspaceFileLocation('/repo', './readme.md'), { path: 'readme.md', folders: [] })
  assert.deepEqual(workspaceFileLocation('/repo', '/repo/src/ui/', { expandSelf: true }), { path: 'src/ui', folders: ['src', 'src/ui'] })
  assert.deepEqual(workspaceFileLocation('/repo', '/repo', { expandSelf: true }), { path: '', folders: [], root: true })
  assert.deepEqual(workspaceFileLocation('/repo', '.', { expandSelf: true }), { path: '', folders: [], root: true })
  assert.equal(workspaceFileLocation('/repo', '/repo-other/file'), null)
  assert.equal(workspaceFileLocation('/repo', '../other/file'), null)
})

test('openDirectory opens the files tree directly without opening a file preview tab', () => {
  const panel = createWorkspaceDiffController()
  const target = { id: 'session-1', cwd: '/repo' }
  panel.bindTarget(target)
  assert.equal(panel.openDirectory(target.id, '/outside/dir'), false)
  assert.equal(panel.getSnapshot().open, false)
  assert.equal(panel.openDirectory(target.id, 'src/ui/'), true)
  assert.equal(panel.getSnapshot().open, true)
  assert.equal(panel.getSnapshot().view, 'files')
  assert.equal(panel.getSnapshot().file, null)
  assert.deepEqual(panel.getDirectoryRequest()?.location.folders, ['src', 'src/ui'])
  assert.equal(panel.getDirectoryRequest()?.location.path, 'src/ui')
})
