import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { historyFile, requireNoHistoryWriter } from './history-write.mjs'
import { appendConflictLog, compareComparableValues, createSymlink, refreshSharedLink, sameFile, type LinkStatus, type MigrationOptions } from './profile-files.mjs'

type Row = Record<string, unknown>
type Item = {parsed: Row | null; raw: string}
type Options = MigrationOptions & {keyFn?: (row: Row) => unknown; timestampFn?: (row: Row) => unknown}
type Source = 'native' | 'isolated'
type Conflict = {key: unknown; winner: Source; kept: Row; displaced: Row}

function parseJsonlRecords(bytes: Buffer | undefined) {
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const records: Item[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      const row = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Row : null
      records.push({parsed: row, raw: trimmed})
    } catch {
      records.push({ parsed: null, raw: trimmed })
    }
  }
  return records
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  const row = value as Row
  const keys = Object.keys(row).sort()
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(row[k])).join(',') + '}'
}

/**
 * Merge JSONL records from `isolatedFile` into `nativeFile`.
 * Preserves unique lines and records same-key different-content conflicts.
 */
function mergeJsonlFiles(isolatedFile: string, nativeFile: string, {
  keyFn = rec => rec?.id,
  timestampFn = rec => rec?.updatedAt ?? rec?.updated_at ?? rec?.timestamp,
  backupDir,
  conflictDir,
  rejectConflicts,
}: Options) {
  requireNoHistoryWriter(nativeFile, isolatedFile)
  const native = historyFile(nativeFile, 'Native JSONL')
  const isolated = historyFile(isolatedFile, 'Isolated JSONL')
  if (!isolated.before) throw new Error('Isolated JSONL disappeared during migration')

  const nativeRecords = parseJsonlRecords(native.bytes)
  const isolatedRecords = parseJsonlRecords(isolated.bytes)

  const byKey = new Map<unknown, {index: number; parsed: Row; source: Source}>()
  const ordered: string[] = []
  const unkeyedSeen = new Set<string>()
  const conflicts: Conflict[] = []

  const addRecord = (item: Item, source: Source) => {
    const key = item.parsed ? keyFn(item.parsed) : undefined
    if (rejectConflicts && (typeof key !== 'string' || !key)) throw new Error('Unknown history index record')
    if (!item.parsed || key === undefined || key === null || key === '') {
      const fingerprint = item.parsed ? canonicalJson(item.parsed) : item.raw
      if (unkeyedSeen.has(fingerprint)) return
      unkeyedSeen.add(fingerprint)
      ordered.push(item.raw)
      return
    }
    const existing = byKey.get(key)
    if (!existing) {
      const slot = { index: ordered.length, parsed: item.parsed, source }
      byKey.set(key, slot)
      ordered.push(item.raw)
      return
    }
    if (canonicalJson(existing.parsed) === canonicalJson(item.parsed)) return
    if (rejectConflicts) throw new Error('Conflicting history index records')

    const existingTs = timestampFn(existing.parsed)
    const nextTs = timestampFn(item.parsed)
    const cmp = compareComparableValues(nextTs, existingTs)
    const nextWins = cmp > 0
    const conflictRecord = {
      key,
      winner: nextWins ? source : existing.source,
      kept: nextWins ? item.parsed : existing.parsed,
      displaced: nextWins ? existing.parsed : item.parsed,
    }
    conflicts.push(conflictRecord)
    if (nextWins) {
      ordered[existing.index] = item.raw
      existing.parsed = item.parsed
      existing.source = source
    }
  }

  for (const rec of nativeRecords) addRecord(rec, 'native')
  const nativeCount = ordered.length
  for (const rec of isolatedRecords) addRecord(rec, 'isolated')

  if (backupDir) {
    mkdirSync(backupDir, { recursive: true, mode: 0o700 })
    for (const [side, entry, path] of [['native', native, nativeFile], ['isolated', isolated, isolatedFile]] as const) {
      if (!entry.before || !entry.bytes) continue
      writeFileSync(join(backupDir, `${side}-${basename(path)}`), entry.bytes, { flag: 'wx', mode: Number(entry.before.mode & 0o600n) })
    }
  }
  mkdirSync(dirname(nativeFile), { recursive: true, mode: 0o700 })
  if (rejectConflicts) {
    if (!backupDir) throw new Error('An automatic upgrade requires a backup directory')
    // Do not remove the native index, even briefly. Retrying skips rows already appended.
    requireNoHistoryWriter(nativeFile, isolatedFile)
    native.verify()
    isolated.verify()
    const flags = constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW
    const fd = openSync(nativeFile, native.before ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600)
    try {
      const current = fstatSync(fd, { bigint:true })
      if (native.before) native.verify()
      const entry = lstatSync(nativeFile, { bigint:true })
      if (entry.dev !== current.dev || entry.ino !== current.ino) throw new Error('History index changed before append')
      if (ordered.length > nativeCount) {
        const separator = native.bytes?.length && native.bytes.at(-1) !== 10 ? '\n' : ''
        writeFileSync(fd, separator + ordered.slice(nativeCount).join('\n') + '\n')
        fsyncSync(fd)
      }
      isolated.replace(() => {
        const published = lstatSync(nativeFile, { bigint:true })
        if (published.dev !== current.dev || published.ino !== current.ino) throw new Error('History index changed after append')
        createSymlink(nativeFile, isolatedFile, false)
      }, backupDir)
    } finally { closeSync(fd) }
    return { ok:true, count:ordered.length, conflicts }
  }
  const tmpFile = `${nativeFile}.merge-${randomUUID()}.tmp`
  const payload = ordered.length ? ordered.join('\n') + '\n' : ''
  writeFileSync(tmpFile, payload, { mode: 0o600, flag: 'wx' })
  try {
    requireNoHistoryWriter(nativeFile, isolatedFile)
    native.verify()
    isolated.verify()
    for (const conflict of conflicts) appendConflictLog(conflictDir, `${basename(nativeFile)}.conflicts.jsonl`, conflict)
    isolated.replace(() => native.replace(() => {
      linkSync(tmpFile, nativeFile)
      try { createSymlink(nativeFile, isolatedFile, false) } catch (error) {
        // Roll back only our publication. Never unlink a concurrent replacement.
        if (sameFile(lstatSync(tmpFile), lstatSync(nativeFile, { throwIfNoEntry: false }))) unlinkSync(nativeFile)
        throw error
      }
    }))
  } finally {
    rmSync(tmpFile, {force:true})
  }

  return { ok: true, count: ordered.length, conflicts }
}

/**
 * Ensure `isolatedFile` is a symlink to `nativeFile` for JSONL files.
 * Never calls mkdirSync on file paths; defers if neither side exists.
 */
export function ensureSharedJsonlLink(nativeFile: string, isolatedFile: string, options: Options = {}): LinkStatus | ({status:'migrated'} & ReturnType<typeof mergeJsonlFiles>) {
  const nativeStat = lstatSync(nativeFile, { throwIfNoEntry: false })
  if (nativeStat && nativeStat.isDirectory()) {
    throw new Error(`Expected JSONL file at ${nativeFile}, found directory`)
  }
  const isoStat = lstatSync(isolatedFile, { throwIfNoEntry: false })
  if (isoStat && isoStat.isDirectory()) {
    throw new Error(`Expected JSONL file at ${isolatedFile}, found directory`)
  }

  if (isoStat?.isSymbolicLink()) return refreshSharedLink(nativeFile, isolatedFile, isoStat, false)

  if (sameFile(nativeStat, isoStat)) return {status:'linked'}
  if (!nativeStat && !isoStat) {
    return { status: 'deferred' }
  }

  mkdirSync(dirname(isolatedFile), { recursive: true, mode: 0o700 })
  if (!isoStat && nativeStat) {
    createSymlink(nativeFile, isolatedFile, false)
    return { status: 'created' }
  }

  // isolatedFile is a real file (legacy or diverged after atomic rename)
  return { status: 'migrated', ...mergeJsonlFiles(isolatedFile, nativeFile, options) }
}
