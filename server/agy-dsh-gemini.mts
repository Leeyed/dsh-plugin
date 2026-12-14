import { once } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { BridgeError, modelError } from './dsh-bridge-error.mjs'
import { readBody, sendJson } from './dsh-json-http.mjs'
import { geminiOptions, type GeminiRequestBinding } from './gemini-dsh-request.mjs'
import { generateGemini, type GeminiPacket } from './gemini-dsh-response.mjs'

type Route = GeminiRequestBinding & {
  parsedBody?: unknown; deferReasoningStop?: boolean
  llm: { stream(options: GenerateOptions): AsyncIterable<StreamChunk> }
}

function geminiFailure(error: unknown) {
  if (error instanceof BridgeError) return error
  if (typeof error === 'object' && error !== null && 'type' in error && error.type &&
      'message' in error && typeof error.message === 'string' && 'status' in error &&
      (typeof error.status === 'number' || typeof error.status === 'string')) {
    const status = Number(error.status)
    if (Number.isInteger(status) && status >= 400 && status <= 599) return { status: error.status, message: error.message }
  }
  return modelError(error)
}

export async function handleAgyGemini(req: IncomingMessage, res: ServerResponse, binding: Route) {
  const controller = new AbortController()
  const { signal } = controller
  const disconnected = () => { if (!res.writableFinished) controller.abort() }
  res.once('close', disconnected)
  const streaming = req.url?.split('?')[0].endsWith(':streamGenerateContent')
  const write = async (packet: GeminiPacket) => {
    signal.throwIfAborted()
    if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    if (!res.write('data: ' + JSON.stringify(packet) + '\n\n')) await once(res, 'drain', { signal })
  }
  try {
    const body = binding.parsedBody === undefined ? await readBody(req) : binding.parsedBody
    const options = await geminiOptions(body, binding, signal)
    signal.throwIfAborted()
    const response = await generateGemini(binding.llm.stream(options), {
      provider: binding.provider, model: binding.model, deferReasoningStop: binding.deferReasoningStop, signal,
    }, streaming ? write : undefined)
    if (streaming) { await write(response); res.end() }
    else sendJson(res, 200, response)
  } catch (error) {
    if (signal.aborted || res.destroyed) return
    const failure = geminiFailure(error)
    const payload = { error: { code: failure.status, message: failure.message } }
    if (!res.headersSent) sendJson(res, Number(failure.status), payload)
    else res.end('data: ' + JSON.stringify(payload) + '\n\n')
  } finally { res.off('close', disconnected) }
}
