import { isAbsolute } from 'node:path'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import type { deliverDshMessage } from './dsh-message-target.mjs'
import { reject } from './http.mjs'
import { nativeId, nativeUuid, type nativeCatalog } from './native-history.mjs'
import type { sessionGroupStore } from './session-groups.mjs'
import { messageCount, validSessionId, type SessionRecord } from './session-storage.mjs'

type Identity = Pick<SessionRecord, 'id' | 'engine' | 'remoteId'>
type PreviousIdentity = Pick<SessionRecord, 'engine' | 'previousRemoteIds'>
type Parent = Pick<SessionRecord, 'nativeParent'>
type Child = Pick<SessionRecord, 'parentId' | 'nativeParent' | 'isChild'>
type NativeIndex = Awaited<ReturnType<ReturnType<typeof nativeCatalog>['list']>>
export type NativeSessionEntry = NonNullable<ReturnType<NativeIndex['get']>>
export type VisibleSessionRecord = SessionRecord | NativeSessionEntry

export function changeKey(record: Identity): string {
  return nativeId(record.engine, record.remoteId || record.id)
}

export function previousNativeIds(record: PreviousIdentity): readonly string[] {
  return record.engine === 'codex' && Array.isArray(record.previousRemoteIds) ? record.previousRemoteIds : []
}

export function isPreviousNativeParent(record: PreviousIdentity, indexed?: Parent | null): boolean {
  return Boolean(indexed?.nativeParent && previousNativeIds(record).includes(indexed.nativeParent))
}

export function isChild(record: PreviousIdentity & Child, indexed?: Child | null): boolean {
  return Boolean(record.parentId || record.nativeParent || record.isChild ||
    (!isPreviousNativeParent(record, indexed) && (indexed?.parentId || indexed?.nativeParent || indexed?.isChild)))
}

export function indexedRecord<N extends NativeSessionEntry>(record: Identity, native: ReadonlyMap<string, N>): N | undefined {
  return native.get(record.remoteId ? changeKey(record) : record.id)
}

export function visibleRecords<C extends SessionRecord, N extends NativeSessionEntry>(
  cached: readonly C[], native: ReadonlyMap<string, N>,
): (C | N)[] {
  const knownNativeIds = new Set(cached.flatMap(record => [changeKey(record),
    ...previousNativeIds(record).map(id => nativeId(record.engine, id))]))
  return [
    ...cached.filter(r => messageCount(r) || r.queue.length || r.imported || r.forkedFrom || r.handoffFrom || r.parentId),
    ...[...native.values()].filter(record => !knownNativeIds.has(changeKey(record))),
  ]
}

export type NativeSendLink = {
  sourceId: string
  targetId: string
  result?: Awaited<ReturnType<typeof deliverDshMessage>>
}
type RelatedRecord = Pick<SessionRecord, 'id' | 'engine' | 'remoteId' | 'previousRemoteIds' | 'forkedFrom' | 'handoffFrom' | 'manualHandoffs'>

export function relatedSessionIds(records: readonly RelatedRecord[], sourceId: string, nativeSends: Iterable<NativeSendLink>): Set<string> {
  const aliases = new Map<string, string>()
  for (const record of records) {
    if (record.remoteId) aliases.set(changeKey(record), record.id)
    for (const id of previousNativeIds(record)) aliases.set(nativeId(record.engine, id), record.id)
  }
  const canonical = (id: string) => aliases.get(id) ?? id
  const source = canonical(sourceId)
  const related = new Set<string>()
  const link = (from?: string, to?: string) => {
    if (!from || !to) return
    const a = canonical(from), b = canonical(to)
    if (a === b) return
    if (source === a) related.add(b)
    if (source === b) related.add(a)
  }
  const sourceKey = (engine: string, id: string) => engine === 'native' ? 'native:' + id : id
  for (const record of records) {
    link(record.id, record.forkedFrom)
    const from = record.handoffFrom
    if (from?.sessionId) link(record.id, sourceKey(from.engine, from.sessionId))
    // Forks inherit display-only attribution, not their parent's deliveries.
    for (const receipt of record.manualHandoffs ?? []) {
      if (receipt.requestId && receipt.source?.id) link(record.id, sourceKey(receipt.source.engine, receipt.source.id))
    }
  }
  for (const entry of nativeSends) if (entry.result) link(entry.sourceId, 'native:' + entry.targetId)
  return related
}

export function groupMemberIds(record: Identity & PreviousIdentity): string[] {
  return [record.id, ...(record.remoteId ? [changeKey(record)] : []),
    ...previousNativeIds(record).map(id => nativeId(record.engine, id))]
}

type DirectGroupWorkspace = { cwd: string; ids: readonly string[] }
type DirectGroupGuards = {
  hasEngine(engine: string): boolean
  requirePresent(id: string, row: VisibleSessionRecord): void
}

export function resolveDirectGroupWorkspace(
  sessionId: string, cached: readonly SessionRecord[], native: ReadonlyMap<string, NativeSessionEntry>,
  { hasEngine, requirePresent }: DirectGroupGuards,
): DirectGroupWorkspace | undefined {
  const records = visibleRecords(cached, native)
  const row = records.find(r => r.id === sessionId) ?? records.find(r => groupMemberIds(r).includes(sessionId))
  if (!row || !hasEngine(row.engine) || isChild(row, indexedRecord(row, native))) return
  requirePresent(sessionId, row)
  return { cwd: row.cwd, ids: groupMemberIds(row) }
}

type GroupStore = Pick<ReturnType<typeof sessionGroupStore>, 'change'>
type GroupChange = Parameters<GroupStore['change']>[0]
type DirectGroupSource = DirectGroupGuards & {
  listNative(): Promise<ReadonlyMap<string, NativeSessionEntry>>
  listCached(): readonly SessionRecord[]
}
export type ChangeGroupDependencies = {
  store: GroupStore
  direct: DirectGroupSource
  resolveNativeWorkspace(sessionId: string): string | null | undefined | Promise<string | null | undefined>
}

const groupFields: Record<GroupChange['action'], readonly string[]> = {
  create: ['cwd', 'name'], rename: ['groupId', 'name'], remove: ['groupId'], move: ['cwd', 'groupId', 'kind', 'sessionId'],
}
function isGroupAction(action: unknown): action is GroupChange['action'] {
  return typeof action === 'string' && Object.hasOwn(groupFields, action)
}

function groupCwd(cwd: unknown): string {
  if (typeof cwd !== 'string' || !isAbsolute(cwd) || cwd.includes('\0') || cwd.length > 4096) {
    throw reject(400, 'Expected an absolute workspace path')
  }
  return cwd
}

function existingGroupId(id: unknown): string {
  if (typeof id !== 'string' || !nativeUuid.test(id)) throw reject(400, 'Invalid session group ID')
  return id
}

function groupName(name: unknown): string {
  if (typeof name !== 'string') throw reject(400, 'Expected a group name of 1 to 80 characters')
  return name
}

export async function changeGroup(input: Record<string, unknown>, deps: ChangeGroupDependencies) {
  const { action } = input
  if (!isGroupAction(action) || Object.keys(input).some(key => key !== 'action' && !groupFields[action].includes(key))) {
    throw reject(400, 'Invalid session group action')
  }
  if (action === 'create') return deps.store.change({ action, cwd: groupCwd(input.cwd), name: groupName(input.name) })
  if (action === 'rename') return deps.store.change({ action, groupId: existingGroupId(input.groupId), name: groupName(input.name) })
  if (action === 'remove') return deps.store.change({ action, groupId: existingGroupId(input.groupId) })

  const cwd = groupCwd(input.cwd)
  const groupId = input.groupId === null ? null : existingGroupId(input.groupId)
  const { kind, sessionId } = input
  if ((kind !== 'native' && kind !== 'direct') || typeof sessionId !== 'string' || !sessionId ||
      sessionId.length > 256 || /[\p{Cc}/\\]/u.test(sessionId)) throw reject(400, 'Invalid session identity')

  let ids: readonly string[] = [sessionId]
  let workspace: string | null | undefined
  if (kind === 'direct') {
    if (!validSessionId(sessionId)) throw reject(400, 'Invalid direct session ID')
    const native = await deps.direct.listNative()
    const resolved = resolveDirectGroupWorkspace(sessionId, deps.direct.listCached(), native, deps.direct)
    if (resolved) {
      ids = resolved.ids
      workspace = resolved.cwd
    }
  } else {
    const resolved = deps.resolveNativeWorkspace(sessionId)
    workspace = typeof resolved === 'string' || resolved == null ? resolved : await resolved
  }
  if (!workspace) throw reject(404, 'Unknown session in this workspace')
  if (normalizeCwdKey(workspace) !== normalizeCwdKey(cwd)) throw reject(409, 'Session belongs to a different workspace')
  const move = { action, cwd, groupId, kind, sessionId } satisfies Extract<GroupChange, { action: 'move' }> & { sessionId: string }
  return deps.store.change(move, ids)
}
