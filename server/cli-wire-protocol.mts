type WireMessage =
  | { kind: 'notification'; message: unknown }
  | { kind: 'response'; id: unknown; result: unknown; error(method: string): Error | undefined }

type WireProtocol = {
  label: string
  requestId(sequence: number): string | number
  encode(id: string | number, method: string, params?: Record<string, unknown>): unknown
  decode(message: unknown): WireMessage
}

const codexHistoryErrors = [
  [/this chat uses model provider .+ which is no longer configured/i,
    'codex_provider_missing', 409, 'The model provider used by this native thread is not configured.'],
  [/cannot change this thread.s model provider .* on resume/i,
    'codex_provider_locked', 409, 'Codex requires a new native thread to continue with this model provider.'],
  [/already has an active writer|already has a live local writer|is closing; retry thread\/resume/i,
    'codex_session_in_use', 409, 'This Codex conversation is open in another process. Close it there, then try again.'],
  [/\bis archived\b|\bunarchive it first\b/i,
    'codex_session_archived', 409, 'Restore the Codex conversation before continuing.'],
  [/\bno rollout found\b|\bthread not found\b|\bsession not found\b|\bthread not loaded\b/i,
    'codex_session_missing', 404, 'Codex could not find this conversation in its native history.'],
  [/\binvalid (?:session|thread) id\b/i,
    'codex_session_invalid', 400, 'The Codex conversation ID is invalid.'],
  [/failed to (?:load|read).*history|did not include persisted history|error resuming thread|failed to read thread/i,
    'codex_session_unreadable', 409, 'Codex could not load the saved history. Open the conversation in Codex to check whether it can be continued.'],
] as const

function codexRequestError(method: string, { message }: { message?: unknown }): Error | undefined {
  if (method === 'turn/steer') {
    return Object.assign(new Error('Codex rejected steering the active turn'), { status: 409 })
  }
  if ((method !== 'thread/resume' && method !== 'thread/read') || typeof message !== 'string') return
  const reason = codexHistoryErrors.find(([pattern]) => pattern.test(message))
  if (reason) return Object.assign(new Error(reason[3]), { code: reason[1], status: reason[2] })
  if (method === 'thread/resume') return new Error('Codex could not reopen this conversation. Try opening it in Codex.')
}

export function wireProtocol(engine: 'codex' | 'claude'): WireProtocol {
  const codex = engine === 'codex'
  const label = codex ? 'Codex' : 'Claude Code'
  return {
    label,
    requestId: sequence => codex ? sequence : String(sequence),
    encode: (id, method, params) => codex
      ? { id, method, params }
      : { type: 'control_request', request_id: id, request: { subtype: method, ...params } },
    decode(message) {
      // Keep direct property access so nullish messages fail while JSON primitives retain their truthiness.
      const envelope = message as Record<string, unknown>
      const response = codex ? (!envelope.method ? envelope : undefined)
        : envelope.type === 'control_response' ? envelope.response : undefined
      if (!response) return { kind: 'notification', message }

      const payload = response as Record<string, unknown>
      return {
        kind: 'response',
        id: codex ? payload.id : payload.request_id,
        result: codex ? payload.result : payload.response,
        error(method) {
          if (codex) {
            if (!payload.error) return
            return codexRequestError(method, payload.error as { message?: unknown }) ?? new Error(`${label} rejected ${method}`)
          }
          if (payload.subtype !== 'success') return new Error(`${label} rejected ${method}`)
        },
      }
    },
  }
}
