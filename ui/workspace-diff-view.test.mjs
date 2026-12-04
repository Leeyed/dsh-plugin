import assert from 'node:assert/strict'
import { test } from 'node:test'
import { workspaceFileLocation, appendReviewQuote, createWorkspaceDiffController, workspaceSessionKey, workspaceTabMenuGroup } from './workspace-diff-view.mjs'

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
  assert.equal(panel.getSnapshot().file.requested.attachmentId, 'image')
  panel.bindTarget({ id: 'next', cwd: '/next' })
  release()
  assert.equal(panel.getSnapshot().file, null)
  assert.equal(panel.getSnapshot().target.id, 'next')
  panel.browseFiles()
  assert.equal(panel.getSnapshot().view, 'files')
  assert.equal(panel.getSnapshot().open, true)
})

test('review references preserve the existing draft and only reach the current target', () => {
  const panel = createWorkspaceDiffController()
  const format = index => `## User Comment ${index}\nCaptured hunk`
  let draft = 'Check this too.\n'
  const current = { id: 'first', cwd: '/first', addReviewToInput: quote => {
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
  const data = new Map()
  const storage = () => ({
    getItem: key => data.get(key),
    setItem: (key, value) => data.set(key, value),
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
  assert.equal(workspaceFileLocation('/repo', '/repo-other/file'), null)
  assert.equal(workspaceFileLocation('/repo', '../other/file'), null)
})
