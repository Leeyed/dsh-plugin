import { randomUUID } from 'node:crypto'
import type {
  AssistantMessage, GenerateOptions, ImageBlock, ReasoningBlock, RequestMessage, TextBlock, ToolCallBlock,
  ToolResultMessage, ToolSchema,
} from '@deepseek-ai/dsh-llm/types'
import { invalid } from './dsh-bridge-error.mjs'
import { admitImageBatch, type ImageAdmission } from './dsh-image-admission.mjs'
import { readSignature } from './dsh-replay-signature.mjs'

export type GeminiRequestBinding = {
  provider: string; model: string; sessionId?: string; reasoningEffort?: string; maxTokens?: number
  imageSupported?: boolean
  attachments?: ImageAdmission
}

type Row = Record<string, unknown>
type InlineImage = Parameters<ImageAdmission['admitPromptContent']>[0][number]
type PromptPart = TextBlock | InlineImage
type ToolResult = Omit<ToolResultMessage, 'content'> & { content: PromptPart[] }
type PromptMessage = ToolResult | { role: 'user'; content: PromptPart[] }
type PreparedBatch = AssistantMessage | PromptMessage[]
type AssistantPart = TextBlock | ToolCallBlock | (ReasoningBlock & { envelope?: string })

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

// Gemini's Schema uses enum names like OBJECT; parametersJsonSchema is already JSON Schema.
function jsonSchema(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value
  const schema: Row = { ...value }
  if (typeof schema.type === 'string') schema.type = schema.type.toLowerCase()
  if (schema.properties) {
    schema.properties = Object.fromEntries(Object.entries(schema.properties).map(([name, child]) => [name, jsonSchema(child)]))
  }
  if (schema.items) schema.items = jsonSchema(schema.items)
  if (Array.isArray(schema.anyOf)) schema.anyOf = schema.anyOf.map(jsonSchema)
  if (schema.nullable && typeof schema.type === 'string') schema.type = [schema.type, 'null']
  delete schema.nullable
  return schema
}

function requestTools(value: unknown): ToolSchema[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw invalid('Expected a Gemini tools array.')
  return value.flatMap(group => {
    if (!isRow(group) || !Array.isArray(group.functionDeclarations)) throw invalid('Unsupported Gemini hosted tool.')
    return group.functionDeclarations.map(fn => {
      if (!isRow(fn) || !nonEmptyString(fn.name)) throw invalid('Expected a Gemini function declaration with a name.')
      const parameters = fn.parametersJsonSchema ?? jsonSchema(fn.parameters ?? { type: 'object', properties: {} })
      if (!isRow(parameters)) throw invalid('Expected a Gemini function declaration with an object schema.')
      return { name: fn.name, parameters, description: typeof fn.description === 'string' ? fn.description : '' }
    })
  })
}

function promptPart(part: unknown): PromptPart {
  if (isRow(part)) {
    if (typeof part.text === 'string') return { type: 'text', text: part.text }
    if (isRow(part.inlineData)) {
      const { mimeType, data } = part.inlineData
      if (nonEmptyString(mimeType) && nonEmptyString(data)) return { type: 'image', mediaType: mimeType, data }
      throw invalid('Expected a Gemini inline image with mimeType and data.')
    }
  }
  throw invalid('Unsupported Gemini content part.')
}

function jsonText(value: unknown, message: string): string {
  let text: string | undefined
  try { text = JSON.stringify(value) } catch { /* Not a JSON payload. */ }
  if (text === undefined) throw invalid(message)
  return text
}

function assistantMessage(parts: AssistantPart[], { provider, model }: GeminiRequestBinding): AssistantMessage {
  const blocks = parts.map(part => {
    const signature = part.type === 'reasoning' ? readSignature(part.envelope, provider, model) : undefined
    return signature ? { type: part.type, signature } : { type: part.type }
  })
  const replayState = blocks.some(block => block.signature)
    ? { response: { kind: 'deepseek-messages', version: 1, model }, blocks }
    : undefined
  return {
    id: randomUUID() as AssistantMessage['id'], role: 'assistant',
    content: parts.map(part => part.type === 'reasoning' ? { type: 'reasoning', text: part.text } : part),
    source: { kind: 'model', provider, model, ...(replayState === undefined ? {} : { replayState }) },
  }
}

function requestBatches(contents: unknown, binding: GeminiRequestBinding): PreparedBatch[] {
  if (!Array.isArray(contents)) throw invalid('Expected a Gemini contents array.')
  const pending: Pick<ToolCallBlock, 'name' | 'id'>[] = []
  const batches: PreparedBatch[] = []
  for (const [turn, message] of contents.entries()) {
    if (!isRow(message) || !Array.isArray(message.parts)) throw invalid('Invalid Gemini message.')
    const { role = 'user', parts } = message
    if (role !== 'user' && role !== 'model') throw invalid('Invalid Gemini message.')

    let run: PromptMessage[] = []
    let prompt: PromptPart[] = []
    let assistant: AssistantPart[] = []
    const flushRun = () => {
      if (run.length) { batches.push(run); run = [] }
    }
    const flushAssistant = () => {
      if (!assistant.length) return
      flushRun()
      batches.push(assistantMessage(assistant, binding))
      assistant = []
    }
    const flushPrompt = () => {
      if (prompt.length) { run.push({ role: 'user', content: prompt }); prompt = [] }
    }
    for (const [index, part] of parts.entries()) {
      if (!isRow(part)) throw invalid('Unsupported Gemini content part.')
      if (role === 'model' && part.functionCall) {
        if (!isRow(part.functionCall)) throw invalid('Invalid Gemini function call.')
        const { name, args = {} } = part.functionCall
        const id = part.functionCall.id || `call_${turn}_${index}`
        if (!nonEmptyString(id) || !nonEmptyString(name) || !isRow(args)) throw invalid('Invalid Gemini function call.')
        const call = { id: id as ToolCallBlock['id'], name }
        assistant.push({ type: 'tool-call', ...call, arguments: jsonText(args, 'Invalid Gemini function arguments.') })
        pending.push(call)
      } else if (part.functionResponse) {
        if (!isRow(part.functionResponse)) throw invalid('Invalid Gemini function response.')
        const { name, id, response, parts: media = [] } = part.functionResponse
        const matched = pending.findIndex(call => id ? call.id === id : call.name === name)
        if (matched < 0) throw invalid('Gemini tool response has no matching request.')
        if (!Array.isArray(media)) throw invalid('Expected a Gemini function response parts array.')
        const [{ id: callId }] = pending.splice(matched, 1)
        // AGY replay can supply tool results inside model turns. They still break assistant history.
        flushAssistant()
        flushPrompt()
        run.push({
          id: randomUUID() as ToolResultMessage['id'], role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
          isError: isRow(response) && Boolean(response.error),
          content: [{ type: 'text', text: jsonText(response ?? {}, 'Invalid Gemini function response.') }, ...media.map(promptPart)],
        })
      } else if (role === 'model' && part.thought) {
        const text = part.text ?? ''
        if (typeof text !== 'string') throw invalid('Expected text in a Gemini thought.')
        const envelope = nonEmptyString(part.thoughtSignature) ? Buffer.from(part.thoughtSignature, 'base64').toString('utf8') : undefined
        if (!text && envelope) {
          const target = assistant.find(item => item.type === 'reasoning' && !item.envelope)
          if (target?.type === 'reasoning') { target.envelope = envelope; continue }
        }
        assistant.push({ type: 'reasoning', text, envelope })
      } else if (role === 'model') {
        if (typeof part.text !== 'string') throw invalid('Expected text, a thought, or a function call in Gemini model content.')
        assistant.push({ type: 'text', text: part.text })
      } else {
        prompt.push(promptPart(part))
      }
    }
    flushAssistant()
    flushPrompt()
    flushRun()
  }
  return batches
}

async function admitRun(run: PromptMessage[], binding: GeminiRequestBinding, signal: AbortSignal): Promise<RequestMessage[]> {
  const images = run.flatMap(message => message.content.filter(part => part.type === 'image'))
  const admitted = images.length ? await admitImageBatch(images, binding.attachments, binding.imageSupported, signal) : []
  let index = 0
  return run.map(message => ({
    ...message,
    // Admission owns attachment validation and preserves input order and count.
    content: message.content.map(part => part.type === 'text' ? part : admitted[index++] as ImageBlock),
  }))
}

export async function geminiOptions(input: unknown, binding: GeminiRequestBinding, signal: AbortSignal):
  Promise<GenerateOptions & { signal: AbortSignal; topP?: number }> {
  if (!isRow(input)) throw invalid('Invalid Gemini request.')
  const config = isRow(input.generationConfig) ? input.generationConfig : {}
  const { maxOutputTokens, stopSequences, temperature, topP } = config
  // Preserve the old numeric coercion and validate the effective limit, not the pre-cap value.
  const maxTokens = Math.min((maxOutputTokens ?? binding.maxTokens ?? 8192) as number, binding.maxTokens ?? Infinity)
  if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) throw invalid('Expected a positive integer output token limit.')
  if (stopSequences !== undefined && (!Array.isArray(stopSequences) || !stopSequences.every(nonEmptyString))) {
    throw invalid('Expected Gemini stopSequences to contain nonempty strings.')
  }
  const tools = requestTools(input.tools)
  let system: string | undefined
  if (isRow(input.systemInstruction)) {
    const { parts } = input.systemInstruction
    if (parts != null) {
      if (!Array.isArray(parts)) throw invalid('Expected a Gemini systemInstruction parts array.')
      system = parts.map(part => {
        if (!isRow(part) || typeof part.text !== 'string') throw invalid('Expected text in Gemini systemInstruction.')
        return part.text
      }).join('\n\n')
    }
  }
  const batches = requestBatches(input.contents, binding)
  if (!batches.length) throw invalid('Expected nonempty Gemini contents.')

  // Native turn and assistant boundaries end a batch; tool results within a user run do not.
  const messages: RequestMessage[] = []
  for (const batch of batches) {
    if (Array.isArray(batch)) {
      for (const message of await admitRun(batch, binding, signal)) messages.push(message)
    } else messages.push(batch)
  }
  return {
    provider: binding.provider, model: binding.model, messages, signal, maxTokens, tools,
    ...(binding.sessionId === undefined ? {} : { sessionId: binding.sessionId as NonNullable<GenerateOptions['sessionId']> }),
    ...(binding.reasoningEffort === undefined ? {} : { reasoningEffort: binding.reasoningEffort as NonNullable<GenerateOptions['reasoningEffort']> }),
    ...(system === undefined ? {} : { system }),
    ...(stopSequences === undefined ? {} : { stop: stopSequences }),
    // The old Gemini bridge forwarded sampling values as-is, unlike the Claude route.
    ...(temperature === undefined ? {} : { temperature: temperature as number }),
    ...(topP === undefined ? {} : { topP: topP as number }),
  }
}
