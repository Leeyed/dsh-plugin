import { agyCommandExecution, agyCommandResult, agyToolActivity } from './agy-tool-activity.mjs'
import { appendExecutionText, completeExecution } from './command-execution.mjs'
import type { toolLocations } from './tool-preview.mjs'

type Row = Record<string, unknown>
type Execution = NonNullable<ReturnType<typeof completeExecution>>
type ToolUpdateKind = 'tool_call' | 'tool_call_update'

interface ToolFields {
  toolCallId?: string | null
  title?: string | null
  status?: string | null
}

// Updates other than tool calls pass through, including protocol extensions.
export interface AgyUpdate extends Row, ToolFields {
  sessionUpdate: string
  content?: unknown
  configOptions?: unknown
  kind?: string
  locations?: ReturnType<typeof toolLocations>
  execution?: Execution
}

interface RawAgyUpdate extends Row, ToolFields {
  sessionUpdate: string
  kind?: string | null
  locations?: unknown
  content?: unknown
  outputDelta?: unknown
  rawInput?: unknown
  rawOutput?: unknown
  toolName?: unknown
}

interface ToolUpdate extends AgyUpdate {
  sessionUpdate: ToolUpdateKind
  toolCallId: string | null | undefined
}

interface PromptBlock {
  type: string
  text?: unknown
  mimeType?: unknown
  data?: unknown
}

interface PromptEcho {
  prompt: readonly PromptBlock[]
  text: string
  received: string
}

function record(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' ? value as Row : undefined
}

function unwrapUserPrompt(text: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(text)
  if (match) return match[1].trim()
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim() || text
}

function textBlock(value: unknown): string {
  const item = record(value)
  return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
}

function chunkText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(textBlock).join('')
  return textBlock(content)
}

export function trackPromptEcho(prompt: readonly PromptBlock[]): PromptEcho {
  return { prompt, text: chunkText(prompt).trim(), received: '' }
}

function mayContinuePromptEcho(candidate: string, expected: string): boolean {
  const text = candidate.trimStart()
  if (expected.startsWith(text)) return true
  const opening = '<USER_REQUEST>'
  const prefix = text.slice(0, opening.length).toUpperCase()
  if (!opening.startsWith(prefix)) return false
  const body = text.slice(opening.length).trimStart()
  return expected.startsWith(body) ||
    (body.startsWith(expected) && '</USER_REQUEST>'.startsWith(body.slice(expected.length).trimStart().toUpperCase()))
}

export function matchesPromptEcho(echo: PromptEcho, content: unknown): boolean {
  if (!echo.text) {
    const item = record(content)
    return !!item && echo.prompt.some(block => block.type === item.type && block.mimeType === item.mimeType && block.data === item.data)
  }
  const chunk = chunkText(content)
  if (!chunk) return false
  const combined = echo.received + chunk
  for (const candidate of [combined, chunk]) {
    if (candidate.trim() === echo.text || unwrapUserPrompt(candidate) === echo.text) return true
  }
  echo.received = [combined, chunk].find(candidate => mayContinuePromptEcho(candidate, echo.text)) ?? ''
  return false
}

function isToolUpdate(update: AgyUpdate): update is ToolUpdate {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
}

export function newAgyToolUpdates(onAgentChange: () => void) {
  // Command output can span turns. Only worker invocations belong to the current turn.
  const executions = new Map<string, Execution | undefined>()

  return (update: RawAgyUpdate, agentCalls?: Set<string>): AgyUpdate => {
    const { sessionUpdate } = update
    if (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') return update as AgyUpdate

    const { toolCallId, title, status, kind, locations, rawInput, rawOutput, content, outputDelta } = update
    const input = record(rawInput)
    const rawName = update.toolName ?? input?.toolName ?? input?.tool_name ?? input?.name ?? title
    const name = typeof rawName === 'string' ? rawName : ''
    if (agentCalls && toolCallId) {
      const known = agentCalls.has(toolCallId)
      const finished = status === 'completed' || status === 'failed'
      if (!known && /^invoke[ _-]?subagent\b/i.test(name)) {
        if (!finished) agentCalls.add(toolCallId)
        onAgentChange()
      } else if (known && finished) {
        agentCalls.delete(toolCallId)
        onAgentChange()
      }
    }
    const args = record(input?.arguments ?? rawInput)
    const metadata = agyToolActivity(name, args, typeof kind === 'string' ? kind : undefined, locations)
    const previous = toolCallId == null ? undefined : executions.get(toolCallId)
    const isCommand = metadata.kind === 'execute' || (toolCallId != null && executions.has(toolCallId))
    let execution: Execution | undefined
    if (isCommand) {
      const invocation = agyCommandExecution(name, args) ?? agyCommandExecution('run_command', args)
      execution = completeExecution(previous, invocation)
      execution = appendExecutionText(execution, 'output', outputDelta ?? record(rawOutput)?.delta)
      execution = completeExecution(execution, agyCommandResult(rawOutput, content))
      if (toolCallId) {
        executions.set(toolCallId, execution)
        if (executions.size > 128) {
          const oldest = executions.keys().next()
          if (!oldest.done) executions.delete(oldest.value)
        }
      }
    }
    const normalized: ToolUpdate = {
      sessionUpdate, toolCallId,
      ...(title !== undefined ? { title } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(sessionUpdate === 'tool_call' || typeof kind === 'string' || metadata.kind !== 'other'
        ? { kind: isCommand ? 'execute' : metadata.kind } : {}),
      ...(metadata.locations ? { locations: metadata.locations } : {}),
      ...(execution ? { execution } : {}),
    }
    return normalized
  }
}

type ThoughtStep = { kind: 'thought'; text: string }
type ToolStep = { kind: 'tool'; tool: ToolUpdate }
type HistoryStep = ThoughtStep | ToolStep

interface HistoryRow {
  role: 'user' | 'assistant'
  text: string
  phase?: 'commentary'
  thought?: string
  tools?: ToolUpdate[]
  steps?: HistoryStep[]
}

function newHistoryActivity() {
  return { thought: '', tools: new Map<string, ToolUpdate>(), steps: [] as HistoryStep[], toolStepById: new Map<string, ToolStep>() }
}

export function createAgyReplay(): { receive(update: AgyUpdate): void; finish(): HistoryRow[] } {
  const history: HistoryRow[] = []
  let activity = newHistoryActivity()
  let afterActivity = false

  function markActivity() {
    const last = history.at(-1)
    if (last?.role === 'assistant' && last.text) {
      last.phase = 'commentary'
      afterActivity = true
    }
  }

  function flushActivity(target?: HistoryRow) {
    const thought = activity.thought.trim()
    const tools = [...activity.tools.values()]
    const steps = activity.steps
      .map((step): HistoryStep => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
      .filter(step => step.kind !== 'thought' || step.text)
    activity = newHistoryActivity()
    afterActivity = false
    if (!target && (thought || tools.length || steps.length)) {
      target = { role: 'assistant', text: '' }
      history.push(target)
    }
    if (!target) return
    if (thought) target.thought = target.thought ? `${target.thought}\n\n${thought}` : thought
    if (tools.length) target.tools = [...(target.tools || []), ...tools]
    if (steps.length) target.steps = [...(target.steps || []), ...steps]
  }

  function receive(update: AgyUpdate): void {
    if (update.sessionUpdate === 'agent_thought_chunk') {
      const text = chunkText(update.content)
      if (text) {
        if (text.trim()) markActivity()
        activity.thought += text
        const last = activity.steps.at(-1)
        if (last?.kind === 'thought') last.text += text
        else activity.steps.push({ kind: 'thought', text })
      }
      return
    }
    if (isToolUpdate(update)) {
      const { toolCallId } = update
      if (!toolCallId) return
      const current = activity.tools.get(toolCallId)
      if (!current && update.sessionUpdate === 'tool_call_update') {
        const stored = history.findLast(message => message.tools?.some(tool => tool.toolCallId === toolCallId))
          ?.tools?.find(tool => tool.toolCallId === toolCallId)
        if (stored) {
          // History rows and their ordered steps share this tool object.
          Object.assign(stored, update)
          return
        }
      }
      markActivity()
      const nextTool = { ...current, ...update }
      activity.tools.set(toolCallId, nextTool)
      const existingStep = activity.toolStepById.get(toolCallId)
      if (existingStep) existingStep.tool = nextTool
      else {
        const step: ToolStep = { kind: 'tool', tool: nextTool }
        activity.toolStepById.set(toolCallId, step)
        activity.steps.push(step)
      }
      return
    }
    const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
      : update.sessionUpdate === 'agent_message_chunk' ? 'assistant'
      : undefined
    if (!role) return
    const text = chunkText(update.content)
    if (role === 'user') flushActivity()
    if (!text) return
    const last = history.at(-1)
    if (last?.role === role && !(role === 'assistant' && afterActivity)) {
      last.text += text
    } else {
      const message: HistoryRow = { role, text }
      if (role === 'assistant') flushActivity(message)
      history.push(message)
    }
  }

  function finish(): HistoryRow[] {
    flushActivity()
    return history.map(message => message.role === 'user' ? { ...message, text: unwrapUserPrompt(message.text) } : message)
      .filter(message => message.text.trim() || message.thought || message.tools?.length)
  }

  return { receive, finish }
}
