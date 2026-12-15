import assert from 'node:assert/strict'
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { agyDataDirectory, migrateAgySharedHistory, prepareAgyDshSessionDirectory } from '../server/agy-session-history.mjs'

const summaries = 'conversation_summaries.db'

test('Windows AGY reuses matching junctions and hard links and rejects an unrelated index',
  { skip: process.platform !== 'win32' }, t => {
    const home = mkdtempSync(join(tmpdir(), 'direct-chat-agy-links-'))
    const { symlinkSync } = fs
    let conflict = false
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      rmSync(home, { recursive: true, force: true })
    })
    // Simulate another creator winning the race before each link operation.
    t.mock.method(fs, 'symlinkSync', (target: string, path: string, type?: fs.symlink.Type) => {
      if (type === 'junction') symlinkSync(target, path, type)
      else if (conflict) writeFileSync(path, '')
      else fs.linkSync(target, path)
      throw Object.assign(new Error('already exists'), { code: 'EEXIST' })
    })
    syncBuiltinESMExports()
    const { appDataDirectory, cleanup } = prepareAgyDshSessionDirectory({ home })
    assertSharedFile(join(agyDataDirectory(home), summaries), join(appDataDirectory, summaries))
    cleanup()
    conflict = true
    assert.throws(() => prepareAgyDshSessionDirectory({ home }), /unexpected entry/)
    assert.ok(existsSync(join(agyDataDirectory(home), summaries)))
  })

function assertSharedFile(source: string, target: string) {
  if (process.platform !== 'win32') assert.ok(lstatSync(target).isSymbolicLink())
  const src = statSync(source, { bigint: true })
  const dst = statSync(target, { bigint: true })
  assert.equal(dst.dev, src.dev)
  assert.equal(dst.ino, src.ino)
}

test('migrateAgySharedHistory merges legacy isolated sessions into native AGY store and links them', t => {
  const root = mkdtempSync(join(tmpdir(), 'direct-chat-agy-migrate-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const nativeAgy = agyDataDirectory(join(root, 'native'))
  const isolatedAgy = agyDataDirectory(join(root, 'isolated'))
  mkdirSync(join(nativeAgy, 'conversations'), { recursive: true })
  mkdirSync(join(isolatedAgy, 'conversations'), { recursive: true })
  mkdirSync(join(isolatedAgy, 'brain', 'old-conv'), { recursive: true })
  writeFileSync(join(nativeAgy, 'conversations', 'shared.db'), 'native-newer')
  writeFileSync(join(isolatedAgy, 'conversations', 'shared.db'), 'isolated-older')
  writeFileSync(join(isolatedAgy, 'conversations', 'legacy-only.db'), 'legacy')
  writeFileSync(join(isolatedAgy, 'brain', 'old-conv', 'note.md'), 'note')

  const nativeDb = new DatabaseSync(join(nativeAgy, summaries))
  nativeDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)')
  nativeDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('shared', 'Native Title')
  nativeDb.close()

  const isoDb = new DatabaseSync(join(isolatedAgy, summaries))
  isoDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)')
  isoDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('shared', 'Old Title')
  isoDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run('legacy-only', 'Legacy Title')
  isoDb.close()

  const { db } = migrateAgySharedHistory(nativeAgy, isolatedAgy)
  assert.equal(db.status, 'migrated', JSON.stringify(db))

  assert.equal(readFileSync(join(nativeAgy, 'conversations', 'shared.db'), 'utf8'), 'native-newer')
  assert.equal(readFileSync(join(nativeAgy, 'conversations', 'legacy-only.db'), 'utf8'), 'legacy')
  assert.equal(readFileSync(join(nativeAgy, 'brain', 'old-conv', 'note.md'), 'utf8'), 'note')
  assert.ok(lstatSync(join(isolatedAgy, 'conversations')).isSymbolicLink())
  assertSharedFile(join(nativeAgy, summaries), join(isolatedAgy, summaries))

  const verifyDb = new DatabaseSync(join(nativeAgy, summaries), { readOnly: true })
  const rows = verifyDb.prepare('SELECT conversation_id, title FROM conversation_summaries ORDER BY conversation_id').all().map(r => ({ ...r }))
  verifyDb.close()
  assert.deepEqual(rows, [
    { conversation_id: 'legacy-only', title: 'Legacy Title' },
    { conversation_id: 'shared', title: 'Native Title' },
  ])

  // Idempotent on second run.
  migrateAgySharedHistory(nativeAgy, isolatedAgy)
  assert.ok(lstatSync(join(isolatedAgy, 'conversations')).isSymbolicLink())
})

test('prepareAgyDshSessionDirectory filters settings and shares only history with a temporary lease', t => {
  const home = mkdtempSync(join(tmpdir(), 'direct-chat-agy-session-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const native = agyDataDirectory(home)
  const historyDirectory = join(home, 'history')
  const settingsPath = join(native, 'settings.json')
  const nativeSettings = '\uFEFF{"modelProvider":"custom","model":"fixture-model","theme":"fixture-theme"}'
  mkdirSync(native, { recursive: true })
  writeFileSync(settingsPath, nativeSettings)

  const { appDataDirectory, cleanup } = prepareAgyDshSessionDirectory({ home, historyDirectory })
  assert.deepEqual(JSON.parse(readFileSync(join(appDataDirectory, 'settings.json'), 'utf8')), {
    modelProvider: 'gemini', theme: 'fixture-theme',
  })
  for (const name of ['conversations', 'brain', 'annotations']) {
    const link = join(appDataDirectory, name)
    assert.ok(lstatSync(link).isSymbolicLink())
    writeFileSync(join(link, 'fixture.txt'), name)
    assert.equal(readFileSync(join(historyDirectory, name, 'fixture.txt'), 'utf8'), name)
  }
  assertSharedFile(join(historyDirectory, summaries), join(appDataDirectory, summaries))

  cleanup()
  assert.equal(existsSync(appDataDirectory), false)
  assert.ok(existsSync(join(historyDirectory, summaries)))
  assert.equal(readFileSync(settingsPath, 'utf8'), nativeSettings)
})
