import { attachNativeHandoff, createHandoff, getHandoffContext } from './chat-api.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'
import type { createSidebarHistory } from './sidebar-history.mts'

export type HandoffContext = Awaited<ReturnType<typeof getHandoffContext>>
export type HandoffRequest = {
  sourceEngine: string; sourceSessionId: string; sourceTitle?: string; cwd?: string; targetEngine?: string; summarize?: boolean
}
type Directed = HandoffRequest & { targetEngine: string }
type Effects = {
  navigation: { selectNative(): void }
  history: Pick<ReturnType<typeof createSidebarHistory>, 'refresh'>
  statusStore: Pick<ReturnType<typeof createDirectStatusStore>, 'setNativePending' | 'refreshNativeHandoffs'>
  openNativeBlank(workspaceId: undefined, cwd: string | undefined, beforeOpen: (id: string) => void): Promise<string | undefined>
  openHandoff(source: HandoffRequest, engine: string, id: string, alreadyOpen?: boolean): void
}
type Failure = { message: string; summarizeFailed: boolean; payload: Directed }
type State = { busy: boolean; sourceKey: string; summarizing: boolean; error: Failure | null }
type SubmitOptions = { signal?: AbortSignal; attachError?: string; fallbackError?: string }

const contexts = new Map<string, HandoffContext>()
export function cachedContext(id?: string | null, initial?: HandoffContext | null) {
  if (initial && (!id || initial.id === id)) return initial
  return id ? contexts.get(id) : undefined
}

export async function loadContext(id: string, signal?: AbortSignal) {
  const context = await getHandoffContext(id, signal)
  if (context.id !== id) throw new Error('Unexpected handoff context')
  if (!signal?.aborted) contexts.set(id, context)
  return context
}

const idle: State = { busy: false, sourceKey: '', summarizing: false, error: null }

export function createInstantHandoffController({ navigation, history, statusStore, openNativeBlank, openHandoff }: Effects) {
  let state = idle
  const listeners = new Set<() => void>()
  const emit = (next: State) => {
    state = next
    for (const listener of listeners) listener()
  }

  async function submit(payload: Directed, options: SubmitOptions = {}): Promise<Failure | null> {
    const { sourceEngine, sourceSessionId, targetEngine, summarize = false } = payload
    let created = false
    let rollback: (() => void) | undefined
    try {
      const result = await createHandoff({ sourceEngine, sourceSessionId, targetEngine, summarize }, options.signal)
      created = true
      if ('session' in result) {
        const { session } = result
        if (!session?.id || session.engine !== targetEngine) throw new Error(options.fallbackError || 'Request failed')
        if (session.handoffContext?.id === result.handoffId) contexts.set(result.handoffId, session.handoffContext)
        openHandoff(payload, session.engine, session.id)
        void history.refresh()?.catch(() => {})
        return null
      }
      if (targetEngine !== 'native' || !result.handoffId || !result.source) throw new Error(options.fallbackError || 'Request failed')
      navigation.selectNative()
      void loadContext(result.handoffId).catch(() => {})
      if (result.seeded && result.targetSessionId) {
        openHandoff(payload, 'native', result.targetSessionId)
      } else {
        const targetSessionId = await openNativeBlank(undefined, result.cwd || payload.cwd, id => {
          rollback = statusStore.setNativePending(id, {
            id: result.handoffId, source: result.source, mode: result.source.mode, stats: result.stats, createdAt: Date.now(),
          })
        })
        if (!targetSessionId) throw new Error(options.attachError || 'Could not bind handoff to the new DSH session')
        await attachNativeHandoff({ handoffId: result.handoffId, targetSessionId })
        rollback = undefined
        openHandoff(payload, 'native', targetSessionId, true)
      }
      void statusStore.refreshNativeHandoffs().catch(() => {})
      return null
    } catch (error) {
      rollback?.()
      const message = (error instanceof Error && error.message) || options.fallbackError || 'Request failed'
      return { message, summarizeFailed: summarize && !created, payload }
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    submit,
    async run(payload: Directed, { forceDirect = false } = {}) {
      if (state.busy) return false
      const summarize = !forceDirect && Boolean(payload.summarize)
      emit({ busy: true, sourceKey: `${payload.sourceEngine}:${payload.sourceSessionId}`, summarizing: summarize, error: null })
      const error = await submit({ ...payload, summarize })
      emit({ ...idle, error })
      return !error
    },
    clearError() {
      if (state.error) emit({ ...state, error: null })
    },
  }
}
