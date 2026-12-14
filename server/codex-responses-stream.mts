import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { id, malformed, modelError, replayPrefix, ResponsesError } from './codex-responses-wire.mjs'

type GenerationOptions = GenerateOptions & { signal: AbortSignal }
type ToolDirectory = ReadonlyMap<string, { type: string; name: string; namespace?: string }>
type Usage = Extract<StreamChunk, { type: 'usage' }>['usage']
type Finish = Extract<StreamChunk, { type: 'finish' }>
type Status = 'in_progress' | 'completed' | 'incomplete'
type ToolCall = { id: string; call_id: string; status: Status }
type NamedToolCall = ToolCall & { name: string; namespace?: string }

type OutputItem =
  | { type: 'message'; id: string; status: Status; role: 'assistant'; content: ReturnType<typeof outputText>[] }
  | { type: 'reasoning'; id: string; summary: ReturnType<typeof summaryText>[]; encrypted_content: string | null }
  | (NamedToolCall & { type: 'function_call'; arguments: string })
  | (NamedToolCall & { type: 'custom_tool_call'; input: string })
  | (ToolCall & { type: 'tool_search_call'; execution: 'client'; arguments: Record<string, unknown> })

type Block = {
  type: 'text' | 'reasoning' | 'tool-call'
  index: number
  value: string
  sent: number
  callId?: string
  name?: string
  ended?: boolean
  final?: string
  item?: OutputItem
}

function usageOf(usage?: Usage) {
  const cached = usage?.cacheReadTokens ?? 0
  const cacheWritten = usage?.cacheWriteTokens ?? 0
  const input = (usage?.inputTokens ?? 0) + cached + cacheWritten
  const output = usage?.outputTokens ?? 0
  return { input_tokens: input, input_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWritten },
    output_tokens: output, output_tokens_details: { reasoning_tokens: usage?.reasoningTokens ?? 0 }, total_tokens: input + output }
}

const outputText = (value: string) => ({ type: 'output_text' as const, text: value, annotations: [] })
const summaryText = (value: string) => ({ type: 'summary_text' as const, text: value })

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function initialItem(block: Block, tools: ToolDirectory): OutputItem | undefined {
  if (block.type === 'text') return { type: 'message', id: id('msg'), status: 'in_progress', role: 'assistant', content: [] }
  if (block.type === 'reasoning') return { type: 'reasoning', id: id('rs'), summary: [], encrypted_content: null }
  if (!block.name || !block.callId) return undefined
  const tool = tools.get(block.name)
  const target = { call_id: block.callId, status: 'in_progress' as const }
  if (tool?.type === 'tool_search') return { ...target, type: 'tool_search_call', id: id('tsc'), execution: 'client', arguments: {} }
  const named = { ...target, name: tool?.name ?? block.name, ...(tool?.namespace ? { namespace: tool.namespace } : {}) }
  return tool?.type === 'custom'
    ? { ...named, type: 'custom_tool_call', id: id('ctc'), input: '' }
    : { ...named, type: 'function_call', id: id('fc'), arguments: '' }
}

function finishItem(block: Block, item: OutputItem, replayState: Finish['replayState'], { provider, model }: GenerationOptions,
  incomplete: boolean): OutputItem {
  const value = block.final ?? block.value
  const status = incomplete ? 'incomplete' : 'completed'
  if (item.type === 'message') return { ...item, status, content: [outputText(value)] }
  if (item.type === 'reasoning') {
    const metadata = replayState?.blocks?.[block.index]
    const signature = metadata !== null && typeof metadata === 'object' && 'signature' in metadata ? metadata.signature : undefined
    const response = replayState?.response
    const replay = response !== null && typeof response === 'object' && 'kind' in response && response.kind === 'deepseek-messages'
      && typeof signature === 'string' && signature.length > 0
      ? replayPrefix + Buffer.from(JSON.stringify([provider, model, signature])).toString('base64url') : null
    return { ...item, summary: [summaryText(value)], encrypted_content: replay }
  }
  if (item.type === 'function_call') return { ...item, status, arguments: value || '{}' }
  let args: unknown
  try { args = JSON.parse(value) } catch { throw malformed() }
  if (!isObject(args)) throw malformed()
  if (item.type === 'tool_search_call') return { ...item, status, arguments: args }
  if (typeof args.input !== 'string') throw malformed()
  return { ...item, status, input: args.input }
}

export async function generateResponses(
  llm: { stream(options: GenerationOptions): AsyncIterable<StreamChunk> },
  options: GenerationOptions,
  tools: ToolDirectory,
  emit: ((type: string, data: object) => Promise<void>) | undefined,
  { allowToolCalls, deferReasoningStop }: { allowToolCalls: boolean; deferReasoningStop: boolean },
) {
  const ordered: Block[] = []
  const blocks = new Map<number, Block>()
  const output: OutputItem[] = []
  let cursor = 0
  let usage: Usage | undefined
  let finish: Finish | undefined

  function requireToolCallsAllowed() {
    if (!allowToolCalls) throw new ResponsesError(502, 'server_error', 'The DSH model produced a tool call after tool calls were disabled.')
  }

  async function flush() {
    while (cursor < ordered.length) {
      const block = ordered[cursor]
      const truncated = finish?.reason.kind === 'max-tokens' && !block.ended
      if (block.type === 'tool-call' && truncated) { cursor++; continue }
      if (!block.item) {
        const item = initialItem(block, tools)
        if (!item) {
          if (finish) throw malformed()
          return
        }
        block.item = item
        await emit?.('response.output_item.added', { output_index: block.index, item })
        const part = { item_id: item.id, output_index: block.index }
        if (block.type === 'text') await emit?.('response.content_part.added', { ...part, content_index: 0, part: outputText('') })
        if (block.type === 'reasoning') await emit?.('response.reasoning_summary_part.added', { ...part, summary_index: 0, part: summaryText('') })
      }
      const details = { item_id: block.item.id, output_index: block.index }
      const delta = block.value.slice(block.sent)
      if (delta && emit) {
        if (block.type === 'text') await emit('response.output_text.delta', { ...details, content_index: 0, delta })
        if (block.type === 'reasoning') await emit('response.reasoning_summary_text.delta', { ...details, summary_index: 0, delta })
        if (block.item.type === 'function_call') await emit('response.function_call_arguments.delta', { ...details, delta })
        block.sent = block.value.length
      }
      // Codex tracks one active item. Only hold reasoning until finish when the upstream adapter can emit a replay signature.
      if (!finish && (!block.ended || (deferReasoningStop && block.type === 'reasoning'))) return
      const item = finishItem(block, block.item, finish?.replayState, options, truncated)
      if (emit) {
        if (item.type === 'message') {
          await emit('response.output_text.done', { ...details, content_index: 0, text: item.content[0].text })
          await emit('response.content_part.done', { ...details, content_index: 0, part: item.content[0] })
        }
        if (item.type === 'reasoning') {
          await emit('response.reasoning_summary_text.done', { ...details, summary_index: 0, text: item.summary[0].text })
          await emit('response.reasoning_summary_part.done', { ...details, summary_index: 0, part: item.summary[0] })
        }
        if (item.type === 'function_call') await emit('response.function_call_arguments.done', { ...details, arguments: item.arguments })
        if (item.type === 'custom_tool_call') {
          const call = { ...details, call_id: item.call_id }
          if (item.input) await emit('response.custom_tool_call_input.delta', { ...call, delta: item.input })
          await emit('response.custom_tool_call_input.done', { ...call, input: item.input })
        }
        await emit('response.output_item.done', { output_index: block.index, item })
      }
      output.push(item)
      cursor++
    }
  }

  for await (const chunk of llm.stream(options)) {
    options.signal.throwIfAborted()
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      const { reason } = chunk
      if (reason.kind === 'tool-calls') requireToolCallsAllowed()
      if (reason.kind !== 'stop' && reason.kind !== 'tool-calls' && reason.kind !== 'max-tokens') {
        throw modelError('failure' in reason ? reason.failure : undefined)
      }
      finish = chunk
      await flush()
      return { output, usage: usageOf(usage), end_turn: reason.kind !== 'tool-calls', incomplete: reason.kind === 'max-tokens' }
    }
    const type = chunk.type === 'block-start' ? chunk.blockType : chunk.type === 'block-end' ? chunk.block?.type
      : chunk.type === 'text-delta' ? 'text' : chunk.type === 'reasoning-delta' ? 'reasoning'
        : chunk.type === 'tool-call-delta' ? 'tool-call' : undefined
    if (type !== 'text' && type !== 'reasoning' && type !== 'tool-call') throw malformed()
    if (type === 'tool-call') requireToolCallsAllowed()
    let block = blocks.get(chunk.index)
    if (!block) {
      block = { type, index: ordered.length, value: '', sent: 0 }
      blocks.set(chunk.index, block)
      ordered.push(block)
    }
    if (block.type !== type) throw malformed()
    if (block.ended) continue
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') block.value += chunk.text
    if (chunk.type === 'tool-call-delta') {
      block.callId ||= chunk.id
      block.name ||= chunk.name
      block.value += chunk.argumentsDelta
    }
    if (chunk.type === 'block-end') {
      block.ended = true
      const final = chunk.block
      if (final.type === 'tool-call') {
        block.callId ||= final.id
        block.name ||= final.name
        block.final = final.arguments || '{}'
      } else if (final.type === 'text' || final.type === 'reasoning') {
        block.final = final.text
      } else throw malformed()
      if (block.final.startsWith(block.value)) block.value = block.final
    }
    await flush()
  }
  throw malformed()
}
