import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { nativeDirectoryDownloadMenu, nativeWorkspaceDownloadMenu, workspaceEntryMenu } from './workspace-entry-menu.mts'

type Source = Parameters<Parameters<typeof workspaceEntryMenu>[0]['fileActions']['save']>[0]
function mockDocument(t: TestContext) {
  const anchors: { clicked: boolean; removed: boolean; download: string }[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const doc = {
    baseURI: 'https://dsh.test/',
    documentElement: { dataset: { platform: 'linux' } },
    body: { append() {} },
    createElement(tag: string) {
      assert.equal(tag, 'a')
      const el = { href: '', download: '', clicked: false, removed: false, click() { this.clicked = true }, remove() { this.removed = true } }
      anchors.push(el)
      return el
    },
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  return anchors
}

function action<T extends { id: string }>(actions: T[], id: string) {
  const match = actions.find(item => item.id === id)
  assert.ok(match, `Missing action: ${id}`)
  return match
}

function fixture(t: TestContext, { desktop = false, saveAs = false, available = true, file = 'dir/a #&.bin', directory = false } = {}) {
  const calls: unknown[] = []
  const anchors = mockDocument(t)
  const bytes = Uint8Array.of(0, 240, 159, 255)
  const expectedPath = directory ? '/api/direct-chat/sessions/test%2Fid/download-dir' : '/api/direct-chat/sessions/test%2Fid/download'
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, expectedPath)
    assert.equal(url.searchParams.get('path'), file)
    assert.equal(options.credentials, 'same-origin')
    calls.push(options.method ?? 'GET')
    return new Response(options.method === 'HEAD' ? null : bytes, { status: available ? 200 : 404 })
  })
  const saved: { mode: string; source: Source }[] = []
  const notifications: unknown[][] = []
  const menu = workspaceEntryMenu({
    session: {
      async canOpenWorkspacePath() { return { ok: true, value: desktop } },
      async workspacePathApplications() { return { ok: true, value: [{ default: true, name: 'Viewer', id: 'viewer', icon: null }] } },
      async openWorkspacePath(request) { calls.push(request); return { ok: true } },
    },
    fileActions: {
      canSaveAs: saveAs,
      async save(source, mode) { saved.push({ mode, source }); return { status: 'requested' } },
      async copyImage(source) { saved.push({ mode: 'copy', source }) },
    },
    pathLabel: (key, params) => params?.app ?? key, fileLabel: key => key,
    writeClipboard: async path => { calls.push(path); return true }, notify: (...args) => notifications.push(args),
  })
  const absolutePath = file ? '/work/' + file : '/work'
  const items = menu.resolve({
    sessionId: 'test/id', absolutePath, entry: { path: file, name: file.split('/').at(-1) ?? '', directory },
    openIn: (path, destination) => calls.push([path, destination]),
  }, new AbortController().signal)
  return { items, calls, notifications, saved, absolutePath, bytes, anchors }
}

test('web file actions open each destination and download the original', async t => {
  const { items, calls, saved, bytes } = fixture(t)
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'download'])
  assert.ok(action(actions, 'reveal').disabled)
  assert.ok(action(actions, 'open').disabled)
  for (const id of ['sidebar', 'float', 'copyPath', 'download']) await action(actions, id).run()
  assert.deepEqual(calls, ['HEAD', ['dir/a #&.bin', 'sidebar'], ['dir/a #&.bin', 'float'], '/work/dir/a #&.bin'])
  assert.equal(saved[0].source.name, 'a #&.bin')
  assert.ok(saved[0].source.read)
  const blob = await saved[0].source.read(new AbortController().signal)
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes)
})

test('desktop image has copy, download and save-as plus associated application and reveal', async t => {
  const { items, calls, saved, absolutePath } = fixture(t, { desktop: true, saveAs: true, file: '目录/A.PNG' })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'copyImage', 'download', 'saveAs'])
  assert.equal(action(actions, 'open').label, 'Viewer')
  for (const id of ['open', 'reveal', 'copyImage', 'download', 'saveAs']) await action(actions, id).run()
  assert.deepEqual(calls, ['HEAD', { path: absolutePath, application: 'viewer' }, { path: absolutePath, action: 'reveal' }])
  assert.deepEqual(saved.map(s => s.mode), ['copy', 'download', 'saveAs'])
  assert.ok(saved[0].source.read)
  assert.equal((await saved[0].source.read(new AbortController().signal)).type, 'image/png')
})

test('unavailable desktop file keeps copy path, offers save-as and disables reads', async t => {
  const { items } = fixture(t, { desktop: true, saveAs: true, available: false })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'saveAs'])
  assert.deepEqual(actions.filter(a => !a.disabled).map(a => a.id), ['copyPath'])
})

for (const file of ['', 'dir/subdir']) {
  test('directory menu for ' + (file || 'root') + ' reveals, copies, and streams ZIP download on web', async t => {
    const { items, calls, absolutePath, anchors, notifications } = fixture(t, { desktop: true, directory: true, file })
    const actions = await items
    assert.deepEqual(actions.map(a => a.id), ['reveal', 'copyPath', 'download'])
    for (const action of actions) await action.run()
    assert.deepEqual(calls, ['HEAD', { path: absolutePath, action: 'reveal' }, absolutePath, 'HEAD'])
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0].clicked, true)
    assert.equal(anchors[0].removed, true)
    assert.equal(anchors[0].download, (file ? 'subdir' : 'work') + '.zip')
    assert.ok(notifications.some(([msg, ok]) => msg === 'menu.downloadStarted' && ok === true))
  })
}

test('desktop directory menu streams via fileActions.save without buffering read()', async t => {
  const { items, saved } = fixture(t, { desktop: true, saveAs: true, directory: true, file: 'dir/subdir' })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['reveal', 'copyPath', 'saveAs'])
  await action(actions, 'saveAs').run()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mode, 'saveAs')
  assert.equal(saved[0].source.name, 'subdir.zip')
  assert.equal(saved[0].source.mediaType, 'application/zip')
  assert.equal(saved[0].source.read, undefined)
})

test('native directory and workspace menus resolve against /api/direct-chat/native/download-dir', async t => {
  const anchors = mockDocument(t)
  const seen: { pathname: string; params: Record<string, string>; method?: string }[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    seen.push({ pathname: url.pathname, params: Object.fromEntries(url.searchParams), method: options.method })
    return new Response(null, { status: 200 })
  })
  const notifications: unknown[][] = []
  const deps: Parameters<typeof nativeDirectoryDownloadMenu>[0] = {
    session: { async openWorkspacePath() { return { ok: true } } },
    fileActions: { canSaveAs: false },
    fileLabel: key => key,
    notify: (...args) => notifications.push(args),
  }

  const dirMenu = nativeDirectoryDownloadMenu(deps)
  const dirItems = await dirMenu.resolve({ sessionId: 'native-1', path: '/repo/packages/web' }, new AbortController().signal)
  assert.deepEqual(dirItems.map(a => a.id), ['download'])
  await dirItems[0].run()
  assert.equal(anchors[0].download, 'web.zip')
  assert.equal(seen[0].pathname, '/api/direct-chat/native/download-dir')
  assert.deepEqual(seen[0].params, { sessionId: 'native-1', path: '/repo/packages/web' })

  const wsMenu = nativeWorkspaceDownloadMenu(deps)
  const wsItems = await wsMenu.resolve({ workspaceId: 'ws-1', path: '/repo', displayTitle: 'My Repo' }, new AbortController().signal)
  assert.deepEqual(wsItems.map(a => a.id), ['download'])
  await wsItems[0].run()
  assert.equal(anchors[1].download, 'My Repo.zip')
  assert.deepEqual(seen[2].params, { workspaceId: 'ws-1', path: '/repo' })
})
