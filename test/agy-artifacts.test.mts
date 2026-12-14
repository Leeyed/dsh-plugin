import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { lastAgyUserInputAt, listAgyReviewArtifacts } from '../server/agy-artifacts.mjs'

const review = {
  userFacing: true,
  requestFeedback: true,
  summary: 'Native   summary\nwith whitespace',
  artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
}

test('lists same-conversation Markdown artifacts with native user feedback metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-artifacts-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const brain = join(root, 'brain')
  await mkdir(brain)
  const sidecar = (name: string, metadata: unknown = review) => writeFile(join(brain, name + '.metadata.json'), JSON.stringify(metadata))
  const file = (name: string) => writeFile(join(brain, name), '# [Plan Heading](file:///a.ts)\n\nFull body is never included in the descriptor.')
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
  assert.deepEqual(artifact, {
    name,
    path: join(await realpath(brain), name),
    updatedAt: artifact.updatedAt,
    title: 'Plan Heading',
    summary: 'Native summary with whitespace',
    artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
  })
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

test('reads latest native USER_INPUT timestamp from transcript logs safely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-agy-transcript-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const brain = join(root, 'brain')
  const logs = join(brain, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  assert.equal(lastAgyUserInputAt(brain), 0)

  const logPath = join(logs, 'transcript.jsonl')
  await writeFile(logPath, [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:20Z' }),
    JSON.stringify({ step_index: 2, type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z' }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:06:00Z' }),
  ].join('\n'))

  assert.equal(lastAgyUserInputAt(brain), Date.parse('2026-12-01T10:05:00Z'))

  const outsideLog = join(root, 'outside.jsonl')
  await writeFile(outsideLog, JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z' }))
  await rm(logPath)
  await symlink(outsideLog, logPath)
  assert.equal(lastAgyUserInputAt(brain), 0)
})
