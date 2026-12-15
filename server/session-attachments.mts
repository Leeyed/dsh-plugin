import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { EngineMedia, EngineSession } from '../engines/types.mjs'
import { bodyLimit, reject } from './http.mjs'
import { nativeUuid } from './native-history.mjs'
import { imageType } from './workspace-file.mjs'
import type { QueueItem as PendingItem } from './session-storage.mjs'

export type Attachment = EngineMedia | (Omit<EngineMedia, 'type'> & { type: 'file' })
type Metadata = { type?: string; name?: string; mimeType?: string; previewId?: string }
type MessageRecord = { id: string; messages?: readonly { attachments?: readonly Metadata[] }[] }
type QueueItem = { id: string; attachments?: readonly Metadata[] }
type QueueSession = { record: { id: string; queue: readonly QueueItem[] } }
type ImageResponse = {
  writeHead(status: number, headers: Record<string, string | number>): void
  end(bytes: Buffer): void
}

const attachmentLimit = 8 * 1024 * 1024
const attachmentMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i
const attachmentExtension = (name = '') => /\.[a-z0-9]{1,20}$/i.exec(name)?.[0] ?? ''

function attachmentName(name: unknown) {
  const filename = typeof name === 'string'
    ? basename(name.replaceAll('\\', '/')).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '_').trim() : ''
  if (!filename || filename === '.' || filename === '..') return 'file'
  const ext = attachmentExtension(filename)
  return filename.slice(0, filename.length - ext.length).slice(0, 255 - ext.length).toWellFormed() + ext
}

export function attachmentFilename({ type, name, previewId }: Metadata) {
  if (typeof previewId !== 'string' || !nativeUuid.test(previewId)) return
  return type === 'file' ? previewId + attachmentExtension(name) : previewId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function attachmentsFor(input: unknown, capabilities?: EngineSession['capabilities']): Attachment[] {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 16) throw reject(400, 'Invalid attachment list')
  let bytes = 0
  return input.map((file: unknown) => {
    if (!isRecord(file)) throw reject(400, 'Unsupported attachment type')
    const { type, data } = file
    const generic = type === 'file'
    if (!generic && ((type !== 'image' && type !== 'audio') || !capabilities?.[type])) {
      throw reject(400, 'Unsupported attachment type')
    }
    const mimeType = generic && (file.mimeType === undefined || file.mimeType === '') ? 'application/octet-stream' : file.mimeType
    if (typeof mimeType !== 'string' || mimeType !== mimeType.trim() || !attachmentMime.test(mimeType) ||
        (!generic && !mimeType.startsWith(type + '/'))) throw reject(400, 'Invalid attachment media type')
    if (type === 'image' && capabilities?.imageMimeTypes && !capabilities.imageMimeTypes.includes(mimeType)) {
      throw reject(400, 'Unsupported image format')
    }
    if (typeof data !== 'string' || (!generic && !data.length) || data.length % 4 || /[^a-z0-9+/=]|=[^=]|={3}/i.test(data)) {
      throw reject(400, 'Invalid attachment encoding')
    }
    bytes += Buffer.byteLength(data, 'base64')
    if (bytes > attachmentLimit) throw reject(413, 'Attachments exceed 8 MiB')
    return { type, mimeType, data, name: generic ? attachmentName(file.name) : String(file.name || type).slice(0, 255) }
  })
}

export function createSessionAttachments(store: string) {
  const mediaRoot = join(realpathSync(store), 'media')

  function mediaDirectory(id: string, create = false) {
    if (typeof id !== 'string' || basename(id) !== id || !id || id === '.' || id === '..') throw reject(404, 'Attachment not found')
    const directory = join(mediaRoot, id)
    for (const path of [mediaRoot, directory]) {
      if (create) {
        try { mkdirSync(path, { mode: 0o700 }) }
        catch (error) { if (!isRecord(error) || error.code !== 'EEXIST') throw error }
      }
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return
      if (!stat.isDirectory()) throw reject(403, 'Attachment storage is not accessible')
    }
    return directory
  }

  function storedAttachment(record: MessageRecord | undefined, key: string | null) {
    if (!record || typeof key !== 'string' || !nativeUuid.test(key)) throw reject(404, 'Attachment not found')
    const attachment = record.messages?.flatMap(message => message.attachments || []).find(item => item.previewId === key)
    if (!attachment) throw reject(404, 'Attachment not found')
    const directory = mediaDirectory(record.id)
    const filename = attachmentFilename(attachment)
    if (!directory || !filename || !lstatSync(join(directory, filename), { throwIfNoEntry: false })?.isFile()) {
      throw reject(404, 'Attachment not found')
    }
    return { attachment, directory, filename }
  }

  function queueFile(s: QueueSession, item: QueueItem, create = false) {
    const directory = mediaDirectory(s.record.id, create)
    if (!directory || !nativeUuid.test(item.id)) throw reject(409, 'Queued attachments are unavailable')
    return join(directory, 'queued-' + item.id + '.json')
  }

  function discardQueueFiles(s: QueueSession, item: QueueItem) {
    if (!item.attachments?.length) return
    try { rmSync(queueFile(s, item), { force: true }) } catch {}
  }

  function queuedFiles(s: QueueSession, item: QueueItem): unknown[] {
    if (!item.attachments?.length) return []
    const path = queueFile(s, item)
    // Windows has no O_NOFOLLOW. Check the directory entry and verify the opened file before reading.
    const entry = process.platform === 'win32' ? lstatSync(path, { bigint: true }) : undefined
    if (entry && !entry.isFile()) throw reject(409, 'Queued attachments are unavailable')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.size > bodyLimit || (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino))) {
        throw reject(409, 'Queued attachments are unavailable')
      }
      const files: unknown = JSON.parse(readFileSync(fd, 'utf8'))
      if (!Array.isArray(files)) throw reject(409, 'Queued attachments are unavailable')
      return files
    } finally { closeSync(fd) }
  }

  function queuedAttachments(s: QueueSession, item: PendingItem, capabilities?: EngineSession['capabilities']) {
    const files = attachmentsFor(queuedFiles(s, item), capabilities)
    const expected = item.attachments ?? []
    if (files.length !== expected.length || files.some((file, i) => {
      const entry = expected[i]
      return entry.type !== file.type || entry.name !== file.name || entry.mimeType !== file.mimeType ||
        (entry.bytes !== undefined && entry.bytes !== Buffer.byteLength(file.data, 'base64'))
    })) throw reject(409, 'Queued attachments do not match the pending message')
    return files
  }

  function restoreQueueSizes(s: QueueSession, item: PendingItem) {
    if (!item.attachments?.some(file => file.bytes === undefined)) return
    try {
      const files = queuedAttachments(s, item, { image: true, audio: true })
      item.attachments.forEach((file, index) => { file.bytes ??= Buffer.byteLength(files[index].data, 'base64') })
    } catch { /* Missing payloads can still be removed from a restored queue. */ }
  }

  function stageQueueItem(s: QueueSession, text: string, files: readonly Attachment[], clientRequestId?: string) {
    const item: PendingItem = { id: randomUUID(), text, ...(clientRequestId ? { clientRequestId } : {}) }
    if (!files.length) return item
    item.attachments = files.map(({ name, type, mimeType, data }) => ({ name, type, mimeType, bytes: Buffer.byteLength(data, 'base64') }))
    const fd = openSync(queueFile(s, item, true), 'wx', 0o600)
    try {
      try { writeFileSync(fd, JSON.stringify(files)) } finally { closeSync(fd) }
    } catch (error) {
      discardQueueFiles(s, item)
      throw error
    }
    return item
  }

  function stageAttachments(id: string, files: readonly Attachment[]) {
    const created: string[] = []
    const references: { name: string; mimeType: string; path: string }[] = []
    const discard = () => { for (const path of created) rmSync(path, { force: true }) }
    try {
      let directory: string | undefined
      const attachments = files.map(({ name, type, mimeType, data }) => {
        const metadata = { name, type, mimeType }
        if (type === 'audio') return metadata
        const bytes = Buffer.from(data, 'base64')
        if (type === 'image' && !imageType(bytes)) return metadata
        directory ??= mediaDirectory(id, true)
        const stored = { ...metadata, previewId: randomUUID() }
        const filename = attachmentFilename(stored)
        if (!directory || !filename) throw reject(409, 'Attachment storage is unavailable')
        const path = join(directory, filename)
        const fd = openSync(path, 'wx', 0o600)
        created.push(path)
        try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
        if (type === 'file') references.push({ name, mimeType, path })
        return stored
      })
      const media = files.filter((file): file is EngineMedia => file.type !== 'file')
      return { attachments, references, media, discard }
    } catch (error) {
      discard()
      throw error
    }
  }

  function sendQueuedImage(res: ImageResponse, s: QueueSession | undefined, itemId: string | null, indexParam: string | null) {
    const index = Number(indexParam)
    const item = s?.record.queue.find(row => row.id === itemId)
    const attachment = Number.isSafeInteger(index) && index >= 0 && String(index) === indexParam
      ? item?.attachments?.[index] : undefined
    if (!s || !item || attachment?.type !== 'image') throw reject(404, 'Queued image not found')
    let file: unknown
    try { file = queuedFiles(s, item)[index] }
    catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error
      throw reject(404, 'Queued image not found')
    }
    if (!isRecord(file) || file.type !== attachment.type || file.mimeType !== attachment.mimeType || typeof file.data !== 'string') {
      throw reject(404, 'Queued image not found')
    }
    const bytes = Buffer.from(file.data, 'base64')
    if (bytes.length > attachmentLimit) throw reject(413, 'Attachments exceed 8 MiB')
    const mimeType = imageType(bytes)
    if (!mimeType || mimeType !== attachment.mimeType) throw reject(415, 'Unsupported queued image format')
    res.writeHead(200, {
      'Content-Type': mimeType, 'Content-Length': bytes.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    })
    res.end(bytes)
  }

  return { mediaRoot, mediaDirectory, storedAttachment, stageAttachments, queueFile, discardQueueFiles, queuedFiles,
    queuedAttachments, restoreQueueSizes, stageQueueItem, sendQueuedImage }
}
