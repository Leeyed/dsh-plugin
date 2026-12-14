import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachmentKind, attachmentIssue, hasDraggedFiles } from './attachments.mts'

test('generic attachments and native media share the size and count checks', () => {
  const png = { type: 'image/png', size: 1024 }
  const wav = { type: 'audio/wav', size: 8 * 1024 * 1024 }
  const markdown = { type: 'text/markdown', size: 0 }
  assert.equal(attachmentKind(png, { image: true }), 'image')
  assert.equal(attachmentKind(png, { image: true, imageMimeTypes: ['image/jpeg'] }), 'file')
  assert.equal(attachmentKind(wav, { audio: true }), 'audio')
  assert.equal(attachmentKind(markdown, { image: true }), 'file')
  assert.equal(attachmentIssue([markdown]), '')
  assert.equal(attachmentIssue([wav, png]), 'attachment.size')
  assert.equal(attachmentIssue(Array(17).fill(png)), 'attachment.count')
  assert.equal(hasDraggedFiles({ types: ['text/uri-list'] }), false)
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true)
})
