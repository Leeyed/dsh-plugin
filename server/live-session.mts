import type { ServerResponse } from 'node:http'
import type { EngineEvents, EngineSession, EngineUpdate } from '../engines/types.mjs'
import type { RuntimeEngine } from '../registry.mjs'
import type { AcceptContinuation } from './cli-turn-session.mjs'
import type { listAgyReviewArtifacts } from './agy-artifacts.mjs'
import type { BoundAdapter } from './session-launch.mjs'
import type { BindingChange } from './session-binding-switch.mjs'
import type { AccountLaunch } from './session-profiles.mjs'
import type { QueueItem, SessionMessage, SessionRecord } from './session-storage.mjs'
import type { SessionTerminals } from './session-terminal.mjs'
import { capabilityUpdates, isPendingToolStatus, type TranscriptTool, type TranscriptUpdate } from './transcript-activity.mjs'

export type Adapter = EngineSession & BoundAdapter & {
  disconnected?: Promise<unknown>
  onContinuation?(accept: AcceptContinuation): void
  accountUsage?: RuntimeEngine['accountUsage']
  elicit?(id: string, response: { action: string; content?: unknown }): Promise<void> | void
  rename?(title: string): Promise<void> | void
  refreshCommands?(): void
  refreshModels?(signal: AbortSignal): Promise<void>
  mcpStatus?(): Promise<string | undefined> | string | undefined
  forkRecipe?: unknown
}
export type SessionView = Pick<EngineSession, 'capabilities'> & {
  commands?: Extract<EngineUpdate, { sessionUpdate: 'available_commands_update' }>['availableCommands']
  options?: SessionRecord['options']
}
export type Turn = { settling?: Promise<void>; userMessage?: SessionMessage; footerUsage?: EngineEvents['turn_usage']; steerError?: string; cancelChatSend?: () => void }
export type Steering = {
  items: Set<QueueItem>; dispatched: Promise<void>; promise: Promise<void>; cancelled?: boolean
  stopWaiting(): void
  echo?: { ids: string[] } | { text: string; start: number } | null
}
export type Elicitation = EngineEvents['elicitation'] & {
  kind?: string; message?: string; mode?: string; url?: string; planText?: string
  requestedSchema?: { properties?: Record<string, unknown> }
}
export type Preview = { message: SessionMessage } | { update: TranscriptUpdate }
export type InitialRecord = Omit<SessionRecord, 'queue'> & { queue?: QueueItem[] }

// This state belongs to one attachment of a record, never to the on-disk conversation.
export type LiveSession = SessionTerminals & {
  record: SessionRecord; draft: boolean; draftGroupId?: string; clients: Set<ServerResponse>
  adapter: Adapter | null; adapterLaunch?: AccountLaunch; opening: Promise<Adapter> | null; closing: Promise<unknown> | null
  openError?: string; openErrorCode?: string; busy: boolean; bindingChange: BindingChange | null; configuring?: 'cli' | 'dsh'
  askingSideQuestion?: boolean
  unconfirmedOptions?: Adapter
  cancelling?: Promise<void> | null; forking?: boolean; queuePaused: boolean; steering?: Steering | null
  starting?: { item?: QueueItem; cancelled: boolean } | null; turn?: Turn | null; turnStartedAt?: number | null
  startedAt?: number | null; waitStartedAt?: number | null; waitMs?: number; turnHasUsage?: boolean
  lastText: SessionMessage | null; lastMessageId?: string; afterActivity?: boolean; retryNotice?: EngineEvents['retry'] | null
  permissions: Map<string, EngineEvents['permission']>; elicitations: Map<string, Elicitation>; pendingTools?: Set<string>
  backgroundTools?: Set<string>
  updates: { update: TranscriptUpdate }[]; executionPreviews?: Map<string, Preview>
  idleTimer?: NodeJS.Timeout; executionPreviewTimer?: NodeJS.Timeout; indexTimer?: NodeJS.Timeout
  unreadError?: boolean; unreadDone?: boolean; codexLoginWarning: boolean; view?: SessionView
  inspecting?: { controller: AbortController; done: Promise<void> }
  reviewArtifacts?: (ReturnType<typeof listAgyReviewArtifacts>[number] & { pending: boolean })[]
  importViewOnly: boolean; nativeConflict?: boolean; nativeReadUnavailable?: boolean; nativeSync?: Promise<boolean> | null
  nativeMergeCheck?: { revision: string; account?: string; web: SessionMessage[]; length: number; updatedAt: number; fileBacked: boolean }
  nativeCursor?: { account?: string; position: import('./native-continuation.mjs').NativeCursor }
  importedTranscriptRevision?: string; metricsSourceModified?: number
  historyRepair?: Promise<void>
}

export function createLiveSession(record: InitialRecord, draft = false): LiveSession {
  const capabilities = capabilityUpdates(record.capabilities)
  const queue = record.queue ?? []
  return {
    record: Object.assign(record, { capabilities, queue }), draft, clients: new Set(), permissions: new Map(),
    elicitations: new Map(), updates: [...capabilities], busy: false, queuePaused: Boolean(queue.length), lastText: null,
    adapter: null, opening: null, closing: null, bindingChange: null, codexLoginWarning: false, importViewOnly: false,
  }
}

export const hasPendingTools = (session: LiveSession) => Boolean(session.pendingTools?.size || session.backgroundTools?.size)

export function cancelIdleRelease(session: Pick<LiveSession,'idleTimer'>) {
  clearTimeout(session.idleTimer)
  // Also invalidate an expired timer waiting for agent refresh or shutdown.
  session.idleTimer = undefined
}

export function interruptBackgroundTools(session: LiveSession) {
  const ids = session.backgroundTools
  if (!ids?.size) return
  const pending = (tool: TranscriptTool) => typeof tool?.toolCallId === 'string' && ids.has(tool.toolCallId) && isPendingToolStatus(tool.status)
  for (const [pos,row] of session.record.messages.entries()) {
    if (!row.tools?.some(pending)) continue
    const target = Object.isFrozen(row) ? (session.record.messages[pos] = {...row}) : row
    target.tools = row.tools.map(tool => pending(tool) ? { ...tool, status:'interrupted' } : tool)
    target.steps = row.steps?.map(step => step?.kind === 'tool' && pending(step.tool)
      ? { ...step, tool:{ ...step.tool, status:'interrupted' } } : step)
  }
  ids.clear()
}

export function syncTurnWait(session: LiveSession) {
  if (session.startedAt == null) return
  const waiting = session.permissions.size > 0 || session.elicitations.size > 0 || Boolean(session.pendingTools?.size)
  if (waiting && session.waitStartedAt == null) {
    session.waitStartedAt = performance.now()
  } else if (!waiting && session.waitStartedAt != null) {
    session.waitMs = (session.waitMs || 0) + (performance.now() - session.waitStartedAt)
    session.waitStartedAt = null
  }
}
