import { createHash, randomUUID } from 'node:crypto'
import type { EngineSession } from '../engines/types.mjs'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import { validDshMessage, validHostSessionId, type resolveDshMessage } from './dsh-message-source.mjs'
import type { deliverDshMessage } from './dsh-message-target.mjs'
import { reject } from './http.mjs'
import { nativeUuid } from './native-history.mjs'
import { changeKey, isChild, type NativeSendLink } from './session-identity.mjs'
import { hasSessionHistory } from './session-profiles.mjs'
import { validSessionId, type Delivery, type SessionRecord } from './session-storage.mjs'
import { messageTextIssue } from '../shared/message-text.mjs'
import { isFinalReply, turnMessageText } from './turn-reply.mjs'

type OptionsAdapter = Pick<EngineSession, 'options'>
type Selection = { model?: string; permission?: string }
type NewSession = Selection & { profileId?: string; configId?: string }
export type MessageDestinationDraft = NewSession & { engine: string; cwd: string; draft: true }

export function handoffOptions(adapter: OptionsAdapter | null | undefined) {
  return (adapter?.options ?? []).filter(option => option.type === 'select' &&
    ['model', 'mode'].includes(option.category ?? option.id) && Array.isArray(option.options))
}

export const changedHandoffOptions = () => Object.assign(
  reject(409, 'The selected model or permission is no longer available. Message not sent.'), { code: 'handoff_options_changed' },
)

export function* selectedHandoffOptions(adapter: OptionsAdapter | null | undefined, selection: Selection) {
  for (const [category, value] of [['model', selection.model], ['mode', selection.permission]] as const) {
    if (value === undefined) continue
    // Changing the model may also change the available permission modes.
    const option = handoffOptions(adapter).find(option => (option.category ?? option.id) === category)
    if (!option?.options.some(choice => choice && typeof choice === 'object' && ('options' in choice && Array.isArray(choice.options)
      ? choice.options.some(item => item?.value === value) : 'value' in choice && choice.value === value))) throw changedHandoffOptions()
    yield { option, value }
  }
}

export function verifyHandoffOptions(adapter: OptionsAdapter | null | undefined, selection: Selection) {
  for (const { option, value } of selectedHandoffOptions(adapter, selection)) {
    if (option.currentValue !== value) throw changedHandoffOptions()
  }
}

type NativeLocator = Parameters<typeof resolveDshMessage>[2]
type SelectedSource = { kind: 'native'; id: string; locator: NativeLocator } |
  { kind: 'direct'; id: string; index: number; scope?: 'turnText' }
type SelectedDestination = { kind: 'native'; id: string; cwd: string } |
  { kind: 'direct'; id: string; engine: string; cwd: string } |
  { kind: 'new'; engine: string; cwd: string; selection: NewSession }
type Role = 'assistant' | 'user'
type DeliveryRequest = { source: SelectedSource; destination: SelectedDestination; requestId: string; role: Role; text: string; sourceText?: string }

const invalidHandoff = () => reject(400, 'Invalid message handoff')
const notFound = () => reject(404, 'Handoff session not found')
const requestConflict = () => reject(409, 'This request was already used for another message')
const targetBusy = () => Object.assign(reject(409, 'The destination is busy. Message not sent.'), { code: 'handoff_target_busy' })

function isNewSession(value: unknown): value is NewSession {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, field]) => ['profileId', 'configId', 'model', 'permission'].includes(key) &&
      typeof field === 'string' && Boolean(field.trim()))
}

function ordinaryText(text: unknown): asserts text is string {
  if (typeof text !== 'string' || !text.trim()) throw invalidHandoff()
  if (messageTextIssue(text)) {
    throw reject(400, 'Choose an ordinary text message, not a CLI command or generated handoff')
  }
}

export function readMessageSource(data: Record<string, unknown>): Pick<DeliveryRequest,'source'|'role'|'text'> {
  const { sourceSessionId, messageIndex, nativeMessage, role, text, scope } = data
  ordinaryText(text)
  if ((role !== 'assistant' && role !== 'user') || (scope !== undefined && (scope !== 'turnText' || role !== 'assistant'))) throw invalidHandoff()

  let source: SelectedSource
  if (Object.hasOwn(data, 'nativeMessage')) {
    if (!validHostSessionId(sourceSessionId) || !validDshMessage(nativeMessage) ||
        Object.hasOwn(data, 'messageIndex') || scope !== undefined) throw invalidHandoff()
    source = { kind: 'native', id: sourceSessionId, locator: nativeMessage }
  } else {
    if (!validSessionId(sourceSessionId) || typeof messageIndex !== 'number' || !Number.isSafeInteger(messageIndex) || messageIndex < 0) {
      throw invalidHandoff()
    }
    source = { kind: 'direct', id: sourceSessionId, index: messageIndex, scope }
  }

  return {source,role,text}
}

export function checkDirectMessage(record: SessionRecord, source: Extract<SelectedSource,{kind:'direct'}>, role: Role, text: string, busy: boolean) {
  const { index, scope } = source
  const { messages } = record
  const message = messages[index]
  const matches = scope === 'turnText' ? turnMessageText(messages, index) === text
    : message?.role === role && message.text === text && !message.interrupted &&
      (role !== 'assistant' || isFinalReply(messages, index))
  if (!matches || busy) throw reject(409, 'The source message is busy or has changed')
}

function readDeliveryRequest(data: Record<string, unknown>): DeliveryRequest {
  const { source, role, text } = readMessageSource(data)
  const { targetSessionId, targetEngine, targetCwd, requestId, newSession, sourceText } = data
  if (typeof targetEngine !== 'string' || typeof targetCwd !== 'string' ||
      typeof requestId !== 'string' || !nativeUuid.test(requestId) || Object.hasOwn(data, 'returnTaskId')) throw invalidHandoff()
  if (sourceText !== undefined) {
    ordinaryText(sourceText)
    if (data.scope !== undefined) throw invalidHandoff()
  }
  let destination: SelectedDestination
  if (targetEngine === 'native') {
    if (source.kind === 'native' || Object.hasOwn(data, 'newSession') || !validHostSessionId(targetSessionId)) throw invalidHandoff()
    destination = { kind: 'native', id: targetSessionId, cwd: targetCwd }
  } else if (Object.hasOwn(data, 'newSession')) {
    if (Object.hasOwn(data, 'targetSessionId') || !targetCwd || !isNewSession(newSession)) throw invalidHandoff()
    destination = { kind: 'new', engine: targetEngine, cwd: targetCwd, selection: newSession }
  } else {
    if (!validSessionId(targetSessionId)) throw invalidHandoff()
    destination = { kind: 'direct', id: targetSessionId, engine: targetEngine, cwd: targetCwd }
  }

  return { source, destination, requestId, role, text, sourceText }
}

function deliveryDigest({ source, destination, role, text, sourceText }: DeliveryRequest, canonicalSourceId: string) {
  // Keep ordinary-send fingerprints stable for retries across an upgrade.
  const selection = destination.kind === 'new' ? destination.selection : undefined
  const binding = destination.kind === 'new'
    ? [destination.engine, destination.cwd, destination.selection.profileId ?? null, destination.selection.configId ?? 'default'] : null
  if (binding && (selection?.model || selection?.permission)) binding.push(selection.model ?? null, selection.permission ?? null)
  const message = source.kind === 'native' ? ['native', source.locator.seq, source.locator.messageId] : source.index
  const fingerprint = [canonicalSourceId, message, role, text, binding]
  if (destination.kind === 'native') fingerprint.push(['native', destination.id, destination.cwd])
  if (source.kind === 'direct' && source.scope === 'turnText') fingerprint.push(source.scope)
  if (sourceText !== undefined) fingerprint.push(['source', sourceText])
  return createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex')
}

export type MessageDeliverySession = {
  record: SessionRecord
  adapter?: OptionsAdapter | null
  closing?: PromiseLike<unknown> | null
  nativeConflict?: boolean
  permissions: Pick<ReadonlyMap<unknown, unknown>, 'size'>
  elicitations: Pick<ReadonlyMap<unknown, unknown>, 'size'>
}

type NativeSend = NativeSendLink & { digest: string }
type NativeDeliveryInput = Omit<Parameters<typeof deliverDshMessage>[1], 'signal'>
type NativeSourceResult = Awaited<ReturnType<typeof resolveDshMessage>>
type DeliveryResult = { deliveryId: string; sessionId: string; engine: string }

export type MessageDeliveryDependencies<Session extends MessageDeliverySession> = {
  sessions: Pick<ReadonlyMap<string, Session>, 'get' | 'values'>
  nativeSends: Pick<ReadonlyMap<string, NativeSend>, 'get'>
  rememberNativeSend(requestId: string, entry: NativeSend): void
  lookup(id: string, refreshBeforePrompt?: boolean): Promise<Session | undefined>
  hasEngine(engine: string): boolean
  requireWritable(session: Session): void
  displayTitle(record: SessionRecord): string | undefined
  activeSession(session: Session): boolean
  hasRunningAgents(session: Session): boolean
  hasPendingTools(session: Session): boolean
  requireSessionConfig(record: SessionRecord): void
  checkAgyLaunchHistory(record: SessionRecord): void
  startPrompt(session: Session, text: string, confirm: () => Delivery): Promise<void>
  drainQueue(session: Session): void
  queueFailure(session: Session, error: unknown): void
  resolveNativeSource(id: string, locator: NativeLocator, role: Role, text: string): Promise<NativeSourceResult>
  deliverNative(input: NativeDeliveryInput): Promise<NonNullable<NativeSend['result']>>
  listNativeWorkspaces(): readonly { path: string; sessionIds: readonly string[] }[] | undefined
  hasPendingNativeHandoff(id: string): boolean
}

export async function deliverManualHandoff<Session extends MessageDeliverySession>(
  data: Record<string, unknown>,
  createDestination: (input: MessageDestinationDraft) => Promise<Session>,
  deps: MessageDeliveryDependencies<Session>,
): Promise<DeliveryResult> {
  return deliver(readDeliveryRequest(data), deps, createDestination)
}

export type NativeChatSource = {kind:'native'; info:Awaited<ReturnType<typeof resolveDshMessage>>['source']; locator:NativeLocator}
export type ChatDelivery = {
  source: NativeChatSource | {kind:'direct'; id:string; index:number}
  requestId: string; text: string
  target: { id: string; cwd: string; engine: string }
  check(): void
}

// Only the live tool binding can supply this guard. No HTTP request can opt out
// of the ordinary message picker's settled-source validation.
export function deliverChatMessage<Session extends MessageDeliverySession>(input: ChatDelivery, deps: MessageDeliveryDependencies<Session>) {
  const {source, target, text, requestId, check} = input
  ordinaryText(text)
  const destination: SelectedDestination = target.engine === 'native'
    ? {kind:'native', id:target.id.slice('native:'.length), cwd:target.cwd}
    : {kind:'direct', id:target.id, engine:target.engine, cwd:target.cwd}
  if (source.kind === 'native') {
    if (destination.kind !== 'direct') throw invalidHandoff()
    return deliver({source:{kind:'native',id:source.info.id,locator:source.locator}, destination, text, requestId, role:'user'},
      {...deps, resolveNativeSource:async () => ({source:source.info,check})})
  }
  return deliver({source, destination, text, requestId, role:'user'}, deps, undefined, check)
}

async function deliver<Session extends MessageDeliverySession>(
  request: DeliveryRequest, deps: MessageDeliveryDependencies<Session>,
  createDestination?: (input: MessageDestinationDraft) => Promise<Session>, checkLiveTurn?: () => void,
): Promise<DeliveryResult> {
  const { source, destination, requestId, role, text } = request
  const original = request.sourceText ?? text
  const directSource = source.kind === 'direct' ? await deps.lookup(source.id) : undefined
  if (source.kind === 'direct' && !directSource) throw notFound()
  const digest = deliveryDigest(request, directSource?.record.id ?? source.id)
  const reservation = deps.nativeSends.get(requestId)
  if (reservation && (destination.kind !== 'native' || reservation.digest !== digest)) throw requestConflict()
  if (reservation?.result) return reservation.result

  const existing = destination.kind === 'direct' ? await deps.lookup(destination.id, true) : undefined
  if (destination.kind === 'direct') {
    if (!existing) throw notFound()
    if (destination.engine !== existing.record.engine || destination.cwd !== existing.record.cwd) {
      throw reject(409, 'The handoff destination has changed')
    }
  }
  for (const other of deps.sessions.values()) {
    const prior = other.record.manualHandoffs?.find(entry => entry.requestId === requestId)
    if (!prior) continue
    if (prior.digest !== digest || (destination.kind !== 'new' && existing !== other)) throw requestConflict()
    return { deliveryId: prior.deliveryId, sessionId: other.record.id, engine: other.record.engine }
  }

  const checkParticipant = (session: Session) => {
    deps.requireWritable(session)
    if (deps.sessions.get(session.record.id) !== session || isChild(session.record) ||
        !deps.hasEngine(session.record.engine) || session.record.engine === 'native') {
      throw reject(409, 'This session cannot participate in a message handoff')
    }
  }

  let sourceInfo: Delivery['source']
  let checkSource: () => void
  let directRecord: SessionRecord | undefined
  if (source.kind === 'native') {
    const hostSource = await deps.resolveNativeSource(source.id, source.locator, role, original)
    sourceInfo = hostSource.source
    checkSource = hostSource.check
  } else {
    const session = directSource
    if (!session) throw notFound()
    directRecord = session.record
    sourceInfo = { id: directRecord.id, engine: directRecord.engine, cwd: directRecord.cwd, title: deps.displayTitle(directRecord) }
    checkSource = () => {
      checkParticipant(session)
      if (checkLiveTurn) checkLiveTurn()
      else checkDirectMessage(session.record, source, role, original, deps.activeSession(session))
    }
  }

  if (destination.kind === 'native') {
    const { id: targetSessionId, cwd: targetCwd } = destination
    const entry = { digest, sourceId: sourceInfo.id, targetId: targetSessionId }
    const result = await deps.deliverNative({
      targetSessionId, targetCwd, requestId, digest, text, source: sourceInfo, reconcileOnly: Boolean(reservation),
      checkSource() {
        checkSource()
        if (!deps.listNativeWorkspaces()?.some(ws => normalizeCwdKey(ws.path) === normalizeCwdKey(targetCwd) && ws.sessionIds.includes(targetSessionId))) {
          throw reject(409, 'The destination is no longer in this workspace')
        }
        if (deps.hasPendingNativeHandoff(targetSessionId)) throw reject(409, 'Resolve the pending handoff before sending')
      },
      beforeInsert() { if (!reservation) deps.rememberNativeSend(requestId, entry) },
    })
    deps.rememberNativeSend(requestId, { ...entry, result })
    return result
  }

  checkSource()
  const target = destination.kind === 'new'
    ? await createDestination?.({ engine: destination.engine, cwd: destination.cwd, ...destination.selection, draft: true }) : existing
  if (!target) throw notFound()
  const to = target.record
  if (directRecord && (directRecord.id === to.id || changeKey(directRecord) === changeKey(to))) throw reject(409, 'Choose a different target session')
  const deliveryId = randomUUID()
  const confirm = (): Delivery => {
    checkSource()
    checkParticipant(target)
    // Reading the selected web row is unambiguous. Resuming a diverged destination is not.
    if (target.nativeConflict) throw Object.assign(reject(409, 'The destination CLI and web histories have diverged. Message not sent.'), { code: 'handoff_target_conflict' })
    if (to.pendingHandoff) throw reject(409, 'Resolve pending work in the target session before sending')
    if (target.closing || deps.hasRunningAgents(target) || target.permissions.size || target.elicitations.size || deps.hasPendingTools(target) ||
        [...deps.sessions.values()].some(other => other !== target && changeKey(other.record) === changeKey(to) && (deps.activeSession(other) || other.adapter))) {
      throw targetBusy()
    }
    return { deliveryId, source: sourceInfo,
      ...(source.kind === 'native' ? { nativeMessage: { seq: source.locator.seq, messageId: source.locator.messageId } } : { sourceMessageIndex: source.index }),
      createdAt: Date.now(), requestId, digest }
  }

  if (deps.activeSession(target) || to.queue.length) throw targetBusy()
  confirm()
  deps.requireSessionConfig(to)
  if (to.agyHistoryProfileId && hasSessionHistory(to)) deps.checkAgyLaunchHistory(to)
  // Local inputs can arrive while the CLI opens. Never put the cross-session message in that queue.
  let yieldToQueue = false
  try {
    await deps.startPrompt(target, text, () => {
      const receipt = confirm()
      if (destination.kind === 'new') verifyHandoffOptions(target.adapter, destination.selection)
      if (to.queue.length) {
        yieldToQueue = true
        throw targetBusy()
      }
      return receipt
    })
  } catch (error) {
    if (yieldToQueue) deps.drainQueue(target)
    else if (to.queue.length) deps.queueFailure(target, error)
    throw error
  }
  return { deliveryId, sessionId: to.id, engine: to.engine }
}
