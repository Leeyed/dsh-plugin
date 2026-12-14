import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

function path(store: string) { return join(store, 'sessions.sqlite') }

export function hasSavedSession(store: string, id: string) {
  if (!existsSync(path(store))) return false
  const db = new DatabaseSync(path(store), { readOnly:true })
  try { return Boolean(db.prepare('SELECT 1 FROM sessions WHERE id=?').get(id)) }
  finally { db.close() }
}

export function savedSession(store: string, id: string): string {
  const db = new DatabaseSync(path(store), { readOnly:true })
  try {
    db.exec('BEGIN')
    const row = db.prepare('SELECT metadata,count FROM sessions WHERE id=?').get(id)
    if (!row) throw Error('No saved session')
    const messages = db.prepare('SELECT body FROM messages WHERE id=? ORDER BY pos').all(id)
    if (row.count !== messages.length) throw Error('Incomplete saved session')
    return JSON.stringify({ ...JSON.parse(String(row.metadata)), messages:messages.map(item => JSON.parse(String(item.body))) })
  } finally { db.close() }
}

export function removeSavedSession(store: string, id: string) {
  const db = new DatabaseSync(path(store))
  try { db.prepare('DELETE FROM sessions WHERE id=?').run(id) } finally { db.close() }
}

export function blockSessionWrites(store: string) {
  const db = new DatabaseSync(path(store))
  db.exec('BEGIN IMMEDIATE')
  return () => db.close()
}
