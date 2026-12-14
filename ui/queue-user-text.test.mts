import assert from 'node:assert/strict'
import test from 'node:test'
import { isValidElement, type CSSProperties } from 'react'
import { createQueueFactorySlot, formatQueueUserText } from './queue-user-text.mts'

type PreviewProps = { style: CSSProperties; children: string }

test('formatQueueUserText mirrors QueueDock trim and collapse whitespace facts', () => {
  assert.equal(formatQueueUserText('  hello\n\n  world \t ', { trimWhitespace: true, collapseWhitespace: true }), 'hello world')
  assert.equal(formatQueueUserText('  hello   world  ', { collapseWhitespace: true }), ' hello world ')
  assert.equal(formatQueueUserText('  keep  \n  raw  ', {}), '  keep  \n  raw  ')
  assert.equal(formatQueueUserText(null, { trimWhitespace: true, collapseWhitespace: true }), '')
})

test('createQueueFactorySlot handles conversation.user.text without requiring a DSH session scope', () => {
  const forwarded: { name: string; props: unknown; options: unknown }[] = []
  const renderQueueFactorySlot = createQueueFactorySlot((name, props, options) => {
    forwarded.push({ name, props, options })
    return { name, props, options }
  })

  const preview = renderQueueFactorySlot('conversation.user.text', {
    text: '  first line\n  second line  ',
    facts: { collapseWhitespace: true, trimWhitespace: true },
    interactive: false,
    ellipsis: true,
  })
  assert.equal(forwarded.length, 0)
  assert(isValidElement<PreviewProps>(preview))
  assert.equal(preview.type, 'span')
  assert.equal(preview.props.children, 'first line second line')
  assert.equal(preview.props.style.textOverflow, 'ellipsis')
  assert.equal(preview.props.style.whiteSpace, 'nowrap')

  const plain = renderQueueFactorySlot('conversation.user.text', { text: 'hello', ellipsis: false })
  assert(isValidElement<PreviewProps>(plain))
  assert.equal(plain.props.style.display, 'contents')
  assert.equal(plain.props.children, 'hello')

  const other = renderQueueFactorySlot('workspace.picker', { open: true }, { fallback: 'x' })
  assert.deepEqual(other, { name: 'workspace.picker', props: { open: true }, options: { fallback: 'x' } })
})
