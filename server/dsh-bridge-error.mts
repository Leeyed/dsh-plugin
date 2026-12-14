export class BridgeError extends Error {
  readonly status: number | string

  constructor(status: number | string, message: string) {
    super(message)
    this.status = status
  }
}

export const invalid = (message: string) => new BridgeError(400, message)
export const malformed = () => new BridgeError(502, 'The DSH model returned an invalid response.')

const providerMessages: Partial<Record<string | number, string>> = {
  400: 'The DSH model rejected the request.',
  401: 'The DSH model provider failed authentication.',
  402: 'The DSH model provider quota is exhausted.',
  403: 'The DSH model provider denied this request.',
  404: 'The configured DSH model was not found.',
  413: 'The request exceeds the DSH model provider limit.',
  429: 'The DSH model provider rate limit was exceeded.',
  529: 'The DSH model provider is overloaded.',
}
const failureStatuses: Partial<Record<string, number>> = {
  AUTH: 401, QUOTA: 402, RATE_LIMIT: 429, INVALID_REQUEST: 400,
  CONTEXT_WINDOW_EXCEEDED: 400, UNSUPPORTED_CONTENT: 400,
}

export function modelError(failure: unknown): BridgeError {
  const fields = failure !== null && typeof failure === 'object' ? failure : undefined
  const code = fields && 'code' in fields ? fields.code : undefined
  if (code === 'IMAGE_OFFLOAD_REQUIRED') return new BridgeError(413, 'The request exceeds the selected DSH model image budget.')
  const reported = fields && 'status' in fields ? fields.status : undefined
  const status = (typeof reported === 'number' || typeof reported === 'string') && Object.hasOwn(providerMessages, reported)
    ? reported : typeof code === 'string' && Object.hasOwn(failureStatuses, code) ? failureStatuses[code] : undefined
  const message = status === undefined ? undefined : providerMessages[status]
  return status !== undefined && message ? new BridgeError(status, code === 'CONTEXT_WINDOW_EXCEEDED' ? 'prompt is too long for the DSH model.' : message)
    : new BridgeError(502, 'The DSH model request failed.')
}
