import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { requireNoHistoryWriter } from './history-write.mjs'
import { inside } from './workspace-contained.mjs'

// Codex persists the lexical CODEX_HOME path even when sessions is a symlink.
// Removing that alias breaks native resume unless the index uses the surviving path.
export function preserveCodexResumePaths(native: string, account: string) {
  const file = join(native, 'state_5.sqlite')
  const info = lstatSync(file, { throwIfNoEntry:false })
  if (!info || !info.size) return
  const root = realpathSync(native), local = realpathSync(account)
  if (!info.isFile() || inside(local, root) || inside(root, local)) throw new Error('Invalid Codex history roots')
  requireNoHistoryWriter(file, file+'-wal', file+'-journal', account)
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE')
    if (db.prepare('PRAGMA table_info(threads)').all().some(column => column.name === 'rollout_path')) {
      const update = db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ? AND rollout_path = ?')
      for (const row of db.prepare('SELECT id, rollout_path FROM threads').all()) {
        const path = row.rollout_path
        if (typeof path !== 'string' || !isAbsolute(path)) continue
        const from = inside(account, path) ? account : inside(local, path) ? local : undefined
        if (!from) continue
        const rel = relative(from, path), folder = rel.split(sep)[0]
        const target = join(root, rel)
        if (!['sessions', 'archived_sessions'].includes(folder) || !lstatSync(target).isFile() ||
            realpathSync(target) !== target || realpathSync(path) !== target) {
          throw new Error('Cannot verify a shared Codex transcript')
        }
        if (update.run(target,row.id,path).changes !== 1) throw new Error('Codex history changed during account removal')
      }
    }
    db.exec('COMMIT')
  } finally { db.close() } // An uncommitted transaction rolls back on close.
}
