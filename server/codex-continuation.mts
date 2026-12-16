import { messages, parseCodexTranscript, type CodexTotals } from './codex-transcript.mjs'
import { continuationFile, type NativeCursor } from './native-continuation.mjs'
import { transcriptLines } from './native-history.mjs'
import { compareNativeHistory } from './native-merge.mjs'
import type { SessionMessage } from './session-storage.mjs'

const totals = new WeakMap<NativeCursor, CodexTotals | undefined>()

export async function readCodexContinuation(entry: { file: string; remoteId: string }, web: readonly SessionMessage[], cursor?: NativeCursor) {
  const { file, remoteId } = entry
  const source = await continuationFile(file, remoteId, web, cursor && totals.has(cursor) ? cursor : undefined)
  const resume = source?.resume
  let started = false, fallback = false, complete = false
  async function* lines() {
    for await (const row of transcriptLines(file, resume?.bytes, source?.observe)) {
      const event = row.type === 'event_msg' ? (row.payload as {type?: unknown} | undefined)?.type : undefined
      if (event === 'task_started' || event === 'turn_started') started = true
      if (resume && (event === 'thread_rolled_back' || row.type === 'session_meta' || row.type === 'message' ||
          (!started && event !== 'thread_settings_applied'))) {
        fallback = true
        return
      }
      if (event !== 'thread_settings_applied') complete = event === 'task_complete' || event === 'turn_complete'
      yield row
    }
  }
  const usage = { totals: resume && totals.get(resume) }
  const rows = await parseCodexTranscript(lines(), usage)
  if (fallback || (resume && !rows.length)) return { rows: await messages(entry), start: 0, fileBacked: true }
  const start = resume?.count ?? 0
  const last = rows.at(-1)
  // Only completed turns with a confirmed final question and reply can anchor a later read.
  function checkpoint(saved: readonly SessionMessage[]) {
    if (!source || !complete || last?.role !== 'assistant' || !last.completedAt || !last.text) return
    const a = saved.findLastIndex(m => m.role === 'user'), b = rows.findLastIndex(m => m.role === 'user')
    if (a < start || b < 0 || saved[a].attachments?.length ||
        !(Math.abs((saved[a].timestamp ?? NaN) - (rows[b].timestamp ?? NaN)) <= 2000)) return
    if (compareNativeHistory(saved.slice(a), rows.slice(b), { exact: true }).status !== 'current') return
    const position = source.checkpoint(saved)
    if (position) totals.set(position, usage.totals)
    return position
  }
  return { rows, start, checkpoint, fileBacked: true }
}
