import type { EngineEvents, EngineOption, EngineUpdate } from '../engines/types.mjs'
import type { commandExecution } from '../server/command-execution.mjs'
import type { HandoffSource, buildHandoffDisplayContext } from '../server/handoff.mjs'
import type { Account } from './engine-catalog.mts'
import type { ChatSendGrant, ChatSendRequest } from './chat-send.mts'
import { streamText } from '../shared/stream-text.mjs'

type PermissionOption = EngineEvents['permission']['options'][number]
type Permission = Pick<EngineEvents['permission'], 'toolCall'> & {
  sessionId?: string
  options?: readonly (Pick<PermissionOption, 'optionId'> & Partial<PermissionOption>)[]
}
type Option = Pick<EngineOption, 'id'> & Partial<Omit<EngineOption, 'id'>>
type Command = Extract<EngineUpdate, { sessionUpdate: 'available_commands_update' }>['availableCommands'][number]
type PlanEntry = Extract<EngineUpdate, { sessionUpdate: 'plan' }>['entries'][number]
type Usage = Extract<EngineUpdate, { sessionUpdate: 'usage_update' }>

// The host compacts tools and AGY also forwards ACP extensions and partial revisions.
export type Tool = {
  toolCallId?: string | null; title?: string | null; kind?: string | null; status?: string | null
  execution?: NonNullable<ReturnType<typeof commandExecution>>
  _meta?: { background?: boolean }
  locations?: readonly { path: string; line?: number }[]
}
type SessionUpdate = Tool & Pick<Usage, 'used' | 'size'> & {
  sessionUpdate: string
  content?: unknown
  configOptions?: unknown
  entries?: readonly PlanEntry[]
  availableCommands?: readonly (Pick<Command, 'name'> & Partial<Command>)[]
}
type UpdateParams = { sessionId?: string; update: SessionUpdate }
type ToolStep = { kind: 'tool'; tool: SessionUpdate }
type PlanStep = { kind: 'plan'; entries: readonly PlanEntry[] }
type ActivityStep = { kind: 'thought'; text: string } | ToolStep | PlanStep
export type Message = {
  activityRef?: string
  role: string; text?: string; queueItemId?: string
  phase?: string; timestamp?: number; completedAt?: number; turnUsage?: EngineEvents['turn_usage']
  thought?: string; plan?: readonly PlanEntry[]; tools?: readonly Tool[]
  attachments?: readonly { name: string; previewId?: string }[]; manualHandoff?: unknown
  dshRoutes?: readonly { provider: string; model: string; routeMode: 'converted' | 'direct'; lastHttpError?: number }[]
  steps?: readonly MessageStep[]
}
export type MessageStep = { kind: 'thought'; text: string } | { kind: 'tool'; tool: Tool } | PlanStep |
  { kind: 'question'; question: { id?: string; status?: string; message?: string; requestedSchema?: unknown; answer?: Record<string, unknown> } }
export type Capabilities = {
  refreshModels?: boolean
  commandDialogs?: readonly string[]
  image?: boolean; audio?: boolean; imageMimeTypes?: readonly string[]; cacheWriteOptional?: boolean
  readOnly?: boolean; parallel?: boolean; steer?: boolean
}
type Metrics = EngineEvents['usage'] & { turnMs?: number; tps?: number; contextEstimated?: boolean }
type Agent = EngineEvents['agent'] & { sessionId?: string; kind?: string; createdAt?: number }

export type SessionState = {
  account?: Account; canSwitchConfig?: boolean
  id?: string; parentId?: string; observedAgentStatus?: string; busy?: boolean; runStartedAt?: number; stopReason?: string
  error?: string; errorCode?: string; retry?: EngineEvents['retry'] | null
  messages?: readonly Message[]; updates?: readonly UpdateParams[]
  permissions?: readonly Permission[]; elicitations?: readonly EngineEvents['elicitation'][]
  options?: readonly Option[]; capabilities?: Capabilities; metrics?: Metrics; agents?: readonly Agent[]
  queue?: readonly { id: string }[]
  chatSend?: { request?: ChatSendRequest; grant?: ChatSendGrant }
}

export type ReviewArtifact = { name: string; path: string; updatedAt: number; pending?: boolean; title?: string; summary?: string; artifactType?: string }
export type Session = SessionState & { id: string; engine: string; cwd: string; title: string;
  createdAt?: number; updatedAt?: number; historyNotice?: string; codexLoginWarning?: boolean; engineReady?: boolean; composerReady: boolean
  forkTailIndex?: number; forkUnavailableReason?: string; reviewArtifacts?: readonly ReviewArtifact[]
  manualHandoffs?: readonly { id: string; source: { id: string; engine: string; title?: string } }[]
  handoffFrom?: HandoffSource & { id?: string; mode?: string }; pendingHandoff?: { prompt?: string }
  queuePaused?: boolean; steering?: { ids: readonly string[] } | { start: number; text: string }
  messages: readonly Message[]
  queue: readonly { id: string; text: string; clientRequestId?: string; attachments?: readonly { name: string; type: 'file' | 'audio' | 'image' }[] }[]
  handoffContext?: ReturnType<typeof buildHandoffDisplayContext>;
  options: readonly EngineOption[]; configId: string; nativeConflict: boolean; canFork: boolean; archived: boolean }

type Snapshot<T extends SessionState = SessionState> = { type: 'snapshot'; data: T }
type EventData = Pick<EngineEvents, 'elicitation' | 'elicitation_resolved'> & {
  permission: Permission
  permission_resolved: { id: string }
  retry: EngineEvents['retry'] | null
  options: readonly EngineOption[]
  capabilities: Capabilities
  bindings: Pick<Session, 'account' | 'canSwitchConfig'>
  metrics: Metrics
  agents: readonly Agent[]
  observedAgentStatus: string
  done: { stopReason?: string }
  error: { message: string; code?: unknown }
  message: { index: number; message: Message; clearActivity?: boolean }
  update: UpdateParams
}
export type SessionEvent<T extends SessionState = SessionState> = Snapshot<T> | { type: 'action_response'; action: string; data: T }
  | { [K in keyof EventData]: { type: K; data: EventData[K] } }[keyof EventData]
type Feed = SessionState | null | undefined

export function permissionId(permission: Permission) {
  return permission.toolCall.toolCallId
}

export function applySessionConfigResponse(current: Session | null, before: Session, result: Session) {
  // Even a switch back to the same selection creates a newer stream snapshot.
  if (current !== before || result.id !== before.id) return current
  return applyEvent(current, { type: 'action_response', action: 'config', data: result })
}

export function applyEvent<T extends SessionState>(session: Feed, event: Snapshot<T>):
  Omit<T, 'updates' | 'error'> & SessionState & { error: string }
export function applyEvent(session: Session, event: SessionEvent<Session>): Session
export function applyEvent(session: Session | null, event: SessionEvent<Session>): Session | null
export function applyEvent(session: SessionState, event: SessionEvent): SessionState
export function applyEvent(session: Feed, event: SessionEvent): Feed
export function applyEvent(session: Feed, event: SessionEvent): Feed {
  const { type, data } = event
  if (type === 'action_response' || type === 'snapshot') {
    // Turn and queue updates arrive in order on the session stream. The POST
    // response can arrive after that same turn has finished or its queue drained.
    if (type === 'action_response' && ['cancel', 'prompt', 'queue'].includes(event.action)) return session
    const next = {
      ...data,
      ...(type === 'action_response' && session?.observedAgentStatus && session.id === data.id && session.parentId === data.parentId
        ? { observedAgentStatus: session.observedAgentStatus } : {}),
      ...(Array.isArray(data?.updates) ? { updates: compactToolUpdates(data.updates) } : {}),
      error: typeof data?.error === 'string' ? data.error : '',
    }
    // Only snapshots can change chat-send state, including clearing it.
    if (type === 'action_response') {
      if (session?.id === data.id && session?.chatSend) next.chatSend = session.chatSend
      else delete next.chatSend
    }
    return next
  }
  if (!session) return session
  switch (type) {
    case 'retry':
      return { ...session, retry: data ?? null }
    case 'options':
      return { ...session, options: data }
    case 'capabilities':
      return { ...session, capabilities: data }
    case 'bindings':
      return { ...session, account: data.account, canSwitchConfig: data.canSwitchConfig }
    case 'metrics':
      return { ...session, metrics: data }
    case 'agents':
      return { ...session, agents: data }
    case 'observedAgentStatus':
      return { ...session, observedAgentStatus: data }
    case 'permission': {
      const id = permissionId(data)
      const permissions = (session.permissions ?? []).filter(item => permissionId(item) !== id)
      return { ...session, retry: null, permissions: [...permissions, data] }
    }
    case 'permission_resolved':
      return { ...session, permissions: (session.permissions ?? []).filter(item => permissionId(item) !== data.id) }
    case 'elicitation': {
      const elicitations = (session.elicitations ?? []).filter(item => item.id !== data.id)
      return { ...session, retry: null, elicitations: [...elicitations, data] }
    }
    case 'elicitation_resolved':
      return { ...session, elicitations: (session.elicitations ?? []).filter(item => item.id !== data.id) }
    case 'done':
      return { ...session, busy: false, runStartedAt: undefined, retry: null, permissions: [], elicitations: [], stopReason: data.stopReason }
    case 'error':
      return { ...session, busy: false, runStartedAt: undefined, retry: null, permissions: [], elicitations: [],
        error: data.message, errorCode: typeof data.code === 'string' ? data.code : undefined }
    case 'message': {
      const { index, message, clearActivity } = data
      if (!Number.isInteger(index) || index < 0) return session
      const previous = liveRows(session.messages)
      if (index > previous.length) return session
      const messages = previous.slice()
      messages[index] = message
      const updates = clearActivity ? liveRows(session.updates).filter(({ update }) =>
        ['available_commands_update', 'usage_update'].includes(update?.sessionUpdate)) : session.updates
      return { ...session, messages, updates }
    }
    case 'update': {
      const next = applyUpdate(session, data)
      const kind = data?.update?.sessionUpdate
      return next !== session && (kind === 'agent_message_chunk' || kind === 'tool_call') ? { ...next, retry: null } : next
    }
    default:
      return session
  }
}

// Metadata snapshots can be sparse, but a live transcript delta requires its base rows.
function liveRows<T>(rows: readonly T[] | undefined) {
  if (!rows) throw new TypeError('Missing session rows for live update')
  return rows
}

function toolUpdateId(update: SessionUpdate) {
  if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') return update.toolCallId
}

function compactToolUpdates(updates: readonly UpdateParams[]) {
  const compacted: UpdateParams[] = []
  const positions = new Map<string, number>()
  for (const params of updates) {
    const id = toolUpdateId(params.update)
    const index = id ? positions.get(id) : undefined
    if (index !== undefined) {
      compacted[index] = { ...params, update: { ...compacted[index].update, ...params.update } }
    } else {
      if (id) positions.set(id, compacted.length)
      compacted.push(params)
    }
  }
  return compacted
}

function applyUpdate(session: SessionState, params: UpdateParams): SessionState {
  const update = params.update
  if (!update) return session
  if (update.sessionUpdate === 'agent_message_chunk') {
    const chunk = streamText(update.content)
    if (!chunk) return session
    const messages = liveRows(session.messages).slice()
    const index = messages.length - 1
    if (messages[index]?.role === 'assistant') {
      messages[index] = { ...messages[index], text: (messages[index].text ?? '') + chunk }
    } else {
      messages.push({ role: 'assistant', text: chunk })
    }
    return { ...session, messages }
  }
  if (update.sessionUpdate === 'config_option_update') {
    return Array.isArray(update.configOptions) ? { ...session, options: update.configOptions } : session
  }
  const previous = liveRows(session.updates)
  const toolCallId = toolUpdateId(update)
  if (toolCallId) {
    const index = previous.findIndex(item => toolUpdateId(item.update) === toolCallId)
    if (index !== -1) {
      const updates = previous.slice()
      updates[index] = { ...params, update: { ...updates[index].update, ...update } }
      return { ...session, updates }
    }
  }
  return { ...session, updates: [...previous, params] }
}

export function projectActivity(updates: readonly UpdateParams[]) {
  let thought = ''
  let plan: readonly PlanEntry[] = []
  let commands: SessionUpdate['availableCommands'] = []
  let usage: SessionUpdate | undefined
  const tools = new Map<Tool['toolCallId'], SessionUpdate>()
  const steps: ActivityStep[] = []
  const toolStepById = new Map<Tool['toolCallId'], ToolStep>()
  let planStep: PlanStep | undefined
  for (const { update } of updates) {
    switch (update?.sessionUpdate) {
      case 'agent_thought_chunk': {
        const chunk = streamText(update.content)
        if (chunk !== undefined) {
          thought += chunk
          const last = steps.at(-1)
          if (last?.kind === 'thought') last.text += chunk
          else steps.push({ kind: 'thought', text: chunk })
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const { toolCallId } = update
        const nextTool = { ...tools.get(toolCallId), ...update }
        tools.set(toolCallId, nextTool)
        const existingStep = toolStepById.get(toolCallId)
        if (existingStep) existingStep.tool = nextTool
        else {
          const step: ToolStep = { kind: 'tool', tool: nextTool }
          toolStepById.set(toolCallId, step)
          steps.push(step)
        }
        break
      }
      case 'plan':
        if (!Array.isArray(update.entries)) break
        plan = update.entries
        if (!planStep && plan.length) {
          planStep = { kind: 'plan', entries: plan }
          steps.push(planStep)
        }
        if (planStep) planStep.entries = plan
        break
      case 'available_commands_update':
        commands = update.availableCommands
        break
      case 'usage_update':
        usage = update
        break
    }
  }
  const cleanSteps = steps
    .map((step): ActivityStep => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
    .filter(step => (step.kind !== 'thought' || step.text) && (step.kind !== 'plan' || step.entries.length))
  return { thought, plan, commands, usage, tools: [...tools.values()], steps: cleanSteps }
}
