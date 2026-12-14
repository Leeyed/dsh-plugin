import type { ChatConversationViewNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinitionInput } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HandoffSource } from '../server/handoff.mjs'

export const nativeHandoffNodeKind = 'direct-chat-handoff'
type NodeData = { seq: number; handoffId?: string; source?: HandoffSource & { id?: string } }

declare module '@deepseek-ai/dsh-client-ui-chat/client' {
  interface ChatNodeDataMap {
    [nativeHandoffNodeKind]: NodeData
  }
}

export function readNativeHandoffSource(value: unknown) {
  if (!value || typeof value !== 'object' || !('kind' in value) || value.kind !== 'direct-chat:handoff') return null
  const handoffId = 'handoffId' in value && typeof value.handoffId === 'string' ? value.handoffId : undefined
  const source = 'sourceEngine' in value && typeof value.sourceEngine === 'string' &&
    'sourceSessionId' in value && typeof value.sourceSessionId === 'string' ? {
      id: handoffId, engine: value.sourceEngine, sessionId: value.sourceSessionId,
      title: 'sourceTitle' in value && typeof value.sourceTitle === 'string' ? value.sourceTitle : undefined,
    } : undefined
  return { handoffId, source }
}

export const nativeHandoffNode = {
  kind: nativeHandoffNodeKind,
  target: 'chat',
  match(event) {
    if (event.type === 'user/message' && readNativeHandoffSource(event.data?.source)) {
      return { id: String(event.data.id), role: 'start' }
    }
    return null
  },
  start(_context, { event }): NodeData | null {
    const parsed = event.type === 'user/message' ? readNativeHandoffSource(event.data?.source) : null
    return parsed ? { seq: event.seq, ...parsed } : null
  },
  update: context => context.state,
  buildViewNode({ state, key, id }): ChatConversationViewNode | null {
    if (!state) return null
    return {
      key, kind: nativeHandoffNodeKind, id, target: 'chat', anchorSeq: state.seq,
      location: { kind: 'session' }, visibility: 'visible', groupTree: undefined, data: state,
    }
  },
} satisfies ConversationNodeDefinitionInput<NodeData | null>
