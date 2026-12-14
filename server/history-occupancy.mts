import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

const NATIVE_ENGINES = new Set(['agy', 'codex', 'claude'])
const SQLITE_SIDECARS = ['-wal', '-shm', '-journal']
const DELETED_SUFFIX = ' (deleted)'

function vanished(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ESRCH')
}

function canonicalPath(path: string): string {
  try { return realpathSync(path) } catch (error) {
    if (!vanished(error)) throw error
    const parent = dirname(path)
    return parent === path ? path : join(canonicalPath(parent), basename(path))
  }
}

function historyTargets(paths: readonly string[]) {
  const roots = new Set<string>()
  const sidecars = new Set<string>()
  for (const path of paths) {
    const absolute = resolve(path)
    for (const root of new Set([absolute, canonicalPath(absolute)])) {
      roots.add(root)
      for (const suffix of SQLITE_SIDECARS) {
        const sidecar = `${root}${suffix}`
        sidecars.add(sidecar)
        sidecars.add(canonicalPath(sidecar))
      }
    }
  }
  const prefixes = [...roots].map(root => root.endsWith(sep) ? root : `${root}${sep}`)
  return (path: string) => roots.has(path) || sidecars.has(path) || prefixes.some(prefix => path.startsWith(prefix))
}

function procStatus(pidPath: string): string | undefined {
  try { return readFileSync(join(pidPath, 'status'), 'utf8') } catch (error) {
    if (!vanished(error)) throw error
  }
}

function hasHistoryFd(pidPath: string, matches: (path: string) => boolean): boolean {
  const directory = join(pidPath, 'fd')
  let fds: string[]
  try { fds = readdirSync(directory) } catch (error) {
    if (!vanished(error)) throw error
    return procStatus(pidPath) !== undefined
  }
  for (const fd of fds) {
    let target: string
    try { target = readlinkSync(join(directory, fd)) } catch (error) {
      if (vanished(error)) continue // The FD can close after readdir.
      throw error
    }
    if (isAbsolute(target) && (matches(target) ||
      (target.endsWith(DELETED_SUFFIX) && matches(target.slice(0, -DELETED_SUFFIX.length))))) return true
  }
  return false
}

/** Best-effort snapshot, not a lock. Never opens an FD target or reads argv or environ. */
export function historyOccupied(engine: string, paths: readonly string[]): boolean {
  if (process.platform !== 'linux' || !process.getuid) return true
  const uid = String(process.getuid())
  try {
    const pids = readdirSync('/proc').filter(pid => /^\d+$/.test(pid))
    if (!pids.includes(String(process.pid))) return true
    const nativeName = NATIVE_ENGINES.has(engine) ? engine : undefined
    const matches = historyTargets(paths)
    for (const pid of pids) {
      const pidPath = join('/proc', pid)
      const status = procStatus(pidPath)
      if (status === undefined) {
        if (pid === String(process.pid)) return true
        continue
      }
      const uids = /^Uid:[ \t]+(\d+)[ \t]+(\d+)/m.exec(status)
      if (!uids) return true
      if (uids[1] !== uid && uids[2] !== uid) continue
      const state = /^State:[ \t]+(\S)/m.exec(status)?.[1]
      if (!state) return true
      if (state === 'Z' || state === 'X' || state === 'x') continue
      if (nativeName) {
        const name = /^Name:\t(.*)$/m.exec(status)?.[1]
        if (name === undefined || name === nativeName) return true
      }
      if (paths.length && hasHistoryFd(pidPath, matches)) return true
    }
    return false
  } catch { return true }
}
