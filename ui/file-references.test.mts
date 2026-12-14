import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileUriReference, markdownFileReference, normalizeMarkdownFileUrls, inlineFileReference } from './file-references.mts'

test('inline code recognizes file paths and source lines without treating commands as files', () => {
  assert.deepEqual(inlineFileReference('src/example.ts:12:4'), { path: 'src/example.ts', line: 12 })
  assert.deepEqual(inlineFileReference('/workspace/name with spaces.md#L8-L10'), { path: '/workspace/name with spaces.md', line: 8 })
  assert.deepEqual(inlineFileReference('README.md'), { path: 'README.md', line: undefined })
  assert.equal(inlineFileReference('cat src/example.ts'), undefined)
  assert.equal(inlineFileReference('https://example.test/src/example.ts'), undefined)
  assert.equal(inlineFileReference('package.json#L9-L2'), undefined)
})

test('Markdown file destinations accept colon positions and prefer an explicit line fragment', () => {
  assert.deepEqual(markdownFileReference('/workspace/src/file.js:15:4'), { path: '/workspace/src/file.js', line: 15 })
  assert.deepEqual(markdownFileReference('src/file:15', 3), { path: 'src/file:15', line: 3 })
  assert.deepEqual(markdownFileReference('src/file#L15'), { path: 'src/file#L15', line: undefined })
  assert.deepEqual(markdownFileReference('file:///home/user/notes.md#L10-L20'), { path: '/home/user/notes.md', line: 10 })
  assert.deepEqual(fileUriReference('file:///home/user/my%20file.ts:42'), { path: '/home/user/my file.ts', line: 42 })
  assert.deepEqual(inlineFileReference('file:///home/user/notes.md#L8'), { path: '/home/user/notes.md', line: 8 })
  assert.equal(normalizeMarkdownFileUrls('See [notes.md](file:///home/user/notes.md#L10-L20)'), 'See [notes.md](/home/user/notes.md#L10-L20)')
  assert.equal(fileUriReference('https://example.com/a.md'), undefined)
})
