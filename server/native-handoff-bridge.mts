import type { UserMessage } from '@deepseek-ai/dsh-llm/types'
import { engineDisplayName } from './handoff.mjs'
import type { createHandoffStore } from './handoff-store.mjs'
import { reject } from './http.mjs'

type Store = Pick<ReturnType<typeof createHandoffStore>, 'listPendingNative' | 'listNativeLinks' |
  'getPendingNative' | 'setPendingNative' | 'clearPendingNative' | 'setNativeLink'>
export type NativeHandoffPayload = Parameters<Store['setPendingNative']>[1]
type StoredPending = ReturnType<Store['listPendingNative']>[number]

type HandoffMessageSource = {
  kind: 'direct-chat:handoff'
  form: 'notice'
  summary: string
  handoffId: string
  sourceEngine: string | undefined
  sourceSessionId: string | undefined
  sourceTitle: string | undefined
}

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    'direct-chat:handoff': HandoffMessageSource
  }
}

type SessionIdentity = { readonly id: string }
type StepInput = { agent?: { session?: SessionIdentity }; signal?: AbortSignal }
type HostMessage<Id extends string> = Omit<UserMessage, 'id'> & { readonly id: Id }
type StepDecision<Id extends string> = { kind: 'reject' } | {
  kind: 'enter'
  messages: HostMessage<Id>[]
  startsRequestSeries?: true
}
type StepListener<Id extends string> = (payload: StepInput, next: () => Promise<StepDecision<Id>>) => Promise<StepDecision<Id>>
type SessionListener = (session: SessionIdentity, event: { type: string; data?: unknown }) => void
type Dispose = () => void
export type NativeHandoffHost<Id extends string> = {
  on?(...args:
    | [name: 'agent/pre-step', listener: StepListener<Id>, options: { global: true; prepend: true }]
    | [name: 'session/event', listener: SessionListener, options: { global: true }]
  ): Dispose | undefined
}

const stagedLifetime = 10 * 60 * 1000
const isExpired = (payload: NativeHandoffPayload, now: number) => now - payload.createdAt > stagedLifetime

export function createNativeHandoffBridge<Id extends string>({ store, createMessageId, broadcastGlobalStatus }: {
  store: Store
  createMessageId(): Id
  broadcastGlobalStatus(): void
}) {
  const staged = new Map<string, NativeHandoffPayload>()
  const injected = new Map<string, { sessionId: string; pending: StoredPending }>()

  function nativeHandoffSnapshot() {
    const pending: Record<string, StoredPending> = {}
    for (const item of store.listPendingNative()) {
      if (item?.targetSessionId) {
        const { id, targetSessionId, source, mode, stats, prompt, createdAt } = item
        pending[targetSessionId] = { id, targetSessionId, source, mode, stats, prompt, createdAt }
      }
    }
    return { pending, links: store.listNativeLinks() }
  }

  function stage(payload: NativeHandoffPayload, now = Date.now()) {
    for (const [id, item] of staged) {
      if (isExpired(item, now)) staged.delete(id)
    }
    staged.set(payload.id, payload)
  }

  function attach(handoffId: string, targetSessionId: string) {
    const payload = staged.get(handoffId)
    if (!payload || isExpired(payload, Date.now())) {
      staged.delete(handoffId)
      throw reject(404, 'Handoff payload expired or not found')
    }
    const pending = store.setPendingNative(targetSessionId, payload)
    staged.delete(handoffId)
    broadcastGlobalStatus()
    return pending
  }

  const preStep: StepListener<Id> = async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision?.kind === 'reject' || signal?.aborted) return decision
    if (!Array.isArray(decision?.messages) || decision.messages.length === 0) return decision
    const sessionId = agent?.session?.id
    if (!sessionId) return decision
    const pending = store.getPendingNative(sessionId)
    if (!pending?.prompt) return decision
    const summary = `Handoff from ${engineDisplayName(pending.source?.engine)}${pending.source?.title ? `: ${pending.source.title}` : ''}`.slice(0, 120)
    const message = Object.freeze({
      id: createMessageId(),
      role: 'user',
      content: [{ type: 'text', text: pending.prompt }],
      source: {
        kind: 'direct-chat:handoff',
        form: 'notice',
        summary,
        handoffId: pending.id,
        sourceEngine: pending.source?.engine,
        sourceSessionId: pending.source?.sessionId,
        sourceTitle: pending.source?.title,
      },
    } satisfies HostMessage<Id>)
    injected.set(message.id, { sessionId, pending })
    return { ...decision, messages: [message, ...decision.messages] }
  }

  const sessionEvent: SessionListener = (session, event) => {
    if (event?.type !== 'user/message') return
    const data = event.data
    if (!data || typeof data !== 'object' || !('id' in data) || typeof data.id !== 'string' || !data.id) return
    const tracked = injected.get(data.id)
    if (!tracked || tracked.sessionId !== session?.id) return
    injected.delete(data.id)
    if (!store.clearPendingNative(tracked.sessionId, tracked.pending.id)) return
    if (tracked.pending?.source) store.setNativeLink(tracked.sessionId, tracked.pending.source)
    broadcastGlobalStatus()
  }

  function register(host: NativeHandoffHost<Id>) {
    const disposePreStep = typeof host.on === 'function' ? host.on('agent/pre-step', preStep, { global: true, prepend: true }) : undefined
    const disposeSessionEvent = typeof host.on === 'function' ? host.on('session/event', sessionEvent, { global: true }) : undefined
    return () => {
      disposePreStep?.()
      disposeSessionEvent?.()
      injected.clear()
      staged.clear()
    }
  }

  return { nativeHandoffSnapshot, stage, attach, register }
}
