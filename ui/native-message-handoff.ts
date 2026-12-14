import type { AssistantMessageNode, UserBeforeOwnerProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ManualHandoffSource } from './ManualHandoffMessageControls.tsx'
import { manualMessageText } from './manual-handoff.mts'

type AssistantCandidate = Pick<AssistantMessageNode, 'seq' | 'blocks' | 'interrupted'> & { messageId?: string }

export interface NativeAssistantHandoffSource {
  nativeMessage: { seq: number; messageId: string }
  role: 'assistant'
  text: string
}

export function nativeAssistantHandoffSource(candidate: AssistantCandidate): NativeAssistantHandoffSource | undefined {
  const { seq, messageId, blocks, interrupted } = candidate
  if (!messageId || messageId.length > 256 || !Number.isSafeInteger(seq) || seq < 0 || interrupted) return
  if (blocks.some(block => block.kind !== 'text' && block.kind !== 'reasoning')) return
  const text = blocks.flatMap(block => block.kind === 'text' ? [block.text] : []).join('')
  if (!manualMessageText({ role: 'assistant', text })) return
  return { nativeMessage: { seq, messageId }, role: 'assistant', text }
}

export function selectNativeHandoffOrigin({ kind, source }: UserBeforeOwnerProps): ManualHandoffSource | null {
  if (kind !== 'user' || !source || typeof source !== 'object' || !('directChatHandoff' in source)) return null
  const marker = source.directChatHandoff
  if (!marker || typeof marker !== 'object' || !('source' in marker)) return null
  const origin = marker.source
  if (!origin || typeof origin !== 'object' || !('id' in origin) || !('engine' in origin) ||
      typeof origin.id !== 'string' || !origin.id.trim() || typeof origin.engine !== 'string' || !origin.engine.trim()) return null
  const title = 'title' in origin && typeof origin.title === 'string' && origin.title.trim() ? origin.title : undefined
  return { id: origin.id, engine: origin.engine, ...(title === undefined ? {} : { title }) }
}

type ClosingTurn = {
  data: { get(key: 'turn-tail'): { closing?: { finalNode?: AssistantCandidate | null } | null } | undefined }
  end?: { data: { reason: { kind: string } } } | null
}
type HandoffSnapshot = { timeline: { turns: { values(): Iterable<ClosingTurn> } } }
const closingMessages = new WeakMap<HandoffSnapshot, Map<string, NativeAssistantHandoffSource | undefined>>()

export function selectNativeAssistantHandoff(snapshot: HandoffSnapshot, messageId: string): NativeAssistantHandoffSource | undefined {
  let messages = closingMessages.get(snapshot)
  if (!messages) {
    // The list slot receives only the message ID; index the loaded turn tails once per publication.
    messages = new Map()
    for (const turn of snapshot.timeline.turns.values()) {
      const message = turn.data.get('turn-tail')?.closing?.finalNode
      if (!message?.messageId) continue
      const reason = turn.end?.data.reason.kind
      messages.set(message.messageId, messages.has(message.messageId) || !reason ||
        reason === 'aborted' || reason === 'interrupted' ? undefined : nativeAssistantHandoffSource(message))
    }
    closingMessages.set(snapshot, messages)
  }
  return messages.get(messageId)
}

export interface NativeMessageHandoffRequest extends NativeAssistantHandoffSource {
  sourceSessionId: string
  sourceCwd: string
  requestId: string
}

export function createNativeMessageHandoffRequests() {
  let current: NativeMessageHandoffRequest | null = null
  const listeners = new Set<() => void>()
  function set(next: NativeMessageHandoffRequest | null) {
    current = next
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open(request: NativeMessageHandoffRequest) {
      if (!current) set(request)
    },
    close() { set(null) },
  }
}
