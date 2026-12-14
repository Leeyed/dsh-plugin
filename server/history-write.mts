import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

export class HistoryBusy extends Error {
  readonly status = 409
}

// Advisory only: an unrelated CLI need not cooperate with locks and can open a file later.
export function requireNoHistoryWriter(...paths: string[]) {
  if (process.platform !== 'linux') return
  const roots = paths.flatMap(path => {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info || info.isSymbolicLink()) return []
    const target = realpathSync(path)
    return [{ target, prefix: info.isDirectory() ? target + sep : undefined }]
  })
  if (!roots.length) return
  const uid = process.getuid?.()
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue
    const dir = `/proc/${pid}/fd`
    let descriptors: string[]
    try {
      if (statSync(dir).uid !== uid) continue
      descriptors = readdirSync(dir)
    } catch { continue } // Processes may exit or be hidden by the host.
    for (const fd of descriptors) {
      let target: string
      try { target = readlinkSync(`${dir}/${fd}`) } catch { continue }
      if (!roots.some(root => target === root.target || (root.prefix && target.startsWith(root.prefix)))) continue
      const flags = /^flags:\s*([0-7]+)/m.exec(readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8'))
      if (!flags || (parseInt(flags[1], 8) & 3) !== 0) throw new HistoryBusy('History is in use. Close its writer and retry.')
    }
  }
}

// The caller must publish exclusively. Verify the entry actually displaced because
// an external rename can occur after the final check of the original path.
export function replaceHistoryEntry(path: string, verify: (moved: string) => void, publish: () => void, retainIn?: string) {
  const previous = join(retainIn ?? dirname(path), `.direct-chat-${randomUUID()}.previous`)
  const retained = (cause: unknown) => new Error(`History changed during update. Previous entry retained at ${previous}`, { cause })
  // Rollback needs a no-clobber hard link on this volume. Probe before moving anything.
  const probe = previous + '.probe'
  linkSync(path, probe)
  unlinkSync(probe)
  renameSync(path, previous)
  try {
    verify(previous)
    publish()
  } catch (error) {
    try { linkSync(previous, path) } catch { throw retained(error) }
    unlinkSync(previous)
    throw error
  }
  try { verify(previous) } catch (error) { throw retained(error) }
  if (!retainIn) unlinkSync(previous)
}

export function historyFile(path: string, label: string, operation = 'migration') {
  const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const before = stat(path)
  if (before && !before.isFile()) throw new Error(`${label} must be a regular file`)
  const bytes = before ? readFileSync(path) : undefined
  const changed = () => new Error(`${label} changed during ${operation}. Retry the operation.`)
  function verify(file = path) {
    const now = stat(file)
    if (!before && !now) return
    if (!before || !now || before.dev !== now.dev || before.ino !== now.ino || before.mode !== now.mode ||
        before.size !== now.size || before.mtimeNs !== now.mtimeNs ||
        (file === path ? before.ctimeNs !== now.ctimeNs : !bytes?.equals(readFileSync(file)))) throw changed()
  }
  verify()

  function replace(publish: () => void, retainIn?: string) {
    verify()
    if (!before) return publish()
    replaceHistoryEntry(path, verify, publish, retainIn)
  }
  return { before, bytes, verify: () => verify(), replace }
}
