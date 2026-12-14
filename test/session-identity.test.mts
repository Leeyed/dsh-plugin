import assert from 'node:assert/strict'
import { test } from 'node:test'
import { nativeId } from '../server/native-history.mjs'
import {
  changeGroup, changeKey, groupMemberIds, indexedRecord, isChild, isPreviousNativeParent,
  previousNativeIds, relatedSessionIds, resolveDirectGroupWorkspace, visibleRecords,
  type ChangeGroupDependencies, type NativeSendLink, type NativeSessionEntry,
} from '../server/session-identity.mts'
import type { SessionRecord } from '../server/session-storage.mjs'

const workspace = '/fixture/project'
const groupId = '00000000-0000-4000-8000-000000000001'
const sessionId = '00000000-0000-4000-8000-000000000002'

function cached(id: string, fields: Partial<SessionRecord> = {}): SessionRecord {
  return { id, engine: 'codex', cwd: workspace, createdAt: 1, updatedAt: 2, messages: [], queue: [], ...fields }
}

function indexed(remoteId: string, fields: Partial<NativeSessionEntry> = {}): NativeSessionEntry {
  const engine = fields.engine ?? 'codex'
  return { id: nativeId(engine, remoteId), engine, remoteId, cwd: workspace, title: 'Fixture', nativeTitle: undefined,
    createdAt: undefined, updatedAt: 2, nativeParent: undefined, parentId: undefined, ...fields }
}

const index = (...rows: NativeSessionEntry[]) => new Map(rows.map(row => [row.id, row]))

test('change and index keys distinguish a persisted ID, a remote ID, and an unsaved remote identity', () => {
  const local = cached(sessionId)
  const byLocalId = indexed('placeholder', { id: local.id })
  const byLocalHash = indexed('alternate', { id: changeKey(local) })
  const byRemoteId = indexed('active')
  const native = index(byLocalId, byLocalHash, byRemoteId)
  assert.equal(changeKey(local), nativeId('codex', local.id))
  assert.equal(indexedRecord(local, native), byLocalId)
  assert.equal(indexedRecord({ ...local, remoteId: '' }, native), byLocalId)
  assert.equal(indexedRecord({ ...local, remoteId: 'active' }, native), byRemoteId)
  assert.equal(indexedRecord({ ...local, remoteId: 'missing' }, native), undefined)
})

test('only a Codex previous native parent cancels the indexed child flag, not locally stored parentage', () => {
  const local = cached(sessionId, { remoteId: 'active', previousRemoteIds: ['original'] })
  const repaired = indexed('active', { nativeParent: 'original', parentId: nativeId('codex', 'original') })
  assert.deepEqual(previousNativeIds(local), ['original'])
  assert.equal(isPreviousNativeParent(local, repaired), true)
  assert.equal(isChild(local, repaired), false)
  assert.equal(isChild(local, { ...repaired, nativeParent: 'other' }), true)
  assert.equal(isChild({ ...local, parentId: 'cached-parent' }, repaired), true)
  assert.equal(isChild({ ...local, nativeParent: 'original' }, repaired), true)
  assert.equal(isChild({ ...local, isChild: true }, repaired), true)
  const other = { ...local, engine: 'claude' }
  assert.deepEqual(previousNativeIds(other), [])
  assert.equal(isChild(other, repaired), true)
  assert.equal(isChild(local, undefined), false)
})

test('visibility suppresses current and old native aliases even for an empty cached row', () => {
  const empty = cached(sessionId, { remoteId: 'current', previousRemoteIds: ['previous'] })
  const rows = [
    cached('with-message', { messages: [{ role: 'user', text: 'fixture' }] }),
    cached('with-queue', { queue: [{ id: 'q', text: 'fixture' }] }),
    cached('imported', { imported: true }), cached('fork', { forkedFrom: 'current' }),
    cached('handoff', { handoffFrom: { engine: 'native', sessionId: 'source', id: 'receipt' } }),
    cached('child', { parentId: sessionId }),
  ]
  const otherEngine = indexed('previous', { engine: 'claude' })
  const unrelated = indexed('unrelated')
  assert.deepEqual(visibleRecords([empty, cached('only-native-parent', { nativeParent: 'current' }), ...rows],
    index(indexed('current'), indexed('previous'), otherEngine, unrelated)), [...rows, otherEngine, unrelated])
  assert.deepEqual(groupMemberIds(empty), [empty.id, nativeId('codex', 'current'), nativeId('codex', 'previous')])
  assert.deepEqual(groupMemberIds(otherEngine), [otherEngine.id, otherEngine.id])
})

test('related IDs are symmetric, direct-only, and include only actual handoff deliveries', () => {
  const local = cached(sessionId, { remoteId: 'current', previousRemoteIds: ['previous'] })
  const fork = cached('fork', { forkedFrom: changeKey(local) })
  const grandchild = cached('grandchild', { forkedFrom: fork.id })
  const nativeHandoff = cached('handoff', { handoffFrom: { id: 'handoff', engine: 'native', sessionId: 'native-source' } })
  const inbound = cached('inbound', { manualHandoffs: [
    { deliveryId: 'inbound', requestId: 'delivery', createdAt: 1, source: { id: local.id, engine: local.engine } },
    { deliveryId: 'native', requestId: 'native', createdAt: 1, source: { id: 'native-source', engine: 'native' } },
  ] })
  const attribution = cached('attribution', { manualHandoffs: [
    { deliveryId: 'inherited', createdAt: 1, source: { id: sessionId, engine: 'codex' } },
  ] })
  const self = { ...local, forkedFrom: nativeId('codex', 'previous') }
  const records = [self, fork, grandchild, nativeHandoff, inbound, attribution]
  const sends: NativeSendLink[] = [
    { sourceId: local.id, targetId: 'pending' },
    { sourceId: local.id, targetId: 'native-target', result: { sessionId: 'native-target', engine: 'native', deliveryId: 'done' } },
  ]
  assert.deepEqual([...relatedSessionIds(records, nativeId('codex', 'previous'), sends)], [fork.id, inbound.id, 'native:native-target'])
  assert.deepEqual([...relatedSessionIds(records, fork.id, sends)], [local.id, grandchild.id])
  assert.deepEqual([...relatedSessionIds(records, 'native:native-source', sends)], [nativeHandoff.id, inbound.id])
  assert.deepEqual([...relatedSessionIds(records, 'native:native-target', sends)], [local.id])
  assert.deepEqual([...relatedSessionIds(records, 'native:pending', sends)], [])
})

test('related ID resolution keeps last-writer order when cached records share a native alias', () => {
  const one = cached('one', { remoteId: 'shared', forkedFrom: 'first' })
  const two = cached('two', { remoteId: 'shared', forkedFrom: 'second' })
  assert.deepEqual([...relatedSessionIds([one, two], changeKey(one), [])], ['second'])
  assert.deepEqual([...relatedSessionIds([two, one], changeKey(one), [])], ['first'])
})

test('direct workspace resolution prefers exact IDs and calls the presence guard with the requested ID', () => {
  const local = cached(sessionId, { remoteId: 'current', previousRemoteIds: ['old'], imported: true })
  const askByAlias = nativeId('codex', 'old')
  const exact = cached(askByAlias, { cwd: '/fixture/exact', imported: true })
  const current = indexed('current', { nativeParent: 'old', parentId: askByAlias })
  const presence: unknown[] = []
  const guards = { hasEngine: (id: string) => id === 'codex', requirePresent: (...args: unknown[]) => { presence.push(args) } }
  assert.deepEqual(resolveDirectGroupWorkspace(askByAlias, [local, exact], index(current), guards), { cwd: exact.cwd, ids: [exact.id] })
  assert.deepEqual(resolveDirectGroupWorkspace(askByAlias, [local], index(current), guards), { cwd: local.cwd, ids: groupMemberIds(local) })
  const child = indexed('child', { parentId: 'someone', nativeParent: 'someone' })
  assert.equal(resolveDirectGroupWorkspace(child.id, [], index(child), guards), undefined)
  const unsupported = indexed('elsewhere', { engine: 'elsewhere' })
  assert.equal(resolveDirectGroupWorkspace(unsupported.id, [], index(unsupported), guards), undefined)
  assert.deepEqual(presence, [[askByAlias, exact], [askByAlias, local]])
})

function groupFixture(overrides: Partial<ChangeGroupDependencies> = {}) {
  const calls: Parameters<ChangeGroupDependencies['store']['change']>[] = []
  const lookups: [kind: 'direct' | 'native', id: string][] = []
  const deps: ChangeGroupDependencies = {
    store: { change(...args) { calls.push(args); return [{ id: groupId, cwd: workspace, name: 'Fixture', nativeIds: [] }] } },
    direct: {
      listNative: async () => index(),
      listCached: () => [cached(sessionId, { remoteId: 'old', imported: true })],
      hasEngine: id => id === 'codex',
      requirePresent(id) { lookups.push(['direct', id]) },
    },
    resolveNativeWorkspace(id) { lookups.push(['native', id]); return workspace },
    ...overrides,
  }
  return { deps, calls, lookups }
}

test('group changes route only moves through the matching resolver and preserve ordered member IDs', async () => {
  const { deps, calls, lookups } = groupFixture()
  const create = { action: 'create', cwd: workspace, name: ' Fixture ' }
  const rename = { action: 'rename', groupId, name: 'Renamed' }
  const remove = { action: 'remove', groupId }
  assert.equal((await changeGroup(create, deps))[0].id, groupId)
  await changeGroup(rename, deps)
  await changeGroup(remove, deps)
  assert.deepEqual(lookups, [])
  const direct = { action: 'move', cwd: workspace + '/', groupId, kind: 'direct', sessionId: nativeId('codex', 'old') }
  const host = { action: 'move', cwd: workspace, groupId: null, kind: 'native', sessionId: 'host-id' }
  await changeGroup(direct, deps)
  await changeGroup(host, deps)
  assert.deepEqual(lookups, [['direct', direct.sessionId], ['native', host.sessionId]])
  assert.deepEqual(calls, [[create], [rename], [remove], [direct, [sessionId, direct.sessionId]], [host, [host.sessionId]]])
})

test('group validation rejects malformed requests before querying workspaces or mutating groups', async () => {
  const { deps, calls, lookups } = groupFixture()
  const move = { action: 'move', cwd: workspace, groupId, kind: 'direct', sessionId }
  const cases: [Record<string, unknown>, string][] = [
    [{ ...move, extra: true }, 'Invalid session group action'],
    [{ action: ['remove'], groupId }, 'Invalid session group action'],
    [{ ...move, cwd: 'relative', groupId: 'invalid' }, 'Expected an absolute workspace path'],
    [{ ...move, cwd: '/bad\0path' }, 'Expected an absolute workspace path'],
    [{ ...move, groupId: 'invalid', sessionId: '' }, 'Invalid session group ID'],
    [{ ...move, kind: 'unused' }, 'Invalid session identity'],
    [{ ...move, kind: 'native', sessionId: 'with/slash' }, 'Invalid session identity'],
    [{ ...move, sessionId: 'invalid-direct' }, 'Invalid direct session ID'],
    [{ action: 'create', cwd: workspace }, 'Expected a group name of 1 to 80 characters'],
    [{ action: 'rename', groupId: 'invalid', name: 5 }, 'Invalid session group ID'],
  ]
  for (const [input, message] of cases) await assert.rejects(changeGroup(input, deps), { status: 400, message })
  assert.deepEqual(calls, [])
  assert.deepEqual(lookups, [])
})

test('group moves never store a missing or mismatched workspace and preserve resolver errors', async () => {
  const { deps, calls } = groupFixture({ resolveNativeWorkspace: () => undefined })
  const direct = { ...deps.direct, listCached: () => [cached(sessionId, { cwd: '/fixture/elsewhere', imported: true })] }
  const move = { action: 'move', cwd: workspace, groupId, kind: 'direct', sessionId }
  await assert.rejects(changeGroup({ ...move, kind: 'native' }, deps), { status: 404, message: 'Unknown session in this workspace' })
  await assert.rejects(changeGroup(move, { ...deps, direct }), { status: 409, message: 'Session belongs to a different workspace' })
  const deleted = Object.assign(new Error('Session deletion in progress'), { status: 409 })
  await assert.rejects(changeGroup(move, { ...deps, direct: { ...direct, requirePresent() { throw deleted } } }), error => error === deleted)
  assert.deepEqual(calls, [])
})

test('a move writes before yielding after the final presence check or a synchronous native lookup', async () => {
  const { deps } = groupFixture()
  const events: string[] = []
  const recordLookup = () => { events.push('lookup'); queueMicrotask(() => events.push('yield')) }
  const input = { action: 'move', cwd: workspace, groupId, kind: 'direct', sessionId }
  const store = { change: () => { events.push('write'); return [] } }
  await changeGroup(input, { ...deps, store, direct: { ...deps.direct, requirePresent: recordLookup } })
  assert.deepEqual(events, ['lookup', 'write', 'yield'])
  events.length = 0
  await changeGroup({ ...input, kind: 'native' }, { ...deps, store,
    resolveNativeWorkspace() { recordLookup(); return workspace } })
  assert.deepEqual(events, ['lookup', 'write', 'yield'])
})
