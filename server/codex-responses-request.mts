import { createHash, randomUUID } from 'node:crypto'
import type {
  AssistantMessage, FileBlock, GenerateOptions, ImageBlock, ReasoningBlock, RequestMessage, RequestUserInput,
  TextBlock, ToolCallBlock, ToolResultMessage, ToolSchema,
} from '@deepseek-ai/dsh-llm/types'
import { invalid, tooLarge, ResponsesError, replayPrefix } from './codex-responses-wire.mjs'

type PromptPart = TextBlock | { type: 'image'; mediaType: string; data: string }
type AdmittedPart = TextBlock | ImageBlock | FileBlock
type ModelInfo = { systemPromptUpdate?: string } | undefined

export type CodexRequestBinding = {
  provider: string
  model: string
  sessionId?: string
  reasoningEffort?: string
  maxTokens?: number
  imageSupported?: boolean
  attachments?: {
    admitPromptContent(parts: PromptPart[]): Promise<AdmittedPart[]> | AdmittedPart[]
  }
  llm: {
    resolveModelInfo?(provider: string, model: string, signal: AbortSignal): Promise<ModelInfo> | ModelInfo
  }
}

type ToolType = 'function' | 'custom' | 'tool_search'
type ToolEntry = { name: string; namespace?: string; type: ToolType; toolName: string; schema?: ToolSchema }
type SystemPrompt = Omit<Extract<RequestMessage, { role: 'system' }>, 'content'> & { content: [TextBlock] }
type AssistantPart = TextBlock | ReasoningBlock | ToolCallBlock
type Assistant = Omit<AssistantMessage, 'content'> & { content: AssistantPart[] }
type PendingMessage = Assistant | SystemPrompt |
  ((Omit<ToolResultMessage, 'content'> | Omit<RequestUserInput, 'content'>) & { content: PromptPart[] })
type Options = GenerateOptions & { signal: AbortSignal }
type PendingOptions = Omit<Options, 'messages'> & { messages: PendingMessage[] }

const emptySchema = { type: 'object', properties: {} }
const customSchema = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const array = (value: unknown): value is unknown[] => Array.isArray(value)
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const text = (value: string): TextBlock => ({ type: 'text', text: value })

function hostedSearch(tool: unknown): boolean {
  const type = typeof tool === 'string' ? tool : object(tool) ? tool.type : undefined
  return typeof type === 'string' && /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/.test(type)
}

function inputContent(value: unknown, images: false): TextBlock[]
function inputContent(value: unknown, images: true): PromptPart[]
function inputContent(value: unknown, images: boolean): PromptPart[] {
  if (typeof value === 'string') return [text(value)]
  if (!array(value)) throw invalid('Expected a string or content array.')
  return value.map(part => {
    if (object(part)) {
      if ((part.type === 'input_text' || part.type === 'output_text') && typeof part.text === 'string') return text(part.text)
      if (images && part.type === 'input_image') {
        const match = typeof part.image_url === 'string' && /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(part.image_url)
        if (!match) throw invalid('Expected an input_image with a base64 data URL.')
        return { type: 'image', mediaType: match[1], data: match[2] }
      }
    }
    throw invalid('Unsupported Responses input content.')
  })
}

function toolDirectory() {
  const native = new Map<string, ToolEntry>()
  const upstream = new Map<string, ToolEntry>()
  function identify(type: ToolType, name: string, namespace?: string): ToolEntry {
    const key = JSON.stringify([type, namespace, name])
    let entry = native.get(key)
    if (!entry) {
      const candidate = (namespace ? `${namespace}__${name}` : name).replace(/[^a-z0-9_-]/gi, '_')
      let toolName = candidate
      if (candidate.length > 64 || upstream.has(candidate)) {
        const digest = createHash('sha256').update(key).digest('hex').slice(0, 16)
        for (let attempt = 0; ; attempt++) {
          const suffix = attempt ? `_${digest}_${attempt}` : `_${digest}`
          toolName = candidate.slice(0, 64 - suffix.length) + suffix
          if (!upstream.has(toolName)) break
        }
      }
      entry = { name, namespace, type, toolName }
      native.set(key, entry)
      upstream.set(toolName, entry)
    }
    return entry
  }
  function add(specs: unknown, namespace?: string): void {
    if (!array(specs)) throw invalid('Expected a tools array.')
    for (const spec of specs) {
      if (hostedSearch(spec)) continue
      if (!object(spec)) throw invalid('Unsupported Responses tool declaration.')
      const { type } = spec
      if (type === 'namespace' && !namespace && nonempty(spec.name)) {
        add(spec.tools, spec.name)
        continue
      }
      const isSearch = type === 'tool_search' && spec.execution === 'client' && !namespace
      const name = isSearch ? 'tool_search' : spec.name
      if ((!isSearch && type !== 'function' && type !== 'custom') || !nonempty(name)) {
        throw invalid('Unsupported Responses tool declaration.')
      }
      const parameters = type === 'custom' ? customSchema : spec.parameters ?? emptySchema
      if (!object(parameters)) throw invalid('Expected a tool parameters object.')
      const entry = identify(type, name, namespace)
      const description = typeof spec.description === 'string' ? spec.description : ''
      entry.schema = {
        name: entry.toolName, parameters,
        description: type === 'custom' ? `${description}\nPass the tool's raw input in the input string.`.trim() : description,
      }
    }
  }
  return { identify, add, upstream }
}

function readSignature(value: unknown, provider: string, model: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(replayPrefix)) return undefined
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value.slice(replayPrefix.length), 'base64url').toString('utf8'))
    if (array(decoded) && decoded.length === 3) {
      const [route, modelId, signature] = decoded
      if (route === provider && modelId === model && nonempty(signature)) return signature
    }
  } catch { /* Only this bridge's replay payload is applicable here. */ }
  return undefined
}

function systemMessage(value: string): SystemPrompt {
  return { id: randomUUID() as SystemPrompt['id'], role: 'system', source: { kind: 'system-prompt' }, content: [text(value)] }
}

function hasLength(value: unknown): boolean {
  if (array(value) || typeof value === 'string') return value.length > 0
  return object(value) && Boolean(value.length)
}

function translateInput(input: unknown, tools: ReturnType<typeof toolDirectory>,
  { provider, model }: Pick<CodexRequestBinding, 'provider' | 'model'>): PendingMessage[] {
  const items = typeof input === 'string' ? [{ role: 'user', content: input }] : input
  if (!array(items)) throw invalid('Expected input to be a string or an array.')
  const messages: PendingMessage[] = []
  let pending: { assistant: Assistant; replay: { type: AssistantPart['type']; signature?: string }[] } | undefined

  function addAssistant(content: AssistantPart[], signature?: string): void {
    if (!pending) {
      const assistant: Assistant = { id: randomUUID() as AssistantMessage['id'], role: 'assistant',
        source: { kind: 'model', provider, model }, content: [] }
      messages.push(assistant)
      pending = { assistant, replay: [] }
    }
    const { assistant, replay } = pending
    for (const block of content) {
      assistant.content.push(block)
      replay.push(signature ? { type: block.type, signature } : { type: block.type })
    }
    if (signature) assistant.source.replayState = { response: { kind: 'deepseek-messages', version: 1, model }, blocks: replay }
  }

  for (const item of items) {
    if (!object(item)) throw invalid('Unsupported Responses input item.')
    switch (item.type ?? (item.role ? 'message' : undefined)) {
      case 'message': {
        if (item.role === 'user') {
          pending = undefined
          messages.push({ role: 'user', content: inputContent(item.content, true) })
          break
        }
        const content = inputContent(item.content, false)
        if (item.role === 'assistant') addAssistant(content)
        else {
          pending = undefined
          if (item.role === 'system' || item.role === 'developer') messages.push(systemMessage(content.map(part => part.text).join('\n\n')))
          else throw invalid('Unsupported Responses message role.')
        }
        break
      }
      case 'reasoning': {
        const parts = hasLength(item.content) ? item.content : item.summary ?? []
        if (!array(parts) || !parts.every((part): part is { text: string } => object(part) && typeof part.text === 'string')) {
          throw invalid('Invalid reasoning content.')
        }
        const signature = readSignature(item.encrypted_content, provider, model)
        const value = parts.map(part => part.text).join('\n')
        if (value || signature) addAssistant([{ type: 'reasoning', text: value }], signature)
        break
      }
      case 'function_call':
      case 'custom_tool_call':
      case 'tool_search_call': {
        const custom = item.type === 'custom_tool_call'
        const search = item.type === 'tool_search_call'
        const name = search ? 'tool_search' : item.name
        const args = search ? JSON.stringify(item.arguments) : custom ? JSON.stringify({ input: item.input }) : item.arguments
        if (!nonempty(item.call_id) || !nonempty(name) || typeof args !== 'string' || (custom && typeof item.input !== 'string')) {
          throw invalid('Invalid Responses tool call.')
        }
        const type = search ? 'tool_search' : custom ? 'custom' : 'function'
        const { toolName } = tools.identify(type, name, typeof item.namespace === 'string' ? item.namespace : undefined)
        addAssistant([{ type: 'tool-call', id: item.call_id as ToolCallBlock['id'], name: toolName, arguments: args }])
        break
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output': {
        if (!nonempty(item.call_id)) throw invalid('Expected a tool result with a call_id.')
        pending = undefined
        const callId = item.call_id as ToolResultMessage['toolCallId']
        let output = item.output
        if (item.type === 'tool_search_output') {
          tools.add(item.tools)
          output = JSON.stringify(item.tools)
        }
        messages.push({ id: randomUUID() as ToolResultMessage['id'], role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
          content: inputContent(output, true) })
        break
      }
      case 'additional_tools':
        tools.add(item.tools)
        break
      default:
        throw invalid('Unsupported Responses input item.')
    }
  }
  return messages
}

function requestOptions(body: Record<string, unknown>, { provider, model, sessionId, reasoningEffort, maxTokens }: CodexRequestBinding,
  signal: AbortSignal) {
  const { instructions, max_output_tokens: requestedTokens, temperature, tool_choice: choice, stream } = body
  const allowToolCalls = choice !== 'none'
  if (body.previous_response_id != null || body.store === true) throw invalid('Send the complete input history with store disabled.')
  if (stream !== undefined && typeof stream !== 'boolean') throw invalid('Expected a boolean stream field.')
  if (instructions != null && typeof instructions !== 'string') throw invalid('Expected string instructions.')
  if (requestedTokens !== undefined && (typeof requestedTokens !== 'number' || !Number.isSafeInteger(requestedTokens) || requestedTokens <= 0)) {
    throw invalid('Expected a positive integer max_output_tokens.')
  }
  if (temperature !== undefined && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw invalid('Expected temperature between 0 and 2.')
  }
  const allowed = object(choice) ? choice.tools : undefined
  const onlyHosted = (specs: unknown) => array(specs) && specs.length > 0 && specs.every(hostedSearch)
  if (allowToolCalls && (hostedSearch(choice) || onlyHosted(allowed) || onlyHosted(body.tools))) {
    throw invalid('Hosted web search is unavailable through the DSH Responses bridge. Use a local search tool or a direct Codex provider.')
  }
  const tools = toolDirectory()
  if (body.tools != null) tools.add(body.tools)
  const messages = translateInput(body.input, tools, { provider, model })
  const schemas = [...tools.upstream.values()].flatMap(entry => entry.schema ? [entry.schema] : [])
  const maxOutputTokens = requestedTokens === undefined ? undefined
    : maxTokens !== undefined && Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(requestedTokens, maxTokens) : requestedTokens
  const options: PendingOptions = {
    provider, model, messages, signal,
    ...(instructions ? { system: instructions } : {}),
    ...(schemas.length && allowToolCalls ? { tools: schemas } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxTokens: maxOutputTokens }),
    ...(temperature === undefined ? {} : { temperature }),
    ...(sessionId === undefined ? {} : { sessionId: sessionId as NonNullable<GenerateOptions['sessionId']> }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort: reasoningEffort as NonNullable<GenerateOptions['reasoningEffort']> }),
  }
  return { options, tools: tools.upstream, stream: stream === true, allowToolCalls }
}

async function projectSystem(llm: CodexRequestBinding['llm'], options: PendingOptions): Promise<void> {
  if (!options.messages.some(message => message.role === 'system')) return
  const model = await llm.resolveModelInfo?.(options.provider, options.model, options.signal)
  const inHistory = model?.systemPromptUpdate === 'in-history'
  let system = options.system
  const messages: PendingMessage[] = []
  for (const message of options.messages) {
    if (message.role !== 'system') {
      messages.push(message)
      continue
    }
    const update = message.content[0].text
    if (!update) continue
    if (inHistory && messages.length && !messages.some(item => item.role === 'system') && system) {
      messages.unshift(systemMessage(system))
    }
    system = [system, update].filter(Boolean).join('\n\n')
    if (inHistory) messages.push(systemMessage(system))
  }
  options.messages = messages
  if (inHistory && messages.some(item => item.role === 'system')) delete options.system
  else if (system) options.system = system
}

const imageErrorMessages: Partial<Record<string, string>> = {
  TOO_MANY_IMAGES: 'The message exceeds the configured image count limit.',
  UNSUPPORTED_IMAGE_TYPE: 'The image media type is not supported by this deployment.',
  INVALID_IMAGE_BASE64: 'The image data must be canonical base64.',
  INVALID_IMAGE: 'The image data could not be decoded.',
  IMAGE_TYPE_MISMATCH: 'The image data does not match its declared media type.',
  IMAGE_TOO_MANY_PIXELS: 'The image exceeds the configured pixel limit.',
  IMAGE_DIMENSION_TOO_LARGE: 'The image exceeds the configured dimension limit.',
}

async function admitImages(options: PendingOptions, { attachments, imageSupported }: CodexRequestBinding): Promise<RequestMessage[]> {
  const messages: RequestMessage[] = []
  for (const message of options.messages) {
    if (message.role !== 'user' && message.role !== 'tool') {
      messages.push(message)
      continue
    }
    const pending = message.content
    if (pending.every((block): block is TextBlock => block.type === 'text')) {
      messages.push({ ...message, content: pending })
      continue
    }
    options.signal.throwIfAborted()
    if (imageSupported !== true) throw invalid('This conversation contains images. Select an image-capable DSH model to continue.')
    try {
      if (!attachments) throw new Error('Attachment service unavailable.')
      // The service admits the whole message, preserving text order and enforcing message-wide limits.
      messages.push({ ...message, content: await attachments.admitPromptContent(pending) })
    } catch (error) {
      const code = error && (typeof error === 'object' || typeof error === 'function') && 'code' in error ? error.code : undefined
      if (code === 'IMAGE_TOO_LARGE' || code === 'IMAGES_TOO_LARGE') {
        throw tooLarge('The image input exceeds the configured image byte limit.')
      }
      if (typeof code === 'string' && Object.hasOwn(imageErrorMessages, code)) {
        const reason = imageErrorMessages[code]
        if (reason) throw invalid(reason)
      }
      throw new ResponsesError(502, 'server_error', 'The DSH attachment service could not admit the images.')
    }
  }
  return messages
}

export async function codexRequest(input: unknown, binding: CodexRequestBinding, signal: AbortSignal) {
  if (!object(input)) throw invalid('Expected a Responses request object.')
  const { options, ...responseOptions } = requestOptions(input, binding, signal)
  await projectSystem(binding.llm, options)
  const messages = await admitImages(options, binding)
  signal.throwIfAborted()
  return { options: { ...options, messages }, ...responseOptions }
}
