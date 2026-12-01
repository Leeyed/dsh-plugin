import { createElement } from 'react'

const ellipsisStyle = {
  display: 'block',
  minWidth: 0,
  maxWidth: '100%',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
}

const inlineStyle = { display: 'contents' }

export function formatQueueUserText(text, facts) {
  let value = typeof text === 'string' ? text : ''
  if (facts?.trimWhitespace) value = value.trim()
  if (facts?.collapseWhitespace) value = value.replace(/\s+/gu, ' ')
  return value
}

// DirectChat mounts in the root-scoped 'main' slot without a DSH session scope,
// so QueueDock must not invoke the strict session factory 'conversation.user.text'.
export function createQueueFactorySlot(renderFactorySlot) {
  return function renderQueueFactorySlot(name, props, options) {
    if (name !== 'conversation.user.text') {
      return renderFactorySlot?.(name, props, options)
    }
    return createElement(
      'span',
      { style: props?.ellipsis ? ellipsisStyle : inlineStyle },
      formatQueueUserText(props?.text, props?.facts),
    )
  }
}
