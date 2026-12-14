import { randomUUID } from 'node:crypto'

const ALLOW = 'allow-once'
const REJECT = 'reject-once'

export type NativePromptId = string | number
export type ElicitationAction = 'accept' | 'decline' | 'cancel'
export type ElicitationResponse = { action: ElicitationAction; content?: unknown } & Record<string, unknown>

type PermissionOption =
  | { optionId: typeof ALLOW; name: 'Allow once'; kind: 'allow_once' }
  | { optionId: typeof REJECT; name: 'Reject'; kind: 'reject_once' }

export type CliPromptEvents = {
  permission: { toolCall: Record<string, unknown> & { toolCallId: string }; options: PermissionOption[] }
  elicitation: Record<string, unknown> & { id: string }
  elicitation_resolved: { id: string }
}

export type CliPromptEmit<K extends keyof CliPromptEvents = keyof CliPromptEvents> =
  (...event: { [Type in K]: [type: Type, data: CliPromptEvents[Type]] }[K]) => void

type Respond<Value> = (value: Value) => void
type PendingRequest<Value> = { id: string; respond: Respond<Value> }

function pendingRegistry<Value>(fallback: Value, onForget?: (request: PendingRequest<Value>) => void) {
  const pending = new Map<NativePromptId, PendingRequest<Value>>()
  return {
    add(nativeId: NativePromptId, id: string, respond: Respond<Value>) {
      if (pending.has(nativeId)) return false
      pending.set(nativeId, { id, respond })
      return true
    },
    resolve(match: string, value: Value, missingMessage: string) {
      for (const [nativeId, request] of pending) {
        if (request.id !== match) continue
        pending.delete(nativeId)
        request.respond(value)
        return
      }
      throw new Error(missingMessage)
    },
    forget(nativeId: NativePromptId) {
      const request = pending.get(nativeId)
      if (!request) return
      pending.delete(nativeId)
      onForget?.(request)
    },
    clear() {
      const requests = [...pending.values()]
      pending.clear()
      for (const { respond } of requests) {
        try { respond(fallback) } catch { /* The transport can already be closed. */ }
      }
    },
  }
}

export function approvalPrompt(emit: CliPromptEmit<'permission'>) {
  const registry = pendingRegistry<boolean>(false)
  return {
    ask(nativeId: NativePromptId, toolCall: Record<string, unknown>, respond: Respond<boolean>) {
      const toolCallId = randomUUID()
      if (!registry.add(nativeId, toolCallId, respond)) return
      const options: PermissionOption[] = [
        { optionId: ALLOW, name: 'Allow once', kind: 'allow_once' },
        { optionId: REJECT, name: 'Reject', kind: 'reject_once' },
      ]
      emit('permission', { toolCall: { ...toolCall, toolCallId }, options })
    },
    answer(id: string, option: unknown) {
      if (option !== REJECT && option !== ALLOW) throw new Error('Invalid permission decision')
      registry.resolve(id, option === ALLOW, 'Permission request has expired')
    },
    forget: registry.forget,
    clear: registry.clear,
  }
}

const ELICITATION_ACTIONS = new Set<unknown>(['accept', 'decline', 'cancel'] satisfies ElicitationAction[])

function isElicitationResponse(response: unknown): response is ElicitationResponse {
  return ELICITATION_ACTIONS.has((response as { action?: unknown } | null | undefined)?.action)
}

export function elicitationPrompt(emit: CliPromptEmit<'elicitation' | 'elicitation_resolved'>) {
  const registry = pendingRegistry<ElicitationResponse>(
    { action: 'cancel' }, request => emit('elicitation_resolved', { id: request.id }),
  )
  return {
    ask(nativeId: NativePromptId, payload: Record<string, unknown>, respond: Respond<ElicitationResponse>) {
      const id = randomUUID()
      if (!registry.add(nativeId, id, respond)) return
      emit('elicitation', { ...payload, id })
    },
    answer(id: string, response: unknown) {
      if (!isElicitationResponse(response)) throw new Error('Unknown elicitation action')
      registry.resolve(id, response, 'Elicitation request has expired')
    },
    forget: registry.forget,
    clear: registry.clear,
  }
}
