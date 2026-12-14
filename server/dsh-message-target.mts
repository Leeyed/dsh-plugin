import { randomUUID } from 'node:crypto'

type Header = { id: string; cwd?: string; origin?: string }
type Event = { seq: number; type: string; data: unknown }
type Session = { id: string; header: Header; ownEvents(): readonly Event[] }
type Source = { id: string; engine: string; title?: string }
type Marker = { targetSessionId: string; digest: string; source: Source }
type Message = {
  id: string
  role: 'user'
  content: readonly { type: 'text'; text: string }[]
  source: { kind: 'user'; rpcId: string; directChatHandoff: Marker }
}
type Agent = {
  id: string
  session: Session
  inbox: { nextTurn: readonly unknown[]; nextStep: readonly unknown[] }
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  followup(message: Message): void
}
type Context = {
  sessionController?: { resolveAgent(id: string): Promise<{ agent: Agent } | { error: unknown }> }
  agents?: { get(id: string): Agent | undefined; turnBoundaryOf(session: Session): { lastTurn: number } }
  sessions?: { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> }
  workspaceRegistry?: { archivedSessionIds: readonly string[] }
  sessionPersistence?: {
    stat(id: string, options: { signal?: AbortSignal | undefined }): Promise<{ header: Header; formatStatus?: string } | undefined>
    open(id: string, access: 'read', options?: { signal?: AbortSignal | undefined }): Promise<{
      inheritedEventCount: number
      read(offset?: number, length?: number, options?: { signal?: AbortSignal | undefined }): Promise<{ events: readonly Event[] }>
      close(): Promise<void>
    }>
  }
}
type Input = {
  targetSessionId: string
  targetCwd: string
  requestId: string
  digest: string
  text: string
  source: Source & { cwd?: string }
  /** Check the verified source and plugin-owned destination state. May run twice; do not mutate state. */
  checkSource(): void
  /** Synchronously reserve requestId + digest + destination in the caller's durable store, or throw. */
  beforeInsert(): void
  /** An existing caller reservation permits receipt recovery, never another insertion. */
  reconcileOnly?: boolean
  signal?: AbortSignal
}
type Receipt = { seq: number; deliveryId: string }

const reject = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code })
const busy = () => reject(409, 'handoff_target_busy', 'The native destination is busy. Message not sent.')
const conflict = () => reject(409, 'handoff_request_conflict', 'This request was already used for another message.')
const unavailable = () => reject(503, 'handoff_native_unavailable', 'Native message delivery is unavailable.')
const uncertain = () => reject(503, 'handoff_delivery_uncertain', 'Native message delivery could not be confirmed. Reconcile this request before resending.')
const aborted = () => reject(499, 'handoff_cancelled', 'Message delivery was cancelled before submission.')
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined

function findReceipt(events: readonly Event[], input: Input): Receipt | undefined {
  let receipt: Receipt | undefined
  for (const event of events) {
    if (event.type !== 'agent/inbox/spliced') continue
    const inserted: unknown = record(event.data)?.inserted
    if (!Array.isArray(inserted)) continue
    for (const value of inserted as readonly unknown[]) {
      const message = record(value)
      const source = record(message?.source)
      if (source?.rpcId !== input.requestId) continue
      const marker = record(source.directChatHandoff)
      const original = record(marker?.source)
      const content: unknown = message?.content
      const part = Array.isArray(content) && content.length === 1 ? record(content[0]) : undefined
      if (source.kind !== 'user' || marker?.targetSessionId !== input.targetSessionId || marker.digest !== input.digest ||
          original?.id !== input.source.id || original.engine !== input.source.engine || message?.role !== 'user' ||
          part?.type !== 'text' || part.text !== input.text || typeof message.id !== 'string' || !message.id ||
          (receipt && receipt.deliveryId !== message.id)) throw conflict()
      receipt ??= { seq: event.seq, deliveryId: message.id }
    }
  }
  return receipt
}

// Use the persisted turn boundaries and inbox lengths without waking a cold Agent.
function inspectColdWork(events: readonly Event[]): { busy: boolean; blank: boolean } {
  const lengths = { 'next-turn': 0, 'next-step': 0 }
  let blank = true
  let openTurn = false
  for (const event of events) {
    if (event.type === 'turn/start') { blank = false; openTurn = true }
    if (event.type === 'turn/end') openTurn = false
    if (event.type !== 'agent/inbox/spliced') continue
    const data = record(event.data)
    const target = data?.target
    const start = data?.start
    const removed = data?.removedCount === undefined ? 0 : data.removedCount
    if ((target !== 'next-turn' && target !== 'next-step') || typeof start !== 'number' ||
        !Number.isSafeInteger(start) || start < 0 || start > lengths[target] || typeof removed !== 'number' ||
        !Number.isSafeInteger(removed) || removed < 0 || removed > lengths[target] - start || !Array.isArray(data?.inserted)) {
      throw unavailable()
    }
    lengths[target] += data.inserted.length - removed
  }
  return { blank, busy: openTurn || lengths['next-turn'] > 0 || lengths['next-step'] > 0 }
}

function callSync(callback: () => unknown): void {
  const result = callback()
  if (result === undefined) return
  if (typeof record(result)?.then === 'function') void Promise.resolve(result).catch(() => {})
  throw unavailable()
}

/** Owner-only adapter. The caller must check its global request binding on entry, including on replay. */
export async function deliverDshMessage(ctx: Context, input: Input): Promise<{ sessionId: string; engine: 'native'; deliveryId: string }> {
  const { targetSessionId: id, targetCwd, text, requestId, digest, source, checkSource, beforeInsert, reconcileOnly, signal } = input
  if (typeof id !== 'string' || !/^[a-z\d][a-z\d_.-]{0,199}$/i.test(id) ||
      typeof targetCwd !== 'string' || !targetCwd.trim() ||
      typeof requestId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(requestId) ||
      typeof digest !== 'string' || !/^[\da-f]{64}$/.test(digest) ||
      typeof text !== 'string' || !text.trim() || /^\s*\/[\w:-]+(?:\s|$)/u.test(text) ||
      text.trimStart().startsWith('<conversation_handoff>') || /^Attached files \(local paths\):\n/m.test(text) ||
      typeof source?.id !== 'string' || !source.id || typeof source.engine !== 'string' || !source.engine ||
      source.engine === 'native' || (source.title !== undefined && typeof source.title !== 'string') ||
      (reconcileOnly !== undefined && typeof reconcileOnly !== 'boolean') ||
      typeof checkSource !== 'function' || typeof beforeInsert !== 'function') {
    throw reject(400, 'handoff_invalid', 'Expected an ordinary text message and an existing native destination.')
  }
  const { sessionController, agents, sessions, workspaceRegistry, sessionPersistence } = ctx
  if (typeof sessionController?.resolveAgent !== 'function' || typeof agents?.get !== 'function' ||
      typeof agents.turnBoundaryOf !== 'function' || typeof sessions?.get !== 'function' || typeof sessions.flush !== 'function' ||
      !Array.isArray(workspaceRegistry?.archivedSessionIds) || typeof sessionPersistence?.stat !== 'function' ||
      typeof sessionPersistence.open !== 'function') throw unavailable()

  const checkAbort = () => { if (signal?.aborted) throw aborted() }
  const checkAvailable = (blank: boolean) => {
    if (workspaceRegistry.archivedSessionIds.includes(id) || blank) {
      throw reject(409, 'handoff_target_conflict', 'The native destination is archived or blank.')
    }
  }
  const checkHeader = (header: Header) => {
    if (header.id !== id || header.cwd !== targetCwd || header.origin === 'subagent') {
      throw reject(409, 'handoff_target_conflict', 'The native destination is not an ordinary session in the selected workspace.')
    }
  }
  try {
    checkAbort()
    const stored = await sessionPersistence.stat(id, { signal })
    checkAbort()
    if (!stored) throw reconcileOnly ? uncertain() : reject(404, 'handoff_target_not_found', 'Native destination not found.')
    checkHeader(stored.header)
    if (stored.formatStatus === 'migration-required') throw unavailable()
    let agent = agents.get(id)
    if (!agent) {
      const handle = await sessionPersistence.open(id, 'read', { signal })
      let events: readonly Event[]
      let ownStart: number
      try {
        ownStart = handle.inheritedEventCount
        events = (await handle.read(undefined, undefined, { signal })).events
      } finally { await handle.close() }
      checkAbort()
      if (!Number.isSafeInteger(ownStart) || ownStart < 0 || ownStart > events.length) throw unavailable()
      // An original insertion read from persistence already proves admission.
      const persistedReceipt = findReceipt(events.slice(ownStart), input)
      if (persistedReceipt) return { sessionId: id, engine: 'native', deliveryId: persistedReceipt.deliveryId }
      agent = agents.get(id)
      if (!agent) {
        if (reconcileOnly) throw uncertain()
        const cold = inspectColdWork(events)
        checkAvailable(cold.blank)
        if (cold.busy) throw busy()
        callSync(checkSource)
        checkAbort()
        const resolved = await sessionController.resolveAgent(id)
        checkAbort()
        if ('error' in resolved) {
          const code = record(resolved.error)?.code
          if (code === 'session/not-found') throw reject(404, 'handoff_target_not_found', 'Native destination not found.')
          if (code === 'session/agent-busy' || code === 'session/writer-held') throw busy()
          throw unavailable()
        }
        agent = resolved.agent
      }
    }
    const target = agent
    const session = target.session
    if (typeof session.ownEvents !== 'function' || typeof target.runMaintenance !== 'function' ||
        typeof target.followup !== 'function') throw unavailable()
    checkHeader(session.header)
    const checkLive = () => {
      if (target.id !== id || session.id !== id || agents.get(id) !== target || sessions.get(id) !== session) throw busy()
    }
    checkLive()

    let receipt = findReceipt(session.ownEvents(), input)
    if (!receipt) {
      if (reconcileOnly) throw uncertain()
      let admission: Promise<Receipt>
      try {
        admission = target.runMaintenance(async () => {
          checkAbort()
          checkLive()
          const replay = findReceipt(session.ownEvents(), input)
          if (replay) return replay
          if (target.inbox.nextTurn.length || target.inbox.nextStep.length) throw busy()
          checkAvailable(agents.turnBoundaryOf(session).lastTurn === 0)
          const message: Message = {
            id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
            source: { kind: 'user', rpcId: requestId, directChatHandoff: {
              targetSessionId: id, digest, source: { id: source.id, engine: source.engine, ...(source.title !== undefined ? { title: source.title } : {}) },
            } },
          }
          callSync(checkSource)
          checkAbort()
          callSync(beforeInsert)
          // A failure after this boundary may still have inserted the message.
          try {
            target.followup(message)
            const inserted = findReceipt(session.ownEvents(), input)
            if (!inserted || inserted.deliveryId !== message.id) throw uncertain()
            return inserted
          } catch { throw uncertain() }
        })
      } catch { throw busy() }
      receipt = await admission
    }

    // flush() can report a mounted listener even when there is no writer for this Session.
    try {
      if (!await sessions.flush(session)) throw uncertain()
      const handle = await sessionPersistence.open(id, 'read')
      try {
        const storedReceipt = findReceipt((await handle.read(receipt.seq, 1)).events, input)
        if (storedReceipt?.seq !== receipt.seq || storedReceipt.deliveryId !== receipt.deliveryId) throw uncertain()
      } finally { await handle.close() }
    } catch { throw uncertain() }
    return { sessionId: id, engine: 'native', deliveryId: receipt.deliveryId }
  } catch (error) {
    const failure = record(error)
    if (typeof failure?.status === 'number') throw error
    if (signal?.aborted) throw aborted()
    throw unavailable()
  }
}
