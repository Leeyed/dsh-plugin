import { codexRequestContext } from './codex-usage.mjs'
import { asMillis } from './native-history.mjs'
import { codexSessionTokens, metricCount, recentTranscript, turnMetrics } from './persisted-metrics.mjs'

const usageFields = [
  ['reasoningTokens', 'reasoning_output_tokens'], ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
  ['cacheReadTokens', 'cached_input_tokens'], ['cacheWriteTokens', 'cache_write_input_tokens'],
] as const
const emptyUsage = Object.fromEntries(usageFields.map(([, field]) => [field, 0]))

type Totals = Record<string, unknown>
type CountKey = typeof usageFields[number][0]
type Turn = { id?: string; started?: number; changed?: boolean; counts: Partial<Record<CountKey, number | null>>; window?: { contextUsed?: number; contextSize?: number } }
type Row = { type?: string; timestamp?: unknown; payload?: {
  type: string; model?: string; forked_from_id?: unknown; turn_id?: string; error?: unknown; duration_ms?: unknown; num_turns?: unknown
  info?: { total_token_usage?: Totals; last_token_usage?: Totals; model_context_window?: unknown }
} }

function recordUsage(turn: Turn, previous: Totals | undefined, current: Totals, last?: Totals) {
  for (const [field, key] of usageFields) {
    if (turn.counts[field] === null) continue
    const before = previous?.[key], after = current[key]
    const delta = metricCount(before) && metricCount(after) ? after - before : NaN
    if (!metricCount(delta) ||
        (delta !== 0 && delta !== last?.[key])) {
      turn.counts[field] = null
      continue
    }
    turn.counts[field] = (turn.counts[field] ?? 0) + delta
    turn.changed ||= delta > 0
  }
}

export async function metrics({ file }: { file: string }) {
  const rows: Row[] = await recentTranscript(file)
  const header = rows[0]
  let usage: Totals | undefined = header?.type === 'session_meta' && !header.payload?.forked_from_id ? emptyUsage : undefined
  let turn: Turn | undefined
  const completed = []
  for (const row of rows) {
    const event = row.type === 'event_msg' && row.payload
    if (!event) continue
    if (event.type === 'task_started' || event.type === 'turn_started') {
      if (turn && turn.id !== event.turn_id) completed.push(null)
      if (!turn || turn.id !== event.turn_id) turn = { id: event.turn_id, started: asMillis(row.timestamp), counts: {} }
    } else if (event.type === 'token_count' && event.info?.total_token_usage) {
      const current = event.info.total_token_usage
      if (turn) {
        recordUsage(turn, usage, current, event.info.last_token_usage)
        const used = event.info.last_token_usage?.total_tokens
        const size = event.info.model_context_window
        turn.window = {}
        if (metricCount(used)) turn.window.contextUsed = used
        if (metricCount(size) && size > 0) turn.window.contextSize = size
      }
      usage = current
    } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(event.type) && (!turn || turn.id === event.turn_id)) {
      if (event.error || event.type === 'turn_aborted') completed.push(null)
      else {
        const duration = event.duration_ms ?? ((asMillis(row.timestamp) ?? NaN) - (turn?.started ?? NaN))
        const counts = turn?.changed ? Object.fromEntries(Object.entries(turn.counts).filter(([, count]) => metricCount(count))) : {}
        completed.push({ metrics: turnMetrics({ ...counts, ...turn?.window }, duration) })
      }
      turn = undefined
    } else if (event.type === 'thread_rolled_back' && metricCount(event.num_turns) && event.num_turns > 0) {
      completed.length = Math.max(0, completed.length - event.num_turns)
    }
  }
  const latest = completed.findLast(Boolean)?.metrics
  const sessionTokens = usage !== emptyUsage ? codexSessionTokens(usage) : undefined
  return sessionTokens ? { ...latest, sessionTokens } : latest
}

export async function context({ file, model }: { file: string; model?: string }) {
  type Reading = ReturnType<typeof codexRequestContext<string>>
  const completed: Reading[] = []
  let active: { id?: string; reading?: Reading } | undefined, unscoped: Reading
  const rows: Row[] = await recentTranscript(file)
  for (const row of rows) {
    const event = row.payload
    if (row.type === 'turn_context' && typeof event?.model === 'string') model = event.model
    if (row.type !== 'event_msg' || !event) continue
    if (['task_started', 'turn_started'].includes(event.type)) {
      if (!active || active.id !== event.turn_id) active = { id: event.turn_id }
    } else if (event.type === 'token_count') {
      const reading = codexRequestContext(event.info, model)
      if (reading && active) active.reading = reading
      else if (reading) unscoped = reading
    } else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(event.type) && (!active || active.id === event.turn_id)) {
      completed.push(active ? active.reading : unscoped)
      active = unscoped = undefined
    } else if (event.type === 'thread_rolled_back' && metricCount(event.num_turns) && event.num_turns > 0) {
      completed.length = Math.max(0, completed.length - event.num_turns)
      active = unscoped = undefined
    }
  }
  return active?.reading ?? unscoped ?? completed.findLast(Boolean)
}
