import type { EngineUpdate } from '../engines/types.mjs'
import type { claudeAgentEvents } from './cli-agent-events.mjs'
import type { CliTurn } from './cli-turn-session.mjs'
import { claudeCommandResult, claudeToolActivity, claudeToolResult, claudeToolTitle, type ClaudeToolDetails, type ClaudeToolMetadata } from './claude-tool-activity.mjs'
import { completeExecution } from './command-execution.mjs'

type OnToolResult = ReturnType<typeof claudeAgentEvents>['onToolResult']
type AgentResultArgs = Parameters<OnToolResult>
type Row = Record<string, unknown>
type Block = Row & {
  type?: string; id?: string; name?: string; input?: unknown; text?: string; thinking?: string
  tool_use_id?: string; is_error?: boolean; content?: unknown
}
type ToolBlock = Block & { type: 'tool_use'; id: string }
type ResultBlock = Block & { type: 'tool_result' }
type MessageBody = Row & { model?: string; content?: readonly (Block | null)[] | string }
type Message = {
  type: string
  event?: {
    type?: string; index?: number; content_block?: Block | null
    message?: MessageBody | null; usage?: unknown
    delta?: { type?: string; partial_json?: unknown; text?: string; thinking?: string } | null
  } | null
  message?: MessageBody | null
  error?: unknown
  apiErrorStatus?: unknown
  tool_use_result?: unknown
}

type ShellTask = { runId?: string; toolId: string; status: 'in_progress' | 'failed' | 'completed'; rejectLaunch(): void }
type TaskEvent = Parameters<ReturnType<typeof claudeAgentEvents>['onTask']>[0]

// The tool result acknowledges launch. Only the owning system task can finish
// the command, including when its notification arrives during a later turn.
export function claudeShellTasks(publish: (update: EngineUpdate) => void) {
  const active = new Map<string, ShellTask>()
  function register(turn: ClaudeStreamTurn, toolId: string, id: unknown, runId?: string) {
    if (typeof id !== 'string' || !id.trim()) return
    const tool = record(turn.items.get(toolId))
    if (tool?.name !== 'Bash' && tool?.name !== 'PowerShell') return
    const tasks = turn.shellTasks ??= new Map()
    const known = active.get(id)
    if (known) {
      if (known.toolId === toolId && tasks.get(toolId) === known) known.runId ??= runId
      return
    }
    if (tasks.has(toolId)) return
    const task: ShellTask = { runId, toolId, status:'in_progress', rejectLaunch() {
      if (active.get(id) === task) active.delete(id)
      task.status = 'failed'
    } }
    tasks.set(toolId, task)
    active.set(id, task)
  }
  function onTask(event: TaskEvent, turn?: ClaudeStreamTurn) {
    const { task_id:id, run_id:runId, tool_use_id:toolId, subtype } = event
    if (typeof id !== 'string' || !id) return
    if (subtype === 'task_started' && event.task_type === 'local_bash') {
      if (turn && toolId) register(turn, toolId, id, runId)
      return
    }
    const task = active.get(id)
    if (!task || (runId && task.runId && task.runId !== runId) || (toolId && toolId !== task.toolId)) return
    const state = subtype === 'task_notification' ? event.status : subtype === 'task_updated' ? event.patch?.status : undefined
    if (state !== 'completed' && state !== 'failed' && state !== 'killed' && state !== 'stopped') return
    task.status = state === 'completed' ? 'completed' : 'failed'
    active.delete(id)
    publish({ sessionUpdate:'tool_call_update', toolCallId:task.toolId, status:task.status })
    return true
  }
  return { onTask, register, close() {
    for (const task of active.values()) publish({ sessionUpdate:'tool_call_update', toolCallId:task.toolId, status:'failed' })
    active.clear()
  } }
}

export interface ClaudeStreamTurn extends Pick<CliTurn, 'items' | 'streamed'> {
  shellTasks?: Map<string, ShellTask>
  streamingBlocks?: Map<number | undefined, { block: ToolBlock; json: string }>
  streamedText?: string
  streamedThinking?: string
  hasText?: boolean
  claudeError?: string
  contextRequest?: MessageBody
  contextStream?: { id: string; delta?: Row }
  planFile?: string
}

type Plan = Extract<EngineUpdate, { sessionUpdate: 'plan' }>
type ToolUpdate = Extract<EngineUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>
export type ClaudeStreamUpdate = Plan | (ToolUpdate & Partial<ClaudeToolMetadata> & ClaudeToolDetails)
type Chunk = Extract<EngineUpdate, { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' }>['sessionUpdate']

function record(value: unknown): Row | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Row
}

function isToolBlock(block: Block | null | undefined): block is ToolBlock {
  return block?.type === 'tool_use' && typeof block.id === 'string' && !!block.id
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function todoEntries(todos: readonly unknown[]): Plan['entries'] {
  return todos.map((value): Plan['entries'][number] => {
    const item = record(value)
    const status = item?.status
    return {
      content: String(item?.content ?? ''),
      status: status === 'completed' || status === 'in_progress' ? status : 'pending',
      priority: 'medium',
    }
  }).filter(item => item.content)
}

interface Options {
  registerShell: ReturnType<typeof claudeShellTasks>['register']
  update(type: Chunk, text: string): void
  publish(update: ClaudeStreamUpdate): void
  isPlanPath(path: string): boolean
  onToolResult: OnToolResult
}

export function claudeStream({ update, publish, isPlanPath, onToolResult, registerShell }: Options): (message: Message, turn: ClaudeStreamTurn) => void {
  function onStream(event: Message['event'], turn: ClaudeStreamTurn) {
    if (!event) return
    if (event.type === 'message_start') {
      const body = event.message
      turn.contextStream = undefined
      if (typeof body?.id === 'string' && body.model !== '<synthetic>') {
        turn.contextStream = { id: body.id }
        turn.contextRequest = body
      }
      turn.streamed.clear()
      turn.streamingBlocks?.clear()
      turn.streamedText = ''
      turn.streamedThinking = ''
    }
    // The CLI may emit assistant blocks before the provider reports final usage.
    // Deltas are cumulative for this request, not additional tokens for the turn.
    if (event.type === 'message_delta' && turn.contextStream) {
      const request = turn.contextRequest
      const usage = record(event.usage)
      if (usage && request && request.id === turn.contextStream.id) {
        turn.contextStream.delta = { ...turn.contextStream.delta, ...usage }
        turn.contextRequest = { ...request, usage: { ...record(request.usage), ...usage } }
      }
    }
    const { content_block: block, delta, index } = event
    if (event.type === 'content_block_start' && isToolBlock(block)) {
      if (index !== undefined) {
        (turn.streamingBlocks ??= new Map()).set(index, { block: { ...block }, json: '' })
      }
      if (!turn.items.has(block.id)) {
        turn.items.set(block.id, block)
        publish({
          sessionUpdate: 'tool_call', toolCallId: block.id, title: claudeToolTitle(block.name, block.input), status: 'in_progress',
          ...claudeToolActivity(block.name, block.input),
        })
      }
    }
    if (event.type === 'content_block_delta' && delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
      const streaming = turn.streamingBlocks?.get(index)
      if (streaming && streaming.json.length < 256 * 1024) streaming.json += delta.partial_json
    }
    if (event.type === 'content_block_stop' && turn.streamingBlocks?.has(index)) {
      const streaming = turn.streamingBlocks.get(index)
      turn.streamingBlocks.delete(index)
      if (streaming?.json) {
        try {
          const parsed: unknown = JSON.parse(streaming.json)
          const input = record(parsed)
          if (input) {
            const updated = { ...streaming.block, input }
            turn.items.set(updated.id, updated)
            publish({
              sessionUpdate: 'tool_call_update', toolCallId: updated.id, title: claudeToolTitle(updated.name, input),
              ...claudeToolActivity(updated.name, input),
            })
          }
        } catch { /* Incomplete partial JSON will still resolve on the assistant frame. */ }
      }
    }
    if (delta?.type === 'text_delta' && delta.text) {
      turn.streamed.add(index ?? 'text')
      turn.streamedText = (turn.streamedText ?? '') + delta.text
      turn.hasText = true
      update('agent_message_chunk', delta.text)
    }
    if (delta?.type === 'thinking_delta' && delta.thinking) {
      turn.streamed.add(index ?? 'thinking')
      turn.streamedThinking = (turn.streamedThinking ?? '') + delta.thinking
      update('agent_thought_chunk', delta.thinking)
    }
  }

  function onAssistant(message: Message, turn: ClaudeStreamTurn) {
    const body = message.message
    const content = body?.content
    if (message.error) {
      const text = typeof content === 'string' ? undefined : content?.find(block => block?.type === 'text')?.text
      turn.claudeError = [message.apiErrorStatus, message.error, text]
        .filter(value => typeof value === 'string' || typeof value === 'number').join(' \u00b7 ')
      return
    }
    if (typeof body?.id === 'string' && body.model !== '<synthetic>') {
      const previous = turn.contextRequest
      if (turn.contextStream?.id === body.id && previous?.id === body.id) {
        turn.contextRequest = { id: body.id, model: body.model ?? previous.model,
          usage: { ...record(previous.usage), ...record(body.usage), ...turn.contextStream.delta } }
      } else {
        turn.contextStream = undefined
        turn.contextRequest = body
      }
    }
    if (!content || typeof content === 'string') return
    for (const [index, block] of content.entries()) {
      if (!block) continue
      const { type } = block
      if (type !== 'tool_use' && (turn.streamed.has(index) || (type !== undefined && turn.streamed.has(type)))) continue
      if (type === 'text' && block.text) {
        if (turn.streamedText && turn.streamedText.includes(block.text)) continue
        turn.hasText = true
        update('agent_message_chunk', block.text)
      }
      if (type === 'thinking' && block.thinking) {
        if (turn.streamedThinking && turn.streamedThinking.includes(block.thinking)) continue
        update('agent_thought_chunk', block.thinking)
      }
      if (isToolBlock(block)) {
        const previous = turn.items.get(block.id)
        const started = Boolean(previous)
        const input = block.input && Object.keys(block.input).length ? block.input : (record(previous)?.input ?? block.input)
        const merged = { ...block, input }
        turn.items.set(block.id, merged)
        publish({
          sessionUpdate: started ? 'tool_call_update' : 'tool_call',
          toolCallId: block.id, title: claudeToolTitle(merged.name, input), ...(started ? {} : { status: 'in_progress' }),
          ...claudeToolActivity(merged.name, input),
        })
        const todos = record(block.input)?.todos
        if (block.name === 'TodoWrite' && isList(todos)) publish({ sessionUpdate: 'plan', entries: todoEntries(todos) })
      }
    }
  }

  function onUser(message: Message, turn: ClaudeStreamTurn) {
    const content = message.message?.content
    const blocks = typeof content === 'string' ? []
      : content?.filter((block): block is ResultBlock => block?.type === 'tool_result') ?? []
    for (const block of blocks) {
      const id = block.tool_use_id
      if (id === undefined) continue
      const tool = record(turn.items.get(id))
      if (!tool) continue
      const name = typeof tool.name === 'string' ? tool.name : undefined
      const result = blocks.length === 1 ? message.tool_use_result : undefined
      const path = record(tool.input)?.file_path
      if (!block.is_error && (name === 'Write' || name === 'Edit' || name === 'MultiEdit') &&
          typeof path === 'string' && isPlanPath(path)) turn.planFile = path
      // The agent handler consumes the Claude agent-specific fields of these same wire objects.
      onToolResult(block as AgentResultArgs[0], message.tool_use_result as AgentResultArgs[1], tool as AgentResultArgs[2])
      const activity = claudeToolActivity(name, tool.input)
      if (!block.is_error && activity.kind === 'execute') registerShell(turn, id, record(result)?.backgroundTaskId)
      const task = turn.shellTasks?.get(id)
      if (block.is_error) task?.rejectLaunch()
      const execution = activity.kind === 'execute'
        ? completeExecution(activity.execution, claudeCommandResult(name, block, result))
        : undefined
      const details = activity.kind === 'execute' ? {} : claudeToolResult(name, tool.input, block, result)
      publish({
        sessionUpdate: 'tool_call_update', toolCallId: id, status: block.is_error ? 'failed' : task?.status ?? 'completed',
        ...(task ? { execution:{ ...execution, background:true } } : execution ? { execution } : {}),
        ...details,
      })
    }
  }

  return (message, turn) => {
    if (message.type === 'stream_event') onStream(message.event, turn)
    else if (message.type === 'assistant') onAssistant(message, turn)
    else if (message.type === 'user') onUser(message, turn)
  }
}
