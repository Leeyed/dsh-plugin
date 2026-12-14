import { createElement, type CSSProperties } from 'react'

const ellipsisStyle: CSSProperties = {
  display: 'block',
  minWidth: 0,
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const inlineStyle: CSSProperties = { display: 'contents' }

export function formatQueueUserText(text: unknown, facts?: unknown) {
  let value = typeof text === 'string' ? text : ''
  if (!facts || typeof facts !== 'object') return value
  if ('trimWhitespace' in facts && facts.trimWhitespace) value = value.trim()
  if ('collapseWhitespace' in facts && facts.collapseWhitespace) value = value.replace(/\s+/gu, ' ')
  return value
}

// DirectChat mounts in the root-scoped 'main' slot without a DSH session scope,
// so QueueDock must not invoke the strict session factory 'conversation.user.text'.
export function createQueueFactorySlot<Name extends string, Props, Options, Result>(
  renderFactorySlot?: (name: Name, props: Props, options?: Options) => Result,
) {
  return function renderQueueFactorySlot(name: Name, props: Props, options?: Options) {
    if (name !== 'conversation.user.text') {
      return renderFactorySlot?.(name, props, options)
    }
    const preview = props && typeof props === 'object' ? props : {}
    return createElement(
      'span',
      { style: 'ellipsis' in preview && preview.ellipsis ? ellipsisStyle : inlineStyle },
      formatQueueUserText('text' in preview ? preview.text : undefined, 'facts' in preview ? preview.facts : undefined),
    )
  }
}
