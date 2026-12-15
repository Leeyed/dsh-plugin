import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import fs, { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { ensureSharedSqliteLink } from '../server/profile-sqlite.mjs'

const tables = [{name: 'threads', primaryKey: 'id', updatedAtCols: ['updated_at'], required: true}]

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dc-sqlite-concurrency-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  return {root, native: join(root, 'native.db'), isolated: join(root, 'isolated.db')}
}

function create(path: string, mode = 'DELETE', id = 'isolated') {
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA journal_mode=${mode}; CREATE TABLE threads (id TEXT PRIMARY KEY, updated_at INTEGER)`)
    db.prepare('INSERT INTO threads VALUES (?, 1)').run(id)
  } finally { db.close() }
}

function ids(path: string) {
  const db = new DatabaseSync(path, {readOnly: true})
  try { return db.prepare('SELECT id FROM threads ORDER BY id').all().map(row => row.id) }
  finally { db.close() }
}

const writeScript = `
  import {DatabaseSync} from 'node:sqlite'
  const db = new DatabaseSync(process.argv[1])
  try { db.exec("INSERT INTO threads VALUES ('late-' || hex(randomblob(8)), 2)") }
  catch (error) {
    if (error.errcode !== 5) throw error
    process.exitCode = 2
  } finally { db.close() }
`

function externalWrite(path: string) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', writeScript, path], {encoding: 'utf8', timeout: 10_000})
  assert.ifError(result.error)
  assert.ok(result.status === 0 || result.status === 2, result.stderr)
  return result.status
}

// Builtin ESM bindings need resynchronizing both when installing and restoring fs hooks.
function fsHooks(t: TestContext) {
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
}

for (const mode of ['DELETE', 'WAL']) {
  test(`${mode}: failure to link the migrated database leaves the original usable`, t => {
    const {native, isolated} = fixture(t)
    create(isolated, mode)
    const db = new DatabaseSync(isolated)
    try { db.exec("CREATE TABLE extra(value); INSERT INTO extra VALUES ('preserve')") } finally { db.close() }
    create(native, mode, 'native')
    fsHooks(t)
    t.mock.method(fs, 'symlinkSync', () => { throw new Error('link denied') })
    const link = fs.linkSync
    t.mock.method(fs, 'linkSync', (...args: Parameters<typeof fs.linkSync>) => {
      if (args[0] === native && args[1] === isolated) throw new Error('link denied')
      return link(...args)
    })
    syncBuiltinESMExports()
    assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
    assert.ok(lstatSync(isolated).isFile())
    const restored = new DatabaseSync(isolated, {readOnly:true})
    try { assert.equal(restored.prepare('SELECT value FROM extra').get()?.value, 'preserve') } finally { restored.close() }
  })

  for (const promote of [false, true]) {
    test(`${mode}: an external write transaction refuses ${promote ? 'promotion' : 'merge'} without losing source data`, async t => {
      const {native, isolated} = fixture(t)
      create(isolated, mode)
      if (!promote) create(native, mode, 'native')
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import {DatabaseSync} from 'node:sqlite'
        const db = new DatabaseSync(process.argv[1])
        db.exec("BEGIN IMMEDIATE; INSERT INTO threads VALUES ('pending', 2)")
        process.stdout.write('ready')
        process.stdin.once('data', () => { db.exec('COMMIT'); db.close() })
      `, isolated], {stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000})
      const exited = once(child, 'exit')
      try {
        const ready = await Promise.race([
          once(child.stdout, 'data').then(([data]: unknown[]) => {
            assert.ok(Buffer.isBuffer(data))
            return data.toString()
          }),
          exited.then(() => 'exited'),
        ])
        assert.equal(ready, 'ready')
        const wal = mode === 'WAL' ? readFileSync(isolated + '-wal') : undefined
        const result = ensureSharedSqliteLink(native, isolated, {tables})
        assert.equal(result.status, 'failed')
        assert.equal(lstatSync(isolated).isFile(), true)
        if (wal) assert.deepEqual(readFileSync(isolated + '-wal'), wal)
        if (promote) assert.equal(existsSync(native), false)
        else assert.deepEqual(ids(native), ['native'])
      } finally {
        child.stdin.end('commit')
        const [code] = await exited
        assert.equal(code, 0)
      }
      assert.deepEqual(ids(isolated), ['isolated', 'pending'])
      assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'migrated')
      assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'linked')
    })
  }

  for (const promote of [false, true]) {
    for (const backup of [false, true]) {
      test(`${mode}: protect writes after ${backup ? 'backup' : 'temporary'} snapshot through ${promote ? 'promotion' : 'merge'}`, t => {
        const {root, native, isolated} = fixture(t)
        create(isolated, mode)
        if (!promote) create(native, mode, 'native')
        const backupDir = backup ? join(root, 'backups') : undefined
        const rename = fs.renameSync
        const writes: number[] = []
        fsHooks(t)
        t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
          if (args[0] === isolated) writes.push(externalWrite(isolated) ?? -1)
          const result = rename(...args)
          const destination = String(args[1])
          if (destination.startsWith(isolated + '.snap-') || destination === join(root, 'backups', 'isolated-isolated.db')) {
            writes.push(externalWrite(isolated) ?? -1)
          }
          return result
        })
        syncBuiltinESMExports()
        const result = ensureSharedSqliteLink(native, isolated, {tables, backupDir})
        if (process.platform === 'win32') {
          // SQLite must close for rename. A write in this window must survive rollback.
          assert.deepEqual(writes, [2, 0])
          assert.equal(result.status, 'failed')
          assert.ok(lstatSync(isolated).isFile())
          const [original, late] = ids(isolated)
          assert.equal(original, 'isolated')
          assert.match(String(late), /^late-/)
        } else {
          assert.equal(result.status, 'migrated')
          assert.deepEqual(writes, [2, 2])
        }
        assert.deepEqual(ids(native), promote ? ['isolated'] : ['isolated', 'native'])
        if (backupDir) assert.deepEqual(ids(join(backupDir, 'isolated-isolated.db')), ['isolated'])
      })
    }
  }

  test(`${mode}: a busy native target preserves source and permits retry`, t => {
    const {native, isolated} = fixture(t)
    create(isolated, mode)
    create(native, mode, 'native')
    const writer = new DatabaseSync(native)
    try {
      writer.exec("BEGIN IMMEDIATE; INSERT INTO threads VALUES ('pending', 2)")
      assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
      assert.equal(lstatSync(isolated).isFile(), true)
      assert.deepEqual(ids(isolated), ['isolated'])
      writer.exec('COMMIT')
    } finally { writer.close() }
    assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'migrated')
    assert.deepEqual(ids(native), ['isolated', 'native', 'pending'])
  })
}

test('exclusive publication preserves a target created after the absence check', t => {
  const {native, isolated} = fixture(t)
  create(isolated)
  const copy = fs.copyFileSync
  let raced = false
  fsHooks(t)
  t.mock.method(fs, 'copyFileSync', (...args: Parameters<typeof fs.copyFileSync>) => {
    if (String(args[1]).startsWith(native + '.promote-')) {
      create(native, 'WAL', 'concurrent-native')
      raced = true
    }
    return copy(...args)
  })
  syncBuiltinESMExports()
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
  assert.equal(raced, true)
  assert.equal(lstatSync(isolated).isFile(), true)
  assert.deepEqual(ids(native), ['concurrent-native'])
  assert.deepEqual(ids(isolated), ['isolated'])
})

test('corrupt history refuses migration and retains the original bytes', t => {
  const {native, isolated} = fixture(t)
  const corrupt = Buffer.from('not a SQLite database')
  writeFileSync(isolated, corrupt)
  const result = ensureSharedSqliteLink(native, isolated, {tables})
  assert.equal(result.status, 'failed')
  assert.deepEqual(readFileSync(isolated), corrupt)
  assert.equal(existsSync(native), false)
})

test('a corrupt native target does not remove source history', t => {
  const {native, isolated} = fixture(t)
  create(isolated, 'WAL')
  const corrupt = Buffer.from('not a SQLite database')
  writeFileSync(native, corrupt)
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
  assert.equal(lstatSync(isolated).isFile(), true)
  assert.deepEqual(ids(isolated), ['isolated'])
  assert.deepEqual(readFileSync(native), corrupt)
})

test('committed WAL-only rows survive normal migration and its backup', t => {
  const {root, native, isolated} = fixture(t)
  create(isolated, 'WAL')
  create(native, 'WAL', 'native')
  const writer = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {DatabaseSync} from 'node:sqlite'
    const db = new DatabaseSync(process.argv[1])
    db.exec("PRAGMA wal_autocheckpoint=0; INSERT INTO threads VALUES ('wal-only', 2)")
    process.exit(0)
  `, isolated], {encoding: 'utf8', timeout: 10_000})
  assert.ifError(writer.error)
  assert.equal(writer.status, 0, writer.stderr)
  assert.ok(readFileSync(isolated + '-wal').length > 0)
  const backupDir = join(root, 'backups')
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables, backupDir}).status, 'migrated')
  assert.deepEqual(ids(native), ['isolated', 'native', 'wal-only'])
  assert.ok(!existsSync(isolated + '-wal') && !existsSync(isolated + '-shm'))
  assert.deepEqual(ids(join(backupDir, 'isolated-isolated.db')), ['isolated', 'wal-only'])
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'linked')
})

test('an idle WAL handle refuses migration rather than accepting invisible writes later', t => {
  const {native, isolated} = fixture(t)
  create(isolated, 'WAL')
  const writer = new DatabaseSync(isolated)
  try {
    writer.prepare('SELECT * FROM threads').all()
    assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
    assert.equal(lstatSync(isolated).isFile(), true)
    assert.equal(existsSync(native), false)
    writer.exec("INSERT INTO threads VALUES ('after-refusal', 2)")
    assert.deepEqual(ids(isolated), ['after-refusal', 'isolated'])
  } finally { writer.close() }
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'migrated')
  assert.deepEqual(ids(native), ['after-refusal', 'isolated'])
})

test('atomic replacement of the source after snapshot refuses removal of the replacement', t => {
  const {root, native, isolated} = fixture(t)
  create(isolated)
  create(native, 'DELETE', 'native')
  const replacement = join(root, 'replacement.db')
  create(replacement, 'DELETE', 'replacement')
  const rename = fs.renameSync
  let raced = false
  fsHooks(t)
  t.mock.method(fs, 'renameSync', (...args: Parameters<typeof fs.renameSync>) => {
    // Windows disallows replacing an open SQLite file. Race the first rename
    // after close instead, when a replacement really can displace the source.
    if (process.platform === 'win32' && args[0] === isolated) {
      rename(replacement, isolated)
      raced = true
    }
    const result = rename(...args)
    if (process.platform !== 'win32' && String(args[1]).startsWith(isolated + '.snap-')) {
      rename(replacement, isolated)
      raced = true
    }
    return result
  })
  syncBuiltinESMExports()
  assert.equal(ensureSharedSqliteLink(native, isolated, {tables}).status, 'failed')
  assert.equal(raced, true)
  assert.equal(lstatSync(isolated).isFile(), true)
  assert.deepEqual(ids(isolated), ['replacement'])
})
