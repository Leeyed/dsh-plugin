import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { ensureSharedDirLink } from '../server/profile-files.mjs'
import { ensureSharedSqliteLink, snapshotSqlite } from '../server/profile-sqlite.mjs'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dc-profile-test-'))
  t.after(() => rmSync(root, {recursive:true,force:true}))
  return root
}

function create(path: string, sql: string) {
  const db = new DatabaseSync(path)
  try { db.exec(sql) } finally { db.close() }
}

for (const [name, columns] of [['no shared columns', 'other_id TEXT'], ['missing key', 'title TEXT']]) {
  test(`incompatible SQLite history (${name}) cannot replace the source`, t => {
    const root = fixture(t)
    const native = join(root, 'native.db'), isolated = join(root, 'isolated.db')
    create(native, 'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT)')
    create(isolated, `CREATE TABLE threads (${columns}); INSERT INTO threads VALUES ('keep')`)
    const result = ensureSharedSqliteLink(native, isolated, {tables:[{name:'threads',primaryKey:'id',required:true}]})
    assert.equal(result.status, 'failed')
    assert.equal(lstatSync(isolated).isFile(), true)
    const db = new DatabaseSync(isolated, {readOnly:true})
    try { assert.deepEqual(Object.values(db.prepare('SELECT * FROM threads').get() ?? {}), ['keep']) } finally { db.close() }
  })
}

test('a failed SQLite snapshot cannot destroy an earlier verified backup', t => {
  const root = fixture(t)
  const snapshot = join(root, 'backup.db')
  create(snapshot, 'CREATE TABLE previous (id TEXT)')
  const original = readFileSync(snapshot)
  assert.throws(() => snapshotSqlite(join(root, 'missing.db'), snapshot))
  assert.deepEqual(readFileSync(snapshot), original)
})

test('SQLite backups do not expose history beyond the owner', {skip:process.platform === 'win32'}, t => {
  const root = fixture(t)
  const source = join(root, 'source.db'), snapshot = join(root, 'backup.db')
  create(source, 'CREATE TABLE threads (id TEXT)')
  snapshotSqlite(source, snapshot)
  assert.equal(statSync(snapshot).mode & 0o077, 0)
})

test('overlapping history directories cannot replace the shared source with a self-link', t => {
  const root = fixture(t)
  const source = join(root, 'sessions')
  mkdirSync(source)
  writeFileSync(join(source, 'data'), 'keep')
  assert.throws(() => ensureSharedDirLink(source, source))
  assert.equal(readFileSync(join(source, 'data'), 'utf8'), 'keep')
})
