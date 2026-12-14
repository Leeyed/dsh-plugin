import { useSyncExternalStore } from 'react'
import type { AssistantActionOwnerProps, ChatViewSlotProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import { ManualHandoffModal } from './ManualHandoff.tsx'
import { ManualHandoffActionButton, ManualHandoffSourceBadge, type ManualHandoffSource, type ManualHandoffTranslate } from './ManualHandoffMessageControls.tsx'
import { canCreateRequestId, createRequestId } from './request-id.mts'
import { selectNativeAssistantHandoff, type createNativeMessageHandoffRequests } from './native-message-handoff.ts'
import type { createEngineCatalog } from './engine-catalog.mts'

type Requests = ReturnType<typeof createNativeMessageHandoffRequests>
type ActionProps = AssistantActionOwnerProps & Pick<ChatViewSlotProps,
  'sessionId' | 'useChat' | 'useSession' | 'useSessions' | 'useWorkspaces'> & {
  useAccess(action: 'session/prompt'): boolean
  requests: Requests
  t: ManualHandoffTranslate
}

export function NativeAssistantHandoffAction({
  sessionId, messageId, useChat, useSession, useSessions, useWorkspaces, useAccess, requests, t,
}: ActionProps) {
  const source = useChat(snapshot => selectNativeAssistantHandoff(snapshot, messageId))
  const writable = useAccess('session/prompt')
  const status = useSession(state => state.openState !== 'open' || state.removed || state.blank || state.subagent
    ? 'unavailable' : state.running || state.awaitingFirstTurn || state.pendingSubmissions.length > 0 ? 'busy' : 'ready')
  const sessionCwd = useSessions(state => state.byId[sessionId]?.cwd)
  const sourceCwd = useWorkspaces(state => state.archivedSessionIds.includes(sessionId) ? null :
    sessionCwd || state.items.find(workspace => workspace.sessionIds.includes(sessionId))?.path)
  if (!source || !writable || status === 'unavailable' || sourceCwd === null) return null

  const busy = status === 'busy'
  const blockedReason = busy ? t('manualHandoff.sourceBusy') : !sourceCwd ? t('manualHandoff.sourceUnavailable')
    : !canCreateRequestId() ? t('request.randomUnavailable') : undefined
  return <ManualHandoffActionButton label={t('manualHandoff.action')} blockedReason={blockedReason}
    onClick={() => {
      if (!sourceCwd || busy || !canCreateRequestId()) return
      requests.open({ ...source, sourceSessionId: sessionId, sourceCwd, requestId: createRequestId() })
    }} />
}

export function NativeMessageHandoffOrigin({ matched, t }: { matched: ManualHandoffSource; t: ManualHandoffTranslate }) {
  return <ManualHandoffSourceBadge source={matched} t={t} />
}

type WorkspaceSnapshot = Parameters<Parameters<ChatViewSlotProps['useWorkspaces']>[0]>[0]
type ModalProps = {
  requests: Requests
  engineSource: ReturnType<typeof createEngineCatalog>
  workspaceSource: { subscribe(listener: () => void): () => void; getSnapshot(): WorkspaceSnapshot }
  openDirect: (sessionId: string) => void
  onSent: () => void
  t: ManualHandoffTranslate
}

export function NativeMessageHandoffModalHost({ requests, engineSource, workspaceSource, openDirect, onSent, t }: ModalProps) {
  const request = useSyncExternalStore(requests.subscribe, requests.getSnapshot, requests.getSnapshot)
  if (!request) return null
  return <NativeMessageHandoffModal key={request.requestId} {...{ request, engineSource, workspaceSource, openDirect, onSent, t }}
    close={requests.close} />
}

function NativeMessageHandoffModal({ request, engineSource, workspaceSource, openDirect, onSent, close, t }:
  Omit<ModalProps, 'requests'> & { request: NonNullable<ReturnType<Requests['getSnapshot']>>; close: () => void }) {
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  return <ManualHandoffModal request={request} engines={engines} sourceEngine="native" sourceCwd={request.sourceCwd}
    sourceConflict={false} {...{ workspaceSource, openDirect, onSent, close, t }} />
}
