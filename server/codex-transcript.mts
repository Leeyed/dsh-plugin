import type { EngineEvents } from '../engines/types.mjs'
import { codexUsageSnapshot, recordCodexTurnUsage, zeroCodexUsage, turnUsage, type CodexTurnCounter } from '../engines/turn-usage.mjs'
import { messageClock, messageText, transcriptLines } from './native-history.mjs'
import { codexCommandActivity, codexCommandResult, codexExecution, codexFileActivity, codexPatchActivity,
  codexWebSearchLabel, codexWebSearchTitle } from './codex-tool-activity.mjs'
import { appendExecutionText, completeExecution } from './command-execution.mjs'
import { titlePrefix } from './preview-text.mjs'

type Row = Record<string, unknown>
type Source = 'event' | 'item' | 'response'
type Phase = 'commentary' | 'final_answer'
type Role = 'user' | 'assistant'
interface ToolMetadata {
  // Native replay preserves raw names, paths, and IDs rather than coercing them.
  title: unknown
  kind: string
  locations?: { path: unknown; line?: number }[]
  execution?: ReturnType<typeof codexExecution>
}
interface ToolDetails extends ToolMetadata { status: 'in_progress' | 'failed' | 'completed' }
interface Tool extends ToolDetails { toolCallId: unknown }
type Step = { kind: 'thought'; text: string } | { kind: 'tool'; tool: Tool }
interface MessageText { text: string; timestamp?: number }
interface AssistantMessage extends MessageText {
  role: 'assistant'
  phase?: Phase
  thought?: string
  tools?: Tool[]
  steps?: Step[]
  interrupted?: boolean
  completedAt?: number
  turnUsage?: EngineEvents['turn_usage']
  branchUnavailable?: boolean
}
type Message = AssistantMessage | (MessageText & { role: 'user' })
type SourcedMessage = { message: Message; sources: Set<Source> }
interface FooterTurn extends CodexTurnCounter { id: string; start: number }

function record(value: unknown): Row | undefined {
  if (value && typeof value === 'object') return value as Row
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function isOneOf<T extends string>(value: unknown, ...choices: T[]): value is T {
  return choices.some(choice => choice === value)
}

const isInternalCodexUser = (text: string) =>
  /^(# AGENTS\.md instructions\b|<INSTRUCTIONS>|<user_instructions>|<environment_context>|<permissions instructions>|<turn_aborted>|<subagent_notification>)/.test(text.trim())

function markTurnCommentary(rows: Message[]) {
  return rows.map((msg, i): Message =>
    msg.role === 'assistant' && !msg.phase && rows[i + 1]?.role === 'assistant'
      ? { ...msg, phase: 'commentary' }
      : msg
  )
}

const assistantPhase = (phase: unknown): { phase?: Phase } => phase === 'commentary' || phase === 'final_answer' ? { phase } : {}

function historyMessage(role: Role, text: string, timestamp: unknown, phase: unknown): Message {
  const clock = messageClock(timestamp)
  return role === 'assistant' ? { role, text, ...clock, ...assistantPhase(phase) } : { role, text, ...clock }
}

function parseToolArgs(raw: unknown): Row | null {
  const fields = record(raw)
  if (fields) return fields
  if (typeof raw === 'string') {
    // Keep parsed scalars and null as-is: non-null scalars have no argument fields.
    try { return JSON.parse(raw) as Row | null } catch { return { command: raw } }
  }
  return {}
}

function codexToolTitle(name: unknown, args: Row | null) {
  const cmd = Array.isArray(args?.command) ? args.command.join(' ') : (args?.cmd || args?.command || args?.path || '')
  return cmd ? `${name}: ${titlePrefix(String(cmd), 80)}` : (name || 'Tool')
}

const codexShellTools = new Set<unknown>(['exec', 'exec_command', 'shell', 'shell_command', 'write_stdin'])

function nativeToolActivity(item: Row): ToolMetadata | undefined {
  if (isOneOf(item.type, 'CommandExecution', 'commandExecution', 'exec_command_end', 'exec_command_begin')) {
    const execution = codexExecution(item)
    return {
      title: codexToolTitle('Shell', item),
      ...codexCommandActivity(item.parsed_cmd ?? item.parsedCmd ?? item.commandActions, item.cwd),
      ...(execution ? { execution } : {}),
    }
  }
  if (isOneOf(item.type, 'FileChange', 'patch_apply_end', 'patch_apply_begin')) {
    return { title: 'File changes', ...codexFileActivity(item.changes) }
  }
  if (item.type === 'McpToolCall') return { title: item.tool || 'MCP tool', kind: 'other' }
  if (item.type === 'ImageView') return { title: 'View image', kind: 'read', locations: [{ path: item.path }] }
}

function isNativeWebSearch(item: Row) {
  return isOneOf(item.type, 'WebSearch', 'webSearch', 'web_search_begin', 'web_search_end') ||
    (item.type === 'Extension' && item.kind === 'web.search')
}

function isCompactionSummary(last: SourcedMessage, payload: Row) {
  const { message, sources } = last
  const summary = payload.message
  return message.role === 'assistant' && message.phase === 'final_answer' && !message.completedAt &&
    sources.size === 1 && sources.has('response') && payload.compaction_response_id &&
    typeof summary === 'string' && summary.startsWith('Another language model started') && summary.endsWith(message.text) &&
    isList(payload.replacement_history) && payload.replacement_history.some(value => {
      const row = record(value)
      return row?.role === 'user' && messageText(row.content) === summary
    })
}

export function messages({ file }: { file: string }): Promise<Message[]> {
  return parseCodexTranscript(transcriptLines(file))
}

export type CodexTotals = ReturnType<typeof codexUsageSnapshot>
export async function parseCodexTranscript(lines: AsyncIterable<Row>, usage?: { totals: CodexTotals }): Promise<Message[]> {
  const rows: Message[] = []
  const legacy: Message[] = []
  const toolsById = new Map<unknown, Tool>()
  const wrappedCalls = new Set<unknown>()
  const pendingExec = new Set<unknown>()
  const commandCalls = new Set<unknown>()
  const messagesById = new Map<unknown, SourcedMessage>()
  let lastMessage: SourcedMessage | undefined
  let lastThought: { text: string; source: Source } | undefined
  let steps: Step[] = []
  let footerTurn: FooterTurn | undefined
  let footerTotals = usage?.totals

  const attachActivity = (message: AssistantMessage) => {
    const thoughts = steps.filter(step => step.kind === 'thought').map(step => step.text)
    const tools = steps.filter(step => step.kind === 'tool').map(step => step.tool)
    if (thoughts.length) message.thought = thoughts.join('\n\n')
    if (tools.length) message.tools = tools
    if (steps.length) message.steps = steps
    steps = []
  }
  const finishActivity = () => {
    const message: AssistantMessage = { role: 'assistant', text: '' }
    attachActivity(message)
    if (message.steps) rows.push(message)
  }
  const addMessage = (role: Role, text: unknown, source: Source, id: unknown, phase: unknown, timestamp: unknown) => {
    if (typeof text !== 'string' || !text.trim() || (role === 'user' && isInternalCodexUser(text))) return
    // Legacy optional chaining skips nullish IDs but throws on other falsy IDs.
    const previous = (id && messagesById.get(id)) as SourcedMessage | null | undefined
    const adjacentCopy = lastMessage?.message.role === role && lastMessage.message.text === text &&
      !lastMessage.sources.has(source) && (!phase || lastMessage.message.role === 'user' || !lastMessage.message.phase || lastMessage.message.phase === phase)
      ? lastMessage : undefined
    const duplicate = previous?.message.role === role ? previous : adjacentCopy
    if (duplicate) {
      if (duplicate.message.timestamp === undefined) Object.assign(duplicate.message, messageClock(timestamp))
      duplicate.sources.add(source)
      if (id) messagesById.set(id, duplicate)
      if (role === 'assistant') Object.assign(duplicate.message, assistantPhase(phase))
      return
    }

    const message = historyMessage(role, text, timestamp, phase)
    if (message.role === 'user') finishActivity()
    else attachActivity(message)
    rows.push(message)
    lastMessage = { message, sources: new Set([source]) }
    lastThought = undefined
    if (id) messagesById.set(id, lastMessage)
  }
  const addThought = (value: unknown, source: Source) => {
    if (typeof value !== 'string' || !value.trim()) return
    const text = value.trim()
    if (lastThought?.text === text && lastThought.source !== source) return
    const last = steps.at(-1)
    if (last?.kind === 'thought') last.text = `${last.text}\n\n${text}`
    else steps.push({ kind: 'thought', text })
    lastThought = { text, source }
    lastMessage = undefined
  }
  const addTool = (id: unknown, metadata: ToolDetails, preferred = false) => {
    const existing = toolsById.get(id)
    if (existing) {
      const merged = preferred ? { ...existing, ...metadata } : { ...metadata, ...existing }
      if (metadata.execution && existing.execution) {
        merged.execution = preferred ? completeExecution(existing.execution, metadata.execution)
          : completeExecution(metadata.execution, existing.execution)
      }
      Object.assign(existing, merged)
      return
    }
    const tool = { toolCallId: id ?? `tool-${toolsById.size}`, ...metadata }
    toolsById.set(tool.toolCallId, tool)
    steps.push({ kind: 'tool', tool })
    lastMessage = lastThought = undefined
  }
  const addWebSearch = (id: unknown, item: Row, status: ToolDetails['status'], preferred: boolean) => {
    const existing = toolsById.get(id)
    const title = (existing?.kind === 'search' ? existing.title : undefined) ?? codexWebSearchLabel
    addTool(id, {
      kind: 'search',
      title: ((preferred || title === codexWebSearchLabel) && codexWebSearchTitle(item)) || title,
      status: existing && (status === 'in_progress' || (!preferred && existing.status !== 'in_progress')) ? existing.status : status,
    }, true)
  }

  for await (const entry of lines) {
    const item = record(entry.payload)
    if (entry.type === 'session_meta' && !item?.forked_from_id) footerTotals = zeroCodexUsage
    // Codex can emit its internal summary as a final answer immediately before
    // compacted. Keep the preceding activity for the real answer in this turn.
    if (entry.type === 'compacted' && item && lastMessage && rows.at(-1) === lastMessage.message &&
        isCompactionSummary(lastMessage, item)) {
      const summary = rows.pop()
      if (summary?.role === 'assistant' && summary.steps) steps = [...summary.steps, ...steps]
      for (const [id, row] of messagesById) if (row === lastMessage) messagesById.delete(id)
      lastMessage = undefined
      continue
    }
    if (entry.type === 'message' && isOneOf(entry.role, 'user', 'assistant')) {
      const text = messageText(entry.content)
      if (text.trim() && !(entry.role === 'user' && isInternalCodexUser(text))) {
        legacy.push(historyMessage(entry.role, text, entry.timestamp, entry.phase))
      }
      continue
    }
    if (!item || typeof item.type !== 'string') continue
    if (entry.type === 'event_msg') {
      const nativeItem = isOneOf(item.type, 'item_started', 'item_completed') ? record(item.item) : item
      const id = nativeItem?.call_id ?? nativeItem?.id
      if (nativeItem && id) {
        const status = item.type === 'item_started' || item.type.endsWith('_begin') ? 'in_progress'
          : isOneOf(nativeItem.status, 'failed', 'declined', 'interrupted') || nativeItem.success === false ? 'failed' : 'completed'
        if (isNativeWebSearch(nativeItem)) addWebSearch(id, nativeItem, status, true)
        else {
          const metadata = nativeToolActivity(nativeItem)
          if (metadata) {
            // The bundled exec wrapper has a different ID from its nested shell notifications.
            if (nativeItem.type === 'CommandExecution' && nativeItem.source === 'unified_exec_startup' && pendingExec.size === 1) {
              const wrapper = pendingExec.values().next().value
              if (wrapper !== id) wrappedCalls.add(wrapper)
            }
            addTool(id, { status, ...metadata }, true)
          }
        }
      }
      if (item.type === 'terminal_interaction' && id) {
        const tool = toolsById.get(id)
        if (tool?.execution) tool.execution = appendExecutionText(tool.execution, 'input', item.stdin)
      }
      if (isOneOf(item.type, 'agent_reasoning', 'reasoning')) addThought(item.text, 'event')
      if (isOneOf(item.type, 'user_message', 'agent_message')) {
        addMessage(item.type === 'user_message' ? 'user' : 'assistant', item.message ?? messageText(item.content), 'event', item.id, item.phase, entry.timestamp)
      }
      if (item.type === 'item_completed' && nativeItem && isOneOf(nativeItem.type, 'UserMessage', 'AgentMessage')) {
        const content = isList(nativeItem.content)
          ? nativeItem.content.map(block => {
            const fields = record(block)
            return fields?.type === 'Text' ? { ...fields, type: 'text' } : block
          })
          : nativeItem.content
        addMessage(nativeItem.type === 'UserMessage' ? 'user' : 'assistant', messageText(content), 'item', id, nativeItem.phase, entry.timestamp)
      }
      if (isOneOf(item.type, 'task_started', 'turn_started')) {
        if (typeof item.turn_id === 'string' && item.turn_id && footerTurn?.id !== item.turn_id) {
          footerTurn = { id: item.turn_id, start: rows.length }
        }
        lastMessage = lastThought = undefined
        messagesById.clear()
        pendingExec.clear()
      }
      if (item.type === 'token_count') {
        const info = record(item.info)
        if (info?.total_token_usage) {
          const snapshot = codexUsageSnapshot(info.total_token_usage)
          if (footerTurn && (!item.turn_id || item.turn_id === footerTurn.id)) {
            recordCodexTurnUsage(footerTurn, footerTotals, snapshot, codexUsageSnapshot(info.last_token_usage))
          }
          footerTotals = snapshot
        }
      }
      if (footerTurn && item.turn_id === footerTurn.id && isOneOf(item.type, 'task_complete', 'turn_complete', 'turn_aborted')) {
        const turnRows = rows.slice(footerTurn.start)
        const user = turnRows.findLastIndex(message => message.role === 'user')
        const replies = user >= 0 ? turnRows.slice(user + 1) : []
        const reply = replies.findLast(message => message.role === 'assistant' && message.phase === 'final_answer' && message.text)
          ?? replies.findLast(message => message.role === 'assistant' && message.text)
        if (reply?.role === 'assistant') {
          if (item.error || item.type === 'turn_aborted') reply.interrupted = true
          else {
            const completedAt = messageClock(entry.timestamp).timestamp
            if (completedAt !== undefined) reply.completedAt = completedAt
            const usage = user === turnRows.findIndex(message => message.role === 'user') && !footerTurn.invalid
              ? turnUsage(footerTurn.counts) : undefined
            if (usage) reply.turnUsage = usage
          }
        }
        footerTurn = undefined
      }
      if (item.type === 'thread_rolled_back' && typeof item.num_turns === 'number' && Number.isSafeInteger(item.num_turns)) {
        footerTurn = footerTotals = undefined
        lastMessage = lastThought = undefined
        messagesById.clear()
        pendingExec.clear()
        steps = []
        for (let i = 0; i < item.num_turns; i++) {
          const user = rows.findLastIndex(message => message.role === 'user')
          if (user < 0) break
          rows.splice(user)
        }
      }
    } else if (entry.type === 'response_item') {
      if (item.type === 'reasoning' && isList(item.summary)) {
        addThought(item.summary.map(s => record(s)?.text).filter(Boolean).join('\n'), 'response')
      } else if (item.type === 'web_search_call') {
        const status = isOneOf(item.status, 'failed', 'declined', 'interrupted') ? 'failed'
          : isOneOf(item.status, 'in_progress', 'searching') ? 'in_progress' : 'completed'
        addWebSearch(item.call_id || item.id || undefined, item, status, false)
      } else if (isOneOf(item.type, 'function_call', 'custom_tool_call', 'local_shell_call')) {
        const rawInput = item.arguments ?? item.input ?? item.action
        const args = parseToolArgs(rawInput)
        const name = item.name || (item.type === 'local_shell_call' ? 'shell' : 'tool')
        const metadata = name === 'apply_patch' ? codexPatchActivity(args?.patch ?? item.input)
          : codexShellTools.has(name) ? codexCommandActivity(args?.parsed_cmd ?? args?.parsedCmd, args?.workdir ?? args?.cwd)
            : { kind: 'other' }
        const title = item.type === 'custom_tool_call' && !codexShellTools.has(name) ? name : codexToolTitle(name, args)
        const id = item.call_id ?? item.id
        if (id && item.type === 'custom_tool_call' && name === 'exec') pendingExec.add(id)
        const shell = name !== 'exec' && codexShellTools.has(name)
        // Unlike other argument reads, legacy write_stdin dereferences an explicit JSON null.
        const execution = shell ? codexExecution(name === 'write_stdin' ? { interaction_input: args!.chars } : args) : undefined
        if (id && shell) commandCalls.add(id)
        addTool(id, { title, status: 'completed', ...metadata, ...(execution ? { execution } : {}) })
      } else if (isOneOf(item.type, 'custom_tool_call_output', 'function_call_output')) {
        pendingExec.delete(item.call_id)
        if (commandCalls.delete(item.call_id)) {
          const execution = codexCommandResult(item.output)
          const tool = toolsById.get(item.call_id)
          if (execution && tool) {
            if (tool.execution?.exitCode === undefined && execution.exitCode !== undefined) {
              tool.status = execution.exitCode === 0 ? 'completed' : 'failed'
            }
            tool.execution = completeExecution(execution, tool.execution)
          }
        }
      } else if (isOneOf(item.type, 'message', 'user_message') && item.channel !== 'analysis') {
        const role = item.role || (item.type === 'user_message' ? 'user' : undefined)
        if (isOneOf(role, 'user', 'assistant')) addMessage(role, messageText(item.content), 'response', item.id, item.phase, entry.timestamp)
      }
    }
  }
  finishActivity()
  if (usage) usage.totals = footerTotals
  if (rows.every(message => !message.text) && legacy.length) return markTurnCommentary(legacy)
  const visibleRows = rows.filter(message => {
    if (message.role === 'assistant' && message.tools?.some(tool => wrappedCalls.has(tool.toolCallId))) {
      message.tools = message.tools.filter(tool => !wrappedCalls.has(tool.toolCallId))
      message.steps = message.steps?.filter(step => step.kind !== 'tool' || !wrappedCalls.has(step.tool.toolCallId))
      if (!message.tools.length) delete message.tools
      if (!message.steps?.length) delete message.steps
    }
    return message.text || (message.role === 'assistant' && message.steps?.length)
  })
  const last = visibleRows.at(-1)
  if (footerTurn && last?.role === 'assistant') last.branchUnavailable = true
  return markTurnCommentary(visibleRows)
}
