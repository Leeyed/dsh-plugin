import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { bodyLimit } from '../server/http.mjs'
import { attachmentFilename, attachmentsFor, createSessionAttachments } from '../server/session-attachments.mts'

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const image = { type: 'image', mimeType: 'image/png', data: png.toString('base64') }
const file = { type: 'file', data: '' }

function fixture(t: TestContext) {
  const store = mkdtempSync(join(tmpdir(), 'session-attachments-'))
  t.after(() => rmSync(store, { recursive: true, force: true }))
  const item = { id: randomUUID(), attachments: [{ type: 'image', mimeType: image.mimeType }] }
  const session = { record: { id: 'session', queue: [item] } }
  return { ...createSessionAttachments(store), store, item, session }
}

test('generic files keep a safe basename and extension without requiring native media support', () => {
  assert.deepEqual(attachmentsFor(undefined), [])
  const [first, second, long] = attachmentsFor([
    { ...file, name: '..\\folder/ test\u202e\n.PDF ', mimeType: '' }, { ...file, name: '..' },
    { ...file, name: 'x'.repeat(250) + '\u{1f600}.txt', mimeType: 'text/plain' },
  ])
  assert.deepEqual(first, { ...file, name: 'test__.PDF', mimeType: 'application/octet-stream' })
  assert.deepEqual(second, { ...file, name: 'file', mimeType: 'application/octet-stream' })
  assert.equal(long.name, 'x'.repeat(250) + '\ufffd.txt')
  const previewId = randomUUID()
  assert.equal(attachmentFilename({ ...first, previewId }), previewId + '.PDF')
  assert.equal(attachmentFilename({ ...first, type: 'image', previewId }), previewId)
  assert.equal(attachmentFilename({ ...first, previewId: '../bad' }), undefined)
})

test('admission checks engine capabilities, MIME types, encoding and attachment count', () => {
  const capabilities = { image: true, imageMimeTypes: ['image/png'], audio: true }
  const audio = { type: 'audio', mimeType: 'audio/wav', data: 'AQ==', name: 'note' }
  assert.deepEqual(attachmentsFor([image, audio], capabilities), [{ ...image, name: 'image' }, audio])
  assert.equal(attachmentsFor(Array(16).fill(file)).length, 16)
  for (const input of [null, {}, Array(17).fill(file)]) {
    assert.throws(() => attachmentsFor(input), { status: 400, message: 'Invalid attachment list' })
  }
  for (const input of [null, image, audio, { type: 'video' }]) {
    assert.throws(() => attachmentsFor([input]), { status: 400, message: 'Unsupported attachment type' })
  }
  for (const mimeType of ['image/png ', 'audio/wav', 'image/png;x']) {
    assert.throws(() => attachmentsFor([{ ...image, mimeType }], capabilities), { status: 400, message: 'Invalid attachment media type' })
  }
  assert.throws(() => attachmentsFor([{ ...image, mimeType: 'image/gif' }], capabilities), { status: 400, message: 'Unsupported image format' })
  for (const data of ['', 'AQ=', 'A===', 'A=Q=', '+++!']) {
    assert.throws(() => attachmentsFor([{ ...image, data }], capabilities), { status: 400, message: 'Invalid attachment encoding' })
  }
})

test('the 8 MiB limit applies to the sum of decoded bytes', () => {
  const half = { ...file, data: Buffer.alloc(4 * 1024 * 1024).toString('base64') }
  assert.equal(attachmentsFor([half, half]).length, 2)
  assert.throws(() => attachmentsFor([half, half, { ...file, data: 'AA==' }]), { status: 413, message: 'Attachments exceed 8 MiB' })
})

test('stored previews require message membership and a regular file in the private session directory', t => {
  const { store, mediaRoot, mediaDirectory, storedAttachment } = fixture(t)
  const attachment = { type: 'file', name: 'notes.txt', previewId: randomUUID() }
  const record = { id: 'session', messages: [{}, { attachments: [attachment] }] }
  assert.equal(mediaRoot, join(realpathSync(store), 'media'))
  assert.equal(mediaDirectory(record.id), undefined)
  for (const invalid of ['', '.', '..', '../other', 'foo/bar']) {
    assert.throws(() => mediaDirectory(invalid, true), { status: 404 })
  }
  const directory = mediaDirectory(record.id, true)
  assert.ok(directory)
  for (const path of [directory, mediaRoot]) {
    const info = lstatSync(path)
    assert.ok(info.isDirectory())
    if (process.platform !== 'win32') assert.equal(info.mode & 0o777, 0o700)
  }
  const filename = attachment.previewId + '.txt'
  const path = join(directory, filename)
  const lookup = () => storedAttachment(record, attachment.previewId)
  assert.throws(lookup, { status: 404 })
  writeFileSync(path, 'fixture')
  assert.deepEqual(lookup(), { attachment, directory, filename })
  assert.throws(() => storedAttachment({ id: record.id }, attachment.previewId), { status: 404 })
  assert.throws(() => storedAttachment(record, null), { status: 404 })
  symlinkSync(path, join(mediaRoot, 'other'))
  assert.throws(() => mediaDirectory('other', true), { status: 403 })
  rmSync(path)
  symlinkSync(join(store, 'target'), path)
  writeFileSync(join(store, 'target'), 'outside')
  assert.throws(lookup, { status: 404 })
})

test('queued files use private UUID paths, reject oversized and non-array payloads and never follow links', t => {
  const { store, item, session, queueFile, queuedFiles, discardQueueFiles } = fixture(t)
  assert.deepEqual(queuedFiles(session, { id: item.id }), [])
  assert.throws(() => queueFile(session, item), { status: 409 })
  const path = queueFile(session, item, true)
  assert.throws(() => queueFile(session, { ...item, id: '../escape' }), { status: 409 })
  writeFileSync(path, '{}')
  assert.throws(() => queuedFiles(session, item), { status: 409 })
  truncateSync(path, bodyLimit + 1)
  assert.throws(() => queuedFiles(session, item), { status: 409 })
  writeFileSync(path, JSON.stringify([image]))
  assert.deepEqual(queuedFiles(session, item), [image])
  discardQueueFiles(session, { id: item.id })
  assert.ok(existsSync(path))
  discardQueueFiles(session, item)
  assert.ok(!existsSync(path))
  const target = join(store, 'target')
  writeFileSync(target, '[]')
  symlinkSync(target, path)
  assert.throws(() => queuedFiles(session, item), process.platform === 'win32' ? { status: 409 } : { code: 'ELOOP' })
  discardQueueFiles(session, item)
  assert.ok(existsSync(target))
})

test('queued image responses match the pending item, canonical index, metadata and actual image signature', t => {
  const { item, session, queueFile, sendQueuedImage } = fixture(t)
  const path = queueFile(session, item, true)
  const writes: unknown[] = []
  const response = {
    writeHead(status: number, headers: Record<string, string | number>) { writes.push(status, headers) },
    end(bytes: Buffer) { writes.push(bytes) },
  }
  const send = () => sendQueuedImage(response, session, item.id, '0')
  assert.throws(send, { status: 404 })
  for (const payload of [null, { ...image, mimeType: 'image/jpeg' }, { ...image, type: 'file' }]) {
    writeFileSync(path, JSON.stringify([payload]))
    assert.throws(send, { status: 404 })
  }
  writeFileSync(path, JSON.stringify([{ ...image, data: 'AQ==' }]))
  assert.throws(send, { status: 415 })
  writeFileSync(path, JSON.stringify([image]))
  for (const index of [null, '', '-0', '00', '0.0', '1']) {
    assert.throws(() => sendQueuedImage(response, session, item.id, index), { status: 404 })
  }
  assert.throws(() => sendQueuedImage(response, session, randomUUID(), '0'), { status: 404 })
  assert.deepEqual(writes, [])
  send()
  assert.deepEqual(writes, [200, {
    'Content-Type': 'image/png', 'Content-Length': png.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
  }, png])
})
