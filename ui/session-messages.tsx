import { useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from 'react'
import {
  Button, IconChevronRightOutlineRegular, IconCloseOutlineRegular, IconPaperclipOutlineRegular,
  IconSendOutlineRegular, MarkdownText, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { AttachmentRail } from '@deepseek-ai/dsh-client-ui-attachment/src/AttachmentRail.tsx'
import type { MessageQueue } from './MessageQueue.tsx'
import type { Message } from './session-events.mts'
import type { Translate } from './SidebarActions.tsx'
import { questionReply } from './codex-transcript.mts'
import { normalizeMarkdownFileUrls } from './file-references.mts'

type QueueProps = Pick<ComponentProps<typeof MessageQueue>, 'queue' | 'canSteer'> & {
  disabled: boolean; busy?: boolean; paused?: boolean; activeSteerIds?: readonly string[]
  change(action: 'resume' | 'steer' | 'remove', queuedId?: string): Promise<boolean>
  t: Translate
}

export function QueuedMessages({ queue, paused, busy, canSteer, disabled, activeSteerIds, change, t }: QueueProps) {
  const lockedIds = activeSteerIds?.length ? new Set(activeSteerIds) : null
  return <section className="dchat-queue" aria-label={t('queue.title')}>
    <div className="dchat-queue-heading">
      <span>{t('queue.count', { count: queue.length })}</span>
      {paused && <Button size="sm" disabled={disabled || busy} onClick={() => void change('resume')}>{t('queue.resume')}</Button>}
    </div>
    <ol className="dchat-queue-list">
      {queue.map(item => {
        const text = [item.text, ...(item.attachments ?? []).map(file => file.name)].filter(Boolean).join(' · ')
        const steerable = canSteer && !item.attachments?.length && item.text?.trim() && !item.text.trimStart().startsWith('/')
        const sending = lockedIds?.has(item.id)
        return <li key={item.id}>
          <span className="dchat-queue-text" title={text}>{text}</span>
          {steerable && <Button size="sm" disabled={disabled} title={t('send.steer')} aria-label={t('send.steer')}
            onClick={() => void change('steer', item.id)}><IconSendOutlineRegular size={14} /></Button>}
          <Button size="sm" disabled={disabled || sending} title={t('queue.remove')} aria-label={t('queue.remove')}
            onClick={() => void change('remove', item.id)}><IconCloseOutlineRegular size={14} /></Button>
        </li>
      })}
    </ol>
  </section>
}

type Attachment = NonNullable<Message['attachments']>[number]
type AttachmentProps = { t: Translate; disabled?: boolean } & (
  | { items: readonly Attachment[]; open?: (item: Attachment) => void; remove?: undefined }
  | { items: readonly (Attachment & { id: number })[]; remove(id: number): void; open?: undefined }
)

export function Attachments({ items, open, remove, disabled, t }: AttachmentProps) {
  const rail = remove
    ? items.map(item => ({ id: String(item.id), item, onRemove: () => remove(item.id) }))
    : items.map((item, index) => ({ id: String(index), item, onRemove: undefined }))
  return <div className="dchat-attachments">
    <AttachmentRail<typeof rail[number]> items={rail}
      labels={{ group: t('attachments'), scrollLeft: t('attachment.scrollLeft'), scrollRight: t('attachment.scrollRight') }}
      renderItem={({ item, onRemove }) => <div className="dchat-attachment">
        <IconPaperclipOutlineRegular size={14} />
        {open && item.previewId ? <button type="button" className="dchat-attachment-preview"
          title={item.name} aria-label={t('file.open', { path: item.name })} onClick={() => open(item)}>{item.name}</button>
          : <span title={item.name}>{item.name}</span>}
        {onRemove && <Button type="button" size="sm" aria-label={t('attachment.remove', { name: item.name })}
          disabled={disabled} onClick={onRemove}><IconCloseOutlineRegular size={12} /></Button>}
      </div>} />
  </div>
}

export function MessageRouteDetails({ routes, t }: { routes: NonNullable<Message['dshRoutes']>; t: Translate }) {
  const error = routes.findLast(route => route.lastHttpError)?.lastHttpError
  const converted = routes.some(route => route.routeMode === 'converted')
  if (!error && !converted) return null
  return <details className="dchat-message-route" data-tone={error ? 'danger' : 'neutral'}>
    <summary title={t('model.route.used')}>
      <Tag tone={error ? 'danger' : 'neutral'} className="dchat-message-route-tag">
        <span>{error ? t('model.route.httpError', { status: error }) : t('model.route.converted')}</span>
        <IconChevronRightOutlineRegular size={11} className="dchat-message-route-chevron" />
      </Tag>
    </summary>
    <div className="dchat-message-route-list">
      {routes.map((route, index) => <div className="dchat-message-route-item" key={index}>
        {[route.provider, route.model, t('model.route.' + route.routeMode),
          route.lastHttpError && t('model.route.httpError', { status: route.lastHttpError })].filter(Boolean).join(' · ')}
      </div>)}
    </div>
  </details>
}

export function UserMessage({ text, structuredReply }: { text?: string; structuredReply?: boolean }) {
  const replies = structuredReply && questionReply(text)
  if (replies) return <dl className="dchat-question-reply">
    {replies.map(({question,answer},i)=><div key={i}><dt>{question}</dt><dd>{answer}</dd></div>)}
  </dl>
  return text ? <p>{text}</p> : null
}

// Native streaming Markdown reparses the open paragraph. Batch only its visual updates.
const longTail = 32 * 1024
function useStreamingText(text: string, active: boolean) {
  const [published, publish] = useState<string>()
  const latest = useRef(text)
  const batch = active && text.length >= longTail && !/\n[ \t]*\r?\n/.test(text.slice(-longTail))
  const base = batch && published && text.startsWith(published) ? published : batch ? text : undefined
  const pending = base !== undefined && base !== text

  useLayoutEffect(() => {
    latest.current = text
    if (base !== published) publish(base)
  }, [text, base, published])
  useLayoutEffect(() => {
    if (!pending) return
    // Further chunks update the ref without pushing the deadline back.
    const timer = setTimeout(() => publish(latest.current), 160)
    return () => clearTimeout(timer)
  }, [pending, base])
  return base ?? text
}

type AssistantProps = Omit<ComponentProps<typeof MarkdownText>, 'text'> & {
  message: Pick<Message, 'text'>; flush: boolean
}

export function AssistantMessage({ message, flush, ...props }: AssistantProps) {
  const text = useStreamingText(message.text ?? '', Boolean(props.streaming) && !flush)
  const normalized = useMemo(() => normalizeMarkdownFileUrls(text), [text])
  return normalized ? <div className="dchat-response" data-chat-group-part="response"><MarkdownText text={normalized} {...props} /></div> : null
}
