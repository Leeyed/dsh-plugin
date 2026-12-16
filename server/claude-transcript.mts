import type { EngineEvents, EngineUsage } from '../engines/types.mjs'
import { combinedTurnUsage, turnUsage } from '../engines/turn-usage.mjs'
import { collectClaudeMetadata, localCommand } from './claude-index.mjs'
import { claudeContextUsed, claudeInput, claudeRequestContext } from './claude-usage.mjs'
import { messageClock, messageText, transcriptLines } from './native-history.mjs'
import { recentTranscript, summedUsage, turnMetrics } from './persisted-metrics.mjs'
import { claudeCommandResult, claudeToolActivity, claudeToolResult, claudeToolTitle, type ClaudeToolDetails, type ClaudeToolMetadata } from './claude-tool-activity.mjs'
import { completeExecution } from './command-execution.mjs'

type Row = Record<string, unknown>
interface TranscriptEntry { file: string; remoteId?: string; agentId?: string }
type TurnUsage = EngineEvents['turn_usage']
type Metrics = EngineUsage & { turnMs?: number; tps?: number }
interface Tool extends ClaudeToolMetadata, ClaudeToolDetails {
  // Legacy transcripts use truthiness, not a string check, for tool IDs and names.
  toolCallId: unknown
  title: unknown
  status: 'completed' | 'failed'
}
type Step = { kind: 'thought'; text: string } | { kind: 'tool'; tool: Tool }
interface AssistantMessage {
  role: 'assistant'
  text: string
  timestamp?: number
  phase?: 'commentary'
  thought?: string
  tools?: Tool[]
  steps?: Step[]
  completedAt?: number
  turnUsage?: TurnUsage
}
type Message = AssistantMessage | { role: 'user'; text: string; timestamp?: number }
interface Footer {
  requests: Map<string, unknown>
  reply?: AssistantMessage
  completed?: boolean
  closing?: unknown
  lastRequest?: unknown
  invalid?: boolean
}

const usageFields = {
  inputTokens: claudeInput,
  outputTokens: 'output_tokens',
  cacheReadTokens: 'cache_read_input_tokens', cacheWriteTokens: 'cache_creation_input_tokens',
}

function record(value: unknown): Row | undefined {
  if (value && typeof value === 'object') return value as Row
}

function isList(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function toolResultBlock(value: unknown): value is Row {
  return record(value)?.type === 'tool_result'
}

const claudeInternalTag = /^<(?:command-name|command-message|command-args|local-command-stdout|local-command-caveat|task-notification|bash-stdout|bash-stderr)\b/i

function formatClaudeUserText(raw: string) {
  const trimmed = raw.trim()
  if (!trimmed || claudeInternalTag.test(trimmed)) return ''
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>$/i.exec(trimmed)
  if (bash) return `\`! ${bash[1].trim()}\``
  return raw
}

export async function messages(entry: TranscriptEntry): Promise<Message[]> {
  return (await readClaudeContinuation(entry)).rows
}

export async function readClaudeContinuation({ file, agentId, remoteId }: TranscriptEntry) {
  const chain = new Map<unknown, Row>()
  const durations = new Map<unknown, unknown>()
  const sessionId = agentId ? remoteId?.split('/')[0] : remoteId
  const metadata = remoteId && !agentId ? collectClaudeMetadata(file, remoteId) : undefined
  let tail: Row | undefined
  for await (const source of transcriptLines(file)) {
    metadata?.add(source)
    if (!source.uuid || !('parentUuid' in source) || (sessionId && source.sessionId && source.sessionId !== sessionId)) continue
    if (agentId ? !source.isSidechain || source.agentId !== agentId : source.isSidechain) continue
    // Keep links for branch selection, not the CLI's unrelated diagnostic payloads.
    const { uuid, parentUuid, type, subtype, timestamp, entrypoint, isMeta, isSynthetic, isCompactSummary,
      isApiErrorMessage, sourceToolAssistantUUID, toolUseResult, tool_use_result } = source
    const message = record(source.message)
    const row: Row = { uuid, parentUuid, type, subtype, timestamp, entrypoint, isMeta, isSynthetic, isCompactSummary,
      isApiErrorMessage, sourceToolAssistantUUID, toolUseResult, tool_use_result,
      message: message && { content: message.content, model: message.model, id: message.id, usage: message.usage, stop_reason: message.stop_reason } }
    chain.set(row.uuid, row)
    if (row.subtype === 'turn_duration') durations.set(row.parentUuid, row.timestamp)
    if (row.type === 'user' || row.type === 'assistant') tail = row
  }
  metadata?.finish()
  const rawRows: Row[] = []
  const visited = new Set<unknown>()
  let disconnected = false
  while (tail && !visited.has(tail.uuid)) {
    visited.add(tail.uuid)
    if (!tail.isMeta && !tail.isSynthetic && !tail.isCompactSummary && (tail.type === 'user' || tail.type === 'assistant')) {
      rawRows.push(tail)
    } else if (tail.subtype === 'compact_boundary' || tail.isCompactSummary) {
      rawRows.push(tail)
    }
    const parent = tail.parentUuid
    tail = chain.get(parent)
    if (parent != null && !tail) disconnected = true
  }
  if (tail) disconnected = true
  rawRows.reverse()
  const blockedUsers = new Set<number>()
  const ordered: Message[] = []
  const toolsById = new Map<unknown, { name: unknown; input: unknown; tool: Tool }>()
  let pendingThought = ''
  let pendingTools: Tool[] = []
  let pendingSteps: Step[] = []
  let nextToolId = 0
  let footer: Footer | undefined
  const finishFooter = () => {
    if (!footer?.reply || !footer.completed) return
    const completedAt = messageClock(durations.get(footer.closing)).timestamp
    if (completedAt !== undefined) footer.reply.completedAt = completedAt
    const usage = !footer.invalid && combinedTurnUsage([...footer.requests.values()].map(request => {
      const counts = record(request)
      return turnUsage({
        inputTokens: claudeInput(request), outputTokens: counts?.output_tokens,
        cacheReadTokens: counts?.cache_read_input_tokens, cacheWriteTokens: counts?.cache_creation_input_tokens,
      }, true)
    }))
    if (usage) footer.reply.turnUsage = usage
  }
  const flushTo = (target?: AssistantMessage) => {
    if (!pendingThought && !pendingTools.length && !pendingSteps.length) return
    if (!target) {
      target = { role: 'assistant', text: '' }
      ordered.push(target)
    }
    if (pendingThought) {
      target.thought = target.thought ? `${target.thought}\n\n${pendingThought}` : pendingThought
      pendingThought = ''
    }
    if (pendingTools.length) {
      target.tools = [...(target.tools || []), ...pendingTools]
      pendingTools = []
    }
    if (pendingSteps.length) {
      target.steps = [...(target.steps || []), ...pendingSteps]
      pendingSteps = []
    }
  }
  for (const row of rawRows) {
    if (row.subtype === 'compact_boundary' || row.isCompactSummary) { footer = undefined; continue }
    const message = record(row.message)
    const content = message?.content
    if (row.type === 'user') {
      const results = isList(content) ? content.filter(toolResultBlock) : []
      for (const block of results) {
        const previous = toolsById.get(block.tool_use_id)
        if (!previous) continue
        const result = results.length === 1 ? row.toolUseResult ?? row.tool_use_result : undefined
        if (previous.tool.kind === 'execute') {
          const execution = completeExecution(previous.tool.execution, claudeCommandResult(previous.name, block, result))
          if (execution) previous.tool.execution = execution
        } else {
          Object.assign(previous.tool, claudeToolResult(previous.name, previous.input, block, result))
        }
        previous.tool.status = block.is_error ? 'failed' : 'completed'
      }
      const raw = messageText(content)
      const text = formatClaudeUserText(raw)
      if (text.trim() || promptRow(row)) {
        finishFooter()
        footer = text.trim() && promptRow(row) ? { requests: new Map() } : undefined
      }
      if (text.trim()) {
        flushTo()
        if (row.entrypoint !== 'cli' && row.entrypoint !== 'sdk-cli') blockedUsers.add(ordered.length)
        ordered.push({ role: 'user', text, ...messageClock(row.timestamp) })
      }
    } else if (row.type === 'assistant') {
      const requestId = message?.id
      if (footer) {
        footer.completed = assistantRow(row) && stopReason(message?.stop_reason)
        footer.closing = row.uuid
        if (requestId !== footer.lastRequest || !assistantRow(row)) footer.reply = undefined
        if (!assistantRow(row) || typeof requestId !== 'string' || !requestId) footer.invalid = true
        else footer.requests.set(requestId, message?.usage)
        footer.lastRequest = requestId
      }
      const blocks = isList(content) ? content : [{ type: 'text', text: content }]
      let text: string[] = []
      const flushText = () => {
        const combined = text.join('\n')
        text = []
        if (!combined.trim()) return
        const msg: AssistantMessage = { role: 'assistant', text: combined, ...messageClock(row.timestamp) }
        if (footer && assistantRow(row)) footer.reply = msg
        flushTo(msg)
        ordered.push(msg)
      }
      for (const value of blocks) {
        const block = record(value)
        if (block?.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          flushText()
          const thought = block.thinking.trim()
          pendingThought = pendingThought ? `${pendingThought}\n\n${thought}` : thought
          const last = pendingSteps.at(-1)
          if (last?.kind === 'thought') last.text = `${last.text}\n\n${thought}`
          else pendingSteps.push({ kind: 'thought', text: thought })
        } else if (block?.type === 'tool_use' && block.name) {
          flushText()
          const input = block.input ?? {}
          const tool: Tool = {
            toolCallId: block.id || `tool-${nextToolId++}`,
            title: claudeToolTitle(block.name, input),
            status: 'completed',
            ...claudeToolActivity(block.name, input),
          }
          if (block.id) toolsById.set(block.id, { name: block.name, input, tool })
          pendingTools.push(tool)
          pendingSteps.push({ kind: 'tool', tool })
        } else {
          const part = messageText([value])
          if (part) text.push(part)
        }
      }
      flushText()
    }
  }
  finishFooter()
  flushTo()
  const rows = ordered.map<Message>((msg, i) =>
    msg.role === 'assistant' && ordered[i + 1]?.role === 'assistant'
      ? { ...msg, phase: 'commentary' }
      : msg
  )
  return { rows, start: 0, blockedUsers, disconnected, fileBacked: true }
}

function promptRow(row: Row) {
  if (row.type !== 'user' || row.isMeta || row.isSynthetic || row.isCompactSummary || row.sourceToolAssistantUUID) return false
  const content = record(row.message)?.content
  return typeof content === 'string' ? Boolean(content.trim()) && !localCommand.test(content.trim())
    : isList(content) && !content.some(toolResultBlock) && content.some(value => {
      const type = record(value)?.type
      return type === 'text' || type === 'image' || type === 'document'
    })
}

function assistantRow(row: Row) {
  return row.type === 'assistant' && !row.isMeta && !row.isSynthetic && !row.isApiErrorMessage && record(row.message)?.model !== '<synthetic>'
}

function stopReason(reason: unknown) {
  return reason === 'end_turn' || reason === 'stop_sequence'
}

async function* activeBranch({ file, remoteId, agentId }: TranscriptEntry) {
  const chain = new Map<unknown, Row>()
  const sessionId = agentId ? remoteId?.split('/')[0] : remoteId
  let tail: Row | undefined
  for (const row of await recentTranscript(file)) {
    if (!row.uuid || !('parentUuid' in row) || (row.sessionId && row.sessionId !== sessionId)) continue
    if (agentId ? !row.isSidechain || row.agentId !== agentId : row.isSidechain) continue
    chain.set(row.uuid, row)
    if (row.type === 'user' || row.type === 'assistant' || row.subtype === 'turn_duration') tail = row
  }

  const visited = new Set<unknown>()
  while (tail && !visited.has(tail.uuid)) {
    visited.add(tail.uuid)
    yield tail
    tail = chain.get(tail.parentUuid)
  }
}

export async function metrics(entry: TranscriptEntry): Promise<Metrics | undefined> {
  const requests = new Map<string, unknown>()
  let terminal: Row | undefined, child: Row | undefined, duration: unknown
  let context: Pick<EngineUsage, 'contextUsed'> = {}
  let completeUsage = true
  for await (const tail of activeBranch(entry)) {
    const message = record(tail.message)
    if (!terminal && assistantRow(tail) && stopReason(message?.stop_reason)) {
      terminal = tail
      duration = child?.subtype === 'turn_duration' ? child.durationMs : undefined
      const used = claudeContextUsed(message?.usage)
      if (used !== undefined) context = { contextUsed: used }
    }
    if (terminal) {
      if (promptRow(tail)) {
        const counts = completeUsage ? summedUsage([...requests.values()], usageFields) : {}
        return turnMetrics({ ...counts, ...context }, duration)
      }
      if (tail.subtype === 'turn_duration' || tail.subtype === 'compact_boundary' || tail.isCompactSummary) break
      if (assistantRow(tail)) {
        const { id, usage } = message ?? {}
        if (typeof id !== 'string' || !id) completeUsage = false
        else if (!requests.has(id)) requests.set(id, usage)
      }
    }
    child = tail
  }
  return turnMetrics(context, duration)
}

export async function context(entry: TranscriptEntry) {
  for await (const row of activeBranch(entry)) {
    if (row.subtype === 'compact_boundary' || row.isCompactSummary) return
    if (!assistantRow(row)) continue
    const reading = claudeRequestContext(record(row.message))
    if (reading) return reading
  }
}
