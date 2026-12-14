import { setImmediate } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import type { StoredRow } from './session-database.mjs'
import { packMessage } from './session-message-codec.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'
import { isPendingToolStatus } from './transcript-activity.mjs'

export function needsRepair(message: SessionMessage) {
  return Boolean(message.tools?.some(tool => isPendingToolStatus(tool?.status)) || message.steps?.some(step =>
    step?.kind === 'question' ? step.question?.status === 'pending' : step?.kind === 'tool' && isPendingToolStatus(step.tool?.status)))
}

// Snapshot mutable JSON containers, sharing the immutable (often very large) strings.
function copy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(copy)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, copy(field)]))
}
const snapshotRow = (row: SessionMessage) => copy(row) as SessionMessage

// Freeze only decoded rows or private snapshots, never live adapter objects.
export function freezeHistory(value: unknown): void {
  if (!value || typeof value !== 'object') return
  for (const child of Object.values(value)) freezeHistory(child)
  Object.freeze(value)
}

const sameRow = (row: SessionMessage, saved: SessionMessage) => row === saved || isDeepStrictEqual(row, saved)
export function matchesHistory(rows: readonly SessionMessage[], messages: readonly SessionMessage[]) {
  return rows.every((row, i) => sameRow(row, messages[i]))
}

type Job = { timer?: NodeJS.Timeout; writing?: Promise<void> }
type Snapshot = { rows: SessionMessage[]; changes: StoredRow[] }
export type PreparedHistory = { commit(next: SessionRecord): boolean; discard(): void }
type Services = {
  previous(id: string): readonly SessionMessage[]
  commit(id: string, metadata: string, snapshot: Snapshot): void
  warn(message: string): void
}

function encode(pos: number, message: SessionMessage): StoredRow {
  return { pos, body:JSON.stringify(packMessage(message)), pending:needsRepair(message) }
}

export function createSessionCheckpoints({ previous, commit, warn }: Services) {
  const jobs = new Map<string, Job>()
  const writes = new Set<Promise<unknown>>()
  const preparing = new Map<string, symbol>()

  function capture(id: string, messages: SessionMessage[]) {
    const baseline = previous(id)
    const dirty: number[] = []
    const rows = messages.map((message, pos) => {
      if (sameRow(message, baseline[pos])) return baseline[pos]
      dirty.push(pos)
      return snapshotRow(message)
    })
    return { rows, dirty }
  }
  async function prepare(record: SessionRecord, current: () => boolean) {
    const { rows, dirty } = capture(record.id, record.messages)
    const changes: StoredRow[] = []
    await setImmediate()
    for (const [index, pos] of dirty.entries()) {
      if (index && index % 32 === 0) await setImmediate()
      if (!current()) return
      changes.push(encode(pos, rows[pos]))
    }
    if (current()) return { rows, changes }
  }
  function prepareHistory(record: SessionRecord) {
    const { id, messages } = record
    if (messages.length < 32 && messages.reduce((sum,row) => sum + (row.text?.length ?? 0), 0) < 256 * 1024) return
    const token = Symbol()
    preparing.set(id, token)
    const current = () => preparing.get(id) === token
    const discard = () => { if (current()) preparing.delete(id) }
    const writing = prepare(record, current).then((snapshot): PreparedHistory | undefined => {
      if (!snapshot) return
      return { discard, commit(next) {
        const { messages, ...metadata } = next
        const { rows, changes } = snapshot
        const added = messages.length - rows.length
        if (!current() || id !== next.id || (added !== 0 && added !== 1) ||
          !matchesHistory(rows, messages)) return false
        if (added) {
          const row = snapshotRow(messages[rows.length])
          changes.push(encode(rows.length, row))
          rows.push(row)
        }
        commit(id, JSON.stringify(metadata), snapshot)
        return true
      } }
    }).catch(error => { discard(); throw error }).finally(() => writes.delete(writing))
    writes.add(writing)
    return writing
  }
  function cancel(id: string) {
    preparing.delete(id)
    const job = jobs.get(id)
    clearTimeout(job?.timer)
    jobs.delete(id)
    return job?.writing
  }
  function write(record: SessionRecord, history?: PreparedHistory) {
    try { if (history?.commit(record)) return } finally { cancel(record.id) }
    const { messages, ...metadata } = record
    const { rows, dirty } = capture(record.id, messages)
    commit(record.id, JSON.stringify(metadata), { rows, changes:dirty.map(pos => encode(pos, rows[pos])) })
  }
  function schedule(id: string, read: () => SessionRecord | undefined) {
    preparing.delete(id)
    const job: Job = jobs.get(id) ?? {}
    if (job.timer) return
    jobs.set(id, job)
    const current = () => jobs.get(id) === job
    job.timer = setTimeout(() => {
      job.timer = undefined
      if (job.writing) return schedule(id, read)
      const run = async () => {
        const record = read()
        if (!record || record.id !== id) return
        const { messages:_, ...metadata } = record
        const header = JSON.stringify(metadata)
        const snapshot = await prepare(record, current)
        if (snapshot && current()) {
          preparing.delete(id)
          commit(id, header, snapshot)
        }
      }
      let failed = false
      const writing = run().catch(() => {
        failed = true
        warn('Could not save a Direct Chat checkpoint; kept the previous transaction')
      }).finally(() => {
        writes.delete(writing)
        job.writing = undefined
        if (current() && !job.timer && !failed) jobs.delete(id)
      })
      job.writing = writing
      writes.add(writing)
    }, 750)
  }
  return { write, schedule, cancel, prepareHistory, pending:(id: string) => jobs.has(id),
    preparing:(id: string) => preparing.has(id), drain:async () => { await Promise.all(writes) } }
}
