import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { historyFile, requireNoHistoryWriter } from './history-write.mjs'
import { historyQuestion } from './question-history.mjs'
import { needsRepair } from './session-checkpoints.mjs'
import type { SessionHeader, sessionDatabase } from './session-database.mjs'
import { packMessage, unpackMessage, validHeader } from './session-message-codec.mjs'
import type { SessionRecord } from './session-storage.mjs'

export function legacyRecord(bytes: Buffer, id: string, birth: number, modified: number): SessionRecord {
  const data: unknown = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes))
  if (!data || typeof data !== 'object' || !('messages' in data) || !Array.isArray(data.messages)) throw Error('Invalid legacy conversation')
  const { messages, ...fields } = data
  const header = { createdAt:birth || modified, updatedAt:modified, queue:[], ...fields }
  if (!validHeader(header, id)) throw Error('Invalid legacy session metadata')
  if (header.imported && header.sourceModified !== undefined && 'updatedAt' in data && header.updatedAt > header.sourceModified) {
    header.hasWebTurns = true
  }
  return { ...header, messages:messages.map(item => {
    const message = unpackMessage(item)
    for (const step of message.steps ?? []) {
      if (step.kind === 'question') step.question = historyQuestion(step.question)
    }
    return message
  }) }
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const stat = (path: string) => lstatSync(path, { throwIfNoEntry:false, bigint:true })

export async function migrateSessions(store: string, db: ReturnType<typeof sessionDatabase>, signal: AbortSignal,
  validId: (id: string) => boolean, eligible: (header: SessionHeader) => boolean, blocked: (id: string) => void) {
  const names = readdirSync(store)
  const ids = new Set(names.flatMap(name => {
    const id = /^(.*)\.json(?:\.retiring)?$/.exec(name)?.[1]
    return id && validId(id) ? [id] : []
  }))
  let slice = performance.now()
  for (const id of ids) {
    const path = join(store, id + '.json'), retiring = path + '.retiring'
    try {
      if (performance.now() - slice >= 8) { await setImmediate(); slice = performance.now() }
      signal.throwIfAborted()
      const current = db.state(id)
      const moved = stat(retiring)
      if (moved && (stat(path) || !current?.source)) throw Error('Conflicting migration sources')
      if (names.some(name => name.startsWith(id + '.json.') && name.endsWith('.tmp'))) throw Error('Possible writer')
      const file = moved ? retiring : path
      requireNoHistoryWriter(file)
      const source = historyFile(file, 'Saved conversation')
      if (!source.bytes || !source.before || source.before.nlink !== 1n) throw Error('Invalid migration source')
      const hash = digest(source.bytes), verified = 'verified:' + hash
      if (current && current.source !== hash && current.source !== verified) throw Error('Conflicting saved conversation')
      if (source.bytes.length >= 1024 * 1024) await setImmediate()
      signal.throwIfAborted()
      const record = legacyRecord(source.bytes, id, Number(source.before.birthtimeNs)/1e6, Number(source.before.mtimeNs)/1e6)
      const { messages, ...header } = record
      if (!eligible(header)) throw Error('Cannot verify account binding')
      let revision = current?.revision
      if (!current) {
        const rows = []
        for (const [pos, message] of messages.entries()) {
          if (pos && pos % 32 === 0) await setImmediate()
          signal.throwIfAborted()
          rows.push({ pos, body:JSON.stringify(packMessage(message)), pending:needsRepair(message) })
        }
        source.verify()
        revision = db.commit(id, JSON.stringify(header), messages.length, messages.at(-1)?.role, rows, undefined, hash)
      }
      if (typeof revision !== 'string') throw Error('Missing migration revision')
      // Reopen independently and compare the decoded messages, not just row counts.
      await db.read(id, revision, messages.length, signal, {verify:record})
      signal.throwIfAborted()
      requireNoHistoryWriter(file)
      if (readdirSync(store).some(name => name.startsWith(id + '.json.') && name.endsWith('.tmp'))) throw Error('Possible writer')
      source.verify()
      if (current?.source !== verified) db.importState(id, hash, revision, verified)
      if (!moved) {
        if (stat(retiring)) throw Error('Conflicting retirement path')
        renameSync(path, retiring)
      }
      const actual = stat(retiring)
      if (!actual?.isFile() || actual.dev !== source.before.dev || actual.ino !== source.before.ino ||
          actual.nlink !== 1n || stat(path) || !source.bytes.equals(readFileSync(retiring))) throw Error('Source changed')
      unlinkSync(retiring)
      db.importState(id, verified, revision, null)
    } catch {
      if (signal.aborted) return
      blocked(id)
    }
  }
}
