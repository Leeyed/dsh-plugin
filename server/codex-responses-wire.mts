import { randomUUID } from 'node:crypto'

export const replayPrefix = 'dsh-responses-v1:'
export const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`

export class ResponsesError extends Error {
  readonly status: number | string
  readonly code: string
  constructor(status: number | string, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export const invalid = (message: string) => new ResponsesError(400, 'invalid_prompt', message)
export const malformed = () => new ResponsesError(502, 'server_error', 'The DSH model returned an invalid response.')
export const tooLarge = (message: string) => new ResponsesError(413, 'request_too_large', message)

const failures: Partial<Record<string, [string, string]>> = {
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
const statuses: Partial<Record<string, number>> = { AUTH: 401, QUOTA: 402, RATE_LIMIT: 429, INVALID_REQUEST: 400, UNSUPPORTED_CONTENT: 400 }

export function modelError(error: unknown): ResponsesError {
  if (error instanceof ResponsesError) return error
  const record = error !== null && typeof error === 'object' ? error : undefined
  const code = record && 'code' in record ? record.code : undefined
  if (code === 'CONTEXT_WINDOW_EXCEEDED') return new ResponsesError(400, 'context_length_exceeded', 'The request exceeds the DSH model context window.')
  if (code === 'IMAGE_OFFLOAD_REQUIRED') return tooLarge('The request exceeds the selected DSH model image budget.')
  const reported = record && 'status' in record ? record.status : undefined
  const status = (typeof reported === 'number' || typeof reported === 'string') && Object.hasOwn(failures, reported)
    ? reported : typeof code === 'string' && Object.hasOwn(statuses, code) ? statuses[code] : undefined
  const failure = status === undefined ? undefined : failures[status]
  return status !== undefined && failure ? new ResponsesError(status, ...failure) : new ResponsesError(502, 'server_error', 'The DSH model request failed.')
}
