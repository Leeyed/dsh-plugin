import { randomUUID } from 'node:crypto'
import { once } from 'node:events'

const maxBodyBytes = 32 * 1024 * 1024
const signaturePrefix = 'dsh-deepseek-v1:'

class MessagesError extends Error {
  constructor(status, type, message) {
    super(message)
    this.status = status
    this.type = type
  }
}

export function invalid(message) {
  return new MessagesError(400, 'invalid_request_error', message)
}

function malformed() {
  return new MessagesError(502, 'api_error', 'The DSH model returned an invalid response.')
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function readBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBodyBytes) {
      req.resume()
      throw new MessagesError(413, 'request_too_large', 'Messages requests are limited to 32 MiB.')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, bytes))
  } catch {
    throw invalid('Expected a JSON request body.')
  }
}

function contentBlocks(value) {
  if (typeof value === 'string') return [{ type: 'text', text: value }]
  if (!Array.isArray(value)) throw invalid('Expected message content to be a string or an array.')
  return value
}

function textBlock(block) {
  if (block?.type !== 'text' || typeof block.text !== 'string') {
    throw invalid('Expected a text content block.')
  }
  return { type: 'text', text: block.text }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

function userBlock(block) {
  if (block?.type !== 'image') return textBlock(block)
  const source = block.source
  if (source?.type !== 'base64' || !nonEmptyString(source.media_type) || !nonEmptyString(source.data)) {
    throw invalid('Expected a base64 image source with media_type and data.')
  }
  return { type: 'image', mediaType: source.media_type, data: source.data }
}

function readSignature(value, provider, model) {
  if (typeof value !== 'string' || !value.startsWith(signaturePrefix)) return undefined
  try {
    const [savedProvider, savedModel, signature] = JSON.parse(
      Buffer.from(value.slice(signaturePrefix.length), 'base64url').toString('utf8'),
    )
    if (savedProvider === provider && savedModel === model && nonEmptyString(signature)) return signature
  } catch {
    // Thinking from another client or route has no usable signature here.
  }
  return undefined
}

function assistantMessage(blocks, provider, model) {
  const replayBlocks = []
  const content = []
  for (const block of blocks) {
    if (block?.type === 'redacted_thinking') continue
    if (block?.type === 'thinking' && typeof block.thinking === 'string') {
      const signature = readSignature(block.signature, provider, model)
      replayBlocks.push(signature ? { type: 'reasoning', signature } : { type: 'reasoning' })
      content.push({ type: 'reasoning', text: block.thinking })
      continue
    }
    if (block?.type === 'tool_use' && nonEmptyString(block.id) && nonEmptyString(block.name) && isObject(block.input)) {
      replayBlocks.push({ type: 'tool-call' })
      content.push({ type: 'tool-call', id: block.id, name: block.name, arguments: JSON.stringify(block.input) })
      continue
    }
    replayBlocks.push({ type: 'text' })
    content.push(textBlock(block))
  }
  const source = { kind: 'model', provider, model }
  if (replayBlocks.some(block => block.signature)) {
    source.replayState = { response: { kind: 'deepseek-messages', version: 1, model }, blocks: replayBlocks }
  }
  return { id: randomUUID(), role: 'assistant', content, source }
}

function systemMessage(content) {
  return { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content }
}

function requestMessages(messages, provider, model, imageBatches) {
  const translated = []
  for (const message of messages) {
    const blocks = contentBlocks(message?.content)
    if (message.role === 'assistant') {
      translated.push(assistantMessage(blocks, provider, model))
      continue
    }
    if (message.role === 'system') {
      translated.push(systemMessage(blocks.map(textBlock)))
      continue
    }
    if (message.role !== 'user') throw invalid('Expected a user, assistant, or system message.')
    const start = translated.length
    let content = []
    for (const block of blocks) {
      if (block?.type !== 'tool_result') {
        content.push(userBlock(block))
        continue
      }
      const callId = block.tool_use_id
      if (!nonEmptyString(callId) || (block.is_error !== undefined && typeof block.is_error !== 'boolean')) {
        throw invalid('Expected a tool_result with a tool_use_id and optional boolean is_error.')
      }
      if (content.length > 0) {
        translated.push({ role: 'user', content })
        content = []
      }
      translated.push({
        id: randomUUID(), role: 'tool', source: { kind: 'tool', callId },
        toolCallId: callId, isError: block.is_error ?? false,
        content: contentBlocks(block.content ?? []).map(userBlock),
      })
    }
    if (content.length > 0 || blocks.length === 0) translated.push({ role: 'user', content })
    const images = []
    for (const { content } of translated.slice(start)) {
      for (const [index, block] of content.entries()) {
        if (block.type === 'image') images.push({ content, index })
      }
    }
    if (images.length > 0) imageBatches.push(images)
  }
  return translated
}

export function requestOptions(body, { provider, model, sessionId, reasoningEffort, maxTokens }, signal, imageBatches) {
  if (!isObject(body) || !Array.isArray(body.messages) || !body.messages.length) {
    throw invalid('Expected a nonempty messages array.')
  }
  if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens <= 0) {
    throw invalid('Expected a positive integer max_tokens.')
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw invalid('Expected a boolean stream field.')
  }
  const options = {
    provider, model, messages: requestMessages(body.messages, provider, model, imageBatches),
    maxTokens: Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(body.max_tokens, maxTokens) : body.max_tokens,
    signal,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
  if (body.system !== undefined) {
    options.system = contentBlocks(body.system).map(block => textBlock(block).text).join('\n\n')
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw invalid('Expected a tools array.')
    const isHosted = tool => isObject(tool) && nonEmptyString(tool.type) && tool.type !== 'custom' && tool.input_schema === undefined
    if (body.tools.length > 0 && body.tools.every(isHosted) && body.tool_choice?.type !== 'none') {
      throw invalid('Hosted Claude tools are unavailable through the DSH route.')
    }
    const customTools = body.tools.filter(tool => !isHosted(tool))
    options.tools = customTools.map(tool => {
      if (!nonEmptyString(tool?.name) || !isObject(tool.input_schema)) {
        throw invalid('Expected a custom tool with name and input_schema.')
      }
      return {
        name: tool.name,
        parameters: tool.input_schema,
        description: typeof tool.description === 'string' ? tool.description : '',
        ...(tool.defer_loading === true ? { deferLoading: true } : {}),
      }
    })
  }
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice
    if (!isObject(choice) || !['auto', 'none', 'any', 'tool'].includes(choice.type)) throw invalid('Invalid Claude tool_choice.')
    if (choice.disable_parallel_tool_use !== undefined && typeof choice.disable_parallel_tool_use !== 'boolean') {
      throw invalid('Expected a boolean disable_parallel_tool_use.')
    }
    if (choice.type === 'tool') throw invalid('The DSH route does not support forcing a specific tool. Use auto or none.')
    if (choice.type === 'none') delete options.tools
    // Degrade soft constraints ('any', disable_parallel_tool_use) to auto so Claude Code sub-requests succeed.
  }
  // Cache breakpoints are adapter-owned. The shared GenerateOptions surface cannot carry Claude cache_control.
  if (body.temperature !== undefined) {
    if (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 1) {
      throw invalid('Expected temperature between 0 and 1.')
    }
    options.temperature = body.temperature
  }
  if (body.stop_sequences !== undefined) {
    if (!Array.isArray(body.stop_sequences) || !body.stop_sequences.every(nonEmptyString)) {
      throw invalid('Expected stop_sequences to contain nonempty strings.')
    }
    options.stop = body.stop_sequences
  }
  return options
}

const imageAdmissionErrors = {
  TOO_MANY_IMAGES: 'The message exceeds the configured image count limit.',
  UNSUPPORTED_IMAGE_TYPE: 'The image media type is not supported by this deployment.',
  INVALID_IMAGE_BASE64: 'The image data must be canonical base64.',
  INVALID_IMAGE: 'The image data could not be decoded.',
  IMAGE_TYPE_MISMATCH: 'The image data does not match its declared media type.',
  IMAGE_TOO_MANY_PIXELS: 'The image exceeds the configured pixel limit.',
  IMAGE_DIMENSION_TOO_LARGE: 'The image exceeds the configured dimension limit.',
}

export async function admitImages(imageBatches, attachments, imageSupported, signal) {
  if (imageBatches.length === 0) return
  if (imageSupported !== true) throw invalid('This conversation contains images. Select an image-capable DSH model to continue.')
  const unavailable = () => new MessagesError(502, 'api_error', 'The DSH attachment service could not admit the images.')
  if (typeof attachments?.admitPromptContent !== 'function') throw unavailable()
  for (const images of imageBatches) {
    signal.throwIfAborted()
    let admitted
    try {
      admitted = await attachments.admitPromptContent(images.map(({ content, index }) => content[index]))
    } catch (error) {
      if (error?.code === 'IMAGE_TOO_LARGE' || error?.code === 'IMAGES_TOO_LARGE') {
        throw new MessagesError(413, 'request_too_large', 'The image input exceeds the configured image byte limit.')
      }
      if (Object.hasOwn(imageAdmissionErrors, error?.code)) throw invalid(imageAdmissionErrors[error.code])
      throw unavailable()
    }
    if (admitted.length !== images.length) throw unavailable()
    for (const [position, { content, index }] of images.entries()) content[index] = admitted[position]
  }
}

export async function projectSystemMessages(llm, options) {
  if (!options.messages.some(message => message.role === 'system')) return

  const model = await llm.resolveModelInfo?.(options.provider, options.model, options.signal)
  const inHistory = model?.systemPromptUpdate === 'in-history'
  let system = options.system ?? ''
  const messages = []
  if (inHistory && system) messages.push(systemMessage([{ type: 'text', text: system }]))

  // Claude Code sends additive reminders. Harness in-history updates carry
  // the complete effective system prompt at each position.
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

const providerErrors = {
  400: ['invalid_request_error', 'The DSH model rejected the request.'],
  401: ['authentication_error', 'The DSH model provider failed authentication.'],
  402: ['billing_error', 'The DSH model provider quota is exhausted.'],
  403: ['permission_error', 'The DSH model provider denied this request.'],
  404: ['not_found_error', 'The configured DSH model was not found.'],
  413: ['request_too_large', 'The request exceeds the DSH model provider limit.'],
  429: ['rate_limit_error', 'The DSH model provider rate limit was exceeded.'],
  529: ['overloaded_error', 'The DSH model provider is overloaded.'],
}
const failureStatuses = {
  AUTH: 401, QUOTA: 402, RATE_LIMIT: 429, INVALID_REQUEST: 400,
  CONTEXT_WINDOW_EXCEEDED: 400, UNSUPPORTED_CONTENT: 400,
}

export function modelError(failure) {
  if (failure?.code === 'IMAGE_OFFLOAD_REQUIRED') {
    return new MessagesError(413, 'request_too_large', 'The request exceeds the selected DSH model image budget.')
  }
  const status = Object.hasOwn(providerErrors, failure?.status) ? failure.status : failureStatuses[failure?.code]
  const mapped = providerErrors[status]
  if (!mapped) return new MessagesError(502, 'api_error', 'The DSH model request failed.')
  const [type, message] = mapped
  return new MessagesError(status, type, failure?.code === 'CONTEXT_WINDOW_EXCEEDED' ? 'prompt is too long for the DSH model.' : message)
}

const stopReasons = { stop: 'end_turn', 'tool-calls': 'tool_use', 'max-tokens': 'max_tokens' }
const blockTypes = new Set(['text', 'reasoning', 'tool-call'])

function wireUsage(usage) {
  const reasoning = Number.isSafeInteger(usage?.reasoningTokens) && usage.reasoningTokens > 0 ? usage.reasoningTokens : undefined
  return {
    input_tokens: usage?.inputTokens ?? 0,
    output_tokens: usage?.outputTokens ?? 0,
    cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
    cache_creation_input_tokens: usage?.cacheWriteTokens ?? 0,
    ...(reasoning === undefined ? {} : { output_tokens_details: { thinking_tokens: reasoning } }),
  }
}

function wireBlock(block) {
  if (block.type === 'text') return { type: 'text', text: '' }
  if (block.type === 'reasoning') return { type: 'thinking', thinking: '', signature: '' }
  return { type: 'tool_use', id: block.id, name: block.name, input: {} }
}

function reasoningSignature(replay, position, { provider, model }) {
  const signature = replay?.blocks?.[position]?.signature
  if (replay?.response?.kind === 'deepseek-messages' && nonEmptyString(signature)) {
    return signaturePrefix + Buffer.from(JSON.stringify([provider, model, signature])).toString('base64url')
  }
  return ''
}

function completeBlock(block) {
  const result = wireBlock(block)
  if (block.type === 'text') result.text = block.value
  else if (block.type === 'reasoning') {
    result.thinking = block.value
    result.signature = block.signature
  } else {
    try {
      result.input = JSON.parse(block.final || block.value || '{}')
    } catch {
      throw malformed()
    }
    if (!isObject(result.input)) throw malformed()
  }
  return result
}

export async function generate(llm, options, emit, { allowToolCalls = true, deferReasoningStop = true } = {}) {
  const blocks = new Map()
  const ordered = []
  let started = 0
  let usage

  function checkToolCalls() {
    if (!allowToolCalls) throw new MessagesError(502, 'api_error', 'The DSH model produced a tool call after tool calls were disabled.')
  }

  async function flushBlock(block) {
    const index = block.index
    if (!block.started) {
      block.started = true
      await emit('content_block_start', { index, content_block: wireBlock(block) })
    }
    const value = block.value.slice(block.sent)
    if (value) {
      const delta = block.type === 'text' ? { type: 'text_delta', text: value }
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

  async function flush(block) {
    if (block.started) await flushBlock(block)
    while (started < ordered.length) {
      const next = ordered[started]
      if (next.type === 'tool-call' && (!next.id || !next.name)) break
      started += 1
      await flushBlock(next)
    }
  }

  for await (const chunk of llm.stream(options)) {
    options.signal.throwIfAborted()
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      if (!Object.hasOwn(stopReasons, chunk.reason.kind)) throw modelError(chunk.reason.failure)
      if (chunk.reason.kind === 'tool-calls') checkToolCalls()
      const content = []
      for (const block of ordered) {
        if (block.type === 'reasoning') block.signature = reasoningSignature(chunk.replayState, block.index, options)
        block.ended = true
        if (block.type === 'tool-call') {
          if (chunk.reason.kind === 'max-tokens' && (!block.started || !emit)) continue
          if (!block.id || !block.name) throw malformed()
        }
        if (emit) await flush(block)
        else content.push(completeBlock(block))
      }
      return { content, usage: wireUsage(usage), stop_reason: stopReasons[chunk.reason.kind], stop_sequence: null }
    }
    const type = chunk.type === 'block-start' ? chunk.blockType
      : chunk.type === 'block-end' ? chunk.block?.type
        : chunk.type === 'tool-call-delta' ? 'tool-call'
          : chunk.type === 'text-delta' ? 'text'
            : chunk.type === 'reasoning-delta' ? 'reasoning' : undefined
    if (!blockTypes.has(type)) throw malformed()
    if (type === 'tool-call') checkToolCalls()
    let block = blocks.get(chunk.index)
    if (!block) {
      block = { type, index: ordered.length, value: '', sent: 0 }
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
      if (block.type === 'tool-call') {
        block.id ||= final.id
        block.name ||= final.name
        block.final = final.arguments || '{}'
        if (block.final.startsWith(block.value)) block.value = block.final
      } else if (final.text.startsWith(block.value)) {
        block.value = final.text
      }
    }
    if (emit) await flush(block)
  }
  throw malformed()
}

export function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}

export async function handleClaudeMessages(req, res, { llm, provider, model, sessionId, reasoningEffort, maxTokens, attachments, imageSupported, parsedBody, deferReasoningStop = true }) {
  const controller = new AbortController()
  const disconnected = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once('close', disconnected)
  try {
    const body = parsedBody === undefined ? await readBody(req) : parsedBody
    const imageBatches = []
    const options = requestOptions(body, { provider, model, sessionId, reasoningEffort, maxTokens }, controller.signal, imageBatches)
    await projectSystemMessages(llm, options)
    await admitImages(imageBatches, attachments, imageSupported, controller.signal)
    controller.signal.throwIfAborted()
    const message = {
      id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant', model,
      content: [], stop_reason: null, stop_sequence: null, usage: wireUsage(),
    }
    const write = async (type, value) => {
      controller.signal.throwIfAborted()
      if (!res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)) {
        await once(res, 'drain', { signal: controller.signal })
      }
    }
    const emit = body.stream ? async (type, value) => {
      if (!res.headersSent) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'X-Accel-Buffering': 'no',
        })
        await write('message_start', { message })
      }
      await write(type, value)
    } : undefined
    const allowToolCalls = body.tool_choice === undefined || Boolean(options.tools?.length)
    const result = await generate(llm, options, emit, { allowToolCalls, deferReasoningStop })
    if (emit) {
      const { stop_reason, stop_sequence, usage } = result
      await emit('message_delta', { delta: { stop_reason, stop_sequence }, usage })
      await emit('message_stop', {})
      res.end()
    } else {
      sendJson(res, 200, { ...message, ...result })
    }
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return
    const failure = error instanceof MessagesError ? error : modelError(error)
    const body = { type: 'error', error: { type: failure.type, message: failure.message } }
    if (res.headersSent) res.end(`event: error\ndata: ${JSON.stringify(body)}\n\n`)
    else {
      if (failure.status === 413) res.shouldKeepAlive = false
      sendJson(res, failure.status, body)
    }
  } finally {
    res.off('close', disconnected)
  }
}
