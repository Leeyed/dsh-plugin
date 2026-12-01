import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listAgyReviewArtifacts } from '../server/agy-artifacts.mjs'

const review = { userFacing: true, requestFeedback: true, summary: 'Native summary' }

test('lists same-conversation Markdown artifacts with native user feedback metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const brain = join(root, 'brain')
  await mkdir(brain)
  const sidecar = (name, metadata = review) => writeFile(join(brain, name + '.metadata.json'), JSON.stringify(metadata))
  const file = name => writeFile(join(brain, name), '# Body is never included in the descriptor')
  const name = '任意命名评审文档.md'
  await Promise.all([
    file(name), sidecar(name),
    file('notes.md'),
    file('private.md'), sidecar('private.md', { ...review, userFacing: false }),
    file('no-feedback.md'), sidecar('no-feedback.md', { ...review, requestFeedback: false }),
    file('string-flags.md'), sidecar('string-flags.md', { ...review, requestFeedback: 'true' }),
    file('bad.md'), writeFile(join(brain, 'bad.md.metadata.json'), '{'),
    file('file.txt'), sidecar('file.txt'),
    sidecar('sidecar-only.md'),
  ])

  const [artifact, ...extra] = listAgyReviewArtifacts(brain)
  assert.deepEqual(extra, [])
  assert.deepEqual(artifact, { name, path: join(await realpath(brain), name), updatedAt: artifact.updatedAt })
  assert.ok(artifact.updatedAt > 0)
  assert.deepEqual(listAgyReviewArtifacts(join(root, 'missing')), [])
})

test('ignores artifact, sidecar and conversation symlinks and nested files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const brain = join(root, 'brain')
  const nested = join(brain, 'nested')
  await mkdir(nested, { recursive: true })
  const outside = join(root, 'outside.md')
  const metadata = join(root, 'outside.json')
  await Promise.all([
    writeFile(outside, '# Outside the conversation'),
    writeFile(metadata, JSON.stringify(review)),
    writeFile(join(brain, 'body.md.metadata.json'), JSON.stringify(review)),
    writeFile(join(brain, 'metadata.md'), '# Local document'),
    writeFile(join(nested, 'nested.md'), '# Nested document'),
    writeFile(join(nested, 'nested.md.metadata.json'), JSON.stringify(review)),
  ])
  await Promise.all([
    symlink(outside, join(brain, 'body.md')),
    symlink(metadata, join(brain, 'metadata.md.metadata.json')),
    symlink(brain, join(root, 'other-conversation'), 'dir'),
  ])

  assert.deepEqual(listAgyReviewArtifacts(brain), [])
  assert.deepEqual(listAgyReviewArtifacts(join(root, 'other-conversation')), [])
})
