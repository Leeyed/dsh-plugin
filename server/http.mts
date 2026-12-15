import type { IncomingMessage, ServerResponse } from 'node:http'

export const reject = (status: number, message: string) => Object.assign(new Error(message), { status })
export function requestError(value: unknown) {
  const error = value && typeof value === 'object' ? value : {}
  return {
    message: 'message' in error && typeof error.message === 'string' && error.message ? error.message : 'Request failed',
    status: 'status' in error && typeof error.status === 'number' && Number.isInteger(error.status) &&
      error.status >= 400 && error.status < 600 ? error.status : undefined,
    code: 'code' in error && typeof error.code === 'string' ? error.code : undefined,
    path: 'path' in error && typeof error.path === 'string' ? error.path : undefined,
  }
}
export const textField = (value: unknown, label: string) => {
  if (typeof value !== 'string' || !value.trim()) throw reject(400, label + ' is required')
  return value
}

export const bodyLimit = 12 * 1024 * 1024
export async function body(req: IncomingMessage, limit = bodyLimit): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw reject(415, 'Expected JSON')
  let length = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > limit) throw reject(413, limit === bodyLimit ? 'Request exceeds 12 MiB' : 'Request too large')
    chunks.push(chunk)
  }
  try {
    const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (isObject(data)) return data
  } catch {}
  throw reject(400, 'Invalid JSON object')
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && !Array.isArray(value) && typeof value === 'object'
}

export function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(JSON.stringify(value))
}
