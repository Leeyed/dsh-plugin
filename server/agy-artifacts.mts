import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, type Dirent } from 'node:fs'
import { join, relative, sep } from 'node:path'

const sidecarSuffix = '.metadata.json'
const sidecarLimit = 64 * 1024
const titleReadLimit = 4096
const transcriptTailLimit = 128 * 1024

type ReviewArtifact = {
  path: string
  name: string
  updatedAt: number
  title?: string
  summary?: string
  artifactType?: string
}

function readSafeBytes(path: string, limit: number, allowTruncate = false) {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || (!allowTruncate && stat.size > limit)) return null
    if (process.platform === 'linux' && realpathSync('/proc/self/fd/' + fd) !== path) return null
    const length = Math.min(stat.size, limit)
    if (!length) return Buffer.alloc(0)
    const bytes = Buffer.alloc(length)
    const bytesRead = readSync(fd, bytes, 0, length, 0)
    return bytes.subarray(0, bytesRead)
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function readSafeTail(path: string, limit: number) {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || !stat.size) return null
    if (process.platform === 'linux' && realpathSync('/proc/self/fd/' + fd) !== path) return null
    const start = Math.max(0, stat.size - limit)
    const length = stat.size - start
    const bytes = Buffer.alloc(length)
    const bytesRead = readSync(fd, bytes, 0, length, start)
    return { text: bytes.subarray(0, bytesRead).toString('utf8'), truncated: start > 0 }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function cleanPlainLine(text: string) {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

function readArtifactMetadata(path: string) {
  const bytes = readSafeBytes(path, sidecarLimit)
  if (!bytes || !bytes.length) return null
  try {
    const metadata = JSON.parse(bytes.toString('utf8')) as {
      userFacing?: unknown
      requestFeedback?: unknown
      summary?: unknown
      artifactType?: unknown
    } | null
    if (metadata?.userFacing !== true || metadata.requestFeedback !== true) return null
    const summary = typeof metadata.summary === 'string'
      ? metadata.summary.replace(/\s+/g, ' ').trim().slice(0, 280)
      : ''
    const artifactType = typeof metadata.artifactType === 'string'
      ? metadata.artifactType.trim().slice(0, 120)
      : ''
    return { summary, artifactType }
  } catch {
    return null
  }
}

function readArtifactTitle(path: string) {
  const bytes = readSafeBytes(path, titleReadLimit, true)
  if (!bytes || !bytes.length) return ''
  const lines = bytes.toString('utf8').split(/\r?\n/)
  let index = 0
  if (lines[0]?.trim() === '---') {
    const end = lines.indexOf('---', 1)
    if (end > 0) index = end + 1
  }
  let fallback = ''
  for (; index < lines.length; index++) {
    const line = lines[index].trim()
    if (!line || /^[-*_]{3,}$/.test(line)) continue
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (heading) {
      const cleaned = cleanPlainLine(heading[1])
      if (cleaned) return cleaned.slice(0, 120)
    }
    if (!fallback) fallback = cleanPlainLine(line.replace(/^>\s*/, ''))
  }
  return fallback.slice(0, 120)
}

function isWithin(root: string, target: string) {
  const rel = relative(root, target)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep)
}

/** Read the timestamp (ms) of the latest native USER_INPUT step recorded in this brain directory. */
export function lastAgyUserInputAt(brain: string) {
  try {
    if (!lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) return 0
    const directory = realpathSync(brain)
    const log = join(directory, '.system_generated', 'logs', 'transcript.jsonl')
    if (!lstatSync(log, { throwIfNoEntry: false })?.isFile()) return 0
    const resolved = realpathSync(log)
    if (!isWithin(directory, resolved)) return 0
    const tail = readSafeTail(resolved, transcriptTailLimit)
    if (!tail?.text) return 0
    const lines = tail.text.split('\n')
    const start = tail.truncated ? 1 : 0
    for (let i = lines.length - 1; i >= start; i--) {
      const line = lines[i].trim()
      if (!line) continue
      try {
        const row = JSON.parse(line) as { type?: unknown; created_at?: unknown } | null
        if (row?.type === 'USER_INPUT' && typeof row.created_at === 'string') {
          const ts = Date.parse(row.created_at)
          if (Number.isFinite(ts) && ts > 0) return ts
        }
      } catch { /* Ignore partial trailing lines. */ }
    }
  } catch { /* Native transcript logs are optional. */ }
  return 0
}

/** List native Markdown artifacts that AGY marked for user feedback in this conversation. */
export function listAgyReviewArtifacts(brain: string): ReviewArtifact[] {
  let directory: string, entries: Dirent[]
  try {
    if (!lstatSync(brain, { throwIfNoEntry: false })?.isDirectory()) return []
    directory = realpathSync(brain)
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const artifacts: ReviewArtifact[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md' + sidecarSuffix)) continue
    const name = entry.name.slice(0, -sidecarSuffix.length)
    const path = join(directory, name)
    try {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      const metadata = stat?.isFile() ? readArtifactMetadata(join(directory, entry.name)) : null
      if (metadata) {
        const title = readArtifactTitle(path)
        artifacts.push({
          path,
          name,
          updatedAt: stat!.mtimeMs, // Metadata is only read after stat.isFile().
          ...(title ? { title } : {}),
          ...(metadata.summary ? { summary: metadata.summary } : {}),
          ...(metadata.artifactType ? { artifactType: metadata.artifactType } : {}),
        })
      }
    } catch { /* A native artifact can disappear during the scan. */ }
  }
  return artifacts.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
}
