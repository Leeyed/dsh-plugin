import { createHash, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  symlinkSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { historyFile, replaceHistoryEntry, requireNoHistoryWriter } from './history-write.mjs'
import { inside } from './workspace-contained.mjs'

export type MigrationOptions = {backupDir?: string; conflictDir?: string; logger?: (message: string) => void; rejectConflicts?: boolean}

export function migrationTag() {
  return `${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomUUID()}`
}

export type LinkStatus = {status: 'linked' | 'relinked' | 'deferred' | 'created'}
type Failure = {status: 'failed'; error: string}
type MergeSummary = {copied: number; skippedIdentical: number; conflicts: {rel: string; winner: 'isolated' | 'native'; archived: string}[]}

export function migrateItem<T>(label: string, options: MigrationOptions, run: () => T): T | Failure {
  try { return run() } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.logger?.(`Failed to migrate ${label}: ${message}`)
    return { status: 'failed', error: message }
  }
}

export function migrateHistoryDirectories(label: string, names: readonly string[], native: string, isolated: string, options: MigrationOptions) {
  mkdirSync(isolated, { recursive: true, mode: 0o700 })
  return Object.fromEntries(names.map(name => [name, migrateItem(`${label} shared directory ${name}`, options, () =>
    ensureSharedDirLink(join(native, name), join(isolated, name), {
      ...options, conflictDir: options.conflictDir ? join(options.conflictDir, name) : undefined,
    }))] as const))
}

export function createSymlink(target: string, linkPath: string, isDir: boolean) {
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' && isDir ? 'junction' : undefined)
  } catch (error) {
    if (process.platform === 'win32' && !isDir) {
      linkSync(target, linkPath)
      return
    }
    throw error
  }
}

export function sameResolvedPath(a: string, b: string) {
  try {
    return realpathSync(a) === realpathSync(b)
  } catch {
    return false
  }
}

export function sameFile(a: Stats | undefined, b: Stats | undefined) {
  return !!a?.ino && a.dev === b?.dev && a.ino === b.ino
}

export function refreshSharedLink(native: string, isolated: string, original: Stats, isDirectory: boolean): LinkStatus {
  if (!existsSync(native)) return { status: 'deferred' }
  if (sameResolvedPath(isolated, native)) return { status: 'linked' }
  const target = readlinkSync(isolated)
  replaceHistoryEntry(isolated, moved => {
    const entry = lstatSync(moved)
    if (!entry.isSymbolicLink() || !sameFile(original, entry) || readlinkSync(moved) !== target) {
      throw new Error('Shared link changed during migration. Retry the operation.')
    }
  }, () => createSymlink(native, isolated, isDirectory))
  return { status: 'relinked' }
}

function fileSha256(filePath: string) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function filesEqual(pathA: string, pathB: string) {
  const statA = statSync(pathA)
  const statB = statSync(pathB)
  if (statA.size !== statB.size) return false
  if (statA.size === 0) return true
  return fileSha256(pathA) === fileSha256(pathB)
}

function archiveConflictFile(sourcePath: string, conflictDir: string | undefined, relPath: string) {
  if (!conflictDir) {
    throw new Error(`Conflict directory is required to safely archive conflicting file: ${relPath}`)
  }
  const archivePath = join(conflictDir, relPath)
  mkdirSync(dirname(archivePath), { recursive: true, mode: 0o700 })
  copyFileSync(sourcePath, archivePath)
  return archivePath
}

export function appendConflictLog(conflictDir: string | undefined, fileName: string, record: object) {
  if (!conflictDir) return
  mkdirSync(conflictDir, { recursive: true, mode: 0o700 })
  appendFileSync(join(conflictDir, fileName), JSON.stringify(record) + '\n', { mode: 0o600 })
}

function requireMergeableEntry(stat: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink'>, rel: string) {
  if (!stat.isDirectory() && !stat.isFile()) {
    const kind = stat.isSymbolicLink() ? 'symbolic link' : 'special file'
    throw new Error(`Cannot migrate ${kind} at ${rel}; original directory retained`)
  }
}

function directorySnapshot(root: string) {
  const entries = new Map<string, bigint[]>()
  function visit(path: string) {
    const stat = lstatSync(path, { bigint: true })
    const rel = relative(root, path)
    requireMergeableEntry(stat, rel)
    // Moving the root into the backup changes only its ctime.
    entries.set(rel, [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, rel ? stat.ctimeNs : 0n])
    if (stat.isDirectory()) for (const name of readdirSync(path)) visit(join(path, name))
  }
  visit(root)
  return entries
}

/**
 * Copy-only recursive directory merge from `fromDir` into `toDir`.
 * Never overwrite native files, including ones created during the merge.
 */
function mergeDirectorySafe(fromDir: string, toDir: string, conflictDir: string | undefined, baseFrom = fromDir): MergeSummary {
  mkdirSync(toDir, { recursive: true, mode: 0o700 })
  const summary: MergeSummary = { copied: 0, skippedIdentical: 0, conflicts: [] }

  for (const entry of readdirSync(fromDir, { withFileTypes: true })) {
    const src = join(fromDir, entry.name)
    const dst = join(toDir, entry.name)
    const rel = relative(baseFrom, src)
    const srcStat = lstatSync(src)

    requireMergeableEntry(srcStat, rel)

    if (srcStat.isDirectory()) {
      const dstStat = lstatSync(dst, { throwIfNoEntry: false })
      if (dstStat && !dstStat.isDirectory()) {
        throw new Error(`Type mismatch while merging directory: ${dst} is not a directory`)
      }
      const nested = mergeDirectorySafe(src, dst, conflictDir, baseFrom)
      summary.copied += nested.copied
      summary.skippedIdentical += nested.skippedIdentical
      summary.conflicts.push(...nested.conflicts)
      continue
    }

    const dstStat = lstatSync(dst, { throwIfNoEntry: false })
    if (!dstStat) {
      copyFileSync(src, dst, constants.COPYFILE_EXCL)
      if (!filesEqual(src, dst)) throw new Error('History changed during directory copy')
      summary.copied++
      continue
    }

    if (!dstStat.isFile()) {
      throw new Error(`Type mismatch while merging file: ${dst} is not a regular file`)
    }

    if (filesEqual(src, dst)) {
      summary.skippedIdentical++
      continue
    }

    const archived = archiveConflictFile(src, conflictDir, join('displaced-isolated', rel))
    summary.conflicts.push({ rel, winner: 'native', archived })
  }

  return summary
}

/**
 * Ensure `dstDir` is a symlink to directory `srcDir`.
 * Only for directory targets; throws on type mismatches and never deletes
 * `dstDir` if merging fails.
 */
export function ensureSharedDirLink(srcDir: string, dstDir: string, { backupDir, conflictDir, rejectConflicts }: MigrationOptions = {}): LinkStatus | ({status:'migrated'} & MergeSummary) {
  const srcStat = statSync(srcDir, { throwIfNoEntry: false })
  if (srcStat && !srcStat.isDirectory()) {
    throw new Error(`Expected shared directory source at ${srcDir}, found non-directory`)
  }
  if (!srcStat) mkdirSync(srcDir, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(dstDir), { recursive: true, mode: 0o700 })

  // Resolve parent aliases without following an existing destination link.
  const source = realpathSync(srcDir)
  const destination = join(realpathSync(dirname(dstDir)), basename(dstDir))
  if (inside(source, destination) || inside(destination, source)) {
    throw new Error('Cannot migrate overlapping history directories')
  }

  const dstStat = lstatSync(dstDir, { throwIfNoEntry: false })
  if (dstStat?.isSymbolicLink()) return refreshSharedLink(srcDir, dstDir, dstStat, true)

  if (dstStat) {
    if (!dstStat.isDirectory()) {
      throw new Error(`Refusing to replace non-directory ${dstDir} with directory symlink to ${srcDir}`)
    }
    const effectiveConflictDir = rejectConflicts ? undefined : conflictDir || join(dirname(dstDir), '.migration-conflicts', basename(dstDir))
    // Do not partially populate the shared directory from a tree we cannot migrate.
    requireNoHistoryWriter(dstDir, srcDir)
    const original = directorySnapshot(dstDir)
    const verify = (dir: string) => {
      if (!isDeepStrictEqual(original, directorySnapshot(dir))) throw new Error('History changed during directory migration. Retry the operation.')
    }
    const merged = mergeDirectorySafe(dstDir, srcDir, effectiveConflictDir)
    const backups = backupDir ?? join(dirname(dstDir), '.migration-backups')
    mkdirSync(backups, { recursive: true, mode: 0o700 })
    requireNoHistoryWriter(dstDir, srcDir)
    verify(dstDir)
    // Move the original tree intact: writes through an already open descriptor remain recoverable.
    const folder = mkdtempSync(join(backups, 'original-'))
    const previous = join(folder, basename(dstDir))
    try {
      renameSync(dstDir, previous)
      verify(previous)
      createSymlink(srcDir, dstDir, true)
    } catch (error) {
      if (lstatSync(previous, { throwIfNoEntry: false })) {
        if (lstatSync(dstDir, { throwIfNoEntry: false })) {
          throw new Error(`History changed during migration. Original directory retained at ${previous}`, { cause: error })
        }
        renameSync(previous, dstDir)
      }
      rmdirSync(folder)
      throw error
    }
    return { status: 'migrated', ...merged }
  }

  createSymlink(srcDir, dstDir, true)
  return { status: 'created' }
}

export function compareComparableValues(a: unknown, b: unknown) {
  if (a === b) return 0
  if (a === undefined || a === null) return -1
  if (b === undefined || b === null) return 1
  if (typeof a === 'number' && typeof b === 'number') return a - b
  const numA = Number(a)
  const numB = Number(b)
  if (Number.isFinite(numA) && Number.isFinite(numB) && String(a).trim() !== '' && String(b).trim() !== '') {
    return numA - numB
  }
  return String(a).localeCompare(String(b))
}

/**
 * Ensure `isolatedFile` is a symlink to plain file `nativeFile` (e.g. AGENTS.md, CLAUDE.md, GEMINI.md).
 * Never calls mkdirSync on a file path; defers if neither side exists; archives conflicts on content mismatch.
 */
export function ensureSharedPlainFileLink(nativeFile: string, isolatedFile: string, { conflictDir, logger }: MigrationOptions = {}) {
  const nativeStat = statSync(nativeFile, { throwIfNoEntry: false })
  if (nativeStat && nativeStat.isDirectory()) {
    throw new Error(`Expected regular file at ${nativeFile}, found directory`)
  }
  const isoStat = lstatSync(isolatedFile, { throwIfNoEntry: false })
  if (isoStat && isoStat.isDirectory()) {
    throw new Error(`Expected regular file at ${isolatedFile}, found directory`)
  }

  if (isoStat?.isSymbolicLink()) return refreshSharedLink(nativeFile, isolatedFile, isoStat, false)

  if (!nativeStat && !isoStat) return { status: 'deferred' }
  if (sameFile(nativeStat, isoStat)) return { status: 'linked' }
  mkdirSync(dirname(isolatedFile), { recursive: true, mode: 0o700 })

  if (!isoStat && nativeStat) {
    createSymlink(nativeFile, isolatedFile, false)
    return { status: 'created' }
  }

  requireNoHistoryWriter(isolatedFile, nativeFile)
  const original = historyFile(isolatedFile, 'Isolated instruction file')
  if (!original.before) throw new Error('Isolated instruction file disappeared during migration')
  const link = () => original.replace(() => createSymlink(nativeFile, isolatedFile, false))
  if (!nativeStat) {
    mkdirSync(dirname(nativeFile), { recursive: true, mode: 0o700 })
    copyFileSync(isolatedFile, nativeFile, constants.COPYFILE_EXCL)
    if (!filesEqual(isolatedFile, nativeFile)) throw new Error('Instruction file changed during copy')
    link()
    return { status: 'promoted' }
  }

  if (filesEqual(isolatedFile, nativeFile)) {
    link()
    return { status: 'linked' }
  }

  const archived = archiveConflictFile(
    isolatedFile,
    conflictDir || join(dirname(isolatedFile), '.migration-conflicts'),
    join('displaced-isolated', basename(isolatedFile)),
  )
  logger?.(`Archived conflicting isolated file ${isolatedFile} to ${archived} before linking to ${nativeFile}`)
  link()
  return { status: 'migrated', archived }
}
