import type { EngineEmit } from '../engines/types.mjs'
import {
  codexUsageSnapshot, combinedTurnUsage, recordCodexTurnUsage, tokenCounts, turnUsage, zeroCodexUsage,
  type CodexTurnCounter,
} from '../engines/turn-usage.mjs'
import type { CliTurn } from './cli-turn-session.mjs'
import { codexRequestContext } from './codex-usage.mjs'
import { codexSessionTokens, metricCount } from './persisted-metrics.mjs'

interface UsageTurn extends Pick<CliTurn, 'finished' | 'cancelled' | 'usage'> {
  id?: string
  awaitingPlanDecision?: boolean
  footerCounter?: CodexTurnCounter
  footerSegments?: ReturnType<typeof turnUsage>[]
}

type Total = { totalTokens?: number; reasoningOutputTokens?: unknown; outputTokens?: unknown; cachedInputTokens?: unknown; cacheWriteInputTokens?: unknown; inputTokens?: unknown }
const keys = ['outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'inputTokens', 'reasoningTokens'] as const
type Baseline = { counts: Partial<Record<typeof keys[number], number>>; totalTokens?: number }

export function codexLiveUsage(continuing: boolean, emit: EngineEmit<'update' | 'usage' | 'turn_usage'>) {
  let context: ReturnType<typeof codexRequestContext<string>>
  let previous: Baseline | undefined = continuing ? undefined : { counts: zeroCodexUsage, totalTokens: 0 }
  let footerTotals: ReturnType<typeof codexUsageSnapshot> = continuing ? undefined : zeroCodexUsage

  function observe(info: { total?: Total; last?: unknown } | undefined, model: string, turnId: unknown, turn?: UsageTurn) {
    const report = codexRequestContext(info, model)
    if (report) {
      context = report
      const { used, size } = report
      if (used !== undefined || size !== undefined) emit('update', { update: {
        sessionUpdate: 'usage_update', ...(used !== undefined && { used }), ...(size !== undefined && { size }),
      } })
    }
    const total = info?.total
    if (!total) return
    const matching = turn && !turn.finished && turnId && turnId === turn.id ? turn : undefined
    const snapshot = codexUsageSnapshot(total)
    if (matching && !matching.cancelled && !matching.awaitingPlanDecision) {
      recordCodexTurnUsage(matching.footerCounter ??= {}, footerTotals, snapshot, codexUsageSnapshot(info.last))
    }
    footerTotals = snapshot

    const counts: Baseline['counts'] = tokenCounts(total.outputTokens, total.cachedInputTokens, total.cacheWriteInputTokens, total.inputTokens)
    const reasoning = total.reasoningOutputTokens
    if (metricCount(reasoning)) counts.reasoningTokens = reasoning
    if (matching) {
      const sessionTokens = codexSessionTokens(total)
      if (sessionTokens) matching.usage.sessionTokens = sessionTokens
      if (previous) {
        const before = previous
        const differences = keys.flatMap(key => counts[key] === undefined ? [] : [[key, counts[key] - (before.counts[key] ?? NaN)] as const])
        if (differences.some(([, n]) => n > 0) || (total.totalTokens !== undefined && before.totalTokens !== undefined && total.totalTokens > before.totalTokens)) {
          for (const [key, n] of differences) if (n >= 0) matching.usage[key] = (matching.usage[key] ?? 0) + n
        }
      }
    }
    // Replay and unmatched-turn events still establish the next delta's baseline.
    previous = { counts, totalTokens: total.totalTokens }
  }

  function flush(turn: UsageTurn) {
    if (!Object.keys(turn.usage).length) return
    emit('usage', turn.usage)
    turn.usage = {}
  }

  function finishSegment(turn: UsageTurn, failed: boolean) {
    const counter = turn.footerCounter
    const segments = turn.footerSegments ??= []
    segments.push(!failed && !counter?.invalid ? turnUsage(counter?.counts) : undefined)
    turn.footerCounter = undefined
  }

  function publishFooter(turn: UsageTurn) {
    const usage = combinedTurnUsage(turn.footerSegments ?? [])
    if (usage) emit('turn_usage', usage)
  }

  return { context: () => context, observe, flush, finishSegment, publishFooter }
}
