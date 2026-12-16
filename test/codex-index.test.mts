import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { codexDirectory } from '../server/cli-directory.mts'
import { list, persistedOptions, workspaceExists } from '../server/codex-index.mts'

const rootId = '12345678-1234-1234-1234-111111111111'
const childId = '12345678-1234-1234-1234-222222222222'
const archivedId = '12345678-1234-1234-1234-333333333333'
const started = '2026-10-04T08:01:02.345Z'
const ended = '2026-10-04T08:04:02.345Z'
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

test('discovery skips only confirmed untitled initialization logs, never direct lookups or the first prompt', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-empty-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(join(directory, 'sessions'))
  const file = join(directory, 'sessions', `rollout-${rootId}.jsonl`)
  const settings = jsonl([
    { type: 'session_meta', payload: { id: rootId, cwd: directory, source: 'vscode' } },
    { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
  ])
  await writeFile(file, settings)
  const db = new DatabaseSync(join(directory, 'state_5.sqlite'))
  try {
    db.exec('CREATE TABLE threads(id TEXT, cwd TEXT, source TEXT, history_mode TEXT, has_user_event INTEGER)')
    db.prepare('INSERT INTO threads VALUES(?,?,?,?,?)').run(rootId, directory, 'vscode', 'paginated', 0)
  } finally { db.close() }
  assert.deepEqual(await list({ directory }), [])
  assert.equal((await list({ directory, remoteId: rootId }))[0].file, file)
  for (const suffix of ['{', jsonl([{ type: 'event_msg', payload: { type: 'unknown' } }]),
    jsonl([{ type: 'response_item', payload: { type: 'message', role: 'user', content: 'first prompt' } }])]) {
    await writeFile(file, settings + suffix)
    assert.equal((await list({ directory }))[0].remoteId, rootId)
  }
  await writeFile(file, settings)
  await writeFile(join(directory, 'session_index.jsonl'), jsonl([{ id: rootId, thread_name: 'Named' }]))
  assert.equal((await list({ directory }))[0].title, 'Named')
})

test('reads Codex directories and persisted options synchronously', async t => {
  const home = await mkdtemp(join(tmpdir(), 'codex-options-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = { HOME: home, CODEX_HOME: join(home, 'profile') }
  assert.equal(codexDirectory(env), env.CODEX_HOME)
  assert.equal(codexDirectory({ HOME: home, CODEX_HOME: '' }), join(home, '.codex'))
  assert.deepEqual(persistedOptions(rootId, env), {})
  assert.equal(workspaceExists(home), true)
  assert.equal(workspaceExists(env.CODEX_HOME), false)
  assert.equal(workspaceExists(null), false)

  await mkdir(env.CODEX_HOME)
  const file = join(env.CODEX_HOME, 'state_5.sqlite')
  const db = new DatabaseSync(file)
  try {
    db.exec('CREATE TABLE threads(id TEXT, model TEXT)')
    assert.deepEqual(persistedOptions(rootId, env), {})
    db.exec('ALTER TABLE threads ADD COLUMN reasoning_effort TEXT')
    db.prepare('INSERT INTO threads VALUES(?,?,?)').run(rootId, 'fixture-model', null)
    const options = persistedOptions(rootId, env)
    assert.equal(Object.getPrototypeOf(options), null)
    assert.deepEqual({ ...options }, { model: 'fixture-model', effort: null })
    assert.deepEqual(persistedOptions(childId, env), {})
    assert.equal(workspaceExists(file), false)
  } finally { db.close() }
})

test('lists transcript fallbacks and prefers SQLite metadata when present', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-index-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const sessions = join(directory, 'sessions', '2026', '10', '04')
  const archive = join(directory, 'archived_sessions')
  await mkdir(sessions, { recursive: true })
  await mkdir(archive)
  const rootFile = join(sessions, `rollout-${rootId}.jsonl`)
  const childFile = join(sessions, `rollout-${childId}.jsonl`)
  const archiveFile = join(archive, `rollout-${archivedId}.jsonl.zst`)
  const transcript = (source: unknown) => jsonl([
    { type: 'session_meta', timestamp: started, payload: { cwd: directory, source } },
    { type: 'response_item', timestamp: ended },
  ])
  await writeFile(rootFile, transcript('cli'))
  await writeFile(childFile, transcript({ subAgent: { thread_spawn: { parent_thread_id: archivedId, agent_nickname: 'Worker' } } }))
  await writeFile(archiveFile, zstdCompressSync(transcript('vscode')))
  await writeFile(join(sessions, 'not-a-uuid.jsonl'), transcript('cli'))
  await writeFile(join(directory, 'session_index.jsonl'), jsonl([{ id: rootId, thread_name: 'Index title' }]))

  const [fallback] = await list({ directory, remoteId: archivedId })
  assert.deepEqual(fallback, {
    remoteId: archivedId, file: archiveFile, cwd: directory, nativeParent: undefined, model: undefined,
    modelProvider: undefined, title: undefined, createdAt: started, updatedAt: Date.parse(ended), status: undefined, archived: true,
  })
  const [childFallback] = await list({ directory, remoteId: childId })
  assert.equal(childFallback.nativeParent, archivedId)
  assert.equal(childFallback.title, 'Worker')
  assert.equal((await list({ directory, remoteId: 'not-a-uuid' }))[0].remoteId, 'not-a-uuid')

  const db = new DatabaseSync(join(directory, 'state_5.sqlite'))
  try {
    db.exec(`CREATE TABLE threads(id TEXT, cwd TEXT, history_mode TEXT, name TEXT, source TEXT, model_provider TEXT, created_at INTEGER, updated_at_ms INTEGER);
      CREATE TABLE thread_spawn_edges(parent_thread_id TEXT, child_thread_id TEXT, status TEXT)`)
    const addThread = db.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?)')
    addThread.run(rootId, directory, 'paginated', 'Native name', '"cli"', 'fixture-provider', 42, 43)
    addThread.run(childId, directory, null, 'SQLite worker', '{}', null, null, null)
    db.prepare('INSERT INTO thread_spawn_edges VALUES(?,?,?)').run(rootId, childId, 'closed')
  } finally { db.close() }

  const entries = await list({ directory })
  assert.deepEqual(entries.map(entry => entry.remoteId).sort(), [rootId, childId, archivedId])
  assert.deepEqual(entries.find(entry => entry.remoteId === rootId), {
    remoteId: rootId, file: rootFile, cwd: directory, nativeParent: undefined, model: undefined,
    modelProvider: 'fixture-provider', title: 'Native name', createdAt: 42, updatedAt: 43, status: undefined, archived: false,
  })
  const child = entries.find(entry => entry.remoteId === childId)
  assert.ok(child)
  assert.equal(child.nativeParent, rootId)
  assert.equal(child.status, 'idle')
  assert.equal(child.title, 'SQLite worker')
  assert.equal(child.createdAt, undefined)
  assert.equal(child.updatedAt, Date.parse(ended))
  assert.deepEqual(await list({ directory, remoteId: childId }), [child])
})

test('Codex single-thread lookup uses the indexed file only in its own transcript tree', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-lookup-'))
  let db: DatabaseSync
  t.after(() => {
    db?.close()
    return rm(directory, { recursive: true, force: true })
  })
  const sessions = join(directory, 'sessions'), archive = join(directory, 'archived_sessions')
  const name = `rollout-${rootId}.jsonl`, file = join(sessions, name)
  await mkdir(sessions)
  await writeFile(file, '')
  db = new DatabaseSync(join(directory, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT, updated_at_ms INTEGER)')
  db.prepare('INSERT INTO threads VALUES(?,?,?,?)').run(rootId, file, 'cli', 42)
  const lookup = async () => (await list({ directory, remoteId: rootId }))[0]
  // A point lookup should not need to enumerate the unrelated archive.
  await writeFile(archive, '')
  assert.equal((await lookup()).file, file)
  await rm(archive)
  await mkdir(archive)
  await rename(file, join(archive, name))
  assert.equal((await lookup()).archived, true)
  const other = join(directory, 'other')
  await mkdir(other)
  await writeFile(join(other, name), '')
  const update = db.prepare('UPDATE threads SET rollout_path=?')
  update.run(join(other, name))
  assert.equal((await lookup()).file, join(archive, name))
  if (process.platform !== 'win32') {
    await symlink(other, join(sessions, 'link'))
    update.run(join(sessions, 'link', name))
    assert.equal((await lookup()).file, join(archive, name))
  }
})
