import { metricCount as isMetricCount, summedUsage } from '../server/persisted-metrics.mjs'
import type { EngineEvents } from './types.mjs'

type TurnUsage = EngineEvents['turn_usage']
type UsageInput = Partial<Record<'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens', unknown>>

export function tokenCounts(outputTokens: unknown, cacheReadTokens: unknown, cacheWriteTokens: unknown, inputTokens: unknown):
  Partial<Record<'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'inputTokens', number>> {
  return Object.fromEntries(Object.entries({ outputTokens, cacheReadTokens, cacheWriteTokens, inputTokens })
    .filter((entry): entry is [string, number] => isMetricCount(entry[1])))
}

export function turnUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }: UsageInput = {}, allowEmpty = false): TurnUsage | undefined {
  // Keep the original arithmetic coercion before validating the raw counts.
  const totalTokens = (inputTokens as number) + (outputTokens as number)
  const uncachedInputTokens = (inputTokens as number) - ((cacheReadTokens ?? 0) as number) - ((cacheWriteTokens ?? 0) as number)
  if (!isMetricCount(inputTokens) || !isMetricCount(outputTokens) || !isMetricCount(totalTokens) || !isMetricCount(uncachedInputTokens) ||
      !isMetricCount(cacheReadTokens ?? 0) || !isMetricCount(cacheWriteTokens ?? 0) || (!allowEmpty && totalTokens === 0)) return
  return { totalTokens, uncachedInputTokens, outputTokens,
    ...(isMetricCount(cacheReadTokens) ? { cacheReadTokens } : {}),
    ...(isMetricCount(cacheWriteTokens) ? { cacheWriteTokens } : {}),
    ...(isMetricCount(reasoningTokens) && reasoningTokens <= outputTokens ? { reasoningTokens } : {}),
  }
}

const turnFields = {
  totalTokens: 'totalTokens', uncachedInputTokens: 'uncachedInputTokens', outputTokens: 'outputTokens',
  cacheReadTokens: 'cacheReadTokens', cacheWriteTokens: 'cacheWriteTokens', reasoningTokens: 'reasoningTokens',
}

export function combinedTurnUsage(parts: readonly (TurnUsage | null | undefined)[]): TurnUsage | undefined {
  if (!parts.length || parts.some(part => !part)) return
  if (parts.length === 1) {
    const part = parts[0]!
    return part.totalTokens > 0 ? part : undefined
  }
  const usage: Partial<TurnUsage> = summedUsage(parts, turnFields)
  // For parts from turnUsage, a valid sum of totals bounds both required component sums.
  if (usage.totalTokens !== undefined && usage.totalTokens > 0) return usage as TurnUsage
}

const codexDeltaFields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'] as const
type CodexDeltaField = typeof codexDeltaFields[number]
type CodexUsageSnapshot = Record<Exclude<CodexDeltaField, 'cacheWriteTokens'>, number> & {
  cacheWriteTokens: number | null | undefined
  reasoningTokens: unknown
}

export interface CodexTurnCounter {
  invalid?: boolean
  counts?: Partial<Record<CodexDeltaField, number>> & { reasoningTokens?: number | null }
}

export const zeroCodexUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0 }

export function codexUsageSnapshot(raw: unknown): CodexUsageSnapshot | undefined {
  if (!raw) return
  const fields = raw as Record<string, unknown>
  const inputTokens = fields.input_tokens ?? fields.inputTokens
  const outputTokens = fields.output_tokens ?? fields.outputTokens
  const cacheReadTokens = fields.cached_input_tokens ?? fields.cachedInputTokens
  const cacheWriteTokens = fields.cache_write_input_tokens ?? fields.cacheWriteInputTokens
  const reasoningTokens = fields.reasoning_output_tokens ?? fields.reasoningOutputTokens
  const totalTokens = fields.total_tokens ?? fields.totalTokens
  if (!isMetricCount(inputTokens) || !isMetricCount(outputTokens) || !isMetricCount(totalTokens) || !isMetricCount(cacheReadTokens) ||
      (cacheWriteTokens != null && !isMetricCount(cacheWriteTokens)) || totalTokens !== inputTokens + outputTokens ||
      cacheReadTokens + (cacheWriteTokens ?? 0) > inputTokens) return
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, totalTokens }
}

// Session totals may be replayed or replaced by a synthetic context-window count.
// Only accept advances that agree with the independently reported last request.
export function recordCodexTurnUsage(turn: CodexTurnCounter, previous: CodexUsageSnapshot | null | undefined,
  current: CodexUsageSnapshot | null | undefined, last: CodexUsageSnapshot | null | undefined): void {
  if (!current || !previous) { turn.invalid = true; return }
  const delta = (key: CodexDeltaField) => (current[key] ?? 0) - (previous[key] ?? 0)
  if (codexDeltaFields.every(key => delta(key) === 0)) return
  if (!last || codexDeltaFields.some(key => !isMetricCount(delta(key)) || delta(key) !== (last[key] ?? 0))) {
    turn.invalid = true
    return
  }
  const counts = turn.counts ??= {}
  for (const key of codexDeltaFields) {
    if (current[key] !== undefined) counts[key] = (counts[key] ?? 0) + delta(key)
  }
  // Null coerces to zero here, while a missing reasoning count yields NaN.
  const reasoning = (current.reasoningTokens as number) - (previous.reasoningTokens as number)
  if (counts.reasoningTokens !== null) {
    counts.reasoningTokens = isMetricCount(reasoning) && reasoning <= delta('outputTokens') && reasoning === last.reasoningTokens
      ? (counts.reasoningTokens ?? 0) + reasoning : null
  }
}
