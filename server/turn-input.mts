import type { Attachment, createSessionAttachments } from './session-attachments.mjs'
import type { Delivery, QueueItem, SessionMessage, SessionRecord } from './session-storage.mjs'
import { composeHandoffPrompt } from './handoff.mjs'
import { formatFilePrompt } from './native-merge.mjs'
import { reject } from './http.mjs'
import { titlePrefix } from './preview-text.mjs'

type StageAttachments = ReturnType<typeof createSessionAttachments>['stageAttachments']

export function prepareTurn(stage: StageAttachments, record: Pick<SessionRecord, 'id' | 'pendingHandoff'>,
  text: string, files: readonly Attachment[], { consumeHandoff = false } = {}) {
  const { attachments, references, media, discard } = stage(record.id, files)
  try {
    const base = formatFilePrompt(text, references)
    const prompt = consumeHandoff && record.pendingHandoff?.prompt ? composeHandoffPrompt(record.pendingHandoff.prompt, base) : base
    const message: SessionMessage = { role: 'user', text, ...(attachments.length ? { attachments } : {}) }
    return { prompt, media, discard, message }
  } catch (error) {
    discard()
    throw error
  }
}

export function withUserMessage(record: SessionRecord, message: SessionMessage, item?: QueueItem,
  { steering = false, position = record.messages.length, manualHandoff }: {
    steering?: boolean; position?: number; manualHandoff?: Delivery
  } = {}): SessionRecord {
  const now = Date.now()
  message = { ...message, timestamp: now }
  return {
    ...record,
    messages: [...record.messages.slice(0,position),item ? {...message,queueItemId:item.id} : message,...record.messages.slice(position)],
    ...(manualHandoff ? {manualHandoffs:[...(record.manualHandoffs ?? []),manualHandoff]} : {}),
    title: record.messages.length || record.handoffFrom ? record.title : titlePrefix(message.text.trim() || message.attachments?.[0]?.name || record.engine,80),
    updatedAt: now,
    lastUserPromptAt: now,
    metrics: record.metrics || {},
    lastError: steering ? record.lastError : undefined,
    ...(!steering && record.pendingHandoff ? { pendingHandoff: undefined } : {}),
    ...(item ? {queue:record.queue.filter(row=>row!==item)} : {}),
    ...(record.imported ? {hasWebTurns:true} : {}),
    ...(record.claudeTerminalTail ? {claudeTerminalTail:undefined} : {}),
    ...(record.nativeTailStart != null ? {nativeTailStart:undefined} : {}),
  }
}

export function pendingQueueItem(s: { record: Pick<SessionRecord, 'messages' | 'queue'>;
  starting?: { item?: QueueItem } | null; steering?: { items: ReadonlySet<QueueItem> } | null }, id: unknown) {
  const item = s.record.queue.find(row => row.id === id)
  if (!item) {
    const delivered = typeof id === 'string' && s.record.messages.some(message => message.queueItemId === id)
    throw Object.assign(reject(404, 'Queued message is no longer pending'), { code: delivered ? 'queue_entered_chat' : 'queue_no_longer_pending' })
  }
  if (s.starting?.item === item || s.steering?.items.has(item)) {
    throw Object.assign(reject(409, 'Queued message is being sent'), { code: 'queue_sending' })
  }
  return item
}
