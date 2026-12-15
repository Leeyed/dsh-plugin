import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createSidebarHistory, directWorkspaceStates, normalizeCwdKey, paintSidebarGroup, paintNativeRows, sameCwd, sessionGroupsByCwd, sidebarAgentRows, sidebarNativeGroupTarget, sidebarRowsForCwd, hideNativeDraft, groupSidebarSessions, mergeSidebarRows, preserveSessionGroupOrder, projectSidebarGroups,
  sessionGroupCandidates,
} from './sidebar-history.mts'

type ProjectionOptions = NonNullable<Parameters<typeof projectSidebarGroups>[8]>
type LoadRows = Awaited<ReturnType<NonNullable<Parameters<typeof createSidebarHistory>[0]>>>
type GroupApi = NonNullable<Parameters<typeof createSidebarHistory>[2]>
type ReadGroups = Awaited<ReturnType<NonNullable<GroupApi['listSessionGroups']>>>
type Change = Parameters<NonNullable<GroupApi['changeSessionGroup']>>[0]
type LiveStates = ReturnType<typeof directWorkspaceStates>

function savedRow(id: string, cwd: string): LoadRows[number] {
  return { id, cwd, title: id, engine: 'agy', updatedAt: 1 }
}

function required<T>(value: T | undefined): T {
  assert.ok(value !== undefined)
  return value
}

function trackedLoad<T>() {
  const requests: (PromiseWithResolvers<T> & { signal: AbortSignal })[] = []
  const load = (signal: AbortSignal) => {
    const pending = Promise.withResolvers<T>()
    requests.push({ ...pending, signal })
    return pending.promise
  }
  return { load, requests }
}

test('sidebar history groups by exact cwd and sorts each group by recency', () => {
  const first = { id: 'first', engine: 'codex', cwd: '/projects/A', updatedAt: 1, metadata: { related: true } }
  const second = { id: 'second', engine: 'claude', cwd: '/projects/A', updatedAt: '2026-11-20T00:00:00Z' }
  const child = { id: 'child', engine: 'agy', cwd: '/projects/A/sub' }
  const legacy = { id: 'legacy', engine: 'agy', cwd: '/projects/A' }
  const rows = [first, legacy, second, child]
  const groups = groupSidebarSessions(rows)
  assert.deepEqual([...groups], [['/projects/A', [second, first, legacy]], ['/projects/A/sub', [child]]])
  const retained = required(groups.get('/projects/A'))[1]
  assert.equal(retained, first)
  assert.ok('metadata' in retained)
  assert.equal(retained.metadata?.related, true)
  assert.deepEqual(rows, [first, legacy, second, child])
})

test('group management scopes candidates to exact workspace, retaining ordinary forks and archived members', () => {
  const cwd = '/root', group = {id:'g',name:'Review',cwd,nativeIds:['old']}
  const direct = [{id:'loose',cwd}, {id:'child',cwd,parentId:'parent'}, {id:'sibling',cwd:'/root/repo'}, {id:'old-cli',cwd,archived:true}]
  const native = Object.fromEntries([
    {id:'fork',cwd:'/root/sub',origin:'fork',parentId:'other'}, {id:'old',cwd}, {id:'blank',cwd,blank:true},
    {id:'subagent',cwd,origin:'subagent'}, {id:'nested',cwd},
  ].map(row => [row.id,row]))
  const registered = new Map([['fork',{path:cwd}],['nested',{path:'/root/nested'}]])
  const candidates = sessionGroupCandidates(group,[group],direct,native,registered,new Set(['old']))
  assert.deepEqual(candidates.map(({kind,id,groupName}) => [kind,id,groupName]),[
    ['native','fork',undefined],['direct','loose',undefined],['native','old','Review'],
  ])
})

test('only the explicitly targeted CLI blank appears inside the group', () => {
  const cwd='/project', group={id:'g',name:'Review',cwd,nativeIds:[]}
  const options={definitionsByCwd:sessionGroupsByCwd([group]),groupExpansion:new Map([['g',true]])}
  const project=(groupId?: string) => required(projectSidebarGroups([],[],[''],new Map(),'default',true,'manual',
    {key:'blank',engine:'claude',cwd,groupId},options)[0])
  assert.equal(required(project('g').sessionGroups)[0].sessions[0].id,'direct-chat:draft:blank')
  assert.equal(project(undefined).sessions[0].id,'direct-chat:draft:blank')
})

test('external sessions share native recency order without moving native manual, blank or pinned entries', () => {
  const native = [
    { id: 'draft', blank: true }, { id: 'pinned', pinned: true, updatedAt: 10 },
    { id: 'recent', updatedAt: 300 }, { id: 'old', updatedAt: 100 },
  ]
  const external = [{ id: 'newer', updatedAt: 400 }, { id: 'middle', createdAt: 200 }]
  assert.deepEqual(mergeSidebarRows(native, external).map(row => row.id), [
    'draft', 'pinned', 'direct-chat:session:newer', 'recent', 'direct-chat:session:middle', 'old',
  ])
  const manual = [native[0], native[1], native[3], native[2]]
  assert.deepEqual(mergeSidebarRows(manual, external).filter(row => !row.directChat), manual)
  assert.equal(mergeSidebarRows(native, []), native)
})

test('external pins lead the recency block in pin order and never promote an archived row', () => {
  const native = [
    { id: 'blank', blank: true }, { id: 'native-pin-1', pinned: true }, { id: 'native-pin-2', pinned: true },
    { id: 'native-recent', updatedAt: 300 }, { id: 'native-old', updatedAt: 100 },
  ]
  const external = [
    { id: 'pinned-before', pinned: true, pinnedAt: 20, updatedAt: 500 },
    { id: 'pinned-after', pinned: true, pinnedAt: 30, updatedAt: 50 },
    { id: 'archived-pin', pinned: true, pinnedAt: 40, updatedAt: 10, archived: true },
    { id: 'normal', pinned: false, updatedAt: 400 },
  ]
  const merged = mergeSidebarRows(native, external)
  assert.deepEqual(merged.map(row => row.directChat?.id ?? row.id), [
    'blank', 'native-pin-1', 'native-pin-2', 'pinned-after', 'pinned-before', 'normal', 'native-recent', 'native-old', 'archived-pin',
  ])
  assert.equal(required(merged.find(row => row.directChat?.id === 'archived-pin')).pinned, false)
  assert.deepEqual(mergeSidebarRows([], external).map(row => row.directChat.id), ['pinned-after', 'pinned-before', 'normal', 'archived-pin'])
})

test('archive filters apply to registered and unregistered roots and exclude child sessions', () => {
  const byCwd = groupSidebarSessions([
    { id: 'registered-live', cwd: '/project', updatedAt: 80 },
    { id: 'registered-old', cwd: '/project', updatedAt: 70, archived: true },
    { id: 'child', cwd: '/project', createdAt: 75, parentId: 'registered-live' },
    { id: 'child-flag', cwd: '/project', isChild: true },
    { id: 'other-live', cwd: '/other', createdAt: 55 },
    { id: 'other-old', cwd: '/other', createdAt: 50, archived: true },
  ])
  assert.deepEqual(required(byCwd.get('/project')).map(row => row.id), ['registered-live', 'registered-old'])
  const workspaces = [{ workspaceId: 'project', title: 'Project', path: '/project', createdAt: 60 }]
  const live = projectSidebarGroups([], workspaces, ['project'], byCwd, 'default')
  assert.deepEqual(live.map(group => [group.key, group.sessions.map(row => required(row.directChat).id)]), [
    ['project', ['registered-live']], ['', []],
  ])
  const archived = projectSidebarGroups([], workspaces, ['project', ''], byCwd, 'only')
  assert.deepEqual(archived.map(group => [group.label, group.sessions.map(row => required(row.directChat).id)]), [
    ['Project', ['registered-old']], ['', ['other-old']],
  ])
  assert.ok(archived.flatMap(group => group.sessions).every(row => row.archived))
})

test('unregistered directories share one native bucket only while visible, even after re-registration', () => {
  const cwd = '/project'
  const rows = groupSidebarSessions([savedRow('cli', cwd)])
  const project = (registered: boolean, filter: 'default' | 'only' = 'default') => projectSidebarGroups([],
    registered ? [{workspaceId: 'restored', path: cwd}] : [], ['restored'], rows, filter,
    true, 'manual', null, {currentId: 'direct-chat:session:cli'})
  const [bucket] = project(false)
  assert.equal(bucket.key, '')
  assert.equal(bucket.expanded, false)
  assert.equal(bucket.containsCurrent, true)
  assert.equal(project(false).length, 1)
  assert.equal(paintSidebarGroup(bucket, new Set(), new Map([[cwd, 'attention']])).liveState, 'attention')
  assert.deepEqual(project(false, 'only'), [])
  assert.deepEqual(project(true).map(row => [row.key, row.sessions.map(item => item.id)]), [['restored', ['direct-chat:session:cli']]])
})

test('a missing cwd and unrelated directories share native ungrouped ordering', () => {
  const rows = groupSidebarSessions([{id:'home',cwd:null,updatedAt:1},{id:'other',cwd:'/other',updatedAt:3}])
  const host = {key:'host', expanded:true, sessions:[{id:'native',updatedAt:2}]}
  const projected = projectSidebarGroups([host], [], ['host'], rows, 'default')
  assert.deepEqual(projected.map(row=>row.key),['host'])
  assert.deepEqual(projected[0].sessions.map(row=>row.directChat?.id ?? row.id),['other','native','home'])
})

test('sidebar shares one request, discards stale responses and retains rows on refresh failure', async () => {
  const focus = new EventTarget()
  const { load, requests } = trackedLoad<LoadRows>()
  const history = createSidebarHistory(load, focus)
  const releaseFirst = history.subscribe(() => {})
  const releaseSecond = history.subscribe(() => {})
  assert.equal(requests.length, 1)
  assert.equal(history.getSnapshot().pending, true)

  focus.dispatchEvent(new Event('focus'))
  assert.equal(requests.length, 2)
  assert.equal(requests[0].signal.aborted, true)
  requests[0].resolve([savedRow('stale', '/project')])
  await Promise.resolve()
  assert.equal(history.getSnapshot().byCwd.size, 0)

  const row = savedRow('latest', '/project')
  requests[1].resolve([row])
  await Promise.resolve()
  assert.deepEqual(history.getSnapshot().byCwd.get('/project'), [row])
  assert.equal(history.getSnapshot().pending, false)

  const manual = history.refresh()
  requests[2].reject(new Error('Fixture failure'))
  await manual
  assert.deepEqual(history.getSnapshot().byCwd.get('/project'), [row])
  assert.equal(history.getSnapshot().error, true)

  const interrupted = history.refresh()
  releaseFirst()
  assert.equal(requests[3].signal.aborted, false)
  releaseSecond()
  assert.equal(requests[3].signal.aborted, true)
  requests[3].resolve([])
  await interrupted
  focus.dispatchEvent(new Event('focus'))
  assert.equal(requests.length, 4)
  assert.deepEqual(history.getSnapshot().byCwd.get('/project'), [row])
})

test('archive-only views share the sidebar snapshot without running workspace discovery', async () => {
  const focus = new EventTarget()
  const reads = trackedLoad<LoadRows>(), sidebar = trackedLoad<LoadRows>()
  const history = createSidebarHistory(sidebar.load, focus, null, reads.load)
  const closeArchive = history.archive.subscribe(()=>{})
  assert.equal(reads.requests.length, 1)
  assert.equal(sidebar.requests.length, 0)
  const closeSidebar = history.subscribe(()=>{})
  assert.equal(reads.requests[0].signal.aborted, true)
  assert.equal(sidebar.requests.length, 1)
  sidebar.requests[0].resolve([savedRow('first','/shared')])
  await Promise.resolve()
  assert.equal(history.archive.getSnapshot(), history.getSnapshot())
  void history.archive.refresh()
  assert.equal(reads.requests.length, 2)
  closeSidebar()
  focus.dispatchEvent(new Event('focus'))
  assert.equal(reads.requests.length, 3)
  assert.equal(sidebar.requests.length, 1)
  closeArchive()
  assert.equal(reads.requests[2].signal.aborted, true)
})

test('confirmed deletions disappear from shared history even if refresh fails', async () => {
  const { load, requests } = trackedLoad<LoadRows>()
  const history = createSidebarHistory(load, new EventTarget())
  const unsubscribe = history.subscribe(() => {})
  const deleted = savedRow('deleted', '/empty')
  const kept = savedRow('kept', '/project')
  requests[0].resolve([deleted, kept])
  await Promise.resolve()

  const stale = history.refresh()
  history.remove(new Set([deleted.id]))
  assert.equal(requests[1].signal.aborted, true)
  requests[1].resolve([deleted, kept])
  await stale

  const reload = history.refresh()
  requests[2].reject(new Error('Fixture failure'))
  await reload
  assert.deepEqual([...history.getSnapshot().byCwd], [['/project', [kept]]])
  assert.equal(history.getSnapshot().error, true)
  unsubscribe()
})

test('native provisional rows are visible only on the native conversation panel', () => {
  const blank = { id:'draft', blank:true }
  const named = { id:'saved', title:'New Session' }
  const rows = [blank, named]
  assert.equal(hideNativeDraft(rows,false),rows)
  assert.deepEqual(hideNativeDraft(rows,true),[named])
  const groups = [{key:'a',workspaceId:'a',expanded:true,containsCurrent:true,sessionCount:2,sessions:rows}]
  const workspaces = [{workspaceId:'a',path:'/work',title:'Work'}]
  const [group] = projectSidebarGroups(groups,workspaces,['a'],new Map(),'hide',true)
  assert.deepEqual(group.sessions,[named])
  assert.equal(group.sessionCount,1)
  assert.equal(group.containsCurrent,false)
})

test('agent filtering preserves workspaces and row order for current and historical engines', () => {
  const codex = { id: 'a', engine: 'codex', archived: true }
  const legacy = { id: 'b', engine: 'removed' }
  const groups = new Map([['/one', [legacy, codex]], ['/two', [legacy]]])
  assert.equal(sidebarAgentRows(groups, 'all'), groups)
  assert.equal(sidebarAgentRows(groups, 'native').size, 0)
  assert.deepEqual([...sidebarAgentRows(groups, 'engine:codex')], [['/one', [codex]]])
  assert.deepEqual([...sidebarAgentRows(groups, 'engine:removed')], [['/one', [legacy]], ['/two', [legacy]]])
})

test('recent workspace order includes visible activity in folded native, mixed and direct-only workspaces', () => {
  const workspaces = ['old', 'native', 'mixed'].map(id => ({ workspaceId: id, path: '/' + id }))
  const native = workspaces.map(({ workspaceId }, i) => ({
    key: workspaceId, workspaceId, sessions: [], expanded: false, latestSessionUpdate: [1, 20, 5][i],
  }))
  const direct = groupSidebarSessions([
    { id: 'mixed', cwd: '/mixed', updatedAt: 30 }, { id: 'virtual', cwd: '/virtual', updatedAt: 40 },
    { id: 'old', cwd: '/old', updatedAt: 90, archived: true },
  ])
  const order = (mode: Parameters<typeof projectSidebarGroups>[6], filter: Parameters<typeof projectSidebarGroups>[4], sources = direct) => projectSidebarGroups(native, workspaces, [],
    sources, filter, false, mode).map(group => group.key)
  assert.deepEqual(order('updated', 'default'), ['', 'mixed', 'native', 'old'])
  assert.deepEqual(order('updated', 'show'), ['old', '', 'mixed', 'native'])
  assert.deepEqual(order('manual', 'default'), ['old', 'native', 'mixed', ''])
  assert.deepEqual(order('updated', 'default', new Map()), ['native', 'mixed', 'old'])
})

test('collapsed workspaces aggregate native and direct status before rows are mounted', () => {
  const native = { id: 'native', running: true }
  const group = { cwd: '/work', expanded: false, sessions: [], foldedMembers: [native] }
  const failures = new Map<string, string>()
  const direct: LiveStates = new Map([['/work', 'done']])
  assert.equal(paintSidebarGroup(group, failures, direct).liveState, 'running')
  failures.set('native', 'failure')
  assert.equal(paintSidebarGroup(group, failures, direct).liveState, 'error')
  direct.set('/work', 'attention')
  assert.equal(paintSidebarGroup(group, failures, direct).liveState, 'attention')
  const expanded = paintSidebarGroup({ ...group, expanded: true, sessions: [native] }, failures, direct, 'Failed')
  assert.equal(expanded.liveState, undefined)
  assert.equal(expanded.sessions[0].liveState, 'error')
  assert.equal(expanded.sessions[0].failureLabel, 'Failed')
  assert.equal(paintNativeRows([{ id: 'native', archived: true }], failures)[0].liveState, undefined)
  assert.equal(paintNativeRows([{ id: 'parent', runningSubagentCount: 1 }], failures)[0].liveState, 'running')
})

test('direct workspace colors respect agent, archive filter and acknowledged active session', () => {
  const rows = [{ id: 'a', engine: 'codex', cwd: '/a', state: 'running' },
    { id: 'b', engine: 'claude', cwd: '/b', state: 'error' },
    { id: 'c', engine: 'codex', cwd: '/c', state: 'attention', archived: true }] satisfies Parameters<typeof directWorkspaceStates>[0]
  const history = groupSidebarSessions(rows)
  assert.deepEqual([...directWorkspaceStates(rows, history, 'all', 'default', 'b')], [['/a', 'running']])
  assert.deepEqual([...directWorkspaceStates(rows, history, 'engine:claude', 'show')], [['/b', 'error']])
  assert.equal(directWorkspaceStates(rows, history, 'native', 'default').size, 0)
  assert.equal(directWorkspaceStates(rows, history, 'all', 'only').size, 0)
})

test('Windows paths with differing drive case, separators or prefixes merge into one workspace', () => {
  assert.equal(normalizeCwdKey('d:\\Dev\\MyApp\\'), 'd:\\dev\\myapp')
  assert.equal(normalizeCwdKey('D:/Dev/MyApp'), 'd:\\dev\\myapp')
  assert.equal(normalizeCwdKey('\\\\?\\D:\\Dev\\MyApp'), 'd:\\dev\\myapp')
  assert.equal(sameCwd('d:\\Dev\\MyApp', 'D:/dev/myapp/'), true)
  assert.equal(sameCwd('/Projects/A', '/projects/a'), false)

  const byCwd = groupSidebarSessions([
    { id: 'agy-1', engine: 'agy', cwd: 'd:\\Dev\\MyApp', updatedAt: 300 },
    { id: 'claude-1', engine: 'claude', cwd: 'D:/Dev/MyApp/', updatedAt: 200 },
    { id: 'codex-1', engine: 'codex', cwd: 'd:\\Dev\\OtherApp', updatedAt: 100 },
  ])
  assert.equal(byCwd.size, 2)
  assert.deepEqual(sidebarRowsForCwd(byCwd, 'D:\\Dev\\MyApp').map(row => row.id), ['agy-1', 'claude-1'])

  const workspaces = [{ workspaceId: 'ws-1', title: 'MyApp', path: 'D:\\Dev\\MyApp', createdAt: 50 }]
  const nativeGroups = [{
    key: 'ws-1', workspaceId: 'ws-1', cwd: 'D:\\Dev\\MyApp', label: 'MyApp', expanded: true,
    sessions: [{ id: 'native-1', updatedAt: 250 }],
  }]
  const groups = projectSidebarGroups(nativeGroups, workspaces, ['ws-1',''], byCwd, 'default')
  assert.equal(groups.length, 2)
  assert.equal(groups[0].workspaceId, 'ws-1')
  assert.deepEqual(groups[0].sessions.map(row => row.directChat?.id ?? row.id), ['agy-1', 'native-1', 'claude-1'])
  assert.equal(groups[1].workspaceId, undefined)
  assert.equal(groups[1].key, '')
  assert.equal(groups[1].sessions[0].directChat?.id, 'codex-1')

  const states = directWorkspaceStates(
    [{ id: 'agy-1', engine: 'agy', cwd: 'd:\\Dev\\MyApp', state: 'running' }],
    byCwd, 'all', 'default',
  )
  const painted = paintSidebarGroup({ cwd: 'D:\\Dev\\MyApp', expanded: false, sessions: [] }, new Map(), states)
  assert.equal(painted.liveState, 'running')
})

test('registered groups mix native and CLI rows without duplicating sessions or grouping drafts', () => {
  const cwd = '/project'
  const workspaces = [{ workspaceId: 'workspace', path: cwd, title: 'Project' }]
  const draft = { id: 'draft', blank: true }
  const native = { id: 'other-native', updatedAt: 20 }
  const grouped = { id: 'native', updatedAt: 10, running: true }
  const workspace = { key: 'workspace', workspaceId: 'workspace', cwd, sessions: [draft, native, grouped], expanded: true }
  const rows = groupSidebarSessions([
    { id: 'cli', cwd, updatedAt: 30, sessionGroup: { id: 'group', name: 'Old title' } },
    { id: 'loose-cli', cwd, updatedAt: 18 },
    { id: 'outside-cli', cwd, updatedAt: 16, sessionGroup: { id: 'external', name: 'Wrong workspace' } },
  ])
  const definitionsByCwd = sessionGroupsByCwd([
    { id: 'group', cwd, name: 'Current title', nativeIds: ['native', 'draft'] },
    { id: 'empty', cwd, name: 'Empty', nativeIds: [] },
    { id: 'external', cwd: '/other', name: 'Other', nativeIds: [] },
  ])
  const run = (options: ProjectionOptions) => projectSidebarGroups([workspace], workspaces, ['workspace'], rows,
    'default', false, 'manual', null, { definitionsByCwd, ...options })[0]
  const initial = run({})
  assert.deepEqual(initial.sessions.map(row => row.directChat?.id ?? row.id), ['draft', 'other-native', 'loose-cli', 'outside-cli'])
  const [review, empty] = required(initial.sessionGroups)
  assert.equal(review.name, 'Current title')
  assert.equal(review.expanded, false)
  assert.equal(review.count, 2)
  assert.equal(empty.count, 0)

  const active = run({ currentId: 'native' })
  const activeGroups = required(active.sessionGroups)
  assert.deepEqual(activeGroups[0].sessions.map(row => row.directChat?.id ?? row.id), ['cli', 'native'])
  assert.equal(activeGroups[0].sessions[1], grouped)
  assert.equal(activeGroups[1].expanded, false)
  const groupExpansion = new Map([['group', false]])
  const collapsed = run({ currentId: 'native', groupExpansion })
  assert.equal(required(collapsed.sessionGroups)[0].expanded, false)
  assert.equal(required(paintSidebarGroup(collapsed, new Map(), new Map(), 'Failed').sessionGroups)[0].liveState, 'running')
  const revealed = run({ currentId: 'native', groupExpansion, revealSessionId: 'native' })
  assert.equal(required(revealed.sessionGroups)[0].expanded, true)
})

test('loose groups respect exact paths, re-registration, archived and Agent filters', () => {
  const cwd = '/virtual'
  const loose = { id: 'loose', cwd, updatedAt: 40 }
  const archivedNative = { id: 'archived', cwd, archived: true, updatedAt: 60 }
  const native = { id: 'native', cwd, updatedAt: 20 }
  const stale = { id: 'stale', cwd: '/outside', updatedAt: 80 }
  const looseWorkspace = { key: 'host:ungrouped', expanded: true, sessionCount: 3, sessions: [loose, native, stale] }
  const rows = groupSidebarSessions([
    { id: 'cli', cwd, updatedAt: 50, engine: 'codex', sessionGroup: { id: 'second' } },
    { id: 'cli-archived', cwd, updatedAt: 30, engine: 'claude', archived: true, sessionGroup: { id: 'second' } },
  ])
  const definitionsByCwd = sessionGroupsByCwd([
    { id: 'first', name: 'First', cwd, nativeIds: ['native', 'archived', 'stale'] },
    { id: 'second', name: 'Second', cwd, nativeIds: [] },
    { id: 'third', name: 'Third', cwd: '/empty', nativeIds: [] },
  ])
  const project = (groups: Parameters<typeof projectSidebarGroups>[0], direct: Parameters<typeof projectSidebarGroups>[3],
    filter: Parameters<typeof projectSidebarGroups>[4], options?: ProjectionOptions) => projectSidebarGroups(groups, [], [looseWorkspace.key], direct,
    filter, false, 'updated', null, { ungroupedKey:looseWorkspace.key, definitionsByCwd, ...options })
  const [outside] = project([looseWorkspace], rows, 'default')
  assert.deepEqual(outside.sessions, [loose, stale])
  assert.equal(outside.sessionCount, 4)
  assert.deepEqual(required(outside.sessionGroups).map(group => group.id), ['second', 'first', 'third'])
  const [registered,remaining] = projectSidebarGroups([looseWorkspace],[{workspaceId:'restored',path:cwd}],['restored'],rows,'default',false,'manual',null,{definitionsByCwd})
  assert.deepEqual(remaining.sessions,[loose,stale])
  const transferred = required(registered.sessionGroups)[0].foldedMembers[0]
  assert.ok(!transferred.directChat)
  assert.equal(transferred.sidebarNativeAccountKey, 'host:ungrouped')

  const [archives] = project([{ ...looseWorkspace, sessions: [archivedNative], sessionCount: 1 }], rows, 'only', {
    revealSessionId: 'archived',
  })
  assert.equal(archives.key, looseWorkspace.key)
  assert.deepEqual(required(archives.sessionGroups).map(group => [group.id, group.count, group.expanded]), [['first', 1, true], ['second', 1, false]])
  const [codex] = project([], sidebarAgentRows(rows, 'engine:codex'), 'default', { showEmpty: false, currentId: 'unrelated' })
  assert.deepEqual(required(codex.sessionGroups).map(group => [group.id, group.expanded]), [['second', false]])
  assert.deepEqual(sidebarNativeGroupTarget(native, null, definitionsByCwd), { kind: 'native', sessionId: 'native', cwd, currentId: 'first' })
  assert.equal(sidebarNativeGroupTarget({ ...native, blank: true }, null, definitionsByCwd), null)
})

test('dragging a visible group member preserves full native order and the slots of all other members', () => {
  const order = ['blank', 'a', 'other-group', 'b', 'ungrouped', 'hidden-archive', 'c']
  const hostReordered = ['blank', 'c', 'a', 'other-group', 'b', 'ungrouped', 'hidden-archive']
  const visibleGroupRows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  assert.deepEqual(preserveSessionGroupOrder(order, hostReordered, visibleGroupRows), [
    'blank', 'c', 'other-group', 'a', 'ungrouped', 'hidden-archive', 'b',
  ])
})

test('a successful group change defeats stale reads and disbanding keeps the conversations', async () => {
  const { load, requests: readRows } = trackedLoad<LoadRows>()
  const { load: loadGroups, requests: readGroups } = trackedLoad<ReadGroups>()
  const writes: Change[] = []
  const group = { id: 'group', cwd: '/project', name: 'Planning', nativeIds: ['native'] }
  const row = savedRow('cli', group.cwd)
  const history = createSidebarHistory(load, new EventTarget(), {
    listSessionGroups: loadGroups,
    changeSessionGroup: async input => {
      writes.push(input)
      return input.action === 'remove' ? [] : [group]
    },
  })
  const unsubscribe = history.subscribe(() => {})
  readRows[0].resolve([row])
  readGroups[0].resolve([group])
  await Promise.resolve()
  assert.equal(history.getSnapshot().groupsReady, true)

  const oldRefresh = history.refresh()
  const move = { action: 'move', kind: 'direct', sessionId: row.id, cwd: row.cwd, groupId: group.id } satisfies Change
  await history.changeGroup(move)
  assert.equal(readRows[1].signal.aborted, true)
  assert.equal(readGroups[1].signal.aborted, true)
  readRows[1].resolve([row])
  readGroups[1].resolve([])
  await oldRefresh
  const grouped = { ...row, sessionGroup: { id: group.id, name: group.name } }
  assert.deepEqual(history.getSnapshot().byCwd.get(group.cwd), [grouped])
  assert.deepEqual(history.getSnapshot().sessionGroups, [group])
  readRows[2].resolve([grouped])
  await Promise.resolve()

  const remove = { action: 'remove', groupId: group.id } satisfies Change
  await history.changeGroup(remove)
  assert.deepEqual(history.getSnapshot().byCwd.get(group.cwd), [row])
  assert.deepEqual(history.getSnapshot().sessionGroups, [])
  assert.deepEqual(writes, [move, remove])
  unsubscribe()
})
