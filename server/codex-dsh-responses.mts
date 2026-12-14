import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { codexRequest, type CodexRequestBinding } from './codex-responses-request.mjs'
import { generateResponses } from './codex-responses-stream.mjs'
import { id, invalid, modelError, tooLarge } from './codex-responses-wire.mjs'
import { BridgeError } from './dsh-bridge-error.mjs'
import { readBody, sendJson } from './dsh-json-http.mjs'

type Route = CodexRequestBinding & {
  llm: { stream(options: GenerateOptions & { signal: AbortSignal }): AsyncIterable<StreamChunk> }
  deferReasoningStop?: boolean; parsedBody?: unknown
}

async function readRequest(req: IncomingMessage) {
  try { return await readBody(req, 'Responses requests are limited to 32 MiB.') }
  catch (error) {
    if (error instanceof BridgeError) throw error.status === 413 ? tooLarge(error.message) : invalid(error.message)
    throw error
  }
}

export async function handleCodexResponses(req: IncomingMessage, res: ServerResponse, route: Route) {
  const controller = new AbortController()
  const { signal } = controller
  const disconnect = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', disconnect)
  const response = { id: id('resp'), object: 'response', model: route.model, created_at: Math.trunc(Date.now() / 1000),
    status: 'in_progress', output: [], error: null, incomplete_details: null, usage: null }
  let sequence = 0

  async function write(type: string, data: object) {
    signal.throwIfAborted()
    if (!res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`)) {
      await once(res, 'drain', { signal })
    }
  }

  async function emit(type: string, data: object) {
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
      await write('response.created', { response })
    }
    await write(type, data)
  }

  try {
    const body = route.parsedBody === undefined ? await readRequest(req) : route.parsedBody
    const { options, tools, stream, allowToolCalls } = await codexRequest(body, route, signal)
    signal.throwIfAborted()
    const { incomplete, ...result } = await generateResponses(route.llm, options, tools, stream ? emit : undefined, {
      allowToolCalls, deferReasoningStop: route.deferReasoningStop !== false,
    })
    const final = { ...response, ...result, status: incomplete ? 'incomplete' : 'completed',
      incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null }
    if (stream) {
      await emit(incomplete ? 'response.incomplete' : 'response.completed', { response: final })
      res.end()
    } else sendJson(res, 200, final)
  } catch (error) {
    if (signal.aborted || res.destroyed) return
    const failure = modelError(error)
    const status = Number(failure.status)
    const wire = { type: status >= 500 ? 'server_error' : 'invalid_request_error', code: failure.code, message: failure.message, param: null }
    if (res.headersSent) {
      try { await write('response.failed', { response: { ...response, status: 'failed', error: wire } }) }
      catch { /* The peer may disconnect while receiving the terminal error. */ }
      res.end()
    } else {
      if (failure.status === 413) res.shouldKeepAlive = false
      sendJson(res, status, { error: wire })
    }
  } finally { res.off('close', disconnect) }
}
