// Synthetic data only; the JSON and segment writers are benchmark controls.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { legacyRecord } from '../../server/session-legacy.mjs'
import { packMessage, unpackMessage } from '../../server/session-message-codec.mjs'
import { createSessionStorage, type SessionRecord } from '../../server/session-storage.mjs'
import { createSessionResidency } from '../../server/session-residency.mjs'
import { createLiveSession } from '../../server/live-session.mjs'
import { createTranscriptView } from '../../server/session-transcript.mjs'
import { compactMessages } from '../../server/transcript-activity.mjs'
import { seedLongTranscripts } from './fixtures/long-transcripts.mts'

type Header = { metadata: Omit<SessionRecord, 'messages'>; count: number }
type Packed = ReturnType<typeof packMessage>
function header({ messages, ...metadata }: SessionRecord): Header {
  return { metadata, count: messages.length }
}
function decode({ metadata, count }: Header, rows: Packed[]): SessionRecord {
  assert.equal(rows.length, count)
  return { ...metadata, messages:compactMessages(rows.map(unpackMessage)) }
}
function write(path: string, data: string) {
  writeFileSync(path, data, { mode:0o600, flag:'wx' })
}


function segments(dir: string) {
  const size = 32
  type Manifest = Header & { files: string[] }
  const read = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8'))
  return {
    commit(record: SessionRecord, indices: number[], beforePublish?: () => void) {
      const path = join(dir, record.id + '.index')
      const files: string[] = existsSync(path) ? read(path).files : []
      for (const index of new Set(indices.map(i => Math.floor(i / size)))) {
        const rows = record.messages.slice(index * size, (index + 1) * size)
        files[index] = randomUUID()
        write(join(dir, files[index]), JSON.stringify(rows.map(packMessage)))
      }
      const tmp = join(dir, randomUUID())
      write(tmp, JSON.stringify({ ...header(record), files }))
      beforePublish?.()
      renameSync(tmp, path)
    },
    list(): Manifest[] {
      return readdirSync(dir).filter(name => name.endsWith('.index')).map(name => read(join(dir, name)))
    },
    load(item: Header) {
      assert.ok('files' in item && Array.isArray(item.files))
      return decode(item, item.files.flatMap(name => JSON.parse(readFileSync(join(dir, name), 'utf8'))))
    },
    close() {},
  }
}

function wchar() {
  return Number(/^wchar: (\d+)$/m.exec(readFileSync('/proc/self/io', 'utf8'))?.[1])
}
const elapsed = (start: number) => Number((performance.now() - start).toFixed(2))

function heapMiB() {
  global.gc?.()
  return process.memoryUsage().heapUsed / 1024 ** 2
}

async function measureWorkingSet(dir: string) {
  const records: SessionRecord[] = []
  const storage = createSessionStorage(dir, message => assert.fail(message))
  try {
    await storage.restore(new AbortController().signal, record => { records.push(record); return true })
    const sessions = new Map(records.map(record => [record.id,createLiveSession(record)]))
    const view = createTranscriptView()
    const cache = createSessionResidency(sessions,storage,view,() => false,new AbortController().signal)
    const start = heapMiB()
    const delta = () => Number((heapMiB() - start).toFixed(2))
    for (const record of records) await storage.load(record)
    const refs = records.map(record => new WeakRef(record.messages))
    await setImmediate()
    const loadedMiB = delta()
    const stream = performance.now()
    for (let i = 1; i <= 6; i++) for (const record of records) {
      if (i === 1) {
        record.queue = []
        record.messages.push({role:'assistant',text:''})
      }
      record.messages.at(-1)!.text += 'y'.repeat(750)
      storage.write(record)
    }
    const streamMs = elapsed(stream)
    for (const record of records) view.messages(record.messages,false)
    cache.trim()
    assert.deepEqual([...storage.residentIds()],records.slice(-2).map(row => row.id))
    await setImmediate()
    const twoIdleMiB = delta()
    for (const record of records.slice(-2)) assert.ok(storage.release(record))
    await setImmediate()
    const releasedMiB = delta()
    const retainedArrays = refs.filter(ref => ref.deref()).length
    for (const record of records) {
      await storage.load(record)
      assert.equal(record.messages.at(-1)?.text,'y'.repeat(4500))
    }
    console.log({ name:'reopened sqlite', loadedMiB, streamMs, twoIdleMiB, releasedMiB, retainedArrays })
  } finally { await storage.close() }
}

async function measureActive(dir: string, records: SessionRecord[]) {
  mkdirSync(dir)
  const storage = createSessionStorage(dir,message => assert.fail(message))
  const view = createTranscriptView()
  try {
    await storage.restore(new AbortController().signal, () => true)
    for (const record of records) {
      view.messages(record.messages,false)
      record.messages.push({role:'user',text:'continue'})
      storage.write(record)
    }
    const stream = () => {
      const start = performance.now(), before = wchar()
      for (let i = 1; i <= 6; i++) for (const record of records) {
        if (i === 1) record.messages.push({role:'assistant',text:''})
        record.messages.at(-1)!.text += 'x'.repeat(750)
        storage.write(record)
      }
      return {ms:elapsed(start),bytes:wchar()-before}
    }
    const mutable = stream()
    const shareMs = []
    for (const record of records) {
      record.messages.push({role:'user',text:'continue'})
      storage.write(record)
      const start = performance.now()
      const pending = storage.shareSettledHistory(record,view.transfer)
      const sync = elapsed(start)
      await pending
      shareMs.push({sync,total:elapsed(start)})
    }
    const shared = stream()
    for (const record of records) {
      const expected = record.messages
      assert.ok(storage.release(record))
      await storage.load(record)
      assert.deepEqual(record.messages,expected)
    }
    console.log({ name:'active sqlite', mutable, shareMs, shared })
  } finally { await storage.close() }
}

function jsonRecords(dir: string) {
  return readdirSync(dir).filter(name => name.endsWith('.json')).map(name => {
    const record = legacyRecord(readFileSync(join(dir,name)), name.slice(0,-5), 1, 2)
    record.messages = compactMessages(record.messages)
    return record
  })
}

async function measure(root: string, records: SessionRecord[], name: 'json' | 'segments' | 'sqlite') {
  const dir = join(root, name)
  mkdirSync(dir)
  const data = records.map(record => ({ ...record, messages:record.messages.slice() }))
  const files = segments(dir)
  const open = async (restored:SessionRecord[]) => {
    const storage = createSessionStorage(dir, message => assert.fail(message))
    await storage.restore(new AbortController().signal, record => { restored.push(record); return true })
    return storage
  }
  const storage = name === 'sqlite' ? await open([]) : undefined
  function commit(record: SessionRecord, indices: number[]) {
    if (storage) return storage.write(record)
    if (name === 'segments') return files.commit(record, indices)
    const path = join(dir,record.id + '.json')
    write(path + '.tmp',JSON.stringify({ ...record, messages:record.messages.map(packMessage) }))
    renameSync(path + '.tmp', path)
  }
  const start = performance.now()
  for (const record of data) commit(record, [...record.messages.keys()])
  const seedMs = elapsed(start), before = wchar(), stream = performance.now()
  for (let tick = 1; tick <= 6; tick++) {
    for (const record of data) {
      const index = record.messages.length - (tick === 1 ? 0 : 1)
      record.messages[index] = { role:'assistant', text:'x'.repeat(750 * tick) }
      record.updatedAt++
      commit(record, [index])
    }
  }
  const streamMs = elapsed(stream), streamBytes = wchar() - before
  const late = wchar()
  for (const record of data) {
    record.messages[1] = { ...record.messages[1], completedAt:123 }
    record.queue = [{ id:'queued', text:'not sent' }]
    commit(record, [1])
  }
  const lateBytes = wchar() - late
  await storage?.close()
  global.gc?.()
  const restart = performance.now()
  const restored = name === 'json' ? jsonRecords(dir) : []
  const reopened = name === 'sqlite' ? await open(restored) : undefined
  const items = name === 'segments' ? files.list() : []
  const listMs = elapsed(restart)
  assert.equal(restored.length + items.length, data.length)
  let firstMs = 0
  for (const [index, record] of data.entries()) {
    const load = performance.now()
    const row = restored.find(item => item.id === record.id) ?? files.load(items.find(item => item.metadata.id === record.id)!)
    await reopened?.load(row)
    if (!index) firstMs = elapsed(load)
    assert.deepEqual(row, record)
  }
  await reopened?.close()
  console.log({ name, seedMs, streamBytes, streamMs, lateBytes, listMs, firstMs })
}

const root = mkdtempSync(join(tmpdir(), 'direct-chat-storage-'))
try {
  const dir = join(root, 'direct-chat')
  mkdirSync(dir)
  await seedLongTranscripts(root, root)
  const data = jsonRecords(dir).filter(record => record.title?.endsWith('12000')).sort((a,b) => a.engine.localeCompare(b.engine))
  assert.equal(data.length, 3)
  for (const name of ['json','sqlite','segments'] as const) await measure(root, data, name)
  await measureWorkingSet(join(root, 'sqlite'))
  await measureActive(join(root, 'active'),data)
} finally { rmSync(root, { recursive:true, force:true }) }
