import assert from 'node:assert/strict'
import test from 'node:test'
import { createNativeGroupDraft, openHandoffWithDraft, startDirectFromNative, startNativeFromDirect } from './native-draft.mts'
import { createNavigation } from './navigation.mts'

type Navigation = ReturnType<typeof createNavigation>
type Draft = ReturnType<Navigation['draftFor']>
type GroupChange = Parameters<Parameters<typeof createNativeGroupDraft>[1]['changeGroup']>[0]

function services<S extends object>(values: S) {
  return <K extends keyof S>(key: K) => values[key]
}

const unexpected = () => assert.fail('unexpected host call')

function directDraft(text: string, files: File[] = []) {
  const draft = createNavigation(() => {}, null).draftFor({cwd:'/project'}, 'codex')
  draft.setText(text)
  draft.setAttachments(files.map((file,id)=>({id,file})))
  return draft
}

function nativeContext(getDraft: () => string) {
  const scope = {}
  return { get: services({
    uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'native-session' }) } } },
    sessions: { binding: unexpected, scope(id: string) {
      assert.equal(id, 'native-session')
      return scope
    } },
    conversation: { input: { requestDraftInitialization: unexpected, for(sessionScope: object | string) {
      assert.equal(sessionScope, scope)
      return { state: { getSnapshot: () => ({ draft: getDraft() }) } }
    } } },
  }) }
}

test('copies the current native draft verbatim to the workspace selected by navigation', () => {
  const values = new Map<string, string>()
  const storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
  const navigation = createNavigation(() => {}, storage)
  navigation.rememberCwd('/remembered')
  navigation.open('previous-direct-session')
  const text = '  第一行\n\nsecond line\n'
  const ctx = nativeContext(() => {
    assert.equal(navigation.getSnapshot().id, 'previous-direct-session')
    return text
  })

  startDirectFromNative(ctx, navigation, 'codex')

  const target = navigation.getSnapshot()
  assert.equal(target.cwd, '/remembered')
  assert.equal(navigation.draftFor(target, 'codex').getSnapshot().text, text)
  assert.equal(navigation.draftFor({ cwd: '' }, 'codex').getSnapshot().text, '')
  const reloaded = createNavigation(() => {}, storage)
  assert.equal(reloaded.draftFor(reloaded.getSnapshot(), 'codex').getSnapshot().text, text)
})

test('preserves an existing destination draft and an in-progress submission', () => {
  const navigation = createNavigation(() => {}, null)
  const ctx = nativeContext(() => 'native draft')
  const cases: [string, (draft: Draft) => void][] = [
    ['codex', draft => draft.setText('already typed')],
    ['claude', draft => draft.setCommand('plan')],
    ['agy', draft => draft.setAttachments([{ id: 1, file: new File([], 'pending.txt') }])],
    ['custom', draft => draft.beginSend()],
  ]

  for (const [engine, prepare] of cases) {
    const composer = navigation.draftFor({ cwd: '/project' }, engine)
    prepare(composer)
    const existing = composer.getSnapshot()

    startDirectFromNative(ctx, navigation, engine, '/project')

    assert.equal(navigation.getSnapshot().engine, engine)
    assert.equal(composer.getSnapshot(), existing)
  }
})

test('opens the direct engine when a native session is absent', () => {
  const navigation = createNavigation(() => {}, null)
  const ctx = { get: () => undefined }

  startDirectFromNative(ctx, navigation, 'claude', '/project')

  const target = navigation.getSnapshot()
  assert.equal(target.engine, 'claude')
  assert.equal(navigation.draftFor(target, 'claude').getSnapshot().text, '')
})

test('startDirectFromNative remembers explicit cwd and clears native draft after transfer', () => {
  const values = new Map<string, string>()
  const storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }
  const navigation = createNavigation(() => {}, storage)
  let nativeDraft = 'hello from native'
  const scope = {}
  const ctx = {
    get: services({
      uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'native-1' }) } } },
      sessions: { scope: (id: string) => (id === 'native-1' ? scope : undefined) },
      conversation: {
        input: {
          for: (sessionScope: object | string) => (sessionScope === scope ? {
            state: { getSnapshot: () => ({ draft: nativeDraft }) },
            setDraft: (value: string) => { nativeDraft = value },
          } : undefined),
        },
      },
    }),
  }

  startDirectFromNative(ctx, navigation, 'codex', '/workspace/project')

  assert.equal(navigation.getSnapshot().cwd, '/workspace/project')
  assert.equal(values.get('dsh-direct-chat.cwd'), '/workspace/project')
  assert.equal(navigation.draftFor(navigation.getSnapshot(), 'codex').getSnapshot().text, 'hello from native')
  assert.equal(nativeDraft, '')
})

test('startNativeFromDirect opens workspace and transfers direct draft when native input is empty', async () => {
  let openedWorkspace: string | null = null
  let nativeDraft = ''
  const scope = {}
  const ctx: Parameters<typeof startNativeFromDirect>[0] = {
    layout: { beginNavigation: () => ({ aborted: false }) },
    workspaces: { create: async ({ path }) => ({ workspaceId: `ws:${path}` }) },
    uiWorkspace: {
      connectWorkspace: async id => { openedWorkspace = id; return 'native-2' },
      openSession: id => assert.equal(id, 'native-2'),
      openWorkspace: unexpected,
      startSession: () => { openedWorkspace = 'default' },
    },
    get: services({
      uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'native-2' }) } } },
      sessions: { scope: (id: string) => (id === 'native-2' ? scope : undefined) },
      conversation: {
        input: {
          for: (sessionScope: object | string) => (sessionScope === scope ? {
            state: { getSnapshot: () => ({ draft: nativeDraft }) },
            setDraft: (value: string) => { nativeDraft = value },
          } : undefined),
        },
      },
    }),
  }

  const transferred = await startNativeFromDirect(ctx, undefined, '/workspace/project', directDraft('draft from codex'), id => assert.equal(id, 'native-2'))
  assert.equal(transferred, true)
  assert.equal(openedWorkspace, 'ws:/workspace/project')
  assert.equal(nativeDraft, 'draft from codex')

  const preserved = await startNativeFromDirect(ctx, 'ws:/workspace/project', '/workspace/project', directDraft('should not overwrite'), id => assert.equal(id, 'native-2'))
  assert.equal(preserved, false)
  assert.equal(nativeDraft, 'draft from codex')
})

test('cancelled workspace navigation leaves the previously selected handoff alone', async () => {
  const ctx = {
    layout: { beginNavigation: () => ({ aborted: true }) },
    workspaces: { create: unexpected },
    uiWorkspace: { connectWorkspace: async () => 'unused', openSession: () => assert.fail(), openWorkspace: unexpected, startSession: unexpected },
    get: services({ uiSession: { adapter: { current: { getSnapshot: () => ({ key: 'previous' }) } } },
      sessions: undefined, conversation: undefined }),
  }
  assert.equal(await startNativeFromDirect(ctx, 'workspace', undefined, undefined, () => assert.fail()), false)
})

function nativeGroupFixture(connect = async () => 'blank') {
  function store<T>(snapshot: T) {
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => snapshot,
      subscribe(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn) },
      set(next: T) { snapshot = next; for (const listener of listeners) listener() },
    }
  }
  const list = store<{ byId: Record<string, { blank: boolean }> }>({ byId: { blank: { blank: true }, unrelated: { blank: true } } })
  const current = store({ key: 'previous' })
  const panelInfo = store<{ activePanelId: string | null }>({ activePanelId: 'direct-chat' })
  const group = { id: 'review', cwd: '/project' }
  const selection: string[] = []
  const changes: GroupChange[] = []
  let text = ''
  let files: File[] = []
  const input = {
    phase: 'plain',
    state: { getSnapshot: () => ({ draft: text, phase:input.phase, attachmentIds:files.map((_,i)=>String(i)) }) },
    setDraft: (value: string) => { text = value },
    readFiles: () => ({ files, clear: () => { files = [] } }),
    addFiles: (values: readonly File[]) => { files = [...values]; return true },
  }
  let navigation: AbortController | undefined
  const ctx = {
    layout: { panelInfo, beginNavigation() {
      navigation?.abort()
      navigation = new AbortController()
      return navigation.signal
    } },
    workspaces: { create: unexpected, list: store({ items: [{ path: '/project/', workspaceId: 'ws' }] }) },
    uiWorkspace: {
      connectWorkspace: (id: string) => { assert.equal(id, 'ws'); return connect() },
      openWorkspace: unexpected,
      startSession: unexpected,
      openSession: (id: string) => {
        selection.push(id)
        current.set({ key: id })
        // Layout.selectPanel() cancels the navigation that opened the session.
        assert(navigation)
        navigation.abort()
        panelInfo.set({ activePanelId: null })
      },
    },
    get: services({
      sessions: { list, scope: (id: string) => id === 'blank' ? id : undefined },
      uiSession: { adapter: { current } },
      conversation: { input: { for: () => input } },
    }),
  }
  const draft = createNativeGroupDraft(ctx, {
    selectNative: () => selection.push('native'),
    clearPending: async id => assert.equal(id, 'blank'),
    changeGroup: async input => changes.push(input),
    onError: error => assert.fail(error instanceof Error ? error : String(error)),
  })
  return { ctx, draft, group, list, current, panelInfo, selection, changes, input }
}

test('plain files and images move together through native grouped drafts without extra persistence', async () => {
  for (const text of ['', 'review these']) {
    const {ctx,group,input,draft} = nativeGroupFixture()
    const files = [new File(['notes'],'notes.txt'),new File(['image'],'photo.png',{type:'image/png'})]
    const source = directDraft(text,files)
    assert.equal(await startNativeFromDirect(ctx,'ws','/project',source,unexpected,{group,groupDraft:draft}),true)
    assert.equal(source.getSnapshot().attachments.length,0)
    assert.equal(source.getSnapshot().text,'')
    assert.equal(input.readFiles().files[1],files[1])
    const values = new Map<string,string>()
    const storage = {getItem:(key:string)=>values.get(key) ?? null, setItem:(key:string,value:string)=>values.set(key,value), removeItem:(key:string)=>values.delete(key)}
    const navigation = createNavigation(()=>{},storage)
    startDirectFromNative(ctx,navigation,'agy','/project',{sessionId:'blank',groupDraft:draft})
    const target = navigation.draftFor(navigation.getSnapshot(),'agy').getSnapshot()
    assert.equal(target.text,text)
    assert.equal(target.attachments[0].file,files[0])
    assert.equal(target.attachments[1].file,files[1])
    assert.equal(input.state.getSnapshot().draft,'')
    assert.deepEqual(input.readFiles().files,[])
    assert.doesNotMatch([...values.values()].join(''),/attachments|notes.txt|photo.png/)
    const restored = createNavigation(()=>{},storage)
    assert.equal(restored.draftFor(restored.getSnapshot(),'agy').getSnapshot().attachments.length,0)
  }
})

test('native draft refusal, occupied input, busy state and late edits never split a CLI draft', async () => {
  for (const state of ['refused','occupied','sending','edited','submitting']) {
    const {ctx, input} = nativeGroupFixture()
    const file = new File(['data'],'draft.txt')
    const source = directDraft('keep',[file])
    if (state === 'refused') input.addFiles = () => false
    if (state === 'occupied') input.addFiles([new File([],'other.txt')])
    if (state === 'sending') source.beginSend()
    if (state === 'submitting') input.phase = 'submitting'
    const opening = startNativeFromDirect(ctx,'ws','/project',source,()=>{})
    if (state === 'edited') source.setText('updated')
    assert.equal(await opening,false,state)
    assert.equal(input.state.getSnapshot().draft,'')
    assert.equal(input.readFiles().files.length,state==='occupied'?1:0)
    assert.equal(source.getSnapshot().attachments[0].file,file)
    assert.equal(source.getSnapshot().text,state==='edited'?'updated':'keep')
  }
})

test('native group start selects the host blank and assigns only that ID when it leaves blank state', async () => {
  const { draft, group, list, selection, changes } = nativeGroupFixture()
  assert.equal(await draft.start(group), true)
  assert.deepEqual(selection, ['native', 'blank'])
  assert.deepEqual(draft.getSnapshot(), { sessionId: 'blank', groupId: 'review', cwd: '/project' })
  list.set({ byId: { blank: { blank: true }, unrelated: { blank: false } } })
  assert.deepEqual(changes, [])
  list.set({ byId: { blank: { blank: false }, unrelated: { blank: false } } })
  list.set({ byId: { blank: { blank: false } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(changes, [{ action: 'move', kind: 'native', sessionId: 'blank', groupId: 'review', cwd: '/project' }])
  assert.equal(draft.getSnapshot(), null)
})

test('native to CLI refuses missing files, occupied drafts and in-flight input as a whole', async () => {
  for (const state of ['missing','occupied','sending']) {
    const {ctx, input, draft, group} = nativeGroupFixture()
    await draft.start(group)
    const navigation = createNavigation(()=>{},null)
    const target = navigation.draftFor({cwd:group.cwd,groupId:group.id},'codex')
    input.setDraft('keep native')
    input.addFiles([new File([],'keep.txt')])
    if (state==='missing') input.readFiles = () => ({files:[],clear:unexpected})
    if (state==='occupied') target.setCommand('plan')
    if (state==='sending') input.phase='sending'
    const before = target.getSnapshot()
    startDirectFromNative(ctx,navigation,'codex',group.cwd,{sessionId:'blank',groupDraft:draft})
    assert.equal(target.getSnapshot(),before)
    assert.equal(input.state.getSnapshot().attachmentIds.length,1)
    assert.equal(input.state.getSnapshot().draft,'keep native')
  }
})

test('handoff copies files and text between native and CLI without clearing the original or mixing drafts', () => {
  const {input} = nativeGroupFixture()
  const ctx = {get:services({
    sessions:{scope:()=> 'scope',binding:unexpected},
    conversation:{input:{for:()=>input,requestDraftInitialization:unexpected}},
  })}
  const navigation = createNavigation(()=>{},null)
  const file = new File(['data'],'notes.txt')
  const source = navigation.draftFor({id:'source'})
  source.setAttachments([{id:0,file}])
  source.setText('keep')
  const direct = {sourceEngine:'claude',sourceSessionId:'source'}
  openHandoffWithDraft(ctx,navigation,direct,'native','blank')
  assert.equal(input.readFiles().files[0],file)
  assert.equal(source.getSnapshot().attachments[0].file,file)
  assert.equal(source.getSnapshot().text,'keep')
  input.setDraft('new text')
  openHandoffWithDraft(ctx,navigation,direct,'native','blank')
  assert.equal(input.state.getSnapshot().draft,'new text')
  openHandoffWithDraft(ctx,navigation,{sourceEngine:'native',sourceSessionId:'blank'},'codex','target')
  const target = navigation.draftFor({id:'target'}).getSnapshot()
  assert.equal(target.attachments[0].file,file)
  assert.equal(target.text,'new text')
  assert.equal(input.readFiles().files[0],file)
  assert.equal(input.state.getSnapshot().draft,'new text')
})

test('composer switching DSH to CLI carries the current blank group and text to its workspace', async () => {
  const { ctx, draft, group, input, list, changes } = nativeGroupFixture()
  const navigation = createNavigation(() => {}, null)
  navigation.start('codex', '/project')
  navigation.draftFor(navigation.getSnapshot(), 'codex').setText('ordinary draft')
  await draft.start(group)
  input.setDraft('  grouped text\n')

  assert.equal(startDirectFromNative(ctx, navigation, 'codex', '/project/', { sessionId: 'blank', groupDraft: draft }), true)

  assert.equal(navigation.getSnapshot().groupId, 'review')
  assert.equal(navigation.getSnapshot().cwd, '/project')
  assert.equal(navigation.draftFor(navigation.getSnapshot(), 'codex').getSnapshot().text, '  grouped text\n')
  assert.equal(input.state.getSnapshot().draft, '')
  assert.equal(draft.getSnapshot(), null)
  list.set({ byId: { blank: { blank: false } } })
  assert.deepEqual(changes, [])
  navigation.start('codex', '/project')
  assert.equal(navigation.draftFor(navigation.getSnapshot(), 'codex').getSnapshot().text, 'ordinary draft')
})

test('native group carryover requires an explicit composer switch from the current blank in the same cwd', async () => {
  for (const [cwd, sessionId, persist] of [
    ['/project', undefined, false], ['/other', 'blank', false], ['/project', 'blank', true],
  ] as const) {
    const { ctx, draft, group, list, input } = nativeGroupFixture()
    const navigation = createNavigation(() => {}, null)
    await draft.start(group)
    input.setDraft('group-only text')
    if (persist) list.set({ byId: { blank: { blank: false } } })
    assert.equal(startDirectFromNative(ctx, navigation, 'codex', cwd, { sessionId, groupDraft: draft }), !persist)
    assert.equal(navigation.getSnapshot().groupId, undefined)
    assert.equal(navigation.draftFor(navigation.getSnapshot(), 'codex').getSnapshot().text, '')
    assert.equal(input.state.getSnapshot().draft, 'group-only text')
    if (persist) await new Promise(resolve => setImmediate(resolve))
    assert.equal(draft.getSnapshot(), null)
  }
  const { ctx, draft, group } = nativeGroupFixture()
  const navigation = createNavigation(() => {}, null)
  await draft.start(group)
  const source = navigation.getSnapshot()
  assert.equal(startDirectFromNative(ctx, navigation, 'codex', '/project', { sessionId: 'other', groupDraft: draft }), false)
  assert.equal(navigation.getSnapshot(), source)
  assert.equal(draft.getSnapshot()?.sessionId, 'blank')
})

test('composer switching CLI to DSH keeps the group and never overwrites native input', async () => {
  for (const [existing, text] of [['', '  CLI text\n'], ['keep native input', 'CLI text'], ['', '']]) {
    const { ctx, draft, group, list, changes, input } = nativeGroupFixture()
    input.setDraft(existing)
    const transferred = await startNativeFromDirect(ctx, 'ws', '/project/', directDraft(text), () => assert.fail(), { group, groupDraft: draft })
    assert.equal(transferred, !existing && Boolean(text))
    assert.equal(input.state.getSnapshot().draft, existing || text)
    assert.equal(draft.getSnapshot()?.groupId, 'review')
    list.set({ byId: { blank: { blank: false } } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(changes, [{ action: 'move', kind: 'native', sessionId: 'blank', groupId: 'review', cwd: '/project' }])
  }
})

test('a native target that is already persisted is neither opened nor grouped', async () => {
  const { ctx, draft, group, selection, list, changes, input } = nativeGroupFixture()
  list.set({ byId: { blank: { blank: false } } })
  assert.equal(await startNativeFromDirect(ctx, 'ws', '/project', directDraft('group text'), () => assert.fail(), { group, groupDraft: draft }), false)
  assert.deepEqual(selection, [])
  assert.deepEqual(changes, [])
  assert.equal(draft.getSnapshot(), null)
  assert.equal(input.state.getSnapshot().draft, '')
})

test('changing the CLI source while native connect is pending leaves the new selection alone', async () => {
  const { promise, resolve } = Promise.withResolvers<string>()
  const { ctx, draft, group, input, selection } = nativeGroupFixture(() => promise)
  const navigation = createNavigation(() => {}, null)
  navigation.start('codex', '/project', 'review')
  const source = navigation.getSnapshot()
  const opening = startNativeFromDirect(ctx, 'ws', '/project', directDraft('group text'), () => assert.fail(), {
    groupDraft: draft, group, canOpen: () => navigation.getSnapshot() === source,
  })
  navigation.start('codex', '/project')
  resolve('blank')
  assert.equal(await opening, false)
  assert.deepEqual(selection, [])
  assert.equal(draft.getSnapshot(), null)
  assert.equal(input.state.getSnapshot().draft, '')
})

test('leaving a native grouped draft or normally reopening the same blank cancels its placement', async () => {
  for (const leave of [
    ({ current }) => current.set({ key: 'unrelated' }),
    ({ panelInfo }) => panelInfo.set({ activePanelId: 'direct-chat' }),
    ({ ctx }) => ctx.layout.beginNavigation(),
  ] satisfies ((fixture: ReturnType<typeof nativeGroupFixture>) => void)[]) {
    const fixture = nativeGroupFixture()
    const { draft, group, list, current, changes } = fixture
    await draft.start(group)
    leave(fixture)
    assert.equal(draft.getSnapshot(), null)
    current.set({ key: 'blank' })
    list.set({ byId: { blank: { blank: false } } })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(changes, [])
  }
})

test('superseding a native group open before the host returns does not select or group it', async () => {
  const { promise, resolve } = Promise.withResolvers<string>()
  const { ctx, draft, group, selection, changes } = nativeGroupFixture(() => promise)
  const opening = draft.start(group)
  ctx.layout.beginNavigation()
  resolve('blank')
  assert.equal(await opening, false)
  assert.deepEqual(selection, [])
  assert.deepEqual(changes, [])
  assert.equal(draft.getSnapshot(), null)
})

test('CLI handoff copies unsent input to the destination and preserves existing drafts', () => {
  const navigation = createNavigation(() => {}, null)
  const source = { sourceEngine: 'agy', sourceSessionId: 'source' }
  const draft = navigation.draftFor({ id: 'source' })
  draft.setText('  follow up\n')
  const file = new File([], 'handoff.txt')
  draft.setAttachments([{ id: 1, file }])
  const target = navigation.draftFor({ id: 'target' })
  const ctx = { get: unexpected }
  openHandoffWithDraft(ctx, navigation, source, 'codex', 'target', () => {
    assert.equal(target.getSnapshot().text, '  follow up\n')
    assert.deepEqual(target.getSnapshot().attachments, [{ id: 1, file }])
  })
  target.setText('already editing')
  openHandoffWithDraft(ctx, navigation, source, 'codex', 'target')
  assert.equal(target.getSnapshot().text, 'already editing')
  assert.equal(draft.getSnapshot().text, '  follow up\n')
})

test('native handoff reads the source before navigation and initializes the retained destination', () => {
  const navigation = createNavigation(() => {}, null)
  const ctx = nativeContext(() => 'native draft')
  openHandoffWithDraft(ctx, navigation, { sourceEngine: 'native', sourceSessionId: 'native-session' }, 'agy', 'target')
  const draft = navigation.draftFor({ id: 'target' })
  assert.equal(draft.getSnapshot().text, 'native draft')
  draft.setCommand('review')
  let opened: string | undefined
  let initialized: { prompt: string; whenDraftExists: 'keep' } | undefined
  const host = { get: services({
    sessions: { scope: unexpected, binding: (id: string) => { assert.equal(id, opened); return id } },
    conversation: { input: { for: unexpected, requestDraftInitialization: (_id: object | string, options: NonNullable<typeof initialized>) => { initialized = options } } },
  }) }
  openHandoffWithDraft(host, navigation, { sourceEngine: 'agy', sourceSessionId: 'target' }, 'native', 'dest', id => { opened = id })
  assert.deepEqual(initialized, { prompt: '/review native draft', whenDraftExists: 'keep' })
})
