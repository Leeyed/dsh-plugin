import type { IncomingMessage, ServerResponse } from 'node:http'
import { BridgeError, invalid } from './dsh-bridge-error.mjs'

export async function readBody(req: IncomingMessage, limitMessage = 'Messages requests are limited to 32 MiB.'): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > 32 * 1024 * 1024) {
      req.resume()
      throw new BridgeError(413, limitMessage)
    }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) }
  catch { throw invalid('Expected a JSON request body.') }
}

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(body))
}
