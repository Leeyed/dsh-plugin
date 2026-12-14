import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { AGY_SUMMARY_TABLES } from './agy-session-history.mjs'
import { historyOccupied } from './history-occupancy.mjs'
import { HistoryBusy } from './history-write.mjs'
import { ensureSharedDirLink, migrationTag, sameResolvedPath } from './profile-files.mjs'
import { ensureSharedJsonlLink } from './profile-jsonl.mjs'
import { CODEX_STATE_TABLES } from './profile-migration.mjs'
import { ensureSharedSqliteLink } from './profile-sqlite.mjs'
import type { createProfileStore, StoredProfile } from './profile-store.mjs'
import { HISTORY_ENGINES, type HistoryEngine as Engine } from './history-layout.mjs'
import { profileHistoryLayout } from './session-history-layout.mjs'
import { inside } from './workspace-contained.mjs'

type Services = Pick<ReturnType<typeof createProfileStore>, 'readProfiles'> & {
  store: string
  signal: AbortSignal
  requireIdle(engines: readonly Engine[], afterClose: boolean): void
  changed(engine: Engine): void
  warn(message: string): void
}
const stat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const publishedId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})?$/

function registered(list: StoredProfile[] = [], id: string) {
  const matches = list.filter(item => item.id === id)
  return matches.length === 1 && publishedId.test(id) && matches[0].kind === 'isolated' &&
    Object.keys(matches[0]).every(key => ['id', 'kind', 'name', 'autoNamed'].includes(key))
}

function plainRoot(path: string): boolean {
  if (!isAbsolute(path)) return false
  const entry = stat(path)
  return entry ? entry.isDirectory() && realpathSync(path) === path : plainRoot(dirname(path))
}

// Only entries the released plugin linked are eligible. Never walk or adopt orphan accounts.
function inspect(store: string, engine: Engine, id: string) {
  const profile = join(store, 'profiles', engine, id)
  const { isoRoot, nativeRoot, specs } = profileHistoryLayout(engine, profile, homedir())
  const root = stat(isoRoot)
  if (!root?.isDirectory() || !plainRoot(isoRoot) || !plainRoot(nativeRoot) ||
      inside(store, nativeRoot) || inside(nativeRoot, store) || !plainRoot(join(store, 'migration-backups'))) return
  const entries = []
  const paths = []
  for (const {name, kind} of specs) {
    if (engine === 'claude' && name !== 'projects') continue
    const local = join(isoRoot, name), native = join(nativeRoot, name)
    paths.push(local, native)
    const source = stat(local), target = stat(native)
    if (target && !(kind === 'directory' ? target.isDirectory() : target.isFile())) return
    if (kind === 'sqlite') {
      for (const path of [local, native]) for (const suffix of ['-wal', '-shm', '-journal']) {
        const sidecar = stat(path + suffix)
        if (sidecar && (!sidecar.isFile() || sidecar.nlink !== 1n)) return
      }
    }
    if (!source) continue
    if (source.isSymbolicLink()) {
      if (!sameResolvedPath(local, native)) return
      continue
    }
    if (target && source.ino && source.ino === target.ino && source.dev === target.dev) continue
    if (kind === 'directory' ? !source.isDirectory() : !source.isFile() || source.nlink !== 1n || (target && target.nlink !== 1n)) return
    entries.push({ local, native, kind, ino:source.ino, dev:source.dev })
  }
  if (entries.length) return { engine, id, root, entries, paths }
}
type Candidate = NonNullable<ReturnType<typeof inspect>>

function upgrade(store: string, candidate: Candidate, changed: () => void) {
  const {engine, id, entries} = candidate
  const options = { backupDir:join(store, 'migration-backups', `startup-${migrationTag()}`, engine, id), rejectConflicts:true }
  for (const {local, native, kind} of entries) {
    const result = kind === 'directory' ? ensureSharedDirLink(native, local, options) :
      kind === 'jsonl' ? ensureSharedJsonlLink(native, local, options) :
        ensureSharedSqliteLink(native, local, { ...options, tables:engine === 'agy' ? AGY_SUMMARY_TABLES : CODEX_STATE_TABLES })
    if (result.status !== 'migrated' || !sameResolvedPath(local, native)) throw new Error('Incomplete history upgrade')
    changed()
  }
}

export function scheduleHistoryUpgrade({ store, signal, readProfiles, requireIdle, changed, warn }: Services) {
  if (signal.aborted || process.platform !== 'linux') return
  const pending = new Set<Candidate>()
  const report = (engine: Engine) => warn(`Could not safely upgrade ${engine} history. Check shared assets before retrying.`)
  let profiles
  try { profiles = readProfiles() } catch {
    warn('Skipped history upgrade: account settings are unreadable.')
    return
  }
  for (const engine of HISTORY_ENGINES) {
    const list = profiles[engine]?.list ?? []
    for (const {id} of list) {
      if (!registered(list, id)) continue
      try {
        const candidate = inspect(store, engine, id)
        if (candidate) pending.add(candidate)
      } catch { report(engine) }
    }
  }
  if (!pending.size) return

  let retry = 1000
  let timer = setTimeout(run, 250).unref()
  signal.addEventListener('abort', () => clearTimeout(timer), {once:true})
  function run() {
    const refreshed = new Set<Engine>()
    for (const candidate of pending) {
      if (signal.aborted) return
      const {engine, id, root, entries} = candidate
      try {
        requireIdle([engine], true)
        if (!registered(readProfiles()[engine]?.list, id)) { pending.delete(candidate); continue }
        const current = inspect(store, engine, id)
        if (!current || current.root.dev !== root.dev || current.root.ino !== root.ino ||
            current.entries.some(item => !entries.some(old => old.local === item.local && old.native === item.native &&
              old.dev === item.dev && old.ino === item.ino))) {
          pending.delete(candidate)
          continue
        }
        if (historyOccupied(engine, current.paths)) continue
        upgrade(store, current, () => refreshed.add(engine))
      } catch (error) {
        if (error instanceof HistoryBusy) continue
        report(engine)
      }
      pending.delete(candidate)
    }
    for (const engine of refreshed) {
      try { changed(engine) } catch { report(engine) }
    }
    if (pending.size && !signal.aborted) {
      timer = setTimeout(run, retry).unref()
      retry = Math.min(30000, retry * 2)
    }
  }
}
