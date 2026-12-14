import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createSessionStorage, type SessionRecord } from '../../server/session-storage.mjs'

const [store, phase] = process.argv.slice(2)
assert.ok(store)
assert.ok(phase === 'before-commit' || phase === 'after-commit' || phase === 'restore')

if (phase !== 'restore') {
  const exec = DatabaseSync.prototype.exec
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (sql !== 'COMMIT') return exec.call(this, sql)
    assert.equal(this.isTransaction, true)
    assert.ok(this.prepare('SELECT 1 FROM sessions WHERE source IS NOT NULL').get())
    assert.ok(this.prepare('SELECT 1 FROM messages').get())
    if (phase === 'after-commit') {
      exec.call(this, sql)
      assert.equal(this.isTransaction, false)
    }
    // Hold the actual connection at this boundary until the parent kills us.
    writeSync(1, `${phase}\n`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    throw Error('Migration child resumed without being killed')
  }
}

const warnings: string[] = [], records: SessionRecord[] = []
const storage = createSessionStorage(store, warning => warnings.push(warning))
try {
  await storage.restore(new AbortController().signal, row => { records.push(row); return true })
  assert.equal(phase, 'restore', 'migration did not reach the requested interruption point')
  for (const row of records) await storage.load(row)
} finally {
  await storage.close()
}
console.log(JSON.stringify({ warnings, records }))
