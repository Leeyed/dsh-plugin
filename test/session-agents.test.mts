import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSessionAgents } from '../server/session-agents.mjs'
import type { SessionRecord } from '../server/session-storage.mjs'

test('native timing keeps indexed creation metadata separate from the current run', async () => {
  const base = { engine: 'example', cwd: '/', messages: [], queue: [], createdAt: 1000, updatedAt: 3000 }
  const parent: { record: SessionRecord } = { record: { ...base, id: 'p', remoteId: 'parent' } }
  const indexed = { engine: 'example', remoteId: 'worker', status: 'running', createdAt: 1000 }
  const reportedStart = { ...indexed, remoteId: 'timed', startedAt: 2500 }
  const agents = createSessionAgents({ sessions: new Map([['p', parent]]), signal: new AbortController().signal,
    interval: () => 5000, notify() {}, broadcastGlobalStatus() {},
    async children() { return [indexed, reportedStart, { ...indexed, remoteId: 'invalid', createdAt: NaN, startedAt: 0 }] } })
  const timing = (id: string) => {
    const row = agents.agentList(parent).find(row => row.id === `native:${id}`)
    assert.ok(row)
    return { status: row.status, createdAt: 'createdAt' in row ? row.createdAt : undefined,
      startedAt: 'startedAt' in row ? row.startedAt : undefined }
  }
  await agents.refreshIndexedAgents(parent)
  assert.deepEqual(timing('worker'), { status: 'running', createdAt: 1000, startedAt: undefined })
  assert.deepEqual(timing('timed'), { status: 'running', createdAt: 1000, startedAt: 2500 })
  assert.deepEqual(timing('invalid'), { status: 'running', createdAt: undefined, startedAt: undefined })

  const resumed = { id: 'native:worker', name: 'Resumed worker', status: 'in_progress', startedAt: 2900 }
  parent.record.nativeAgents = [resumed, { id: 'native:timed', name: 'Timed worker', status: 'unknown' }]
  assert.deepEqual(timing('worker'), { status: 'in_progress', createdAt: 1000, startedAt: 2900 })
  assert.deepEqual(timing('timed'), { status: 'running', createdAt: 1000, startedAt: 2500 })

  parent.record.nativeAgents = [{ ...resumed, id: 'native:timed' }]
  assert.deepEqual(timing('timed'), { status: 'in_progress', createdAt: 1000, startedAt: 2900 })

  parent.record.nativeAgents = [{ id: 'native:timed', name: 'Resumed without a start', status: 'running' }]
  assert.deepEqual(timing('timed'), { status: 'running', createdAt: 1000, startedAt: undefined })
})

test('parallel timing uses the live turn start, not the session creation or update time', () => {
  const base = { engine: 'example', cwd: '/', messages: [], queue: [], createdAt: 1000, updatedAt: 3000 }
  const parent: { record: SessionRecord } = { record: { ...base, id: 'p' } }
  const child: { record: SessionRecord; turnStartedAt?: number | null } = {
    record: { ...base, id: 'c', parentId: 'p', requestId: 'request', taskStatus: 'queued' },
  }
  const agents = createSessionAgents({ sessions: new Map([['p', parent], ['c', child]]), signal: new AbortController().signal,
    interval: () => 5000, notify() {}, broadcastGlobalStatus() {} })
  const start = () => {
    const [row] = agents.agentList(parent)
    assert.equal(row.kind, 'parallel')
    return 'startedAt' in row ? row.startedAt : undefined
  }
  child.turnStartedAt = 2500
  assert.equal(start(), undefined)
  child.record.taskStatus = 'running'
  assert.equal(start(), 2500)
  child.turnStartedAt = Infinity
  assert.equal(start(), undefined)
  child.turnStartedAt = null
  assert.equal(start(), undefined)
  child.turnStartedAt = 2500
  child.record.taskStatus = 'completed'
  assert.equal(start(), undefined)
})

test('child polls read only that worker, preserve siblings and yield to newer parent evidence', async () => {
  const base = { engine:'example', cwd:'/', messages:[], queue:[], createdAt:0, updatedAt:0 }
  const parent: {record:SessionRecord} = {record:{...base, id:'p', remoteId:'parent'}}
  const child: {record:SessionRecord} = {record:{...base, id:'c', remoteId:'child', parentId:'p'}}
  const entry = {engine:'example', remoteId:'child', nativeParent:'parent', agentId:'worker', status:'running'}
  const sibling = {...entry, remoteId:'sibling', agentId:'sibling'}
  const sessions = new Map([['p', parent], ['c', child]])
  const statuses: string[] = []
  let full = 0
  const late = Promise.withResolvers<(typeof entry)[]>()
  const agents = createSessionAgents({ sessions, signal:new AbortController().signal, interval:()=>5000,
    notify() {}, broadcastGlobalStatus() {}, notifyStatus:(_,status)=>statuses.push(status), findChild:async()=>entry,
    async children(_, remoteId, _refresh, childId) {
      if (remoteId !== 'parent') return []
      if (childId === 'child') return late.promise
      full++
      return [{...entry, status:'completed'}, sibling]
    } })
  await agents.refreshIndexedAgents(parent)
  const pending = agents.refreshForView(child)
  await Promise.resolve()
  assert.equal(full, 1)
  await agents.refreshIndexedAgents(parent)
  late.resolve([entry])
  await pending
  assert.deepEqual(statuses, ['completed'])
  assert.equal(agents.observedAgentStatus(child), 'completed')
  assert.equal(agents.observedAgentStatus(parent), undefined)
  assert.equal(agents.agentList(parent).length, 2)
  parent.record.nativeAgents = [{id:'native:worker', name:'Worker', status:'failed'}]
  agents.notifyAgents(parent)
  await agents.refreshForView(child)
  assert.equal(agents.observedAgentStatus(child), 'failed')
  assert.equal(agents.agentList(parent)[0].status, 'failed')
  assert.equal(agents.agentList(parent).length, 2)
  assert.equal(agents.hasRunningAgents(parent), true)
  parent.record.nativeAgents.push({id:'native:sibling', name:'Sibling', status:'completed'})
  assert.equal(agents.showsRunningAgents(parent), false)
  assert.equal(agents.hasRunningAgents(parent), true, 'retain the conservative writer guard')
  parent.record.remoteId = 'other'
  agents.notifyAgents(parent)
  assert.equal(agents.observedAgentStatus(child), 'unknown')
  child.record.requestId = 'parallel'
  assert.equal(agents.observedAgentStatus(child), undefined)
})

test('a failed, foreign or outdated observation cannot leak state or block opening the transcript', async () => {
  const base = { engine:'example', cwd:'/', messages:[], queue:[], createdAt:0, updatedAt:0 }
  const parent = {record:{...base, id:'p', remoteId:'parent'}}
  const child: {record:SessionRecord} = {record:{...base, id:'c', remoteId:'child', parentId:'p'}}
  const entry = {engine:'example', remoteId:'child', nativeParent:'parent', status:'running'}
  const sessions = new Map<string, {record:SessionRecord}>([['p', parent], ['c', child]])
  const pending = Promise.withResolvers<(typeof entry)[]>()
  let calls = 0
  const agents = createSessionAgents({ sessions, signal:new AbortController().signal, interval:()=>5000,
    notify() {}, broadcastGlobalStatus() {}, findChild:async()=>entry,
    async children(_, remoteId) {
      if (remoteId !== 'parent') return []
      if (++calls === 1) throw Error('status unavailable')
      return pending.promise
    } })
  await agents.refreshForView(child)
  assert.equal(agents.observedAgentStatus(child), 'unknown')
  const late = agents.refreshForView(child)
  child.record.profileId = 'another'
  pending.resolve([entry])
  await late
  assert.equal(agents.observedAgentStatus(child), 'unknown')
  assert.equal(agents.agentList(parent).length, 0)
  parent.record.engine = 'another'
  await agents.refreshForView(child)
  assert.equal(calls, 2)
  assert.equal(agents.observedAgentStatus(child), 'unknown')
})

test('pending child lookups are shared only within the same live binding', async () => {
  const record = { id: 'id', remoteId: 'remote', engine: 'example', profileId: 'first', cwd: '/',
    messages: [], queue: [], createdAt: 0, updatedAt: 0 }
  const session = { record }
  const sessions = new Map([[record.id, session]])
  const child = { engine: 'example', remoteId: 'child', status: 'running' }
  const queries: PromiseWithResolvers<(typeof child)[]>[] = []
  let notifications = 0
  const controller = new AbortController()
  const agents = createSessionAgents({ sessions, signal: controller.signal, interval: () => 5000,
    broadcastGlobalStatus() {}, notify() { notifications++ }, children() {
      const query = Promise.withResolvers<(typeof child)[]>()
      queries.push(query)
      return query.promise
    } })
  const refresh = () => agents.refreshIndexedAgents(session)
  const first = Promise.all([refresh(), refresh()])
  record.profileId = 'second'
  const second = refresh()
  assert.equal(queries.length, 2)
  queries[0].resolve([child])
  await first
  assert.equal(notifications, 0)
  const duplicate = refresh()
  assert.equal(queries.length, 2)
  queries[1].resolve([child])
  await Promise.all([second, duplicate])
  assert.equal(agents.hasRunningAgents(session), true)
  record.remoteId = 'another'
  assert.equal(agents.hasRunningAgents(session), false)
  const late = refresh()
  controller.abort()
  queries[2].resolve([child])
  await late
  assert.equal(notifications, 1)
})
