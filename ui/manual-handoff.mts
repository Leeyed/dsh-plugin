import { messageTextIssue } from '../shared/message-text.mjs'
import { configGroups } from './composer-state.mts'

type Message = { role: unknown; text: unknown }
type TargetCandidate = {
  id?: unknown
  engine?: unknown
  cwd?: unknown
  archived?: unknown
  blank?: unknown
  isChild?: unknown
  parentId?: unknown
  readOnly?: unknown
  native?: unknown
  nativeSessionId?: unknown
}
type TargetIdentity = { id: string; engine: string; cwd: string }
type HandoffDestination = { id?: string; nativeSessionId?: string; engine: string; cwd: string; newSession?: object }
type HandoffInput = {
  sourceSessionId: string
  messageIndex?: number
  nativeMessage?: { seq: number; messageId: string }
  role: 'user' | 'assistant'
  text: string
  composedText?: string
  requestId: string
  scope?: 'turnText'
  target: HandoffDestination
}
type OptionsTarget = { engine: string; cwd: string; newSession: { profileId?: string; configId: string } }
type OptionField = 'model' | 'permission'
type OptionChoice = { value: string; name: string }
type OptionControl = { currentValue: unknown; groups: { name?: string; choices: OptionChoice[] }[] }
type OptionSnapshot = { controls: Partial<Record<OptionField, {
  currentValue?: unknown
  groups: readonly { choices: readonly Pick<OptionChoice, 'value'>[] }[]
}>> }
type OptionSelection = Partial<Record<OptionField, string>> & { snapshot: OptionSnapshot | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function responseFields(value: unknown): Record<string, unknown> {
  if (value == null) throw new TypeError('Expected a non-null handoff response')
  return isRecord(value) ? value : {}
}

export function manualMessageIssue<T extends Message>(message: T | null | undefined) {
  if (!message || (message.role !== 'user' && message.role !== 'assistant')) return 'empty'
  return messageTextIssue(message.text)
}

export function manualMessageText<T extends Message>(message: T | null | undefined) {
  return manualMessageIssue(message) || typeof message?.text !== 'string' ? '' : message.text
}

export function isNativeDshSession(row: Pick<TargetCandidate, 'engine' | 'native'> | null | undefined) {
  return row?.engine === 'native' || row?.native === true
}

export function manualHandoffTargets<Row extends TargetCandidate>(rows: readonly (Row | null | undefined)[] | null | undefined, sourceKey?: string) {
  return sessionMentionTargets(rows, sourceKey).filter(row => !row.readOnly)
}

export function sessionMentionTargets<Row extends TargetCandidate>(rows: readonly (Row | null | undefined)[] | null | undefined, sourceKey?: string) {
  if (!Array.isArray(rows)) return []
  const candidates: readonly (Row | null | undefined)[] = rows
  return candidates.filter((row): row is Row & TargetIdentity =>
    typeof row?.id === 'string' && row.id !== '' &&
    row.id !== sourceKey &&
    typeof row.engine === 'string' && row.engine !== '' &&
    typeof row.cwd === 'string' &&
    !row.archived && !row.blank && !row.isChild && !row.parentId &&
    (!isNativeDshSession(row) || (row.native === true && row.engine === 'native' &&
      typeof row.nativeSessionId === 'string' && row.nativeSessionId !== '' && row.id === `native:${row.nativeSessionId}` &&
      !sourceKey?.startsWith('native:'))))
}

export function retainManualTargetId(rows: readonly (TargetCandidate | null | undefined)[] | null | undefined, sourceKey: string | undefined, selectedId: string) {
  return manualHandoffTargets(rows, sourceKey).some(row => row.id === selectedId) ? selectedId : ''
}

export function manualHandoffSourceForMessage<Source>(marker: unknown, entries: readonly ({ deliveryId?: unknown; source?: Source } | null | undefined)[] | null | undefined) {
  const deliveryId = isRecord(marker) ? marker.deliveryId : undefined
  if (typeof deliveryId !== 'string' || !deliveryId || !Array.isArray(entries)) return undefined
  const candidates: readonly ({ deliveryId?: unknown; source?: Source } | null | undefined)[] = entries
  return candidates.find(entry => entry?.deliveryId === deliveryId)?.source
}

export function manualHandoffPayload({
  sourceSessionId,
  messageIndex,
  nativeMessage,
  role,
  text,
  composedText,
  target,
  requestId,
  scope,
}: HandoffInput) {
  return {
    sourceSessionId,
    ...(nativeMessage ? { nativeMessage } : { messageIndex }),
    role,
    text: composedText ?? text,
    ...(composedText !== undefined && {sourceText:text}),
    ...(target.newSession ? { newSession: target.newSession } : { targetSessionId: target.nativeSessionId ?? target.id }),
    targetEngine: target.engine,
    targetCwd: target.cwd,
    requestId,
    ...(!nativeMessage && scope === 'turnText' ? {scope} : {}),
  }
}

export async function draftManualMessage(
  {sourceSessionId, nativeMessage, messageIndex, role, text}: Omit<HandoffInput,'requestId'|'target'>,
  instructions: string, signal: AbortSignal,
) {
  const data = await postManualHandoff('/api/direct-chat/handoff/message/draft', {
    sourceSessionId, ...(nativeMessage ? {nativeMessage} : {messageIndex}), role, text, instructions,
  },signal)
  if (!isRecord(data) || typeof data.text !== 'string' || !data.text.trim()) throw new Error('Invalid message draft')
  return data.text
}

export function manualHandoffOptionsRequest(requestId: string, target: OptionsTarget) {
  const { engine, cwd, newSession: { profileId, configId } } = target
  return { requestId, engine, cwd, ...(profileId !== undefined && { profileId }), configId }
}

export async function loadManualHandoffOptions(payload: ReturnType<typeof manualHandoffOptionsRequest>, signal?: AbortSignal) {
  const { options } = responseFields(await postManualHandoff('/api/direct-chat/handoff/message/options', payload, signal))
  if (!Array.isArray(options)) throw new Error('Invalid native options response')
  const rows: readonly unknown[] = options
  const controls: Partial<Record<OptionField, OptionControl>> = {}
  for (const option of rows) {
    if (!isRecord(option) || option.type !== 'select') continue
    const category = option.category ?? option.id
    const field = category === 'model' ? 'model' : category === 'mode' ? 'permission' : undefined
    if (!field || controls[field]) continue
    // configGroups already validates each choice's name and value before returning it.
    const optionGroups: OptionControl['groups'] = configGroups(option)
    const groups = optionGroups.map(group => ({
      ...group, choices: group.choices.filter(choice => choice.value !== ''),
    })).filter(group => group.choices.length > 0)
    controls[field] = { currentValue: option.currentValue, groups }
  }
  return controls
}

// Undefined blocks a send; an empty object deliberately leaves CLI defaults untouched.
export function manualHandoffOverrides(snapshot: OptionSnapshot | null | undefined, selection: OptionSelection | null | undefined) {
  if (!selection) return {}
  if (!snapshot || selection.snapshot !== snapshot) return undefined
  const overrides: Partial<Record<OptionField, string>> = {}
  const fields: readonly OptionField[] = ['model', 'permission']
  for (const field of fields) {
    const value = selection[field]
    if (value === undefined || value === '') continue
    if (!snapshot.controls[field]?.groups.some(group => group.choices.some(choice => choice.value === value))) return undefined
    overrides[field] = value
  }
  return overrides
}

export function sendManualHandoff(payload: { requestId: string }, signal?: AbortSignal) {
  return postManualHandoff('/api/direct-chat/handoff/message', payload, signal)
}

async function postManualHandoff(path: string, payload: object, signal?: AbortSignal): Promise<unknown> {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  })
  const data: unknown = await response.json().catch(() => ({}))
  if (!response.ok) {
    const { error, message, code } = responseFields(data)
    throw Object.assign(new Error(String(error || message || `Request failed (${response.status})`)), {
      status: response.status,
      ...(typeof code === 'string' ? { code } : {}),
    })
  }
  return data
}
