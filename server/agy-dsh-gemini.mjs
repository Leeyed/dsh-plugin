import { once } from 'node:events'
import { readBody, requestOptions, admitImages, generate, invalid, modelError, sendJson } from './claude-dsh-messages.mjs'

// Gemini Schema uses enum names such as OBJECT. DSH tools take JSON Schema.
function jsonSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema
  const result = { ...schema }
  if (typeof result.type === 'string') result.type = result.type.toLowerCase()
  if (result.properties) result.properties = Object.fromEntries(Object.entries(result.properties).map(([name, child]) => [name, jsonSchema(child)]))
  if (result.items) result.items = jsonSchema(result.items)
  if (Array.isArray(result.anyOf)) result.anyOf = result.anyOf.map(jsonSchema)
  if (result.nullable && typeof result.type === 'string') result.type = [result.type, 'null']
  delete result.nullable
  return result
}

function userPart(part) {
  if (typeof part?.text === 'string') return { type: 'text', text: part.text }
  if (part?.inlineData) {
    const { mimeType, data } = part.inlineData
    return { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
  }
  throw invalid('Unsupported Gemini content part.')
}

function geminiMessages(contents) {
  if (!Array.isArray(contents)) throw invalid('Expected a Gemini contents array.')
  const pending = []
  return contents.flatMap(({ role = 'user', parts }, turn) => {
    if (!['user', 'model'].includes(role) || !Array.isArray(parts)) throw invalid('Invalid Gemini message.')
    const content = parts.map((part, index) => {
      if (role === 'model' && part.functionCall) {
        const { name, args = {} } = part.functionCall
        const id = part.functionCall.id || `call_${turn}_${index}`
        pending.push({ name, id })
        return { type: 'tool_use', id, name, input: args }
      }
      if (part.functionResponse) {
        const { name, id, response, parts: media = [] } = part.functionResponse
        const matched = pending.findIndex(call => id ? call.id === id : call.name === name)
        if (matched < 0) throw invalid('Gemini tool response has no matching request.')
        const [call] = pending.splice(matched, 1)
        return { type: 'tool_result', tool_use_id: call.id, is_error: Boolean(response?.error),
          content: [{ type: 'text', text: JSON.stringify(response ?? {}) }, ...media.map(userPart)] }
      }
      if (role === 'model' && part.thought) return { type: 'thinking', thinking: part.text ?? '',
        signature: part.thoughtSignature ? Buffer.from(part.thoughtSignature, 'base64').toString() : undefined }
      return userPart(part)
    })
    // AGY also tags function responses as model content in its ACP replay.
    const messages = []
    for (const block of content) {
      const sender = role === 'model' && block.type !== 'tool_result' ? 'assistant' : 'user'
      if (sender === 'assistant' && block.type === 'thinking' && !block.thinking && block.signature) {
        const target = messages.at(-1)?.role === 'assistant'
          ? messages.at(-1).content.find(item => item.type === 'thinking' && !item.signature)
          : undefined
        if (target) {
          target.signature = block.signature
          continue
        }
      }
      if (messages.at(-1)?.role !== sender) messages.push({role:sender,content:[]})
      messages.at(-1).content.push(block)
    }
    return messages
  })
}

function geminiOptions(body, binding, signal, batches) {
  if (!body || typeof body !== 'object') throw invalid('Invalid Gemini request.')
  const config = body.generationConfig ?? {}
  const tools = (body.tools ?? []).flatMap(group => {
    if (!Array.isArray(group.functionDeclarations)) throw invalid('Unsupported Gemini hosted tool.')
    return group.functionDeclarations.map(fn => ({ name: fn.name, description: fn.description,
      input_schema: fn.parametersJsonSchema ?? jsonSchema(fn.parameters ?? { type: 'object', properties: {} }) }))
  })
  const options = requestOptions({
    messages: geminiMessages(body.contents), max_tokens: Math.min(config.maxOutputTokens ?? binding.maxTokens ?? 8192, binding.maxTokens ?? Infinity),
    system: body.systemInstruction?.parts?.map(userPart), tools, stop_sequences: config.stopSequences,
  }, binding, signal, batches)
  if (config.temperature !== undefined) options.temperature = config.temperature
  if (config.topP !== undefined) options.topP = config.topP
  return options
}

const finishReasons = { end_turn: 'STOP', tool_use: 'STOP', max_tokens: 'MAX_TOKENS' }

function partOf(block) {
  if (block.type === 'thinking') return { thought: true, text: block.thinking,
    ...(block.signature ? { thoughtSignature: Buffer.from(block.signature).toString('base64') } : {}) }
  if (block.type === 'tool_use') return { functionCall: { id: block.id, name: block.name, args: block.input } }
  return { text: block.text }
}

export async function handleAgyGemini(req, res, binding) {
  const controller = new AbortController()
  const disconnected = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', disconnected)
  const streaming = req.url.split('?')[0].endsWith(':streamGenerateContent')
  try {
    const batches = []
    const body = binding.parsedBody === undefined ? await readBody(req) : binding.parsedBody
    const options = geminiOptions(body, binding, controller.signal, batches)
    await admitImages(batches, binding.attachments, binding.imageSupported, controller.signal)
    const packet = (parts, finishReason, usageMetadata) => ({
      candidates: [{ content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
      ...(usageMetadata ? { usageMetadata } : {}),
    })
    const write = async value => {
      controller.signal.throwIfAborted()
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      if (!res.write('data: ' + JSON.stringify(value) + '\n\n')) await once(res, 'drain', { signal: controller.signal })
    }
    const blocks = new Map()
    let badToolCall = false
    const emit = async (type, { index, content_block, delta }) => {
      if (type === 'content_block_start') { blocks.set(index, { ...content_block, json: '' }); return }
      const block = blocks.get(index)
      if (type === 'content_block_delta') {
        if (delta.type === 'text_delta') await write(packet([{ text: delta.text }]))
        if (delta.type === 'thinking_delta') {
          block.thinking += delta.thinking
          await write(packet([{ thought: true, text: delta.thinking }]))
        }
        if (delta.type === 'signature_delta') block.signature = delta.signature
        if (delta.type === 'input_json_delta') block.json += delta.partial_json
      } else if (type === 'content_block_stop' && block.type !== 'text') {
        if (block.type === 'thinking') {
          if (block.signature) {
            await write(packet([{ thought: true, text: '', thoughtSignature: Buffer.from(block.signature).toString('base64') }]))
          }
          return
        }
        if (block.type === 'tool_use') {
          let parsed
          try { parsed = JSON.parse(block.json || '{}') } catch { badToolCall = true; return }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { badToolCall = true; return }
          block.input = parsed
        }
        await write(packet([partOf(block)]))
      }
    }
    const result = await generate(binding.llm, options, streaming ? emit : undefined, {
      deferReasoningStop: binding.deferReasoningStop,
    })
    if (badToolCall && result.stop_reason !== 'max_tokens') throw modelError({ status: 502 })
    const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, output_tokens_details } = result.usage
    const prompt = input_tokens + cache_read_input_tokens + cache_creation_input_tokens
    const thoughts = output_tokens_details?.thinking_tokens
    const response = packet(result.content.map(partOf), finishReasons[result.stop_reason], {
      promptTokenCount: prompt, candidatesTokenCount: output_tokens, totalTokenCount: prompt + output_tokens,
      ...(cache_read_input_tokens > 0 ? { cachedContentTokenCount: cache_read_input_tokens } : {}),
      ...(thoughts > 0 ? { thoughtsTokenCount: thoughts } : {}),
    })
    if (streaming) { await write(response); res.end() }
    else sendJson(res, 200, response)
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return
    const failure = error.type && error.status ? error : modelError(error)
    const payload = { error: { code: failure.status, message: failure.message } }
    if (!res.headersSent) sendJson(res, failure.status, payload)
    else res.end('data: ' + JSON.stringify(payload) + '\n\n')
  } finally { res.off('close', disconnected) }
}
