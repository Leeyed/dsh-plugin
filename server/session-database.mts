import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate, setTimeout } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { unpackMessage } from './session-message-codec.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'

export type SessionHeader = Omit<SessionRecord, 'messages'>
export type StoredRow = { pos: number; body: string; pending: boolean }
export type DirectoryEntry = { header: SessionHeader; count: number; lastRole?: string; revision: string }

function open(path: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = lstatSync(path + suffix, { throwIfNoEntry:false })
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid &&
        (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))) throw Error('Unsafe session database path')
    if (!stat && !suffix) closeSync(openSync(path, 'wx', 0o600))
  }
  return new DatabaseSync(path)
}

// A separate SQLite reservation survives between commits and is automatically
// released on process exit. Never steal a lock from an active plugin instance.
export async function reserveSessions(store: string, signal: AbortSignal) {
  const dir = lstatSync(store)
  if (!dir.isDirectory() || (process.getuid && (dir.uid !== process.getuid() || (dir.mode & 0o022) !== 0))) {
    throw Error('Unsafe session directory')
  }
  const lock = open(join(store, 'sessions-owner.sqlite'))
  try {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try { lock.exec('BEGIN IMMEDIATE'); return lock }
      catch (error) {
        if (!(error instanceof Error && 'errcode' in error && error.errcode === 5) || attempt >= 40) throw error
        await setTimeout(25, undefined, { signal })
      }
    }
  } catch (error) { lock.close(); throw error }
}

function text(value: unknown) {
  if (typeof value !== 'string') throw Error('Invalid saved session')
  return value
}

function readRow(pos: number, row: { pos?: unknown; body?: unknown }): SessionMessage {
  if (row.pos !== pos) throw Error('Incomplete saved conversation')
  return unpackMessage(JSON.parse(text(row.body)))
}

export function sessionDatabase(store: string) {
  const path = join(store, 'sessions.sqlite')
  const db = open(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;')
    const version = db.prepare('PRAGMA user_version').get()?.user_version
    if (version !== 0 && version !== 1) throw Error('Unsupported session database version')
    if (!version && db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) throw Error('Unknown session database')
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    if (!version) db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE sessions(id TEXT PRIMARY KEY, metadata TEXT NOT NULL, count INTEGER NOT NULL,
        last_role TEXT, revision TEXT NOT NULL, source TEXT);
      CREATE TABLE messages(id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        pos INTEGER NOT NULL, body TEXT NOT NULL, pending INTEGER NOT NULL, PRIMARY KEY(id,pos));
      CREATE INDEX pending_messages ON messages(id) WHERE pending=1;
      PRAGMA user_version=1; COMMIT`)
  } catch (error) { db.close(); throw error }

  function transaction(fn: () => void) {
    db.exec('BEGIN IMMEDIATE')
    try { fn(); db.exec('COMMIT') }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error }
  }
  function state(id: string) {
    return db.prepare('SELECT revision,source FROM sessions WHERE id=?').get(id)
  }
  function commit(id: string, metadata: string, count: number, lastRole: string | undefined,
    changes: readonly StoredRow[], expected?: string, source?: string) {
    const revision = randomUUID()
    transaction(() => {
      const current = state(id)
      if (current?.revision !== expected || current?.source) throw Error('Saved conversation changed')
      db.prepare(`INSERT INTO sessions VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        metadata=excluded.metadata,count=excluded.count,last_role=excluded.last_role,revision=excluded.revision`)
        .run(id, metadata, count, lastRole ?? null, revision, source ?? null)
      const put = db.prepare(`INSERT INTO messages VALUES (?,?,?,?) ON CONFLICT(id,pos) DO UPDATE SET
        body=excluded.body,pending=excluded.pending`)
      for (const row of changes) put.run(id, row.pos, row.body, Number(row.pending))
      db.prepare('DELETE FROM messages WHERE id=? AND pos>=?').run(id, count)
    })
    return revision
  }
  function directory() {
    return db.prepare(`SELECT id,metadata,count,last_role,revision,source,
      EXISTS(SELECT 1 FROM messages m WHERE m.id=s.id AND pending=1) AS repair FROM sessions s`).all()
  }
  async function read(id: string, revision: string, count: number, signal: AbortSignal, options?: {verify:SessionRecord} | {tail:number}) {
    const verify = options && 'verify' in options ? options.verify : undefined
    const start = options && 'tail' in options ? Math.max(0,count-options.tail) : 0
    const reader = new DatabaseSync(path, { readOnly:true })
    const messages: SessionMessage[] = []
    try {
      reader.exec('PRAGMA trusted_schema=OFF; BEGIN')
      const session = reader.prepare('SELECT metadata,revision,count FROM sessions WHERE id=?').get(id)
      if (session?.revision !== revision || session.count !== count) throw Error('Saved conversation changed')
      if (verify) {
        const { messages:_, ...metadata } = verify
        if (session.metadata !== JSON.stringify(metadata)) throw Error('Session metadata verification failed')
      }
      for (const row of reader.prepare('SELECT pos,body FROM messages WHERE id=? AND pos>=? ORDER BY pos').iterate(id,start)) {
        signal.throwIfAborted()
        const pos = start + messages.length
        const message = readRow(pos, row)
        if (verify && !isDeepStrictEqual(message, verify.messages[pos])) {
          throw Error('Session message verification failed')
        }
        messages.push(message)
        if (messages.length % 32 === 0) await setImmediate()
      }
      signal.throwIfAborted()
      if (start + messages.length !== count || state(id)?.revision !== revision) throw Error('Incomplete or stale conversation')
      return messages
    } finally { reader.close() }
  }
  function importState(id: string, source: string, revision: string, next: string | null) {
    const result = db.prepare('UPDATE sessions SET source=? WHERE id=? AND source=? AND revision=?').run(next, id, source, revision)
    if (result.changes !== 1) throw Error('Migration changed during verification')
  }
  function remove(id: string, revision?: string) {
    transaction(() => {
      const current = state(id)
      if (current?.revision !== revision || current?.source) throw Error('Saved conversation changed')
      db.prepare('DELETE FROM sessions WHERE id=?').run(id)
    })
  }
  return { directory, state, commit, read, importState, remove, close:() => db.close() }
}
