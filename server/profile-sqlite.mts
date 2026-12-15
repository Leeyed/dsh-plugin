import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { HistoryBusy, replaceHistoryEntry } from './history-write.mjs'
import { appendConflictLog, compareComparableValues, createSymlink, refreshSharedLink, sameFile, sameResolvedPath, type LinkStatus, type MigrationOptions } from './profile-files.mjs'

type Row = Record<string, SQLOutputValue>
type Table = {name: string; primaryKey?: string | null; updatedAtCols?: readonly string[]; required?: boolean; localOnly?: boolean}
type Options = MigrationOptions & {tables?: readonly Table[]}
type Conflict = {table: string; primaryKey: SQLOutputValue; winner: 'isolated' | 'native'; updatedAtCols: readonly string[]}
type Success = {ok: true; promoted?: boolean; inserted: number; updated: number; conflicts: Conflict[]}
type Failure = {ok: false; reason: 'missing_source' | 'missing_required_table' | 'exception' | 'integrity_check_failed';
  side?: 'isolated' | 'native'; table?: string; error?: string; detail?: SQLOutputValue}

/**
 * Create a consistent SQLite snapshot using VACUUM INTO and verify integrity.
 */
export function snapshotSqlite(dbPath: string, snapshotPath: string) {
  return snapshotSqliteConnection(dbPath, snapshotPath)
}

function snapshotSqliteConnection(dbPath: string, snapshotPath: string, connection?: DatabaseSync) {
  if (sameResolvedPath(dbPath, snapshotPath)) throw new Error('Snapshot cannot replace its source')
  mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 })
  const tmp = join(dirname(snapshotPath), `${randomUUID()}.tmp`)
  writeFileSync(tmp, '', {mode: 0o600, flag: 'wx'})
  try {
    const db = connection ?? new DatabaseSync(dbPath, { readOnly: true })
    try { db.prepare('VACUUM INTO ?').run(tmp) } finally { if (!connection) db.close() }
    const verify = new DatabaseSync(tmp, { readOnly: true })
    try {
      const check = verify.prepare('PRAGMA integrity_check').get()
      if (check?.integrity_check !== 'ok') {
        throw new Error(`SQLite snapshot integrity check failed for ${dbPath}: ${check?.integrity_check}`)
      }
    } finally { verify.close() }
    chmodSync(tmp, statSync(dbPath).mode & 0o600)
    renameSync(tmp, snapshotPath)
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(tmp + suffix, {force: true})
  }
  return snapshotPath
}

function hasSqliteTable(db: DatabaseSync, schema: 'main' | 'legacy', tableName: string) {
  return Boolean(db.prepare(`SELECT 1 FROM "${schema}".sqlite_master WHERE type='table' AND name=?`).get(tableName))
}

function quote(name: string) {
  return `"${name.replaceAll('"', '""')}"`
}

function isLocked(error: unknown) {
  if (!error || typeof error !== 'object' || !('errcode' in error) || typeof error.errcode !== 'number') return false
  const code = error.errcode & 0xff
  return code === 5 || code === 6 // SQLITE_BUSY or SQLITE_LOCKED, including extended codes.
}

function sqliteTableColumns(db: DatabaseSync, schema: 'main' | 'legacy', tableName: string) {
  return db.prepare(`PRAGMA "${schema}".table_info(${quote(tableName)})`).all().map(c => String(c.name))
}

function isLegacyRowNewer(legacyRow: Row, mainRow: Row, updatedAtCols: readonly string[] = []) {
  for (const col of updatedAtCols) {
    if (!(col in legacyRow) || !(col in mainRow)) continue
    const cmp = compareComparableValues(legacyRow[col], mainRow[col])
    if (cmp !== 0) return cmp > 0
  }
  return false
}

function rowsDiffer(a: Row, b: Row, cols: string[]) {
  for (const col of cols) {
    const va = a[col]
    const vb = b[col]
    if (va instanceof Uint8Array && vb instanceof Uint8Array) {
      if (va.length !== vb.length) return true
      for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return true
      continue
    }
    if (va !== vb) return true
  }
  return false
}

/**
 * Safely merge tables from `isolatedDb` into `nativeDb`.
 * - Verifies all `required: true` tables exist before mutating.
 * - Takes consistency snapshots into `backupDir` when provided.
 * - Resolves same-primary-key updates by comparing `updatedAtCols` and logs conflicts.
 * - Never deletes `isolatedDb` on failure.
 */
function mergeSqliteDatabase(isolatedDb: string, nativeDb: string, {
  tables = [],
  backupDir,
  conflictDir,
  rejectConflicts,
}: Options, source: DatabaseSync): Success | Failure {
  if (!existsSync(isolatedDb)) {
    return { ok: false, reason: 'missing_source' }
  }

  let sourceToAttach = isolatedDb
  let tempSnapshot = null
  try {
    if (backupDir) {
      mkdirSync(backupDir, { recursive: true, mode: 0o700 })
      const isoSnap = join(backupDir, `isolated-${basename(isolatedDb)}`)
      snapshotSqliteConnection(isolatedDb, isoSnap, source)
      sourceToAttach = isoSnap
      if (existsSync(nativeDb)) {
        snapshotSqlite(nativeDb, join(backupDir, `native-${basename(nativeDb)}`))
      }
    } else {
      tempSnapshot = `${isolatedDb}.snap-${randomUUID()}.db`
      snapshotSqliteConnection(isolatedDb, tempSnapshot, source)
      sourceToAttach = tempSnapshot
    }

    // Validate required tables exist in isolated DB BEFORE touching nativeDb.
    const probe = new DatabaseSync(sourceToAttach, { readOnly: true })
    try {
      if (rejectConflicts) {
        for (const {name} of probe.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()) {
          if (typeof name !== 'string' || name.startsWith('sqlite_') || tables.some(spec => spec.name === name)) continue
          if (probe.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) throw new Error('Unrecognized nonempty history table')
        }
      }
      for (const spec of tables) {
        if (spec.required && !hasSqliteTable(probe, 'main', spec.name)) {
          return { ok: false, reason: 'missing_required_table', side: 'isolated', table: spec.name }
        }
        if (spec.primaryKey && hasSqliteTable(probe, 'main', spec.name) && !sqliteTableColumns(probe, 'main', spec.name).includes(spec.primaryKey)) {
          throw new Error(`Missing history key for ${spec.name}`)
        }
      }
    } finally {
      probe.close()
    }

    // If nativeDb does not exist yet, promote the verified snapshot atomically.
    if (!existsSync(nativeDb)) {
      mkdirSync(dirname(nativeDb), { recursive: true, mode: 0o700 })
      const tmpDst = `${nativeDb}.promote-${randomUUID()}.tmp`
      copyFileSync(sourceToAttach, tmpDst, constants.COPYFILE_EXCL)
      try {
        // Publish the complete file without replacing a concurrently created target.
        linkSync(tmpDst, nativeDb)
      } finally { rmSync(tmpDst, {force: true}) }
      return { ok: true, promoted: true, inserted: 0, updated: 0, conflicts: [] }
    }

    const target = new DatabaseSync(nativeDb)
    try {
      for (const spec of tables) {
        if (spec.required && !hasSqliteTable(target, 'main', spec.name)) {
          return { ok: false, reason: 'missing_required_table', side: 'native', table: spec.name }
        }
      }

      target.prepare('ATTACH DATABASE ? AS legacy').run(sourceToAttach)
      let inserted = 0
      let updated = 0
      const conflicts: Conflict[] = []
      const logs: object[] = []

      try {
        target.exec('BEGIN IMMEDIATE')
        try {
          let mergedTables = 0
          for (const spec of tables) {
            if (spec.localOnly) continue
            const hasMain = hasSqliteTable(target, 'main', spec.name)
            const hasLegacy = hasSqliteTable(target, 'legacy', spec.name)
            if (!hasMain || !hasLegacy) {
              if (spec.required || (rejectConflicts && hasLegacy)) {
                throw new Error(`Missing required table ${spec.name}`)
              }
              continue
            }

            const mainCols = sqliteTableColumns(target, 'main', spec.name)
            const legacyColSet = new Set(sqliteTableColumns(target, 'legacy', spec.name))
            const shared = mainCols.filter(c => legacyColSet.has(c))
            if (!shared.length || (rejectConflicts && shared.length !== legacyColSet.size) || (spec.primaryKey && !shared.includes(spec.primaryKey))) {
              throw new Error(`Incompatible history columns for ${spec.name}`)
            }
            mergedTables++

            const table = quote(spec.name)
            const quotedCols = shared.map(quote).join(', ')
            if (!spec.primaryKey) {
              // Retrying an interrupted upgrade must not duplicate edges or discard conflicting ones.
              if (rejectConflicts) {
                const result = target.prepare(`INSERT INTO main.${table} (${quotedCols}) SELECT ${quotedCols} FROM legacy.${table}
                  EXCEPT SELECT ${quotedCols} FROM main.${table}`).run()
                inserted += Number(result.changes)
                continue
              }
              const info = target.prepare(
                `INSERT INTO main.${table} (${quotedCols}) SELECT ${quotedCols} FROM legacy.${table} WHERE true ON CONFLICT DO NOTHING`,
              ).run()
              inserted += Number(info.changes || 0)
              continue
            }

            const pk = spec.primaryKey
            const nonPk = shared.filter(c => c !== pk)
            const selectMain = target.prepare(`SELECT ${quotedCols} FROM main.${table} WHERE ${quote(pk)} = ?`)
            const insertStmt = target.prepare(
              `INSERT INTO main.${table} (${quotedCols}) VALUES (${shared.map(() => '?').join(', ')})`,
            )
            const updateStmt = nonPk.length
              ? target.prepare(
                  `UPDATE main.${table} SET ${nonPk.map(c => `${quote(c)} = ?`).join(', ')} WHERE ${quote(pk)} = ?`,
                )
              : null

            const legacyRows = target.prepare(`SELECT ${quotedCols} FROM legacy.${table}`).all()
            for (const legacyRow of legacyRows) {
              const keyVal = legacyRow[pk]
              if (keyVal === null) throw new Error(`Missing history key for ${spec.name}`)
              const mainRow = selectMain.get(keyVal)
              if (!mainRow) {
                insertStmt.run(...shared.map(c => legacyRow[c]))
                inserted++
                continue
              }
              if (!rowsDiffer(legacyRow, mainRow, shared)) continue
              if (rejectConflicts) throw new Error('Conflicting history records')

              const legacyNewer = isLegacyRowNewer(legacyRow, mainRow, spec.updatedAtCols)
              const conflict: Conflict = {
                table: spec.name,
                primaryKey: keyVal,
                winner: legacyNewer ? 'isolated' : 'native',
                updatedAtCols: spec.updatedAtCols || [],
              }
              conflicts.push(conflict)
              logs.push({
                ...conflict,
                nativeUpdated: Object.fromEntries((spec.updatedAtCols || []).map(c => [c, mainRow[c]])),
                isolatedUpdated: Object.fromEntries((spec.updatedAtCols || []).map(c => [c, legacyRow[c]])),
              })
              if (legacyNewer && updateStmt) {
                updateStmt.run(...nonPk.map(c => legacyRow[c]), keyVal)
                updated++
              }
            }
          }
          if (!mergedTables) throw new Error('No compatible history tables')
          const integrity = target.prepare('PRAGMA main.integrity_check').get()
          if (integrity?.integrity_check !== 'ok') {
            target.exec('ROLLBACK')
            return { ok: false, reason: 'integrity_check_failed', detail: integrity?.integrity_check }
          }
          for (const log of logs) appendConflictLog(conflictDir, `${basename(nativeDb)}.conflicts.jsonl`, log)
          target.exec('COMMIT')
        } catch (err) {
          try { target.exec('ROLLBACK') } catch {}
          throw err
        }
      } finally {
        try { target.exec('DETACH DATABASE legacy') } catch {}
      }

      return { ok: true, inserted, updated, conflicts }
    } finally {
      target.close()
    }
  } catch (error) {
    if (rejectConflicts && isLocked(error)) throw new HistoryBusy('History database is busy')
    return { ok: false, reason: 'exception', error: error instanceof Error ? error.message : String(error) }
  } finally {
    if (tempSnapshot && existsSync(tempSnapshot)) {
      try { unlinkSync(tempSnapshot) } catch {}
    }
  }
}

function databaseDigest(path: string) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const size = readSync(fd, buffer)
      if (!size) return hash.digest('hex')
      hash.update(buffer.subarray(0, size))
    }
  } finally { closeSync(fd) }
}

/**
 * Ensure `isolatedDb` is a symlink to `nativeDb` for SQLite databases.
 * Never deletes `isolatedDb` unless merge and integrity verification succeed.
 */
export function ensureSharedSqliteLink(nativeDb: string, isolatedDb: string, { tables = [], backupDir, conflictDir, logger, rejectConflicts }: Options = {}):
  LinkStatus | ({status:'failed'} & Failure) | ({status:'migrated'} & Success) {
  const nativeStat = lstatSync(nativeDb, { throwIfNoEntry: false })
  if (nativeStat && nativeStat.isDirectory()) {
    throw new Error(`Expected SQLite file at ${nativeDb}, found directory`)
  }
  const isoStat = lstatSync(isolatedDb, { throwIfNoEntry: false })
  if (isoStat && isoStat.isDirectory()) {
    throw new Error(`Expected SQLite file at ${isolatedDb}, found directory`)
  }

  if (isoStat?.isSymbolicLink()) return refreshSharedLink(nativeDb, isolatedDb, isoStat, false)
  if (sameFile(nativeStat, isoStat)) return { status: 'linked' }

  if (!nativeStat && !isoStat) {
    return { status: 'deferred' }
  }

  mkdirSync(dirname(isolatedDb), { recursive: true, mode: 0o700 })
  if (!isoStat && nativeStat) {
    createSymlink(nativeDb, isolatedDb, false)
    return { status: 'created' }
  }

  const failed = (result: Failure) => {
    logger?.(`Skipped replacing SQLite ${isolatedDb} -> ${nativeDb}: ${result.reason}${result.table ? ` (${result.table})` : ''}${result.error ? ` (${result.error})` : ''}`)
    return { status: 'failed' as const, ...result }
  }

  let reader: DatabaseSync | undefined
  let source: DatabaseSync | undefined
  try {
    // Reject malformed or incompatible sources without opening a writable WAL connection.
    reader = new DatabaseSync(isolatedDb, { readOnly: true })
    reader.prepare('PRAGMA schema_version').get()
    for (const spec of tables) {
      if (spec.required && !hasSqliteTable(reader, 'main', spec.name)) {
        return failed({ ok: false, reason: 'missing_required_table', side: 'isolated', table: spec.name })
      }
    }
    reader.close()
    reader = undefined
    source = new DatabaseSync(isolatedDb)
    // Exclusive mode also refuses idle WAL handles that could otherwise write to
    // the unlinked inode after migration. Its lock survives ROLLBACK until close,
    // allowing VACUUM INTO on this connection outside a transaction.
    source.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK')
    if (!sameFile(isoStat, lstatSync(isolatedDb, { throwIfNoEntry: false }))) {
      throw new Error('SQLite source changed before migration')
    }

    const result = mergeSqliteDatabase(isolatedDb, nativeDb, { tables, backupDir, conflictDir, rejectConflicts }, source)
    if (!result.ok) return failed(result)
    if (process.platform === 'win32') {
      // SQLite opens without FILE_SHARE_DELETE. Checkpoint and fingerprint under
      // the exclusive lock, then verify the displaced file before publishing.
      const checkpoint = source.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      if (checkpoint?.busy !== 0) throw new HistoryBusy('SQLite checkpoint is busy')
      const digest = databaseDigest(isolatedDb)
      const shm = isolatedDb + '-shm'
      const index = lstatSync(shm, { throwIfNoEntry: false })
      source.close()
      source = undefined
      const requireClean = () => {
        if (['-wal', '-journal'].some(suffix => existsSync(isolatedDb + suffix))) {
          throw new HistoryBusy('SQLite journal changed during migration')
        }
      }
      requireClean()
      replaceHistoryEntry(isolatedDb, moved => {
        if (!sameFile(isoStat, lstatSync(moved)) || databaseDigest(moved) !== digest) {
          throw new HistoryBusy('SQLite source changed during migration')
        }
      }, () => {
        requireClean()
        // A read-only WAL probe can leave its shared-memory index behind.
        const leftover = lstatSync(shm, { throwIfNoEntry: false })
        if (leftover) {
          if (!leftover.isFile() || !sameFile(index, leftover)) throw new HistoryBusy('SQLite index changed during migration')
          unlinkSync(shm)
        }
        createSymlink(nativeDb, isolatedDb, false)
      })
      return { status: 'migrated', ...result }
    }
    // SQLite may leave sidecars behind when its open database has been moved.
    const sidecars = ['-wal', '-shm'].map(suffix => {
      const path = isolatedDb + suffix
      return { path, stat: lstatSync(path, { throwIfNoEntry: false }) }
    })
    replaceHistoryEntry(isolatedDb, moved => {
      if (!sameFile(isoStat, lstatSync(moved, { throwIfNoEntry: false }))) throw new Error('SQLite source changed during migration')
    }, () => createSymlink(nativeDb, isolatedDb, false))
    source.close()
    source = undefined
    for (const { path, stat } of sidecars) {
      if (stat?.isFile() && sameFile(stat, lstatSync(path, { throwIfNoEntry: false }))) unlinkSync(path)
    }
    return { status: 'migrated', ...result }
  } catch (error) {
    if (rejectConflicts && (error instanceof HistoryBusy || isLocked(error))) throw new HistoryBusy('History database is busy')
    return failed({ ok: false, reason: 'exception', error: error instanceof Error ? error.message : String(error) })
  } finally {
    source?.close()
    reader?.close()
  }
}
