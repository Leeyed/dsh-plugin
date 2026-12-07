import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'

const maxBodyBytes = 32 * 1024 * 1024
const replayPrefix = 'dsh-responses-v1:'
const emptySchema = { type: 'object', properties: {} }
const customSchema = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false }

class ResponsesError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const invalid = message => new ResponsesError(400, 'invalid_prompt', message)
const malformed = () => new ResponsesError(502, 'server_error', 'The DSH model returned an invalid response.')
const tooLarge = message => new ResponsesError(413, 'request_too_large', message)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.length > 0
const text = value => ({ type: 'text', text: value })
const id = prefix => `${prefix}_${randomUUID().replaceAll('-', '')}`
function hostedSearch(tool) {
  const type = typeof tool === 'string' ? tool : tool?.type
  return typeof type === 'string' && /^web_search(?:_preview)?(?:_\d{4}_\d{2}_\d{2})?$/.test(type)
}

async function readBody(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBodyBytes) {
      req.resume()
      throw tooLarge('Responses requests are limited to 32 MiB.')
    }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes)) }
  catch { throw invalid('Expected a JSON request body.') }
}

function inputContent(value, images) {
  if (typeof value === 'string') return [text(value)]
  if (!Array.isArray(value)) throw invalid('Expected a string or content array.')
  return value.map(part => {
    if (['input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string') return text(part.text)
    if (images && part?.type === 'input_image') {
      const match = typeof part.image_url === 'string' && /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/is.exec(part.image_url)
      if (!match) throw invalid('Expected an input_image with a base64 data URL.')
      return { type: 'image', mediaType: match[1], data: match[2] }
    }
    throw invalid('Unsupported Responses input content.')
  })
}

function toolDirectory() {
  const native = new Map()
  const upstream = new Map()
  const toolKey = (type, name, namespace) => JSON.stringify([type, namespace, name])
  function identify(type, name, namespace) {
    const key = toolKey(type, name, namespace)
    let entry = native.get(key)
    if (!entry) {
      const candidate = (namespace ? `${namespace}__${name}` : name).replace(/[^a-z0-9_-]/gi, '_')
      let toolName = candidate
      if (candidate.length > 64 || upstream.has(candidate)) {
        toolName = `${candidate.slice(0, 47)}_${createHash('sha256').update(key).digest('hex').slice(0, 16)}`
      }
      entry = { name, namespace, type, toolName }
      native.set(key, entry)
      upstream.set(toolName, entry)
    }
    return entry
  }
  function add(specs, namespace) {
    if (!Array.isArray(specs)) throw invalid('Expected a tools array.')
    for (const spec of specs) {
      if (hostedSearch(spec)) continue
      if (spec?.type === 'namespace' && !namespace && nonempty(spec.name)) {
        add(spec.tools, spec.name)
        continue
      }
      const type = spec?.type
      const isSearch = type === 'tool_search' && spec.execution === 'client' && !namespace
      const name = isSearch ? 'tool_search' : spec?.name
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

function readSignature(value, provider, model) {
  if (typeof value !== 'string' || !value.startsWith(replayPrefix)) return undefined
  try {
    const [route, modelId, signature] = JSON.parse(Buffer.from(value.slice(replayPrefix.length), 'base64url'))
    if (route === provider && modelId === model && nonempty(signature)) return signature
  } catch { /* Only this bridge's replay payload is applicable here. */ }
  return undefined
}

function systemMessage(value) {
  return { id: randomUUID(), role: 'system', source: { kind: 'system-prompt' }, content: [text(value)] }
}

function translateInput(input, tools, { provider, model }) {
  if (typeof input === 'string') input = [{ role: 'user', content: input }]
  if (!Array.isArray(input)) throw invalid('Expected input to be a string or an array.')
  const messages = []
  let assistant
  let replay

  function addAssistant(content, signature) {
    if (!assistant) {
      assistant = { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider, model }, content: [] }
      messages.push(assistant)
      replay = []
    }
    for (const block of content) {
      assistant.content.push(block)
      replay.push(signature ? { type: block.type, signature } : { type: block.type })
    }
    if (signature) assistant.source.replayState = { response: { kind: 'deepseek-messages', version: 1, model }, blocks: replay }
  }

  for (const item of input) {
    switch (item?.type ?? (item?.role ? 'message' : undefined)) {
      case 'message': {
        const content = inputContent(item.content, item.role === 'user')
        if (item.role === 'assistant') addAssistant(content)
        else {
          assistant = undefined
          if (item.role === 'system' || item.role === 'developer') messages.push(systemMessage(content.map(part => part.text).join('\n\n')))
          else if (item.role === 'user') messages.push({ role: 'user', content })
          else throw invalid('Unsupported Responses message role.')
        }
        break
      }
      case 'reasoning': {
        const parts = item.content?.length ? item.content : item.summary ?? []
        if (!Array.isArray(parts) || parts.some(part => typeof part?.text !== 'string')) throw invalid('Invalid reasoning content.')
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
        addAssistant([{ type: 'tool-call', id: item.call_id, name: toolName, arguments: args }])
        break
      }
      case 'function_call_output':
      case 'custom_tool_call_output':
      case 'tool_search_output': {
        if (!nonempty(item.call_id)) throw invalid('Expected a tool result with a call_id.')
        assistant = undefined
        const callId = item.call_id
        let output = item.output
        if (item.type === 'tool_search_output') {
          tools.add(item.tools)
          output = JSON.stringify(item.tools)
        }
        messages.push({ id: randomUUID(), role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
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

function requestOptions(body, { provider, model, sessionId, reasoningEffort, maxTokens }, signal) {
  if (!object(body)) throw invalid('Expected a Responses request object.')
  if (body.previous_response_id != null || body.store === true) throw invalid('Send the complete input history with store disabled.')
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw invalid('Expected a boolean stream field.')
  if (body.instructions != null && typeof body.instructions !== 'string') throw invalid('Expected string instructions.')
  if (body.max_output_tokens !== undefined && (!Number.isSafeInteger(body.max_output_tokens) || body.max_output_tokens <= 0)) {
    throw invalid('Expected a positive integer max_output_tokens.')
  }
  if (body.temperature !== undefined && (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) {
    throw invalid('Expected temperature between 0 and 2.')
  }
  const allowed = body.tool_choice?.tools
  const onlyHosted = specs => Array.isArray(specs) && specs.length > 0 && specs.every(hostedSearch)
  if (body.tool_choice !== 'none' && (hostedSearch(body.tool_choice) || onlyHosted(allowed) || onlyHosted(body.tools))) {
    throw invalid('Hosted web search is unavailable through the DSH Responses bridge. Use a local search tool or a direct Codex provider.')
  }
  const tools = toolDirectory()
  if (body.tools != null) tools.add(body.tools)
  const messages = translateInput(body.input, tools, { provider, model })
  const schemas = [...tools.upstream.values()].flatMap(entry => entry.schema ? [entry.schema] : [])
  const maxOutputTokens = body.max_output_tokens === undefined ? undefined
    : Number.isSafeInteger(maxTokens) && maxTokens > 0 ? Math.min(body.max_output_tokens, maxTokens) : body.max_output_tokens
  const options = {
    provider, model, messages, signal,
    ...(body.instructions ? { system: body.instructions } : {}),
    ...(schemas.length && body.tool_choice !== 'none' ? { tools: schemas } : {}),
    ...(maxOutputTokens === undefined ? {} : { maxTokens: maxOutputTokens }),
    ...(body.temperature === undefined ? {} : { temperature: body.temperature }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
  }
  return { options, tools: tools.upstream }
}

async function projectSystem(llm, options) {
  if (!options.messages.some(message => message.role === 'system')) return
  const model = await llm.resolveModelInfo?.(options.provider, options.model, options.signal)
  let system = options.system
  const messages = []
  for (const message of options.messages) {
    if (message.role !== 'system') {
      messages.push(message)
      continue
    }
    const update = message.content[0].text
    if (!update) continue
    if (model?.systemPromptUpdate === 'in-history' && messages.length && !messages.some(item => item.role === 'system') && system) {
      messages.unshift(systemMessage(system))
    }
    system = [system, update].filter(Boolean).join('\n\n')
    if (model?.systemPromptUpdate === 'in-history') messages.push(systemMessage(system))
  }
  options.messages = messages
  if (model?.systemPromptUpdate === 'in-history' && messages.some(item => item.role === 'system')) delete options.system
  else if (system) options.system = system
}

const imageErrorMessages = {
  TOO_MANY_IMAGES: 'The message exceeds the configured image count limit.',
  UNSUPPORTED_IMAGE_TYPE: 'The image media type is not supported by this deployment.',
  INVALID_IMAGE_BASE64: 'The image data must be canonical base64.',
  INVALID_IMAGE: 'The image data could not be decoded.',
  IMAGE_TYPE_MISMATCH: 'The image data does not match its declared media type.',
  IMAGE_TOO_MANY_PIXELS: 'The image exceeds the configured pixel limit.',
  IMAGE_DIMENSION_TOO_LARGE: 'The image exceeds the configured dimension limit.',
}

async function admitImages(options, { attachments, imageSupported }) {
  for (const message of options.messages) {
    if (!message.content.some(block => block.type === 'image')) continue
    options.signal.throwIfAborted()
    if (imageSupported !== true) throw invalid('This conversation contains images. Select an image-capable DSH model to continue.')
    try {
      message.content = await attachments.admitPromptContent(message.content)
    } catch (error) {
      if (error?.code === 'IMAGE_TOO_LARGE' || error?.code === 'IMAGES_TOO_LARGE') {
        throw tooLarge('The image input exceeds the configured image byte limit.')
      }
      if (Object.hasOwn(imageErrorMessages, error?.code)) throw invalid(imageErrorMessages[error.code])
      throw new ResponsesError(502, 'server_error', 'The DSH attachment service could not admit the images.')
    }
  }
}

const providerErrors = {
  400: ['invalid_prompt', 'The DSH model rejected the request.'],
  401: ['invalid_api_key', 'The DSH model provider failed authentication.'],
  402: ['insufficient_quota', 'The DSH model provider quota is exhausted.'],
  403: ['permission_denied', 'The DSH model provider denied this request.'],
  404: ['model_not_found', 'The configured DSH model was not found.'],
  413: ['request_too_large', 'The request exceeds the DSH model provider limit.'],
  429: ['rate_limit_exceeded', 'The DSH model provider rate limit was exceeded.'],
  503: ['server_is_overloaded', 'The DSH model provider is overloaded.'],
  529: ['server_is_overloaded', 'The DSH model provider is overloaded.'],
}
const providerStatuses = { AUTH: 401, QUOTA: 402, RATE_LIMIT: 429, INVALID_REQUEST: 400, UNSUPPORTED_CONTENT: 400 }

function modelError(error) {
  if (error instanceof ResponsesError) return error
  if (error?.code === 'CONTEXT_WINDOW_EXCEEDED') return new ResponsesError(400, 'context_length_exceeded', 'The request exceeds the DSH model context window.')
  if (error?.code === 'IMAGE_OFFLOAD_REQUIRED') return tooLarge('The request exceeds the selected DSH model image budget.')
  const status = Object.hasOwn(providerErrors, error?.status) ? error.status : providerStatuses[error?.code]
  const failure = providerErrors[status]
  if (failure) return new ResponsesError(status, ...failure)
  return new ResponsesError(502, 'server_error', 'The DSH model request failed.')
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(data))
}

function usageOf(usage) {
  const cached = usage?.cacheReadTokens ?? 0
  const cacheWritten = usage?.cacheWriteTokens ?? 0
  const input = (usage?.inputTokens ?? 0) + cached + cacheWritten
  const output = usage?.outputTokens ?? 0
  return { input_tokens: input, input_tokens_details: { cached_tokens: cached, cache_write_tokens: cacheWritten },
    output_tokens: output, output_tokens_details: { reasoning_tokens: usage?.reasoningTokens ?? 0 }, total_tokens: input + output }
}

const outputText = value => ({ type: 'output_text', text: value, annotations: [] })
const summaryText = value => ({ type: 'summary_text', text: value })

function initialItem(block, tools) {
  if (block.type === 'text') return { type: 'message', id: id('msg'), status: 'in_progress', role: 'assistant', content: [] }
  if (block.type === 'reasoning') return { type: 'reasoning', id: id('rs'), summary: [], encrypted_content: null }
  const tool = tools.get(block.name)
  const target = { call_id: block.callId, status: 'in_progress' }
  if (tool?.type === 'tool_search') return { ...target, type: 'tool_search_call', id: id('tsc'), execution: 'client', arguments: {} }
  target.name = tool?.name ?? block.name
  if (tool?.namespace) target.namespace = tool.namespace
  return tool?.type === 'custom'
    ? { ...target, type: 'custom_tool_call', id: id('ctc'), input: '' }
    : { ...target, type: 'function_call', id: id('fc'), arguments: '' }
}

function finishItem(block, replayState, { provider, model }, incomplete) {
  const item = block.item
  const value = block.final ?? block.value
  const status = incomplete ? 'incomplete' : 'completed'
  if (item.type === 'message') return { ...item, status, content: [outputText(value)] }
  if (item.type === 'reasoning') {
    const signature = replayState?.blocks?.[block.index]?.signature
    const replay = replayState?.response?.kind === 'deepseek-messages' && nonempty(signature)
      ? replayPrefix + Buffer.from(JSON.stringify([provider, model, signature])).toString('base64url') : null
    return { ...item, summary: [summaryText(value)], encrypted_content: replay }
  }
  if (item.type === 'function_call') return { ...item, status, arguments: value || '{}' }
  let args
  try { args = JSON.parse(value) } catch { throw malformed() }
  if (!object(args)) throw malformed()
  if (item.type === 'tool_search_call') return { ...item, status, arguments: args }
  if (typeof args.input !== 'string') throw malformed()
  return { ...item, status, input: args.input }
}

async function generate(llm, options, tools, emit, { deferReasoningStop = true } = {}) {
  const ordered = []
  const blocks = new Map()
  const output = []
  let cursor = 0
  let usage
  let finish

  async function flush() {
    while (cursor < ordered.length) {
      const block = ordered[cursor]
      const truncated = finish?.reason.kind === 'max-tokens' && !block.ended
      if (block.type === 'tool-call') {
        if (truncated) { cursor++; continue }
        if (!block.name || !block.callId) {
          if (finish) throw malformed()
          return
        }
      }
      if (!block.item) {
        block.item = initialItem(block, tools)
        await emit?.('response.output_item.added', { output_index: block.index, item: block.item })
        const part = { item_id: block.item.id, output_index: block.index }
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
      const item = finishItem(block, finish?.replayState, options, truncated)
      if (emit) {
        if (block.type === 'text') {
          await emit('response.output_text.done', { ...details, content_index: 0, text: item.content[0].text })
          await emit('response.content_part.done', { ...details, content_index: 0, part: item.content[0] })
        }
        if (block.type === 'reasoning') {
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

  const contentTypes = new Set(['text', 'reasoning', 'tool-call'])
  for await (const chunk of llm.stream(options)) {
    options.signal.throwIfAborted()
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      if (!['stop', 'tool-calls', 'max-tokens'].includes(chunk.reason.kind)) throw modelError(chunk.reason.failure)
      finish = chunk
      await flush()
      return { output, usage: usageOf(usage), end_turn: chunk.reason.kind !== 'tool-calls', incomplete: chunk.reason.kind === 'max-tokens' }
    }
    const type = chunk.type === 'block-start' ? chunk.blockType : chunk.type === 'block-end' ? chunk.block?.type
      : chunk.type === 'text-delta' ? 'text' : chunk.type === 'reasoning-delta' ? 'reasoning'
        : chunk.type === 'tool-call-delta' ? 'tool-call' : undefined
    if (!contentTypes.has(type)) throw malformed()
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
      if (type === 'tool-call') {
        block.callId ||= chunk.block.id
        block.name ||= chunk.block.name
        block.final = chunk.block.arguments || '{}'
      } else {
        block.final = chunk.block.text
      }
      if (block.final.startsWith(block.value)) block.value = block.final
    }
    await flush()
  }
  throw malformed()
}

function responseError(error) {
  return { type: error.status >= 500 ? 'server_error' : 'invalid_request_error', code: error.code, message: error.message, param: null }
}

export async function handleCodexResponses(req, res, route) {
  const { llm, model } = route
  const controller = new AbortController()
  const { signal } = controller
  const disconnect = () => {
    if (!res.writableFinished) controller.abort()
  }
  res.once('close', disconnect)
  const response = { id: id('resp'), object: 'response', model, created_at: Math.trunc(Date.now() / 1000),
    status: 'in_progress', output: [], error: null, incomplete_details: null, usage: null }
  let sequence = 0

  async function write(type, data) {
    signal.throwIfAborted()
    if (!res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`)) {
      await once(res, 'drain', { signal })
    }
  }

  async function emit(type, data) {
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
      await write('response.created', { response })
    }
    await write(type, data)
  }

  try {
    const body = route.parsedBody === undefined ? await readBody(req) : route.parsedBody
    const { options, tools } = requestOptions(body, route, signal)
    await projectSystem(llm, options)
    await admitImages(options, route)
    signal.throwIfAborted()
    const { incomplete, ...result } = await generate(llm, options, tools, body.stream ? emit : undefined, {
      deferReasoningStop: route.deferReasoningStop !== false,
    })
    const final = { ...response, ...result, status: incomplete ? 'incomplete' : 'completed',
      incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null }
    if (body.stream) {
      await emit(incomplete ? 'response.incomplete' : 'response.completed', { response: final })
      res.end()
    } else json(res, 200, final)
  } catch (error) {
    if (signal.aborted || res.destroyed) return
    const failure = modelError(error)
    const wire = responseError(failure)
    if (res.headersSent) {
      try { await write('response.failed', { response: { ...response, status: 'failed', error: wire } }) }
      catch { /* The peer may disconnect while receiving the terminal error. */ }
      res.end()
    } else {
      if (failure.status === 413) res.shouldKeepAlive = false
      json(res, failure.status, { error: wire })
    }
  } finally {
    res.off('close', disconnect)
  }
}
