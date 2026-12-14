import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { list } from '../server/claude-index.mjs'

test('Claude index shortens new and legacy cached first prompts before returning or saving', async t => {
  const home = await mkdtemp(join(tmpdir(), 'claude-index-cache-'))
  const previousHome = process.env.HOME
  const previousDshHome = process.env.DSH_HOME
  process.env.HOME = home
  process.env.DSH_HOME = join(home, '.dsh')
  t.after(async () => {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    if (previousDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousDshHome
    await rm(home, { recursive: true, force: true })
  })

  const directory = join(home, '.claude')
  const project = join(directory, 'projects', 'fixture')
  const cacheFile = join(home, '.dsh', 'direct-chat', 'workspace-state', 'claude-index-cache.json')
  const cwd = join(home, 'repo')
  const legacyId = randomUUID()
  const freshId = randomUUID()
  const legacyFile = join(project, `${legacyId}.jsonl`)
  const freshFile = join(project, `${freshId}.jsonl`)
  const longPrompt = `${'a'.repeat(248)}  \n  ${'b'.repeat(100)}`
  const shortTitle = longPrompt.replace(/\s+/g, ' ').trim().slice(0, 256)
  await mkdir(project, { recursive: true })
  await mkdir(join(home, '.dsh', 'direct-chat', 'workspace-state'), { recursive: true })
  await writeFile(legacyFile, JSON.stringify({ type: 'user', cwd, message: { content: longPrompt } }))
  const stats = await stat(legacyFile)
  const version = [stats.size, stats.mtimeMs, stats.ctimeMs].join(':')
  await writeFile(cacheFile, JSON.stringify({
    [legacyFile]: { version, metadata: { record: { cwd }, title: longPrompt, updatedAt: stats.mtimeMs } },
  }))

  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal((await list({ home, directory }))[0]?.title, shortTitle)
  t.mock.timers.tick(500)
  const migrated = JSON.parse(await readFile(cacheFile, 'utf8'))
  assert.equal(migrated[legacyFile].metadata.title, shortTitle)
  assert.equal(JSON.stringify(migrated).includes(longPrompt), false)

  await writeFile(freshFile, JSON.stringify({ type: 'user', cwd, message: { content: longPrompt } }))
  const entries = await list({ home, directory })
  assert.equal(entries.find(entry => entry.file === freshFile)?.title, shortTitle)
  t.mock.timers.tick(500)
  const saved = JSON.parse(await readFile(cacheFile, 'utf8'))
  assert.equal(saved[legacyFile].metadata.title, shortTitle)
  assert.equal(saved[freshFile].metadata.title, shortTitle)
  assert.equal(JSON.stringify(saved).includes(longPrompt), false)

  const namedFile = join(project, `${randomUUID()}.jsonl`)
  const handoffFile = join(project, `${randomUUID()}.jsonl`)
  const emptyFile = join(project, `${randomUUID()}.jsonl`)
  const attachmentFile = join(project, `${randomUUID()}.jsonl`)
  await writeFile(namedFile, [
    { type: 'user', cwd, message: { content: 'Short prompt' } },
    { type: 'custom-title', customTitle: longPrompt },
  ].map(row => JSON.stringify(row)).join('\n'))
  await writeFile(handoffFile, JSON.stringify({ type: 'user', cwd, message: { content:
    `<conversation_handoff>\n<metadata>\nsource_title: ${longPrompt}\n</metadata>\n</conversation_handoff>\ncontinue`,
  } }))
  await writeFile(emptyFile, JSON.stringify({ type: 'user', cwd, message: { content: ' \n  ' } }))
  await writeFile(attachmentFile, JSON.stringify({ type: 'user', cwd, message: { content: [{ type: 'image', source: {} }] } }))
  const boundaryEntries = await list({ home, directory })
  assert.equal(boundaryEntries.find(entry => entry.file === namedFile)?.title, shortTitle)
  assert.equal(boundaryEntries.find(entry => entry.file === handoffFile)?.title, 'a'.repeat(248))
  assert.equal(boundaryEntries.some(entry => entry.file === emptyFile), false)
  assert.equal(boundaryEntries.find(entry => entry.file === attachmentFile)?.title, undefined)
  t.mock.timers.tick(500)
  assert.equal(JSON.stringify(JSON.parse(await readFile(cacheFile, 'utf8'))).includes(longPrompt), false)
})
