import { createHash, getHashes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { planNativeMerge } from './native-merge.mjs'
import { compactMessages } from './transcript-activity.mjs'
import type { SessionMessage } from './session-storage.mjs'

export interface NativeCursor {
  file: string; remoteId: string; identity: string; bytes: number; digest: string
  count: number; webDigest: string
}

export interface NativeWindow {
  rows: readonly SessionMessage[]
  start: number
  blockedUsers?: ReadonlySet<number>
  disconnected?: boolean
  fileBacked?: boolean
  checkpoint?(saved: readonly SessionMessage[]): NativeCursor | undefined
}

export type ContinuationReader = (entry: { file: string; remoteId: string }, web: readonly SessionMessage[],
  cursor?: NativeCursor) => Promise<NativeWindow>

type MergeOptions = Omit<Parameters<typeof planNativeMerge<SessionMessage>>[2], 'verified' | 'blockedUsers'>

export async function inspectContinuation(web: readonly SessionMessage[], options: MergeOptions,
  read: (cursor?: NativeCursor) => Promise<NativeWindow>, cursor?: NativeCursor) {
  async function inspect(position?: NativeCursor) {
    const window = await read(position).catch(() => undefined)
    if (!window?.rows.length) return
    const result = window.disconnected ? { status: 'conflict' as const } : planNativeMerge<SessionMessage>(web,
      compactMessages(window.rows), { ...options, verified: window.start, blockedUsers: window.blockedUsers })
    return { window, result }
  }
  const check = await inspect(cursor)
  // An insertion just beyond the checkpoint needs anchors from before it.
  if (check?.window.start && check.result.status === 'conflict') return inspect()
  return check
}

const algorithm = getHashes().includes('blake2b512') ? 'blake2b512' : 'sha256'

function webDigest(web: readonly SessionMessage[], count: number) {
  const hash = createHash(algorithm)
  for (let i = 0; i < count; i++) {
    const { role, text, timestamp, attachments } = web[i]
    hash.update(JSON.stringify([role, text, timestamp, attachments]))
  }
  return hash.digest('hex')
}

// The adapter decides where its protocol can resume. File growth alone does
// not prove append-only writes: hash all prior bytes before trusting an offset.
export async function continuationFile(file: string, remoteId: string, web: readonly SessionMessage[], cursor?: NativeCursor) {
  if (!file.endsWith('.jsonl')) return
  const info = await stat(file, { bigint: true })
  if (info.size < 1024n * 1024n || !info.ino) return
  const identity = `${info.dev}:${info.ino}`
  let resume: NativeCursor | undefined
  let hash = createHash(algorithm)
  if (cursor && cursor.file === file && cursor.identity === identity && cursor.remoteId === remoteId &&
      cursor.count <= web.length && cursor.bytes < info.size && cursor.webDigest === webDigest(web, cursor.count)) {
    for await (const chunk of createReadStream(file, { highWaterMark: 512 * 1024, end: cursor.bytes - 1 })) hash.update(chunk)
    if (hash.copy().digest('hex') === cursor.digest) resume = cursor
    else hash = createHash(algorithm)
  }
  let bytes = resume?.bytes ?? 0, newline = false
  function observe(chunk: Buffer) {
    hash.update(chunk)
    bytes += chunk.length
    newline = chunk.at(-1) === 10
  }
  function checkpoint(saved: readonly SessionMessage[]) {
    if (!newline || BigInt(bytes) !== info.size) return
    return { file, remoteId, identity, bytes, digest: hash.copy().digest('hex'), count: saved.length, webDigest: webDigest(saved, saved.length) }
  }
  return { resume, observe, checkpoint }
}
