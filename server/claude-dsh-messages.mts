import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { claudeRequest, type ClaudeRequestBinding } from './claude-messages-request.mjs'
import { generateMessages, wireUsage } from './claude-messages-response.mjs'
import { BridgeError, modelError } from './dsh-bridge-error.mjs'
import { readBody, sendJson } from './dsh-json-http.mjs'

type Route = ClaudeRequestBinding & {
  parsedBody?: unknown; deferReasoningStop?: boolean
  llm: { stream(options: GenerateOptions & { signal: AbortSignal }): AsyncIterable<StreamChunk> }
}

const errorTypes: Partial<Record<string, string>> = { 400: 'invalid_request_error', 401: 'authentication_error',
  402: 'billing_error', 403: 'permission_error', 404: 'not_found_error', 413: 'request_too_large',
  429: 'rate_limit_error', 529: 'overloaded_error' }

export async function handleClaudeMessages(req: IncomingMessage, res: ServerResponse, binding: Route) {
  const controller = new AbortController()
  const { signal } = controller
  const disconnected = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', disconnected)
  try {
    const body = binding.parsedBody === undefined ? await readBody(req) : binding.parsedBody
    const { options, stream, allowToolCalls } = await claudeRequest(body, binding, signal)
    signal.throwIfAborted()
    const message = { id: 'msg_' + randomUUID().replaceAll('-', ''), type: 'message', role: 'assistant', model: binding.model,
      content: [], stop_reason: null, stop_sequence: null, usage: wireUsage() }
    const write = async (type: string, value: object) => {
      signal.throwIfAborted()
      if (!res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`)) await once(res, 'drain', { signal })
    }
    const emit = stream ? async (type: string, value: object) => {
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
        await write('message_start', { message })
      }
      await write(type, value)
    } : undefined
    const result = await generateMessages(binding.llm, options, emit, { allowToolCalls, deferReasoningStop: binding.deferReasoningStop })
    if (emit) {
      const { stop_reason, stop_sequence, usage } = result
      await emit('message_delta', { delta: { stop_reason, stop_sequence }, usage })
      await emit('message_stop', {})
      res.end()
    } else sendJson(res, 200, { ...message, ...result })
  } catch (error) {
    if (signal.aborted || res.destroyed) return
    const failure = error instanceof BridgeError ? error : modelError(error)
    const body = { type: 'error', error: { type: errorTypes[failure.status] ?? 'api_error', message: failure.message } }
    if (res.headersSent) res.end(`event: error\ndata: ${JSON.stringify(body)}\n\n`)
    else {
      if (failure.status === 413) res.shouldKeepAlive = false
      sendJson(res, Number(failure.status), body)
    }
  } finally { res.off('close', disconnected) }
}
