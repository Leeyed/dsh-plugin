import type { EventEmitter } from 'node:events'
import { constants, open, opendir, realpath, type FileHandle } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, resolve } from 'node:path'
import { inside } from './workspace-contained.mjs'
import { Zip, ZipDeflate, ZipPassThrough } from './workspace-zip.mjs'

type ArchiveResponse = Pick<EventEmitter, 'once' | 'off'> & {
  destroyed: boolean
  writableEnded: boolean
  writeHead(status: number, headers: Record<string, string>): void
  write(data: Uint8Array): boolean
  end(): void
  destroy(error?: unknown): void
}
type ArchiveOptions = {
  privateRoot?: string
  allowAbsolute?: boolean
  headersOnly?: boolean
  signal?: AbortSignal
  maxFiles?: number
  maxTotalBytes?: number
  maxDepth?: number
}
type InsideWorkspace = (target: string) => boolean
const CHUNK_SIZE = 64 * 1024
const DEFAULT_MAX_FILES = 20_000
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_DEPTH = 64

const PRECOMPRESSED_EXTENSIONS = new Set([
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico',
  'mp3', 'mp4', 'm4a', 'mov', 'webm', 'ogg', 'flac', 'aac',
  'pdf', 'woff', 'woff2', 'docx', 'xlsx', 'pptx', 'jar', 'apk',
])

function fail(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

function errorCode(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : ''
}

function contentDispositionFilename(name: string) {
  const fallback = name.replace(/[^ -~]|["\\%]/g, '_') || 'workspace.zip'
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`
}

async function openVerifiedDirectory(dirPath: string, insideWorkspace: InsideWorkspace) {
  let handle: FileHandle | undefined
  try {
    const canonical = await realpath(dirPath)
    if (!insideWorkspace(canonical)) throw fail(403, 'Directory is outside this workspace')
    handle = await open(canonical, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    // Windows does not implement O_DIRECTORY. Reject regular files before sending ZIP headers.
    if (!(await handle.stat()).isDirectory()) throw fail(404, 'Directory not found')
    const descriptor = process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : canonical
    const actual = await realpath(descriptor)
    if (!insideWorkspace(actual)) throw fail(403, 'Directory is outside this workspace')
    return { handle, descriptor, actual }
  } catch (error) {
    await handle?.close().catch(() => {})
    if (error && typeof error === 'object' && 'status' in error && error.status) throw error
    const code = errorCode(error)
    if (['ENOENT', 'ENOTDIR'].includes(code)) throw fail(404, 'Directory not found')
    if (['ELOOP', 'EACCES', 'EPERM'].includes(code)) throw fail(403, 'Directory is not accessible')
    throw error
  }
}

async function openVerifiedFile(filePath: string, insideWorkspace: InsideWorkspace) {
  let handle: FileHandle | undefined
  try {
    const canonical = await realpath(filePath)
    if (!insideWorkspace(canonical)) return null
    handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const actual = await realpath(process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : canonical)
    if (!insideWorkspace(actual)) {
      await handle.close().catch(() => {})
      return null
    }
    const stat = await handle.stat({ bigint: true })
    if (!stat.isFile()) {
      await handle.close().catch(() => {})
      return null
    }
    return { handle, size: Number(stat.size), mtime: new Date(Number(stat.mtimeMs)) }
  } catch (error) {
    await handle?.close().catch(() => {})
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(errorCode(error))) return null
    throw error
  }
}

export async function sendDirectoryDownload(response: ArchiveResponse, cwd: string, requestedPath: unknown = '', {
  privateRoot,
  allowAbsolute = false,
  headersOnly = false,
  signal,
  maxFiles = DEFAULT_MAX_FILES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  maxDepth = DEFAULT_MAX_DEPTH,
}: ArchiveOptions = {}) {
  signal?.throwIfAborted()
  const rawPath = requestedPath ?? ''
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) throw fail(400, 'Invalid directory path')
  if (!allowAbsolute && rawPath && isAbsolute(rawPath)) throw fail(400, 'Expected a workspace-relative directory path')

  const root = await realpath(cwd).catch(() => { throw fail(404, 'Workspace not found') })
  const canonicalPrivate = privateRoot ? await realpath(privateRoot).catch(() => resolve(privateRoot)) : undefined
  const insideWorkspace = (target: string) => inside(root, target) && !(canonicalPrivate && inside(canonicalPrivate, target))

  const normalized = rawPath === '' || rawPath === '.' ? root : resolve(root, rawPath)
  if (!insideWorkspace(normalized)) throw fail(403, 'Directory is outside this workspace')

  const verified = await openVerifiedDirectory(normalized, insideWorkspace)
  const targetDir = verified.actual
  await verified.handle.close().catch(() => {})

  const dirName = basename(targetDir) || 'workspace'
  const zipName = `${dirName}.zip`
  const headers = {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDispositionFilename(zipName),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }

  if (headersOnly) {
    response.writeHead(200, headers)
    response.end()
    return
  }

  let closed = false
  let streamError: unknown = null
  let needsDrain = false
  let zipFinished = false
  const { promise: donePromise, resolve: finishResolve, reject: finishReject } = Promise.withResolvers<void>()
  void donePromise.catch(() => {})

  const onClose = () => { closed = true }
  const onError = (err: unknown) => {
    closed = true
    streamError ??= err
    finishReject(err)
  }
  response.once('close', onClose)
  response.once('error', onError)

  const zip = new Zip((err, data, final) => {
    if (err) {
      streamError ??= err
      finishReject(err)
      return
    }
    if (closed || response.destroyed || response.writableEnded) {
      if (final) {
        zipFinished = true
        finishResolve()
      }
      return
    }
    if (data && data.byteLength > 0) {
      if (!response.write(data)) needsDrain = true
    }
    if (final) {
      zipFinished = true
      finishResolve()
    }
  })

  const waitDrain = () => {
    if (!needsDrain || closed || response.destroyed || response.writableEnded) return Promise.resolve()
    return new Promise<void>((resolveDrain, rejectDrain) => {
      const cleanup = () => {
        response.off('drain', onDrain)
        response.off('close', onAbort)
        response.off('error', onErr)
        signal?.removeEventListener('abort', onAbort)
      }
      const onDrain = () => { needsDrain = false; cleanup(); resolveDrain() }
      const onAbort = () => { cleanup(); resolveDrain() }
      const onErr = (err: unknown) => { cleanup(); rejectDrain(err) }
      response.once('drain', onDrain)
      response.once('close', onAbort)
      response.once('error', onErr)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  const isAborted = () => Boolean(closed || signal?.aborted || response.destroyed || response.writableEnded || streamError)

  response.writeHead(200, headers)

  let fileCount = 0
  let totalBytes = 0
  const readBuffer = Buffer.allocUnsafe(CHUNK_SIZE)

  async function walk(dirAbs: string, relPrefix: string, depth: number): Promise<void> {
    if (isAborted()) return
    if (depth > maxDepth) throw fail(413, 'Directory nesting exceeds archive depth limit')
    const opened = await openVerifiedDirectory(dirAbs, insideWorkspace)
    const items = []
    try {
      const listing = await opendir(opened.descriptor)
      for await (const item of listing) {
        if (isAborted()) return
        if (!item.isDirectory() && !item.isFile()) continue
        const childAbs = join(opened.actual, item.name)
        if (canonicalPrivate && inside(canonicalPrivate, childAbs)) continue
        items.push({ name: item.name, directory: item.isDirectory(), path: childAbs })
      }
    } finally {
      await opened.handle.close().catch(() => {})
    }

    items.sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name))

    if (items.length === 0 && relPrefix) {
      const dirEntry = new ZipPassThrough(`${relPrefix}/`)
      zip.add(dirEntry)
      dirEntry.push(new Uint8Array(0), true)
      await waitDrain()
      return
    }

    for (const item of items) {
      if (isAborted()) return
      const entryRel = relPrefix ? `${relPrefix}/${item.name}` : item.name
      if (item.directory) {
        await walk(item.path, entryRel, depth + 1)
        continue
      }
      fileCount += 1
      if (fileCount > maxFiles) throw fail(413, 'Directory exceeds archive file count limit')
      const openedFile = await openVerifiedFile(item.path, insideWorkspace)
      if (!openedFile) continue
      try {
        totalBytes += openedFile.size
        if (totalBytes > maxTotalBytes) throw fail(413, 'Directory exceeds archive size limit')
        const ext = extname(item.name).slice(1).toLowerCase()
        const entry = openedFile.size === 0 || PRECOMPRESSED_EXTENSIONS.has(ext)
          ? new ZipPassThrough(entryRel)
          : new ZipDeflate(entryRel, { level: 1 })
        entry.mtime = openedFile.mtime
        zip.add(entry)
        if (openedFile.size === 0) {
          entry.push(new Uint8Array(0), true)
          await waitDrain()
        } else {
          let position = 0
          while (position < openedFile.size) {
            if (isAborted()) return
            const toRead = Math.min(CHUNK_SIZE, openedFile.size - position)
            const { bytesRead } = await openedFile.handle.read(readBuffer, 0, toRead, position)
            if (bytesRead <= 0) {
              entry.push(new Uint8Array(0), true)
              await waitDrain()
              break
            }
            position += bytesRead
            const isFinal = position >= openedFile.size
            // Copy slice because fflate may retain chunks synchronously or across calls.
            const chunk = Uint8Array.prototype.slice.call(readBuffer, 0, bytesRead)
            entry.push(chunk, isFinal)
            await waitDrain()
          }
        }
      } finally {
        await openedFile.handle.close().catch(() => {})
      }
    }
  }

  try {
    await walk(targetDir, '', 0)
    if (isAborted()) {
      zip.terminate()
      if (!response.destroyed && !response.writableEnded) response.destroy()
      return
    }
    zip.end()
    await donePromise
    if (!zipFinished || streamError) throw streamError ?? new Error('Archive stream did not finish')
    if (!response.destroyed && !response.writableEnded) response.end()
  } catch (error) {
    zip.terminate()
    if (!response.destroyed && !response.writableEnded) response.destroy(error)
    else if (!closed && !signal?.aborted) throw error
  } finally {
    response.off('close', onClose)
    response.off('error', onError)
  }
}
