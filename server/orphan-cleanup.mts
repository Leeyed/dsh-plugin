import { lstatSync, readdirSync, readlinkSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

type Entry = { path: string; dev: bigint; ino: bigint; directory: boolean }
type Inspection = { entries: Entry[]; reason?: never } | { reason: 'unverified_contents' | 'inspection_failed' }

// Cache-looking names elsewhere in a profile are not evidence that the file is disposable.
const cacheFile = join('.cache', 'shader.bin')

export function inspectOrphanContents(root: string, historyLinks: ReadonlyMap<string, string>): Inspection {
  const entries: Entry[] = []
  const containers = new Set([root, join(root, '.cache')])
  for (const link of historyLinks.keys()) {
    for (let dir = dirname(link); dir !== root; dir = dirname(dir)) {
      if (dir === dirname(dir)) return { reason: 'unverified_contents' }
      containers.add(dir)
    }
  }
  function visit(path: string): boolean {
    const stat = lstatSync(path, { bigint: true })
    if (stat.isDirectory()) {
      if (!containers.has(path)) return false
      for (const name of readdirSync(path)) if (!visit(join(path, name))) return false
    } else if (stat.isSymbolicLink()) {
      const expected = historyLinks.get(path)
      if (!expected || resolve(dirname(path), readlinkSync(path)) !== resolve(expected) || !statSync(expected, { throwIfNoEntry: false })) return false
    } else if (!stat.isFile() || path !== join(root, cacheFile)) return false
    entries.push({ path, dev: stat.dev, ino: stat.ino, directory: stat.isDirectory() })
    return true
  }
  try { return visit(root) ? { entries } : { reason: 'unverified_contents' } }
  catch { return { reason: 'inspection_failed' } }
}

export function cleanVerifiedOrphan(root: string, historyLinks: ReadonlyMap<string, string>) {
  const inspection = inspectOrphanContents(root, historyLinks)
  if (inspection.reason) return inspection.reason
  try {
    const dirs = new Map(inspection.entries.filter(entry => entry.directory).map(entry => [entry.path, entry]))
    function unchanged(entry: Entry) {
      const stat = lstatSync(entry.path, { bigint: true })
      return stat.dev === entry.dev && stat.ino === entry.ino && stat.isDirectory() === entry.directory
    }
    for (const entry of inspection.entries) {
      for (let dir = dirs.get(dirname(entry.path)); dir; dir = dirs.get(dirname(dir.path))) {
        if (!unchanged(dir)) return 'inspection_failed'
      }
      if (!unchanged(entry)) return 'inspection_failed'
      // New entries must survive even when they appear after the inspection.
      if (entry.directory) rmdirSync(entry.path)
      else unlinkSync(entry.path)
    }
  } catch { return 'inspection_failed' }
}
