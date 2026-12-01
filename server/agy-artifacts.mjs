import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { join } from 'node:path'

const sidecarSuffix = '.metadata.json'
const sidecarLimit = 64 * 1024

function requestsFeedback(path) {
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || !stat.size || stat.size > sidecarLimit) return false
    if (process.platform === 'linux' && realpathSync('/proc/self/fd/' + fd) !== path) return false
    const bytes = Buffer.alloc(stat.size)
    const length = readSync(fd, bytes, 0, bytes.length, 0)
    const metadata = JSON.parse(bytes.toString('utf8', 0, length))
    return metadata?.userFacing === true && metadata.requestFeedback === true
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** List native Markdown artifacts that AGY marked for user feedback in this conversation. */
export function listAgyReviewArtifacts(brain) {
  let directory, entries
  try {
    if (!lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) return []
    directory = realpathSync(brain)
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const artifacts = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md' + sidecarSuffix)) continue
    const name = entry.name.slice(0, -sidecarSuffix.length)
    const path = join(directory, name)
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat?.isFile() && requestsFeedback(join(directory, entry.name))) {
        artifacts.push({ path, name, updatedAt: stat.mtimeMs })
      }
    } catch { /* A native artifact can disappear during the scan. */ }
  }
  return artifacts.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}
