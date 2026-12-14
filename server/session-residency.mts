import { cancelIdleRelease, type LiveSession } from './live-session.mjs'
import { messageCount, type createSessionStorage, type SessionRecord } from './session-storage.mjs'
import type { createTranscriptView } from './session-transcript.mjs'

const idleLimit = 2
const idleMs = 10 * 60_000
type IdleActions = {
  refresh(session: LiveSession): Promise<void>
  release(session: LiveSession): Promise<unknown> | null
  forget(id: string): void
}
export type LoadSession = (record: SessionRecord) => Promise<void> | undefined

export function createSessionResidency(sessions: ReadonlyMap<string, LiveSession>,
  storage: Pick<ReturnType<typeof createSessionStorage>, 'load' | 'residentIds' | 'release' | 'committed'>,
  view: Pick<ReturnType<typeof createTranscriptView>, 'suspend' | 'resume'>,
  inUse: (session: LiveSession) => boolean, signal: AbortSignal, idleActions?: IdleActions) {
  const readers = new Map<SessionRecord,number>()
  function occupied(s: LiveSession) {
    return readers.has(s.record) || s.clients.size || s.turn || s.starting || s.steering || s.nativeSync ||
      s.historyRepair || s.inspecting || s.executionPreviewTimer || inUse(s)
  }
  function disposable(s: LiveSession) {
    // A queue transaction can persist an import even before its first web turn.
    return !storage.committed(s.record.id) && (s.importViewOnly || (s.draft && !messageCount(s.record)))
  }
  function scheduleRelease(s: LiveSession) {
    cancelIdleRelease(s)
    const {id} = s.record
    if (!idleActions || signal.aborted || sessions.get(id) !== s || s.clients.size || (!s.adapter && !disposable(s))) return
    const {refresh,release,forget} = idleActions
    const current = () => !signal.aborted && sessions.get(id) === s && s.idleTimer === timer
    const expire = async () => {
      if (!current()) return
      // Background cascades can outlive their parent turn. Retry while busy,
      // even if no further page visits or adapter events are forthcoming.
      try { await refresh(s) } catch { if (current()) scheduleRelease(s); return }
      if (!current()) return
      if (occupied(s)) return scheduleRelease(s)
      // Keep the owner reachable until shutdown finishes: open() awaits s.closing.
      try { await release(s) } catch { return }
      if (!current()) return
      s.idleTimer = undefined
      if (!s.adapter && !occupied(s) && !s.terminals?.size && !s.terminalStarts?.size && !s.record.queue.length && disposable(s)) {
        forget(id)
      }
      trim()
    }
    const timer = s.idleTimer = setTimeout(expire,idleMs).unref()
  }
  function trim() {
    if (signal.aborted) return
    const idle: LiveSession[] = []
    for (const id of storage.residentIds()) {
      const s = sessions.get(id)
      if (!s || s.adapter || s.closing || s.terminals?.size || s.terminalStarts?.size || s.record.queue.length || occupied(s)) continue
      idle.push(s)
    }
    for (const s of idle.slice(0,-idleLimit)) {
      const rows = s.record.messages
      if (!storage.release(s.record)) continue
      view.suspend(s.record,rows)
      s.nativeMergeCheck = undefined
      s.lastText = null
    }
  }
  // Delivery can hold both source and destination across awaits. A slow request
  // must not prevent unrelated sessions from being released.
  async function reading<T>(fn: (load: LoadSession) => Promise<T>) {
    const held = new Set<SessionRecord>()
    const load: LoadSession = record => {
      if (!held.has(record)) {
        held.add(record)
        readers.set(record,(readers.get(record) ?? 0) + 1)
      }
      return storage.load(record)?.then(() => view.resume(record))
    }
    try { return await fn(load) }
    finally {
      for (const record of held) {
        const count = readers.get(record)!
        if (count === 1) {
          readers.delete(record)
          const session = sessions.get(record.id)
          if (session?.record === record) scheduleRelease(session)
        } else readers.set(record,count - 1)
      }
      held.clear()
      trim()
    }
  }
  return { trim, reading, scheduleRelease }
}
