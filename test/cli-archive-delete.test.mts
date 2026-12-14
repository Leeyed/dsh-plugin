import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import claudeEngine from '../engines/claude.mjs'
import agyEngine from '../engines/agy.mjs'
import { nativeId } from '../server/native-history.mjs'
import { sessionTranscript } from '../server/claude-fork.mjs'
import { historyDirectory } from '../server/session-history-source.mjs'
import { deleteFixture, mount, type Apply } from './delete-fixture.mts'
import { copyFixtureRuntime } from './fixture-runtime.mts'
import { hasSavedSession } from './session-db-fixture.mts'

test('Claude lookup, fork and deletion agree on inherited and explicitly unset configuration directories', async t => {
  const { temp } = await deleteFixture(t, 'dchat-claude-home-')
  const host = join(temp, 'host'), account = join(temp, 'account'), custom = join(account, '.claude')
  const previous = process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previous
  })
  process.env.CLAUDE_CONFIG_DIR = host
  const remoteId = randomUUID()
  const file = (directory: string) => join(directory, 'projects', '-workspace', remoteId + '.jsonl')
  for (const directory of [host, custom]) {
    await mkdir(join(directory, 'projects', '-workspace'), { recursive: true })
    await writeFile(file(directory), '{}\n')
  }
  const inherited = { HOME: account }, unset = { ...inherited, CLAUDE_CONFIG_DIR: undefined }
  assert.equal(historyDirectory('claude', inherited) ?? host, host)
  assert.equal(historyDirectory('claude', unset), custom)
  assert.equal(sessionTranscript('/workspace', remoteId, inherited), file(host))
  assert.equal(sessionTranscript('/workspace', remoteId, unset), file(custom))
  await claudeEngine.deleteSession({ remoteId, env: unset })
  await access(file(host))
  await assert.rejects(access(file(custom)), { code: 'ENOENT' })
})

test('claudeEngine.deleteSession removes transcript jsonl and subagent directory and evicts cache', async t => {
  const { temp: root } = await deleteFixture(t, 'dchat-claude-del-')

  const configDir = join(root, '.claude')
  const projectDir = join(configDir, 'projects', '-workspace-demo')
  const remoteId = randomUUID()
  await mkdir(join(projectDir, remoteId, 'subagents'), { recursive: true })
  const transcript = join(projectDir, `${remoteId}.jsonl`)
  await writeFile(transcript, JSON.stringify({
    type: 'user',
    sessionId: remoteId,
    cwd: '/workspace/demo',
    timestamp: '2026-12-08T01:00:00Z',
    message: { role: 'user', content: 'Delete me' },
  }) + '\n')
  await writeFile(join(projectDir, remoteId, 'subagents', 'agent-a1.jsonl'), '{}\n')

  const before = await claudeEngine.history.list({ home: root, directory: configDir })
  assert.equal(before.length, 1)
  assert.equal(before[0].remoteId, remoteId)

  await claudeEngine.deleteSession({ remoteId, env: { CLAUDE_CONFIG_DIR: configDir } })
  await assert.rejects(access(transcript), { code: 'ENOENT' })
  await assert.rejects(access(join(projectDir, remoteId)), { code: 'ENOENT' })

  const after = await claudeEngine.history.list({ home: root, directory: configDir })
  assert.equal(after.length, 0)

  await assert.rejects(
    claudeEngine.deleteSession({ remoteId, env: { CLAUDE_CONFIG_DIR: configDir } }),
    /not found/i,
  )
})

test('agyEngine exposes supportsDelete and deleteSession', () => {
  assert.equal(typeof agyEngine.supportsDelete, 'function')
  assert.equal(typeof agyEngine.deleteSession, 'function')
})

test('archived CLI sessions (native and local) advertise actions.delete and delete cleanly including by native alias', async t => {
  const { temp, store } = await deleteFixture(t, 'dchat-archived-del-')

  const codexRecord = { id: randomUUID(), engine: 'codex', remoteId: randomUUID(), cwd: temp, title: 'Archived Codex', archived: true, messages: [{ role: 'user', text: 'hi' }], options: [] }
  const claudeRecord = { id: randomUUID(), engine: 'claude', remoteId: randomUUID(), cwd: temp, title: 'Archived Claude', archived: true, messages: [{ role: 'user', text: 'hi' }], options: [] }
  const agyRecord = { id: randomUUID(), engine: 'agy', remoteId: randomUUID(), cwd: temp, title: 'Archived AGY', archived: true, messages: [{ role: 'user', text: 'hi' }], options: [] }

  const codexNativeId = nativeId('codex', codexRecord.remoteId)
  const claudeNativeId = nativeId('claude', claudeRecord.remoteId)
  const agyNativeId = nativeId('agy', agyRecord.remoteId)

  await mkdir(join(store, 'workspace-state'), { recursive: true })
  for (const item of [codexRecord, claudeRecord, agyRecord]) {
    await writeFile(join(store, item.id + '.json'), JSON.stringify(item))
  }
  const prefsPath = join(store, 'workspace-state', 'preferences.json')
  await writeFile(prefsPath, JSON.stringify([[claudeRecord.id, { archived: true }], [claudeNativeId, { archived: true }]]))

  await copyFixtureRuntime(temp)

  const nativeRows = [
    { ...codexRecord, id: codexNativeId },
    { ...claudeRecord, id: claudeNativeId, archived: false },
    { ...agyRecord, id: agyNativeId },
  ]
  await writeFile(join(temp, 'server', 'native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs', import.meta.url).href)}
    export const entries = new Map(${JSON.stringify(nativeRows.map(r => [r.id, r]))})
    export const nativeCatalog = () => ({
      async list() { return new Map(entries) },
      async refreshEngine() {},
      async children() { return [] },
      async metrics() {},
      async messages(entry) { return entry.messages || [] },
    })
  `)
  await writeFile(join(temp, 'registry.mjs'), `
    export const deletedCalls = []
    async function start({ resumeId }) { return { id: resumeId, options: [], async close() {} } }
    const make = (id, extra = {}) => ({
      id, label: id, start,
      supportsDelete: async () => true,
      async deleteSession(input) { deletedCalls.push({ engine: id, ...input }) },
      ...extra,
    })
    const engines = new Map([
      ['codex', make('codex', { setArchived: async () => {} })],
      ['claude', make('claude', { localArchive: true })],
      ['agy', make('agy', { setArchived: async () => {} })],
    ])
    export const createEngineRegistry = () => ({ ready: Promise.resolve(), has: id => engines.has(id), get: id => engines.get(id), list: () => [...engines.values()] })
  `)

  const { apply }: { apply: Apply } = await import(pathToFileURL(join(temp, 'index.mjs')).href)
  const registry: { deletedCalls: { engine: string }[] } = await import(pathToFileURL(join(temp, 'registry.mjs')).href)
  const { entries }: { entries: Map<string, unknown> } = await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  const { call, dispose, rows } = mount(apply)
  t.after(dispose)

  const list = await rows()
  for (const r of [codexRecord, claudeRecord, agyRecord]) {
    const row = list.find(item => item.id === r.id)
    assert.equal(row?.archived, true)
    assert.equal(row?.actions?.delete, true)
  }

  // Delete archived Claude session (localArchive) and verify preferences cleanup.
  entries.delete(claudeNativeId)
  const delClaude = await call('DELETE', '/' + claudeRecord.id, { confirmId: claudeRecord.id })
  assert.equal(delClaude.status, 200)
  assert.equal(hasSavedSession(store, claudeRecord.id), false)
  assert.deepEqual(JSON.parse(await readFile(prefsPath, 'utf8')), [])

  // Delete archived AGY session by its native alias ID.
  entries.delete(agyNativeId)
  const delAgy = await call('DELETE', '/' + agyNativeId, { confirmId: agyNativeId })
  assert.equal(delAgy.status, 200)
  assert.equal(hasSavedSession(store, agyRecord.id), false)

  // Delete archived Codex session.
  entries.delete(codexNativeId)
  const delCodex = await call('DELETE', '/' + codexRecord.id, { confirmId: codexRecord.id })
  assert.equal(delCodex.status, 200)
  assert.equal(hasSavedSession(store, codexRecord.id), false)

  assert.deepEqual(
    registry.deletedCalls.map(c => c.engine),
    ['claude', 'agy', 'codex'],
  )
})
