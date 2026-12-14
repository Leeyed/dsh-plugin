import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { BridgeError, malformed, modelError } from './dsh-bridge-error.mjs'
import { reasoningSignature } from './dsh-replay-signature.mjs'

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

const stopReasons = { stop: 'end_turn', 'tool-calls': 'tool_use', 'max-tokens': 'max_tokens' } as const
type Usage = Extract<StreamChunk, { type: 'usage' }>['usage']
type GenerationOptions = GenerateOptions & { signal: AbortSignal }
type GenerateResult = {
  content: OutputBlock[]
  usage: ReturnType<typeof wireUsage>
  stop_reason: (typeof stopReasons)[keyof typeof stopReasons]
  stop_sequence: null
}

type OutputBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }

type Delta =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'input_json_delta'; partial_json: string }
  | { type: 'signature_delta'; signature: string }

type StreamEvent =
  | ['content_block_start', { index: number; content_block: OutputBlock }]
  | ['content_block_delta', { index: number; delta: Delta }]
  | ['content_block_stop', { index: number }]

type Block = {
  type: 'text' | 'reasoning' | 'tool-call'
  index: number
  value: string
  sent: number
  id?: string
  name?: string
  final?: string
  signature?: string
  started?: boolean
  ended?: boolean
  stopped?: boolean
}

export function wireUsage(usage?: Usage) {
  const reasoning = usage?.reasoningTokens
  return {
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
    cache_creation_input_tokens: usage?.cacheWriteTokens ?? 0,
    ...(reasoning !== undefined && Number.isSafeInteger(reasoning) && reasoning > 0
      ? { output_tokens_details: { thinking_tokens: reasoning } } : {}),
  }
}

function wireBlock(block: Block): OutputBlock {
  if (block.type === 'text') return { type: 'text', text: '' }
  if (block.type === 'reasoning') return { type: 'thinking', thinking: '', signature: '' }
  if (!block.id || !block.name) throw malformed()
  return { type: 'tool_use', id: block.id, name: block.name, input: {} }
}

function completeBlock(block: Block): OutputBlock {
  const result = wireBlock(block)
  if (result.type === 'text') result.text = block.value
  else if (result.type === 'thinking') {
    result.thinking = block.value
    result.signature = block.signature ?? ''
  } else {
    let input: unknown
    try {
      input = JSON.parse(block.final || block.value || '{}')
    } catch {
      throw malformed()
    }
    if (!isObject(input)) throw malformed()
    result.input = input
  }
  return result
}

export async function generateMessages(
  llm: { stream(options: GenerationOptions): AsyncIterable<StreamChunk> },
  options: GenerationOptions,
  emit?: (...event: StreamEvent) => void | Promise<void>,
  { allowToolCalls = true, deferReasoningStop = true } = {},
): Promise<GenerateResult> {
  const blocks = new Map<number, Block>()
  const ordered: Block[] = []
  // A tool and the blocks after it stay ordered but uncommitted until finish.
  let firstTool = Infinity
  let usage: Usage | undefined

  function checkToolCalls() {
    if (!allowToolCalls) throw new BridgeError(502, 'The DSH model produced a tool call after tool calls were disabled.')
  }

  async function flushBlock(block: Block, index: number) {
    if (!emit) return
    if (!block.started) {
      block.started = true
      await emit('content_block_start', { index, content_block: wireBlock(block) })
    }
    const value = block.value.slice(block.sent)
    if (value) {
      const delta: Delta = block.type === 'text' ? { type: 'text_delta', text: value }
        : block.type === 'reasoning' ? { type: 'thinking_delta', thinking: value }
          : { type: 'input_json_delta', partial_json: value }
      block.sent = block.value.length
      await emit('content_block_delta', { index, delta })
    }
    if (block.ended && !block.stopped && (block.type !== 'reasoning' || !deferReasoningStop || block.signature !== undefined)) {
      if (block.signature) {
        await emit('content_block_delta', { index, delta: { type: 'signature_delta', signature: block.signature } })
      }
      block.stopped = true
      await emit('content_block_stop', { index })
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
      if (reason.kind !== 'stop' && reason.kind !== 'tool-calls' && reason.kind !== 'max-tokens') {
        if (emit) {
          let index = firstTool
          for (const block of ordered.slice(firstTool)) if (block.type !== 'tool-call') await flushBlock(block, index++)
        }
        throw modelError('failure' in reason ? reason.failure : undefined)
      }
      if (reason.kind === 'tool-calls') checkToolCalls()
      const content: OutputBlock[] = []
      let wireIndex = 0
      for (const block of ordered) {
        if (block.type === 'reasoning') block.signature = reasoningSignature(chunk.replayState, block.index, options)
        block.ended = true
        if (block.type === 'tool-call') {
          if (reason.kind === 'max-tokens') continue
          if (!block.id || !block.name) throw malformed()
        }
        if (emit) await flushBlock(block, wireIndex++)
        else content.push(completeBlock(block))
      }
      return { content, usage: wireUsage(usage), stop_reason: stopReasons[reason.kind], stop_sequence: null }
    }
    const type = chunk.type === 'block-start' ? chunk.blockType
      : chunk.type === 'block-end' ? chunk.block?.type
        : chunk.type === 'tool-call-delta' ? 'tool-call'
          : chunk.type === 'text-delta' ? 'text'
            : chunk.type === 'reasoning-delta' ? 'reasoning' : undefined
    if (type !== 'text' && type !== 'reasoning' && type !== 'tool-call') throw malformed()
    if (type === 'tool-call') checkToolCalls()
    let block = blocks.get(chunk.index)
    if (!block) {
      block = { type, index: ordered.length, value: '', sent: 0 }
      if (type === 'tool-call') firstTool = Math.min(firstTool, block.index)
      blocks.set(chunk.index, block)
      ordered.push(block)
    }
    if (block.ended) continue
    if (block.type !== type) throw malformed()
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') block.value += chunk.text
    if (chunk.type === 'tool-call-delta') {
      block.id ||= chunk.id
      block.name ||= chunk.name
      block.value += chunk.argumentsDelta
    }
    if (chunk.type === 'block-end') {
      block.ended = true
      const final = chunk.block
      if (final.type === 'tool-call') {
        block.id ||= final.id
        block.name ||= final.name
        block.final = final.arguments || '{}'
        if (block.final.startsWith(block.value)) block.value = block.final
      } else if ((final.type === 'text' || final.type === 'reasoning') && final.text.startsWith(block.value)) {
        block.value = final.text
      }
    }
    if (emit && block.index < firstTool) await flushBlock(block, block.index)
  }
  throw malformed()
}
