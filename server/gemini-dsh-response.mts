import type { StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { malformed, modelError } from './dsh-bridge-error.mjs'
import { reasoningSignature } from './dsh-replay-signature.mjs'

type GeminiPart =
  | { text: string; thought?: true; thoughtSignature?: string }
  | { functionCall: { id: string; name: string; args: Record<string, unknown> } }

type FinishReason = 'STOP' | 'MAX_TOKENS'
type Usage = Extract<StreamChunk, { type: 'usage' }>['usage']

export type GeminiPacket = {
  candidates: [{ content: { role: 'model'; parts: GeminiPart[] }; index: 0; finishReason?: FinishReason }]
  usageMetadata?: {
    promptTokenCount: number
    candidatesTokenCount: number
    totalTokenCount: number
    cachedContentTokenCount?: number
    thoughtsTokenCount?: number
  }
}

type Block = { position: number; ended?: boolean } & (
  | { type: 'text' | 'reasoning'; text: string; sent: number; signature?: string; thoughtClosed?: boolean }
  | { type: 'tool-call'; id?: string; name?: string; args: string; finalArgs?: string }
)

function packet(parts: GeminiPart[], finishReason?: FinishReason, usage?: Usage): GeminiPacket {
  const result: GeminiPacket = { candidates: [{ content: { role: 'model', parts }, index: 0 }] }
  if (finishReason) {
    result.candidates[0].finishReason = finishReason
    const cached = usage?.cacheReadTokens ?? 0
    const prompt = (usage?.inputTokens ?? 0) + cached + (usage?.cacheWriteTokens ?? 0)
    const output = usage?.outputTokens ?? 0
    const thoughts = usage?.reasoningTokens
    result.usageMetadata = {
      promptTokenCount: prompt,
      candidatesTokenCount: output,
      totalTokenCount: prompt + output,
      ...(cached > 0 ? { cachedContentTokenCount: cached } : {}),
      ...(thoughts !== undefined && Number.isSafeInteger(thoughts) && thoughts > 0 ? { thoughtsTokenCount: thoughts } : {}),
    }
  }
  return result
}

function textPart(type: 'text' | 'reasoning', text: string, signature?: string): GeminiPart {
  if (type === 'text') return { text }
  return { thought: true, text, ...(signature ? { thoughtSignature: Buffer.from(signature).toString('base64') } : {}) }
}

function parseArgs(json: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(json || '{}')
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** Writes only intermediate packets; the caller sends the returned terminal packet. */
export async function generateGemini(
  stream: AsyncIterable<StreamChunk>,
  context: { provider: string; model: string; signal: AbortSignal; deferReasoningStop?: boolean },
  write?: (packet: GeminiPacket) => Promise<void>,
): Promise<GeminiPacket> {
  const { signal, deferReasoningStop = true } = context
  const blocks = new Map<number, Block>()
  const ordered: Block[] = []
  let firstTool = Infinity
  let usage: Usage | undefined

  const send = write && ((part: GeminiPart) => {
    signal.throwIfAborted()
    return write(packet([part]))
  })

  async function publish(block: Block) {
    if (!send) return
    if (block.type === 'tool-call') return

    const text = block.text.slice(block.sent)
    if (text) {
      block.sent = block.text.length
      await send(textPart(block.type, text))
    }
    if (block.type === 'reasoning' && block.ended && !block.thoughtClosed && (!deferReasoningStop || block.signature !== undefined)) {
      block.thoughtClosed = true
      if (block.signature) await send(textPart('reasoning', '', block.signature))
    }
  }

  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      const { reason } = chunk
      if (reason.kind !== 'stop' && reason.kind !== 'tool-calls' && reason.kind !== 'max-tokens') {
        if (write) for (const block of ordered.slice(firstTool)) await publish(block)
        throw modelError('failure' in reason ? reason.failure : undefined)
      }
      const truncated = reason.kind === 'max-tokens'
      const parts: GeminiPart[] = []
      let badToolCall = false
      for (const block of ordered) {
        block.ended = true
        if (block.type === 'reasoning') block.signature = reasoningSignature(chunk.replayState, block.position, context)
        if (block.type === 'tool-call') {
          if (truncated) continue
          if (!block.id || !block.name) throw malformed()
          const args = parseArgs(write ? block.args : block.finalArgs ?? block.args)
          if (!args) {
            if (!write) throw malformed()
            badToolCall = true
            continue
          }
          const part = { functionCall: { id: block.id, name: block.name, args } }
          if (send) await send(part)
          else parts.push(part)
        } else if (write) {
          await publish(block)
        } else {
          parts.push(textPart(block.type, block.text, block.signature))
        }
      }
      if (badToolCall) throw modelError({ status: 502 })
      return packet(parts, truncated ? 'MAX_TOKENS' : 'STOP', usage)
    }

    const type = chunk.type === 'block-start' ? chunk.blockType
      : chunk.type === 'block-end' ? chunk.block?.type
        : chunk.type === 'tool-call-delta' ? 'tool-call'
          : chunk.type === 'text-delta' ? 'text'
            : chunk.type === 'reasoning-delta' ? 'reasoning' : undefined
    if (type !== 'text' && type !== 'reasoning' && type !== 'tool-call') throw malformed()
    let block = blocks.get(chunk.index)
    if (!block) {
      const position = ordered.length
      // FunctionCall packets are actionable; hold this suffix until the finish reason is known.
      if (type === 'tool-call') firstTool = Math.min(firstTool, position)
      block = type === 'tool-call' ? { type, position, args: '' } : { type, position, text: '', sent: 0 }
      blocks.set(chunk.index, block)
      ordered.push(block)
    }
    if (block.ended) continue
    if (block.type !== type) throw malformed()

    if (chunk.type === 'block-end') block.ended = true
    if (block.type === 'tool-call') {
      if (chunk.type === 'tool-call-delta') {
        block.id ||= chunk.id
        block.name ||= chunk.name
        block.args += chunk.argumentsDelta
      } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
        const call = chunk.block
        block.id ||= call.id
        block.name ||= call.name
        block.finalArgs = call.arguments || '{}'
        // Streaming keeps the deltas if the final arguments contradict them.
        if (block.finalArgs.startsWith(block.args)) block.args = block.finalArgs
      }
    } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      block.text += chunk.text
    } else if (chunk.type === 'block-end' && (chunk.block.type === 'text' || chunk.block.type === 'reasoning') && chunk.block.text.startsWith(block.text)) {
      block.text = chunk.block.text
    }
    if (write && block.position < firstTool) await publish(block)
  }
  throw malformed()
}
