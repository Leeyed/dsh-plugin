import { createRequestId } from './request-id.mts'
import { useCallback, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import type { QueueAction } from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PropsLocale, RenderFactorySlot, SlotComponent, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import { attachmentKind, type AttachmentCapabilities } from './attachments.mts'
import { createQueueFactorySlot } from './queue-user-text.mts'

type QueueAttachment = { type: 'image' | 'file' | 'audio'; name: string; bytes?: number; mimeType?: string }
type QueueItem = { id: string; text: string; clientRequestId?: string; attachments?: readonly QueueAttachment[] }
type ImageLocation = { itemId: string; index: number }
type QueueBlock = { type: 'text'; text: string } | {
  type: 'image' | 'file'
  attachment: QueueAttachment & ImageLocation & { attachmentId: string }
}
type QueueState = {
  pendingSubmissions: ReturnType<typeof pendingQueueSubmission>[]
  running: boolean
  subagent: { address: { mode: 'readonly' } } | null
}

// Only the part of the session-scoped queue dock used by this root-scoped adapter.
type DockProps = PropsLocale<'conversation'> & {
  renderFactorySlot: RenderFactorySlot
  useProjection: (name: 'inbox') => { 'next-turn': ReturnType<typeof nativeQueueRow>[] }
  useSession: <T>(select: (state: QueueState) => T) => T
  loadImage: (location: ImageLocation) => Promise<string>
  notify: (level: 'info' | 'error', text: string) => void
  updateQueue: (itemId: string, action: QueueAction) => Promise<void>
}
type QueueContext = {
  slots: {
    subscribe(name: string, listener: () => void): () => void
    entries(name: string): readonly StoredEntry[]
  }
  locale: { bind(name: 'conversation'): DockProps['t'] }
}

function isQueueDock(entry: StoredEntry): entry is StoredEntry & { component: SlotComponent<DockProps> } {
  return entry.options.id === 'queue' && typeof entry.component === 'function'
}

export function createQueueDockSource(ctx: QueueContext) {
  const slot = 'conversation.input.dock'
  return {
    subscribe: (fn: () => void) => ctx.slots.subscribe(slot, fn),
    getSnapshot: () => ctx.slots.entries(slot).find(isQueueDock)?.component,
    t: ctx.locale.bind('conversation'),
  }
}

export function pendingQueueSubmission(text: string, files: readonly File[], capabilities: AttachmentCapabilities) {
  const requestId = createRequestId()
  const attachments = files.map(file => attachmentKind(file, capabilities) === 'image'
    ? { type: 'image' as const, value: { previewUrl: URL.createObjectURL(file) } }
    : { type: 'file' as const, value: { name: file.name, bytes: file.size } })
  return { requestId, placement: 'queued' as const, text, attachments }
}

function nativeQueueRow(item: QueueItem) {
  const content: QueueBlock[] = [{ type: 'text', text: item.text }]
  for (const [index, file] of (item.attachments ?? []).entries()) {
    if (file.type !== 'image' && file.bytes === undefined) {
      content.push({ type: 'text', text: ' ' + file.name })
    } else {
      content.push({
        type: file.type === 'image' ? 'image' : 'file',
        attachment: { ...file, attachmentId: item.id + '/' + index, itemId: item.id, index },
      })
    }
  }
  return { id: item.id, source: { kind: 'user' as const, rpcId: item.clientRequestId }, content }
}

type MessageQueueProps = {
  source: ReturnType<typeof createQueueDockSource>
  renderFactorySlot: RenderFactorySlot
  id: string
  queue: readonly QueueItem[]
  pending: ReturnType<typeof pendingQueueSubmission> | null
  canSteer: boolean
  enabled: boolean
  change: (kind: QueueAction['kind'], itemId: string, text?: string) => Promise<void>
  fallback: ReactNode
}

export function MessageQueue({ source, renderFactorySlot, id, queue, pending, canSteer, enabled, change, fallback }: MessageQueueProps) {
  const Dock = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  const inbox = useMemo(() => ({ 'next-turn': queue.map(nativeQueueRow) }), [queue])
  const pendingSubmissions = useMemo(() => pending ? [pending] : [], [pending])
  const loadImage = useCallback(async ({ itemId, index }: ImageLocation) =>
    '/api/direct-chat/sessions/' + encodeURIComponent(id) + '/queue-image?' + new URLSearchParams({item:itemId, index:String(index)}), [id])
  const renderDockFactorySlot = useMemo(() => createQueueFactorySlot(renderFactorySlot), [renderFactorySlot])
  if (!Dock) return fallback
  const state: QueueState = { pendingSubmissions, running: canSteer, subagent: enabled ? null : { address: { mode: 'readonly' } } }
  return <Dock renderFactorySlot={renderDockFactorySlot} useProjection={() => inbox} useSession={select => select(state)} t={source.t}
    loadImage={loadImage} notify={() => { /* perform already displays the specific host error. */ }}
    updateQueue={(itemId, action) => change(action.kind, itemId, action.kind === 'edit' ? action.content[0].text : undefined)} />
}
