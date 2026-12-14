import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { agyDataDirectory } from './agy-session-history.mjs'
import { historyLayout } from './history-layout.mjs'

export function profileHistoryLayout(engine: string, profileDir: string, home = homedir()) {
  const nativeRoot = engine === 'agy' ? agyDataDirectory(home) :
    engine === 'codex' ? process.env.CODEX_HOME || join(home, '.codex') :
    engine === 'claude' ? process.env.CLAUDE_CONFIG_DIR || join(home, '.claude') : join(home, '.' + engine)
  const isoRoot = engine === 'agy' ? agyDataDirectory(profileDir) : profileDir
  return { nativeRoot, isoRoot, specs:historyLayout(engine) }
}

type Entry = { dev: bigint; ino: bigint; isSymbolicLink(): boolean }
export function sameHistoryInode(root: Entry, profile: Entry): boolean {
  return !profile.isSymbolicLink() && !root.isSymbolicLink() && profile.ino !== 0n &&
    profile.dev === root.dev && profile.ino === root.ino
}

function sameHistoryEntry(rootPath: string, profilePath: string): boolean {
  try {
    const profile = lstatSync(profilePath, { bigint: true, throwIfNoEntry: false })
    if (!profile) return true // Nothing private to conflict with the native history yet.
    if (realpathSync(rootPath) === realpathSync(profilePath)) return true
    const root = lstatSync(rootPath, { bigint: true, throwIfNoEntry: false })
    return !!root && sameHistoryInode(root, profile)
  } catch { return false }
}

export function sharesNativeLayout(engine: string, profileHome: string, entries: readonly string[]): boolean {
  const { nativeRoot, isoRoot, specs } = profileHistoryLayout(engine, profileHome)
  return specs.length > 0 && entries.every(name => sameHistoryEntry(join(nativeRoot, name), join(isoRoot, name)))
}
