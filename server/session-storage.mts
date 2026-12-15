import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { reserveSessions, sessionDatabase, type DirectoryEntry, type SessionHeader } from './session-database.mjs'
import { migrateSessions } from './session-legacy.mjs'
import { validHeader } from './session-message-codec.mjs'
import type { EngineEvents, EngineOption, EngineSession, EngineUsage } from '../engines/types.mjs'
import type { buildHandoffDisplayContext, HandoffSource } from './handoff.mjs'
import { reject } from './http.mjs'
import { nativeUuid } from './native-history.mjs'
import { createSessionCheckpoints, freezeHistory, matchesHistory, needsRepair, type PreparedHistory } from './session-checkpoints.mjs'
import { activeTask, compactMessages, isPendingToolStatus, type TranscriptMessage, type TranscriptUpdate } from './transcript-activity.mjs'

type LegacyMarker = { kind?: string; taskId?: string; excerpt?: string }
export type Delivery = LegacyMarker & {
  deliveryId: string; requestId?: string; digest?: string; createdAt: number
  source: { id: string; engine: string; cwd?: string; title?: string }
  sourceMessageIndex?: number; nativeMessage?: { seq: number; messageId: string }
}
export type SessionMessage = TranscriptMessage & {
  queueItemId?: string; manualHandoff?: LegacyMarker & { deliveryId?: string }
  dshRoutes?: { provider: string; model: string; routeMode: 'converted' | 'direct'; lastHttpError?: number }[]
}
export type QueueItem = {
  id: string; text: string; clientRequestId?: string
  attachments?: { type: string; name: string; mimeType: string; bytes?: number }[]
}
export type SessionRecord = {
  id: string; engine: string; cwd: string; title?: string; messages: SessionMessage[]; queue: QueueItem[]
  profileId?: string; configId?: string; modelProvider?: string; createdAt: number; updatedAt: number
  options?: readonly (Pick<EngineOption, 'id' | 'currentValue'> & Partial<EngineOption>)[]
  capabilities?: { update: TranscriptUpdate }[]; capabilitiesMedia?: EngineSession['capabilities']; composerCapabilitiesVersion?: number
  dshProfileName?: string; dshModel?: string; dshReasoningEffort?: string
  imported?: boolean; hasWebTurns?: boolean; remoteId?: string; previousRemoteIds?: string[]; resumable?: boolean
  nativeParent?: string; nativeTitle?: string; nativeRenamed?: boolean; nativeTailStart?: number
  archived?: boolean; sourceModified?: number; transcriptVersion?: number; historyNotice?: string
  agyHistoryProfileId?: string; agyReviewDismissedAt?: number; claudeTerminalTail?: { since: number; start: number; modified: number }
  parentId?: string; isChild?: boolean; requestId?: string; taskStatus?: string; taskDetail?: string
  nativeAgents?: (EngineEvents['agent'] & { kind?: string })[]
  forkedFrom?: string; forkRecipe?: unknown; lastUserPromptAt?: number; lastError?: string
  metrics?: EngineUsage & { turnMs?: number; tps?: number; contextEstimated?: boolean; sessionTokens?: Record<string, number> }
  manualHandoffs?: Delivery[]; handoffContext?: ReturnType<typeof buildHandoffDisplayContext>
  handoffFrom?: HandoffSource & { id: string; mode?: string }; pendingHandoff?: { prompt: string }
}

export function validSessionId(id: unknown): id is string {
  return typeof id === 'string' && (nativeUuid.test(id) || /^local-[\da-f]{32}$/.test(id))
}


// Pre-release receipts used a task ID shared by two deliveries.
function restoreDeliveries(record: SessionRecord) {
  if (!record.manualHandoffs?.some(entry => entry.taskId)) return false
  const ids = new Map<string, string>()
  record.manualHandoffs = record.manualHandoffs.map(entry => {
    if (!entry.taskId) return entry
    const { taskId, kind, excerpt, ...receipt } = entry
    const deliveryId = randomUUID()
    ids.set(`${kind}:${taskId}`, deliveryId)
    return { ...receipt, deliveryId }
  })
  for (const [pos,message] of record.messages.entries()) {
    const marker = message.manualHandoff
    const deliveryId = marker && ids.get(`${marker.kind}:${marker.taskId}`)
    if (deliveryId) record.messages[pos] = {...message, manualHandoff:{ deliveryId }}
  }
  return true
}

function interruptPending(record: SessionRecord, repairMessages: boolean) {
  let changed = false
  const interrupt = (item: { status?: string | null }) => {
    item.status = 'interrupted'
    changed = true
  }
  if (activeTask(record.taskStatus)) {
    record.taskStatus = 'interrupted'
    changed = true
  }
  for (const agent of record.nativeAgents ?? []) {
    if (activeTask(agent.status) || agent.status === 'in_progress') {
      interrupt(agent)
      delete agent.startedAt
    }
  }
  if (!repairMessages) return changed
  for (const [pos,row] of record.messages.entries()) {
    if (!needsRepair(row)) continue
    const message = record.messages[pos] = structuredClone(row)
    for (const tool of message.tools ?? []) if (isPendingToolStatus(tool?.status)) interrupt(tool)
    for (const step of message.steps ?? []) {
      if (step?.kind === 'tool' && isPendingToolStatus(step.tool?.status)) interrupt(step.tool)
      if (step?.kind === 'question' && step.question?.status === 'pending') interrupt(step.question)
    }
  }
  return changed
}

// A cold record has no writable messages property. Directory consumers use
// these two facts; a missed load fails closed instead of saving an empty turn.
const cold = new WeakMap<object, DirectoryEntry>()
function makeCold(entry: DirectoryEntry) {
  const record = Object.defineProperty(entry.header, 'messages', { configurable:true, enumerable:false,
    get() { throw Error('Load conversation before reading messages') } }) as SessionRecord
  cold.set(record, entry)
  return record
}
export function messageCount(record: { messages?: readonly unknown[] }) {
  return cold.get(record)?.count ?? record.messages?.length ?? 0
}
export function lastMessageRole(record: { messages?: readonly { role?: string }[] }) {
  const entry = cold.get(record)
  return entry ? entry.lastRole : record.messages?.at(-1)?.role
}

export function createSessionStorage(store: string, warn: (message: string) => void) {
  const unreadable = new Set<string>()
  const removed = new Set<string>()
  const revisions = new Map<string, string>()
  const baselines = new Map<string, readonly SessionMessage[]>()
  const loading = new Map<string, Promise<void>>()
  let owner: Awaited<ReturnType<typeof reserveSessions>> | undefined
  let database: ReturnType<typeof sessionDatabase> | undefined
  let signal: AbortSignal
  function db() {
    if (!database) throw Error('Session database is closed')
    return database
  }
  function block(id: string) {
    unreadable.add(id)
    warn('Could not restore a Direct Chat session; preserved its saved data')
  }
  function requireReadable(id: string) {
    if (unreadable.has(id)) throw reject(409, 'Cannot read the saved conversation. Check its storage and restart Direct Chat.')
  }
  function requireWritable(id: string, deleting = false) {
    requireReadable(id)
    if (!validSessionId(id)) throw reject(400, 'Invalid session ID')
    if (!deleting && removed.has(id)) throw reject(404, 'Conversation has been deleted')
    if (['.json','.json.retiring'].some(suffix => lstatSync(join(store, id + suffix), {throwIfNoEntry:false}))) {
      block(id)
      requireReadable(id)
    }
  }
  const checkpoints = createSessionCheckpoints({ warn,
    previous(id) {
      requireWritable(id)
      if (revisions.has(id) && !baselines.has(id)) throw Error('Load conversation before changing messages')
      return baselines.get(id) ?? []
    },
    commit(id, metadata, {rows, changes}) {
      requireWritable(id)
      const revision = db().commit(id, metadata, rows.length, rows.at(-1)?.role, changes, revisions.get(id))
      revisions.set(id, revision)
      baselines.set(id, rows)
    },
  })
  // Read-only projections must not hydrate a cold transcript or become a write baseline.
  async function recent(record: SessionRecord, tail: number, request: AbortSignal) {
    requireReadable(record.id)
    const entry = cold.get(record)
    const total = messageCount(record)
    const messages = entry ? await db().read(record.id, entry.revision, total, AbortSignal.any([signal,request]), {tail})
      : record.messages.slice(-tail)
    if (entry && cold.get(record) !== entry) throw reject(409,'Conversation changed while reading')
    return {messages,total}
  }
  function load(record: SessionRecord) {
    const { id } = record
    requireReadable(id)
    const entry = cold.get(record)
    if (!entry) {
      const saved = baselines.get(id)
      if (saved) { baselines.delete(id); baselines.set(id,saved) }
      return
    }
    const pending = loading.get(id)
    if (pending) return pending
    const revision = entry.revision
    const reading = db().read(id, revision, entry.count, signal).then(async rows => {
      const messages: SessionMessage[] = []
      for (let start = 0; start < rows.length; start += 32) {
        if (start) await setImmediate()
        signal.throwIfAborted()
        const batch = compactMessages(rows.slice(start, start + 32))
        batch.forEach(freezeHistory)
        messages.push(...batch)
      }
      if (revision !== revisions.get(id) || signal.aborted || db().state(id)?.revision !== revision) throw reject(409,'Conversation changed while loading')
      Object.defineProperty(record, 'messages', { value:messages, configurable:true, enumerable:true, writable:true })
      cold.delete(record)
      baselines.set(id, messages.slice())
    }).catch(error => {
      if (revision !== revisions.get(id) || signal.aborted) throw reject(409,'Conversation changed while loading')
      block(id)
      requireReadable(id)
      throw error
    }).finally(() => loading.delete(id))
    loading.set(id, reading)
    return reading
  }
  // Called only after accepting a new turn. The last user message and older
  // route receipts may still be referenced by gateway callbacks.
  async function shareSettledHistory(record: SessionRecord, transfer: (from: SessionMessage, to: SessionMessage) => void) {
    const saved = baselines.get(record.id)
    if (!saved || cold.has(record) || saved.length !== record.messages.length) return
    const messages = record.messages
    // Never delay dispatch for this optimization. A new commit, eviction or
    // replacement invalidates the captured positions, even for identical text.
    for (let pos = 0; pos < saved.length - 1; pos++) {
      if (pos % 32 === 0) {
        await setImmediate()
        if (signal.aborted || !database || baselines.get(record.id) !== saved || record.messages !== messages) return
      }
      const row = messages[pos], snapshot = saved[pos]
      if (row === snapshot || row.dshRoutes || needsRepair(row) || !isDeepStrictEqual(row,snapshot)) continue
      if (!Object.isFrozen(snapshot)) freezeHistory(snapshot)
      transfer(row,snapshot)
      messages[pos] = snapshot
    }
  }
  function release(record: SessionRecord) {
    const {id} = record
    const saved = baselines.get(id), revision = revisions.get(id)
    if (!saved || !revision || cold.has(record) || loading.has(id) || unreadable.has(id) ||
      checkpoints.pending(id) || checkpoints.preparing(id) || saved.length !== record.messages.length ||
      !matchesHistory(saved,record.messages)) return false
    makeCold({header:record, revision, count:saved.length, lastRole:saved.at(-1)?.role})
    baselines.delete(id)
    return true
  }
  async function restore(abort: AbortSignal, attach: (record: SessionRecord, changed: boolean) => boolean,
    eligible: (header: SessionHeader) => boolean = () => true) {
    signal = abort
    owner = await reserveSessions(store, signal)
    if (signal.aborted) return
    database = sessionDatabase(store)
    await migrateSessions(store, database, signal, validSessionId, eligible, block)
    let slice = performance.now()
    for (const row of database.directory()) {
      if (performance.now() - slice >= 8) { await setImmediate(); slice = performance.now() }
      if (signal.aborted) return
      const { id, revision, count, source } = row
      if (!validSessionId(id)) throw Error('Invalid session database identity')
      if (unreadable.has(id)) continue
      let record: SessionRecord, changed: boolean
      try {
        const header: unknown = JSON.parse(String(row.metadata))
        if (!validHeader(header, id) || !eligible(header) || typeof revision !== 'string' || typeof count !== 'number' ||
          !Number.isSafeInteger(count) || count < 0) throw Error('Invalid session directory')
        if (source !== null) {
          // A crash after unlink but before clearing the verified receipt.
          if (typeof source !== 'string' || !/^verified:[0-9a-f]{64}$/.test(source)) throw Error('Incomplete migration')
          database.importState(id, source, revision, null)
        }
        record = makeCold({ header, count, revision, lastRole:typeof row.last_role === 'string' ? row.last_role : undefined })
        const repair = Boolean(row.repair || record.manualHandoffs?.some(item => item.taskId))
        revisions.set(id, revision)
        if (repair) await load(record)
        changed = restoreDeliveries(record)
        changed = interruptPending(record, repair) || changed
      } catch {
        if (signal.aborted) return
        if (!unreadable.has(id)) block(id)
        continue
      }
      if (!attach(record, changed)) unreadable.add(id)
    }
  }
  function write(record: SessionRecord, history?: PreparedHistory) {
    const entry = cold.get(record)
    if (!entry) return checkpoints.write(record, history)
    requireWritable(record.id)
    // Header-only edits (e.g. an account upgrade) cannot replace unseen rows.
    entry.revision = db().commit(record.id, JSON.stringify(entry.header), entry.count, entry.lastRole, [], entry.revision)
    revisions.set(record.id, entry.revision)
  }
  async function remove(id: string) {
    requireWritable(id, true)
    await checkpoints.cancel(id)
    requireWritable(id, true)
    db().remove(id, revisions.get(id))
    removed.add(id)
    revisions.delete(id)
    baselines.delete(id)
  }
  async function close() {
    await Promise.allSettled([...loading.values(), checkpoints.drain()])
    try { database?.close() } finally { database = undefined; owner?.close(); owner = undefined }
  }
  return { ...checkpoints, restore, load, recent, shareSettledHistory, release, residentIds:() => baselines.keys(),
    committed:(id: string) => revisions.has(id), write, remove, requireReadable, close }
}
