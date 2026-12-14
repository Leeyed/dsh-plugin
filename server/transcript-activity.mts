import { isDeepStrictEqual } from 'node:util'
import type { EngineEvents, EngineUpdate } from '../engines/types.mjs'
import { streamText } from '../shared/stream-text.mjs'
import { commandExecution, completeExecution } from './command-execution.mjs'
import { historyQuestion } from './question-history.mjs'
import type { attachmentFilename } from './session-attachments.mjs'
import { toolDiffs, toolErrorText, toolLocations, toolRead, toolSearch } from './tool-preview.mjs'

type PlanEntry = Extract<EngineUpdate, { sessionUpdate: 'plan' }>['entries'][number]
export type TranscriptPlanEntry = Omit<PlanEntry, 'status'> & { status: string }

type ToolFields = {
  sessionUpdate?: string | null
  // Native transcript readers preserve legacy IDs and titles without coercion.
  toolCallId?: unknown
  title?: unknown
  kind?: string | null
  status?: string | null
}

export type TranscriptTool = ToolFields & {
  locations?: readonly { path?: unknown; uri?: unknown; line?: unknown }[]
  execution?: ReturnType<typeof commandExecution>
  diffs?: ReturnType<typeof toolDiffs>
  read?: ReturnType<typeof toolRead>
  search?: ReturnType<typeof toolSearch>
  error?: ReturnType<typeof toolErrorText>
}

type ToolInput = ToolFields & Partial<Record<'locations' | 'execution' | 'diffs' | 'read' | 'search' | 'error', unknown>>
type ActivityStep =
  | { kind: 'thought'; text: string }
  | { kind: 'tool'; tool: TranscriptTool }
  | { kind: 'plan'; entries: readonly TranscriptPlanEntry[] }
type ToolStep = Extract<ActivityStep, { kind: 'tool' }>

export type TranscriptStep = ActivityStep | { kind: 'question'; question: {
  id: string
  status: string
  message?: string
  mode?: string
  url?: string
  kind?: string
  planText?: string
  requestedSchema?: unknown
  answer?: Record<string, unknown>
} }

type HistoryMessage = EngineEvents['history']['messages'][number]
export interface TranscriptMessage extends HistoryMessage {
  interrupted?: boolean
  branchUnavailable?: boolean
  phase?: 'commentary' | 'final_answer' | null
  completedAt?: number
  thought?: string
  tools?: TranscriptTool[]
  plan?: readonly TranscriptPlanEntry[]
  steps?: TranscriptStep[]
  attachments?: readonly (Parameters<typeof attachmentFilename>[0] & { bytes?: number })[]
  turnUsage?: EngineEvents['turn_usage']
}

type UpdateHeader = { sessionUpdate?: string | null }
type UpdateEnvelope<T extends UpdateHeader> = { update?: T | null }
export type TranscriptUpdate = ToolInput & {
  content?: unknown
  entries?: readonly TranscriptPlanEntry[] | null
}

export function forkTailIndex(messages: readonly TranscriptMessage[]): number | undefined {
  const unsettled = (status: unknown) => status === 'pending' || status === 'in_progress' || status === 'interrupted' || status === 'cancelled'
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i]
    if (row?.role !== 'assistant' || row.interrupted || row.branchUnavailable || typeof row.text !== 'string' ||
        row.tools?.some(tool => unsettled(tool?.status)) || row.plan?.some(item => unsettled(item?.status)) ||
        row.steps?.some(step => step && typeof step === 'object' && (
          ('tool' in step && unsettled(step.tool?.status)) || ('question' in step && unsettled(step.question?.status))))) return
    if (row.text.trim()) {
      if (row.phase === 'final_answer' || (row.phase == null &&
          (i === messages.length - 1 || Number.isSafeInteger(row.completedAt)))) return i
      return
    }
    // Only settled display activity can follow the reply. Never cross a user or text row.
    if ((row.phase != null && row.phase !== 'commentary') || row.attachments?.length ||
        !((typeof row.thought === 'string' && row.thought.trim()) || row.tools?.length || row.plan?.length || row.steps?.length)) return
  }
}

export const activeTask = (status: unknown) => status === 'queued' || status === 'running' || status === 'waiting'
export const transcriptVersion = (engine: string) => engine === 'agy' || engine === 'codex' ? 11 : engine === 'claude' ? 10 : 9
export const isPendingToolStatus = (status: unknown) => status === 'in_progress' || status === 'pending'

export function capabilityUpdates<T extends UpdateEnvelope<UpdateHeader> | null | undefined>(list: readonly T[] | null | undefined): T[] {
  const items: readonly T[] = Array.isArray(list) ? list : []
  return items.filter(item => item?.update?.sessionUpdate === 'available_commands_update' || item?.update?.sessionUpdate === 'usage_update')
}

export function hasDisplayActivity(update: Pick<TranscriptUpdate, 'sessionUpdate' | 'toolCallId' | 'content'> & { entries?: unknown }) {
  if (update.sessionUpdate === 'agent_thought_chunk') return Boolean(streamText(update.content)?.trim())
  return ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && Boolean(update.toolCallId)) ||
    (update.sessionUpdate === 'plan' && Array.isArray(update.entries) && update.entries.length > 0)
}

export function compactTool<T extends ToolInput & { toolCallId: unknown }>(tool: T): TranscriptTool & { toolCallId: T['toolCallId'] }
export function compactTool<T extends ToolInput>(tool: T): TranscriptTool
export function compactTool<T extends null | undefined>(tool: T): T
export function compactTool(tool: ToolInput | null | undefined): TranscriptTool | null | undefined
export function compactTool(tool: ToolInput | null | undefined): TranscriptTool | null | undefined {
  if (!tool || typeof tool !== 'object') return tool
  const locations = toolLocations(tool.locations)
  const execution = commandExecution(tool.execution)
  const diffs = toolDiffs(tool.diffs)
  const read = toolRead(tool.read)
  const search = toolSearch(tool.search)
  const error = toolErrorText(tool.error)
  return {
    ...(tool.sessionUpdate ? { sessionUpdate: tool.sessionUpdate } : {}),
    toolCallId: tool.toolCallId,
    ...(tool.title !== undefined ? { title: tool.title } : {}),
    ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
    ...(tool.status !== undefined ? { status: tool.status } : {}),
    ...(locations.length ? { locations } : {}),
    ...(execution ? { execution } : {}),
    ...(diffs ? { diffs } : {}),
    ...(read ? { read } : {}),
    ...(search ? { search } : {}),
    ...(error ? { error } : {}),
  }
}

type CompactedMessage<T extends TranscriptMessage> = T extends TranscriptMessage
  ? Omit<T, 'tools' | 'steps'> & Pick<TranscriptMessage, 'tools' | 'steps'> : never

export function compactMessages<T extends readonly TranscriptMessage[]>(messages: T): CompactedMessage<T[number]>[]
export function compactMessages(messages: readonly TranscriptMessage[]): TranscriptMessage[] {
  return messages.map(message => {
    const tools = message?.tools?.length ? message.tools.map(tool => compactTool(tool)) : undefined
    const steps = Array.isArray(message?.steps) && message.steps.length
      ? message.steps.map<TranscriptStep>(step => {
        if (step?.kind === 'tool') return { kind:'tool', tool:compactTool(step.tool) }
        if (step?.kind === 'question') return { kind:'question', question:historyQuestion(step.question) }
        return step
      })
      : undefined
    if (tools && steps) {
      // JSON parsing allocates duplicate output strings for the two views. Reuse only the
      // immutable fields of an identical execution; steps may be repaired independently.
      const executions = new Map(tools.filter(tool => tool?.execution).map(tool => [tool.toolCallId, tool.execution]))
      for (const step of steps) {
        if (step?.kind !== 'tool' || !step.tool?.execution) continue
        const match = executions.get(step.tool.toolCallId)
        if (match && isDeepStrictEqual(match, step.tool.execution)) step.tool.execution = { ...match }
      }
    }
    // Activity refs use row identity. An adapter may return the same object on a later import.
    return (tools || steps || message?.thought || message?.plan?.length)
      ? { ...message, ...(tools ? { tools } : {}), ...(steps ? { steps } : {}) } : message
  })
}

// Repair only an adjacent inversion whose user input and answer are unique in the native log.
export function restoreAgySteeringOrder(messages: TranscriptMessage[], native: readonly TranscriptMessage[]): void {
  const positions = new Map<string, number>()
  for (const [index, row] of native.entries()) {
    if (!row.text) continue
    const key = row.role + '\n' + row.text.trim()
    positions.set(key, positions.has(key) ? -1 : index)
  }
  for (let i = 1; i + 1 < messages.length; i++) {
    const [previous, answer, input] = messages.slice(i - 1, i + 2)
    if (previous.role !== 'user' || answer.role !== 'assistant' || input.role !== 'user' || !answer.text || !input.text) continue
    const pos = positions.get('user\n' + input.text.trim())
    if (pos === undefined || pos <= 0 || positions.get('assistant\n' + answer.text.trim()) !== pos + 1) continue
    const activity = native[pos - 1]
    const hasActivity = activity.role === 'assistant' && !activity.text
    const preceding = native[pos - (hasActivity ? 2 : 1)]
    if (preceding?.role !== 'user' || preceding.text.trim() !== previous.text.trim()) continue
    messages.splice(i, 2, ...(hasActivity ? [activity] : []), input, { ...answer, ...native[pos + 1] })
    i += hasActivity ? 2 : 1
  }
}

function turnsByText(messages: readonly TranscriptMessage[]) {
  const turns = new Map<string, TranscriptMessage[] | undefined>()
  let turn: TranscriptMessage[] = []
  const addTurn = () => {
    if (!turn.length) return
    const text = turn.filter(message => message.role === 'user' || message.text)
    const key = JSON.stringify(text.map(({ role, text }) => [role, text.trim()]))
    turns.set(key, turns.has(key) ? undefined : turn)
  }
  for (const message of messages) {
    if (message.role === 'user') {
      addTurn()
      turn = [message]
    } else if (turn.length) {
      turn.push(message)
    }
  }
  addTurn()
  return turns
}

export function restoreImportedCodexToolOrder(saved: readonly TranscriptMessage[], native: readonly TranscriptMessage[]): void {
  const nativeTurns = turnsByText(native)
  for (const [key, savedTurn] of turnsByText(saved)) {
    const nativeTurn = nativeTurns.get(key)
    if (!savedTurn || !nativeTurn) continue
    const turn = savedTurn.filter(message => message.role === 'user' || message.text)
    const source = nativeTurn.filter(message => message.role === 'user' || message.text)
    // Match existing tool IDs inside a uniquely identified turn and keep the saved tool metadata.
    for (let index = 1; index < turn.length - 1; index++) {
      const progress = turn[index]
      const next = turn[index + 1]
      if (progress.phase !== 'commentary' || !progress.tools?.length) continue
      const nextIds = new Set(source[index + 1].tools?.map(tool => tool.toolCallId))
      const nextTools = new Set(next.tools?.map(tool => tool.toolCallId))
      const moved = progress.tools.filter(tool => nextIds.has(tool.toolCallId) && !nextTools.has(tool.toolCallId))
      if (!moved.length) continue
      const movedIds = new Set(moved.map(tool => tool.toolCallId))
      const previousTools = progress.tools.filter(tool => !movedIds.has(tool.toolCallId))
      const previousSteps = progress.steps?.filter(step => step?.kind !== 'tool' || !movedIds.has(step.tool?.toolCallId))
      if (previousTools.length) progress.tools = previousTools
      else delete progress.tools
      if (previousSteps?.length) progress.steps = previousSteps
      else delete progress.steps
      let nextSteps = next.steps
      if (!nextSteps) {
        nextSteps = []
        if (next.thought) nextSteps.push({ kind: 'thought', text: next.thought })
        if (next.plan?.length) nextSteps.push({ kind: 'plan', entries: next.plan })
        for (const tool of next.tools ?? []) nextSteps.push({ kind: 'tool', tool })
      }
      next.tools = [...moved, ...(next.tools ?? [])]
      next.steps = [...moved.map<ToolStep>(tool => ({ kind: 'tool', tool })), ...nextSteps]
    }
  }
}

export function restoreCommandExecutions(saved: readonly TranscriptMessage[], native: readonly TranscriptMessage[], engine: string): void {
  const stepTools = (message: TranscriptMessage) => message.steps?.filter(step => step?.kind === 'tool').map(step => step.tool) ?? []
  const tools = (message: TranscriptMessage) => message.tools?.length ? message.tools : stepTools(message)
  const indexed = (messages: readonly TranscriptMessage[], keyFor: (tool: TranscriptTool) => unknown = tool => tool.toolCallId, getTools = tools) => {
    const index = new Map<unknown, TranscriptTool | undefined>()
    for (const message of messages) {
      for (const tool of getTools(message)) {
        const key = tool && keyFor(tool)
        if (key) index.set(key, index.has(key) ? undefined : tool)
      }
    }
    return index
  }
  const synthetic = (tool: TranscriptTool) => /^tool-\d+$/.test(`${tool.toolCallId}`)
  const agyCommand = (tool: TranscriptTool) => tool.kind === 'execute' ? tool.execution?.command : undefined
  const agySavedCommand = (tool: TranscriptTool) => tool.kind === 'execute' && tool.sessionUpdate && !synthetic(tool)
    ? tool.execution?.command ?? tool.title : undefined
  const savedById = indexed(saved)
  const nativeById = indexed(native)
  const enrich = (tool: TranscriptTool, source: TranscriptTool | undefined) => {
    if (!source?.execution) return tool
    const execution = commandExecution(completeExecution(source.execution, tool.execution))
    const status = Number.isSafeInteger(source.execution.exitCode) &&
      (source.status === 'completed' || source.status === 'failed') && (isPendingToolStatus(tool.status) || !tool.status)
      ? source.status : tool.status
    if (status === tool.status && isDeepStrictEqual(execution, tool.execution)) return tool
    return compactTool({ ...tool, execution, status })
  }
  const addExecution = (message: TranscriptMessage, findNative: (tool: TranscriptTool) => TranscriptTool | undefined) => {
    const matched = new Map<unknown, TranscriptTool>()
    for (const tool of tools(message)) {
      if (!tool?.toolCallId) continue
      const source = findNative(tool)
      if (source?.execution) matched.set(tool.toolCallId, source)
    }
    if (!matched.size) return
    if (message.tools) {
      const previous = message.tools
      const next = previous.map(tool => enrich(tool, matched.get(tool?.toolCallId)))
      if (next.some((tool, index) => tool !== previous[index])) message.tools = next
    }
    if (message.steps) {
      const previous = message.steps
      const uniqueSteps = indexed([message], undefined, stepTools)
      const next = previous.map(step => {
        if (step?.kind !== 'tool' || !step.tool || uniqueSteps.get(step.tool.toolCallId) !== step.tool) return step
        const tool = enrich(step.tool, matched.get(step.tool.toolCallId))
        return tool === step.tool ? step : { ...step, tool }
      })
      if (next.some((step, index) => step !== previous[index])) message.steps = next
    }
  }
  for (const message of saved) {
    addExecution(message, tool => !synthetic(tool) && savedById.get(tool.toolCallId) === tool ? nativeById.get(tool.toolCallId) : undefined)
  }
  const nativeTurns = turnsByText(native)
  for (const [key, turn] of turnsByText(saved)) {
    const nativeTurn = nativeTurns.get(key)
    if (!turn || !nativeTurn) continue
    const source = indexed(nativeTurn)
    const savedInTurn = indexed(turn)
    const nativeCommands = engine === 'agy' ? indexed(nativeTurn, agyCommand) : undefined
    const savedCommands = nativeCommands ? indexed(turn, agySavedCommand) : undefined
    for (const message of turn) {
      addExecution(message, tool => {
        if (savedInTurn.get(tool.toolCallId) !== tool) return
        if (synthetic(tool)) {
          const match = source.get(tool.toolCallId)
          if (match?.title === tool.title && match?.kind === tool.kind) return match
        } else if (savedCommands && nativeCommands && !nativeById.has(tool.toolCallId)) {
          const command = agySavedCommand(tool)
          if (savedCommands.get(command) !== tool) return
          const match = nativeCommands.get(command)
          // Command-only matching must not take a result from an ID match.
          if (match && source.get(match.toolCallId) === match &&
              !(synthetic(match) ? savedInTurn : savedById).has(match.toolCallId)) return match
        }
      })
    }
  }
}

export function foldTurnActivity(updates: readonly UpdateEnvelope<TranscriptUpdate>[] | null | undefined) {
  let thought = ''
  let plan: readonly TranscriptPlanEntry[] = []
  const tools = new Map<unknown, TranscriptTool>()
  const steps: ActivityStep[] = []
  const toolStepById = new Map<unknown, ToolStep>()
  let planStep: Extract<ActivityStep, { kind: 'plan' }> | undefined
  const items: readonly UpdateEnvelope<TranscriptUpdate>[] = Array.isArray(updates) ? updates : []
  for (const { update } of items) {
    if (update?.sessionUpdate === 'agent_thought_chunk') {
      const chunk = streamText(update.content)
      if (chunk === undefined) continue
      thought += chunk
      const last = steps.at(-1)
      if (last?.kind === 'thought') last.text += chunk
      else steps.push({ kind: 'thought', text: chunk })
    } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      const nextTool = compactTool({ ...tools.get(update.toolCallId), ...update })
      tools.set(update.toolCallId, nextTool)
      const existingStep = toolStepById.get(update.toolCallId)
      if (existingStep) existingStep.tool = nextTool
      else {
        const step: ToolStep = { kind: 'tool', tool: nextTool }
        toolStepById.set(update.toolCallId, step)
        steps.push(step)
      }
    } else if (update?.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
      plan = update.entries
      if (!planStep && plan.length) {
        planStep = { kind: 'plan', entries: plan }
        steps.push(planStep)
      }
      if (planStep) planStep.entries = plan
    }
  }
  const cleanSteps = steps
    .map<ActivityStep>(step => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
    .filter(step => (step.kind !== 'thought' || step.text) && (step.kind !== 'plan' || step.entries.length))
  return { thought: thought.trim(), plan, tools: [...tools.values()], steps: cleanSteps }
}
