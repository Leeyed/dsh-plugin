import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { installNativeFolderJump, nativeFolderChain, normalizeDirectoryProbePath, parseNativeFileAddress } from './native-folder-nav.mts'

type FolderJump = Parameters<typeof installNativeFolderJump>[0]
type Sidebar = NonNullable<FolderJump['sidebarRight']>
type ResourceOptions = Parameters<NonNullable<Sidebar['openResource']>>[1]

test('a newer line link supersedes an unfinished native folder lookup', async () => {
  const opened: string[] = []
  const sidebarRight: Sidebar = {
    openResource(address) { opened.push(address) },
    openTab(kind) { opened.push(kind) },
  }
  const pending = Promise.withResolvers<{ ok: true; value: { path: string } }>()
  const dispose = installNativeFolderJump({ sidebarRight, workspaceFiles: { list: () => pending.promise }, doc: null })
  sidebarRight.openResource?.('dsh-resource://file/session/s1/dir')
  const next = 'dsh-resource://file/session/s1/file.ts'
  sidebarRight.openResource?.(next, { params: { line: 3 } })
  pending.resolve({ ok: true, value: { path: 'dir' } })
  await pending.promise
  assert.deepEqual(opened, [next])
  dispose()
})

test('disposing folder navigation leaves subsequent host handlers in place', () => {
  const sidebarRight: Sidebar = { openResource() {}, openResourceIn() {} }
  const dispose = installNativeFolderJump({ sidebarRight, workspaceFiles: {}, doc: null })
  const next = () => {}
  sidebarRight.openResource = next
  sidebarRight.openResourceIn = next
  dispose()
  assert.equal(sidebarRight.openResource, next)
  assert.equal(sidebarRight.openResourceIn, next)
})

test('parseNativeFileAddress decodes session file URLs including workspace root and rejects other schemes', () => {
  assert.deepEqual(
    parseNativeFileAddress('dsh-resource://file/session/s1/src/sub%20dir/'),
    { sessionId: 's1', path: 'src/sub dir/' },
  )
  assert.deepEqual(
    parseNativeFileAddress('dsh-resource://file/session/s1/'),
    { sessionId: 's1', path: '' },
  )
  assert.equal(parseNativeFileAddress('https://example.com/foo'), null)
  assert.equal(parseNativeFileAddress('dsh-resource://file/other/s1/a'), null)
})

test('normalizeDirectoryProbePath strips trailing slashes except filesystem roots and maps empty root to cwd', () => {
  assert.equal(normalizeDirectoryProbePath('src/ui/'), 'src/ui')
  assert.equal(normalizeDirectoryProbePath('/work/src/'), '/work/src')
  assert.equal(normalizeDirectoryProbePath('/', '/work/repo'), '/')
  assert.equal(normalizeDirectoryProbePath('C:/', 'C:/work'), 'C:/')
  assert.equal(normalizeDirectoryProbePath('', '/work/repo'), '/work/repo')
  assert.equal(normalizeDirectoryProbePath('.', '/work/repo'), '/work/repo')
})

test('nativeFolderChain builds ancestor-to-target absolute paths', () => {
  assert.deepEqual(nativeFolderChain('/work/repo/', 'src/ui/components'), [
    '/work/repo/src',
    '/work/repo/src/ui',
    '/work/repo/src/ui/components',
  ])
  assert.deepEqual(nativeFolderChain('/work/repo', ''), [])
  assert.deepEqual(nativeFolderChain('/work/repo', '.'), [])
})

test('installNativeFolderJump redirects directory and root resources to native files tab and delegates regular files', async () => {
  const openedResources: { method: 'openResource' | 'openResourceIn'; sessionId?: string; address: string; options?: ResourceOptions }[] = []
  const openedTabs: { sessionId: string; kind: string; options: { paneId?: string } }[] = []
  let expanded = false
  const sidebarRight: Required<Omit<Sidebar, 'openTab'>> = {
    isExpanded: () => expanded,
    toggleExpanded: () => { expanded = !expanded },
    openResource(address, options) { openedResources.push({ method: 'openResource', address, options }) },
    openResourceIn(sessionId, address, options) { openedResources.push({ method: 'openResourceIn', sessionId, address, options }) },
    openTabIn(sessionId, kind, options) { openedTabs.push({ sessionId, kind, options }) },
  }
  const workspaceFiles: FolderJump['workspaceFiles'] = {
    async stat(sessionId, path) {
      if (path === 'src/app.ts') return { ok: true, value: { path } }
      if (path === 'src/ui' || path === '/work/repo') return { ok: false, error: { code: 'workspace-file/not-regular-file', details: { kind: 'directory' } } }
      return { ok: false, error: { code: 'workspace-file/not-found' } }
    },
    async list(sessionId, path) {
      if (path === 'src/ui') return { ok: true, value: { path: 'src/ui', entries: [] } }
      if (path === '/work/repo') return { ok: true, value: { path: '', entries: [] } }
      return { ok: false, error: { code: 'workspace-file/not-directory' } }
    },
  }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { s1: { cwd: '/work/repo' } } }) },
  }

  const dispose = installNativeFolderJump({ sidebarRight, workspaceFiles, sessions, doc: null })

  // 1. Subdirectory -> opens native 'files' tab and expands collapsed rightbar.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/ui/')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(openedTabs.length, 1)
  assert.deepEqual(openedTabs[0], { sessionId: 's1', kind: 'files', options: {} })
  assert.equal(expanded, true)
  assert.equal(openedResources.length, 0)

  // 2. Workspace root (empty path segment) -> probes cwd and opens native 'files' tab.
  sidebarRight.openResource('dsh-resource://file/session/s1/')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(openedTabs.length, 2)
  assert.equal(openedResources.length, 0)

  // 3. Regular file -> delegates to original openResource.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/app.ts')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(openedResources.length, 1)
  assert.equal(openedResources[0].address, 'dsh-resource://file/session/s1/src/app.ts')

  // 4. Explicit params.line option -> skips stat and delegates immediately.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/ui', { params: { line: 10 } })
  assert.equal(openedResources.length, 2)

  // 5. Missing path -> delegates to original error UI.
  sidebarRight.openResourceIn(SessionId('s1'), 'dsh-resource://file/session/s1/missing')
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(openedResources.length, 3)
  assert.equal(openedResources[2].method, 'openResourceIn')

  dispose()
  // After disposal, original methods are restored.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/ui/')
  assert.equal(openedResources.length, 4)
})
