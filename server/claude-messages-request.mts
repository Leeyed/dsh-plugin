import { randomUUID } from 'node:crypto'
import type {
  AssistantMessage, FileBlock, GenerateOptions, ImageBlock, Message, RequestUserInput, TextBlock, ToolCallBlock,
  ToolResultMessage, ToolSchema,
} from '@deepseek-ai/dsh-llm/types'
import { invalid } from './dsh-bridge-error.mjs'
import { admitImageBatch, type ImageAdmission } from './dsh-image-admission.mjs'
import { readSignature } from './dsh-replay-signature.mjs'

type AdmittedPart = TextBlock | ImageBlock | FileBlock
type ImageInput = Parameters<ImageAdmission['admitPromptContent']>[0][number]
type ModelInfo = { systemPromptUpdate?: string } | undefined

export type ClaudeRequestBinding = {
  provider: string
  model: string
  sessionId?: string
  reasoningEffort?: string
  maxTokens?: number
  attachments?: ImageAdmission<AdmittedPart>
  imageSupported?: boolean
  llm: {
    resolveModelInfo?(provider: string, model: string, signal: AbortSignal): Promise<ModelInfo> | ModelInfo
  }
}

type SystemMessage = Omit<Extract<Message, { role: 'system' }>, 'content'> & { content: TextBlock[] }
type ClaudeMessage = AssistantMessage | SystemMessage | RequestUserInput | ToolResultMessage
type RequestOptions = Omit<GenerateOptions, 'messages'> & { signal: AbortSignal; messages: ClaudeMessage[] }
type ImageSlot = { image: ImageInput; content: AdmittedPart[]; index: number }

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function contentBlocks(value: unknown): unknown[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!isArray(value)) throw invalid('Expected message content to be a string or an array.')
  return value
}

function textBlock(block: unknown): TextBlock {
  if (!isObject(block) || block.type !== 'text' || typeof block.text !== 'string') {
    throw invalid('Expected a text content block.')
  }
  return { type: 'text', text: block.text }
}

function userBlock(block: unknown, content: AdmittedPart[], images: ImageSlot[]): void {
  if (!isObject(block) || block.type !== 'image') {
    content.push(textBlock(block))
    return
  }
  const source = block.source
  if (!isObject(source) || source.type !== 'base64' || !nonEmptyString(source.media_type) || !nonEmptyString(source.data)) {
    throw invalid('Expected a base64 image source with media_type and data.')
  }
  const image: ImageInput = { type: 'image', mediaType: source.media_type, data: source.data }
  // Reserve the position; no image bytes or unfinished content reach GenerateOptions' caller.
  images.push({ image, content, index: content.length })
  content.length += 1
}

function assistantMessage(blocks: unknown[], provider: string, model: string): AssistantMessage {
  const replayBlocks: { type: 'reasoning' | 'tool-call' | 'text'; signature?: string }[] = []
  const content: AssistantMessage['content'][number][] = []
  for (const value of blocks) {
    const block = isObject(value) ? value : undefined
    if (block?.type === 'redacted_thinking') continue
    if (block?.type === 'thinking' && typeof block.thinking === 'string') {
      const signature = readSignature(block.signature, provider, model)
      replayBlocks.push(signature ? { type: 'reasoning', signature } : { type: 'reasoning' })
      content.push({ type: 'reasoning', text: block.thinking })
      continue
    }
    if (block?.type === 'tool_use' && nonEmptyString(block.id) && nonEmptyString(block.name) && isObject(block.input)) {
      replayBlocks.push({ type: 'tool-call' })
      content.push({ type: 'tool-call', id: block.id as ToolCallBlock['id'], name: block.name, arguments: JSON.stringify(block.input) })
      continue
    }
    replayBlocks.push({ type: 'text' })
    content.push(textBlock(value))
  }
  const source: AssistantMessage['source'] = { kind: 'model', provider, model }
  if (replayBlocks.some(block => block.signature)) {
    source.replayState = { response: { kind: 'deepseek-messages', version: 1, model }, blocks: replayBlocks }
  }
  return { id: randomUUID() as AssistantMessage['id'], role: 'assistant', content, source }
}

function systemMessage(content: TextBlock[]): SystemMessage {
  return { id: randomUUID() as SystemMessage['id'], role: 'system', source: { kind: 'system-prompt' }, content }
}

function requestMessages(messages: unknown[], provider: string, model: string, imageBatches: ImageSlot[][]): ClaudeMessage[] {
  const translated: ClaudeMessage[] = []
  for (const value of messages) {
    const message = isObject(value) ? value : undefined
    const blocks = contentBlocks(message?.content)
    if (message?.role === 'assistant') {
      translated.push(assistantMessage(blocks, provider, model))
      continue
    }
    if (message?.role === 'system') {
      translated.push(systemMessage(blocks.map(textBlock)))
      continue
    }
    if (message?.role !== 'user') throw invalid('Expected a user, assistant, or system message.')
    const images: ImageSlot[] = []
    let content: AdmittedPart[] = []
    for (const block of blocks) {
      if (!isObject(block) || block.type !== 'tool_result') {
        userBlock(block, content, images)
        continue
      }
      if (!nonEmptyString(block.tool_use_id) || (block.is_error !== undefined && typeof block.is_error !== 'boolean')) {
        throw invalid('Expected a tool_result with a tool_use_id and optional boolean is_error.')
      }
      if (content.length > 0) {
        translated.push({ role: 'user', content })
        content = []
      }
      const callId = block.tool_use_id as ToolResultMessage['toolCallId']
      const id = randomUUID() as ToolResultMessage['id']
      const isError = block.is_error ?? false
      const toolContent: AdmittedPart[] = []
      contentBlocks(block.content ?? []).forEach(part => userBlock(part, toolContent, images))
      translated.push({ id, role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, isError, content: toolContent })
    }
    if (content.length > 0 || blocks.length === 0) translated.push({ role: 'user', content })
    if (images.length > 0) imageBatches.push(images)
  }
  return translated
}

function isHosted(tool: unknown): boolean {
  return isObject(tool) && nonEmptyString(tool.type) && tool.type !== 'custom' && tool.input_schema === undefined
}

function customTool(tool: unknown): ToolSchema {
  if (!isObject(tool) || !nonEmptyString(tool.name) || !isObject(tool.input_schema)) {
    throw invalid('Expected a custom tool with name and input_schema.')
  }
  return {
    name: tool.name,
    parameters: tool.input_schema,
    description: typeof tool.description === 'string' ? tool.description : '',
    ...(tool.defer_loading === true ? { deferLoading: true } : {}),
  }
}

async function projectSystemMessages(llm: ClaudeRequestBinding['llm'], options: RequestOptions): Promise<void> {
  if (!options.messages.some(message => message.role === 'system')) return

  const model = await llm.resolveModelInfo?.(options.provider, options.model, options.signal)
  const inHistory = model?.systemPromptUpdate === 'in-history'
  let system = options.system ?? ''
  const messages: ClaudeMessage[] = []
  if (inHistory && system) messages.push(systemMessage([{ type: 'text', text: system }]))

  // Claude reminders are additive; in-history updates carry the complete effective prompt.
  for (const message of options.messages) {
    if (message.role !== 'system') {
      messages.push(message)
      continue
    }
    const reminder = message.content.map(block => block.text).filter(Boolean).join('\n\n')
    if (!reminder) continue
    system = [system, reminder].filter(Boolean).join('\n\n')
    if (inHistory) messages.push({ ...message, content: [{ type: 'text', text: system }] })
  }
  options.messages = messages
  if (inHistory || !system) delete options.system
  else options.system = system
}

async function admitImages(imageBatches: ImageSlot[][], { attachments, imageSupported }: ClaudeRequestBinding,
  signal: AbortSignal): Promise<void> {
  for (const images of imageBatches) {
    const admitted = await admitImageBatch(images.map(({ image }) => image), attachments, imageSupported, signal)
    for (const [position, { content, index }] of images.entries()) content[index] = admitted[position]
  }
}

export async function claudeRequest(input: unknown, binding: ClaudeRequestBinding, signal: AbortSignal):
  Promise<{ options: GenerateOptions & { signal: AbortSignal }; stream: boolean; allowToolCalls: boolean }> {
  if (!isObject(input) || !isArray(input.messages) || !input.messages.length) {
    throw invalid('Expected a nonempty messages array.')
  }
  const requestedTokens = input.max_tokens
  if (typeof requestedTokens !== 'number' || !Number.isSafeInteger(requestedTokens) || requestedTokens <= 0) {
    throw invalid('Expected a positive integer max_tokens.')
  }
  if (input.stream !== undefined && typeof input.stream !== 'boolean') throw invalid('Expected a boolean stream field.')

  const { provider, model, sessionId, reasoningEffort, maxTokens } = binding
  const imageBatches: ImageSlot[][] = []
  const options: RequestOptions = {
    provider, model, messages: requestMessages(input.messages, provider, model, imageBatches), signal,
    maxTokens: maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0
      ? Math.min(requestedTokens, maxTokens) : requestedTokens,
    ...(sessionId === undefined ? {} : { sessionId: sessionId as NonNullable<GenerateOptions['sessionId']> }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as NonNullable<GenerateOptions['reasoningEffort']> }),
  }
  if (input.system !== undefined) {
    options.system = contentBlocks(input.system).map(block => textBlock(block).text).join('\n\n')
  }
  if (input.tools !== undefined) {
    if (!isArray(input.tools)) throw invalid('Expected a tools array.')
    if (input.tools.length > 0 && input.tools.every(isHosted) &&
      (!isObject(input.tool_choice) || input.tool_choice.type !== 'none')) {
      throw invalid('Hosted Claude tools are unavailable through the DSH route.')
    }
    options.tools = input.tools.filter(tool => !isHosted(tool)).map(customTool)
  }
  const choice = input.tool_choice
  if (choice !== undefined) {
    if (!isObject(choice) || (choice.type !== 'auto' && choice.type !== 'none' && choice.type !== 'any' && choice.type !== 'tool')) {
      throw invalid('Invalid Claude tool_choice.')
    }
    if (choice.disable_parallel_tool_use !== undefined && typeof choice.disable_parallel_tool_use !== 'boolean') {
      throw invalid('Expected a boolean disable_parallel_tool_use.')
    }
    if (choice.type === 'tool') throw invalid('The DSH route does not support forcing a specific tool. Use auto or none.')
    if (choice.type === 'none') delete options.tools
    // Degrade soft constraints ('any', disable_parallel_tool_use) to auto.
  }
  // Cache breakpoints are adapter-owned; GenerateOptions cannot carry Claude cache_control.
  if (input.temperature !== undefined) {
    if (typeof input.temperature !== 'number' || !Number.isFinite(input.temperature) || input.temperature < 0 || input.temperature > 1) {
      throw invalid('Expected temperature between 0 and 1.')
    }
    options.temperature = input.temperature
  }
  if (input.stop_sequences !== undefined) {
    if (!isArray(input.stop_sequences) || !input.stop_sequences.every(nonEmptyString)) {
      throw invalid('Expected stop_sequences to contain nonempty strings.')
    }
    options.stop = input.stop_sequences
  }

  await projectSystemMessages(binding.llm, options)
  await admitImages(imageBatches, binding, signal)
  signal.throwIfAborted()
  return { options, stream: Boolean(input.stream), allowToolCalls: input.tool_choice === undefined || Boolean(options.tools?.length) }
}
