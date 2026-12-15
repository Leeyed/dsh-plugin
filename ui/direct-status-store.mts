import type { createHandoffStore } from '../server/handoff-store.mjs'

type HandoffStore = ReturnType<typeof createHandoffStore>
type Pending = ReturnType<HandoffStore['listPendingNative']>[number]
type OptimisticPending = Omit<Pending, 'targetSessionId' | 'prompt'> & { prompt?: string }
type NativeHandoffs = {
  pending: Record<string, OptimisticPending & { targetSessionId: string }>
  links: ReturnType<HandoffStore['listNativeLinks']>
}
export type DirectStatus = {
  id: string; title: string; engine: string; cwd: string; updatedAt: number; error?: string
  state: 'attention' | 'running' | 'error' | 'done'
  permissions?: { id: string; title: string; detail: unknown; options: { optionId: string; name: string; kind: string }[] }[]
  elicitations?: { id: string; kind?: 'plan-review'; message?: string; mode?: string; url?: string; requestedSchema?: unknown; questionCount?: number }[]
}
type Completion = { id: string; at: number }
type StatusFrame = { sessions?: DirectStatus[]; completed?: Completion; nativeHandoffs?: NativeHandoffs; petEnabled?: boolean; nativeChatRequests?:Record<string,string> }
type Snapshot = {
  list: DirectStatus[]; byId: Map<string, DirectStatus>; lastCompleted: (Completion & { seq: number }) | null
  nativeHandoffs: NativeHandoffs; petEnabled?: boolean
  nativeChatRequests?:Record<string,string>
}

export function createDirectStatusStore() {
  const listeners = new Set<() => void>()
  let completedSeq = 0
  // Order refreshes by start time, but advance the watermark only on a successful update.
  let handoffSeq = 0
  let appliedHandoff = 0
  let snapshot: Snapshot = { list: [], byId: new Map(), lastCompleted: null, nativeHandoffs: { pending: {}, links: {} } }
  let source: EventSource | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  const publish = (list?: DirectStatus[], completed?: Completion, nativeHandoffs?: NativeHandoffs, petEnabled = snapshot.petEnabled,
    revision?: number, nativeChatRequests = snapshot.nativeChatRequests) => {
    if (nativeHandoffs && typeof nativeHandoffs === 'object') {
      if (revision !== undefined && revision < appliedHandoff) return
      appliedHandoff = revision ?? ++handoffSeq
    }
    const rows = Array.isArray(list) ? list : snapshot.list
    const lastCompleted = completed?.id
      ? { id: completed.id, at: completed.at || 0, seq: ++completedSeq }
      : snapshot.lastCompleted
    const nextNative = nativeHandoffs && typeof nativeHandoffs === 'object'
      ? {
          pending: nativeHandoffs.pending && typeof nativeHandoffs.pending === 'object' ? nativeHandoffs.pending : {},
          links: nativeHandoffs.links && typeof nativeHandoffs.links === 'object' ? nativeHandoffs.links : {},
        }
      : snapshot.nativeHandoffs
    snapshot = {
      list: rows,
      byId: new Map(rows.map(item => [item.id, item])),
      lastCompleted,
      nativeHandoffs: nextNative,
      nativeChatRequests,
      petEnabled,
    }
    for (const listener of listeners) listener()
  }
  const connect = () => {
    if (typeof EventSource !== 'function' || source) return
    const es = new EventSource('/api/direct-chat/status')
    source = es
    es.onmessage = ({ data }) => {
      try {
        if (source !== es) return
        const parsed: StatusFrame = JSON.parse(data)
        publish(parsed?.sessions, parsed?.completed, parsed?.nativeHandoffs, parsed?.petEnabled === true, undefined, parsed.nativeChatRequests ?? {})
      } catch {}
    }
    es.onerror = () => {
      if (source !== es) return
      es.close()
      source = null
      if (listeners.size && !retryTimer) {
        retryTimer = setTimeout(() => {
          retryTimer = null
          if (listeners.size) connect()
        }, 3000)
      }
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      connect()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) {
          if (retryTimer !== null) clearTimeout(retryTimer)
          retryTimer = null
          source?.close()
          source = null
        }
      }
    },
    setNativePending(sessionId: string, entry: OptimisticPending | null) {
      if (!sessionId) return
      const nextPending = { ...snapshot.nativeHandoffs.pending }
      const previous = nextPending[sessionId]
      const provisional = entry && { ...entry, targetSessionId: sessionId }
      if (provisional) nextPending[sessionId] = provisional
      else delete nextPending[sessionId]
      publish(undefined, undefined, {
        pending: nextPending,
        links: snapshot.nativeHandoffs?.links || {},
      })
      // A later stream or refresh may already have confirmed or replaced this binding.
      return () => {
        if (!provisional || snapshot.nativeHandoffs.pending[sessionId] !== provisional) return
        const pending = { ...snapshot.nativeHandoffs.pending }
        if (previous) pending[sessionId] = previous
        else delete pending[sessionId]
        publish(undefined, undefined, { ...snapshot.nativeHandoffs, pending })
      }
    },
    async refreshNativeHandoffs() {
      const revision = ++handoffSeq
      try {
        const response = await fetch('/api/direct-chat/handoff/native', { credentials: 'same-origin' })
        if (!response.ok) return
        const data: NativeHandoffs = await response.json()
        publish(undefined, undefined, data, snapshot.petEnabled, revision)
      } catch {}
    },
    ack(id?: string) {
      const isTerminalUnread = (state: DirectStatus['state']) => state === 'done' || state === 'error'
      if (id) {
        const next = snapshot.list.filter(item => !(item.id === id && isTerminalUnread(item.state)))
        if (next.length !== snapshot.list.length) publish(next)
      } else {
        const next = snapshot.list.filter(item => !isTerminalUnread(item.state))
        if (next.length !== snapshot.list.length) publish(next)
      }
      return fetch('/api/direct-chat/status/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(id ? { id } : {}),
      }).catch(() => {})
    },
  }
}
