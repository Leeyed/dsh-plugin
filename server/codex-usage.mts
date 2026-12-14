import { metricCount } from './persisted-metrics.mjs'

const fields = (value: unknown) =>
  value !== null && (typeof value === 'object' || typeof value === 'function')
    ? value as Record<string, unknown>
    : undefined

function period(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes < 1) return fallback
  if (minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes} min`
}

function datasetReset(seconds: unknown): number | undefined {
  if (typeof seconds !== 'number') return
  const time = seconds * 1000
  return Number.isSafeInteger(time) && time > 0 ? time : undefined
}

export function codexRateLimits(reply?: unknown) {
  const data = fields(reply)
  const buckets: [unknown, unknown][] = Object.entries(data?.rateLimitsByLimitId ?? {})
  const defaultId = fields(data?.rateLimits)?.limitId ?? 'codex'
  const limits = (buckets.length ? buckets : [[defaultId, data?.rateLimits]]).flatMap(([id, raw]) => {
    const item = fields(raw)
    const name = typeof item?.limitName === 'string' ? item.limitName.trim().slice(0, 100) : ''
    const poolId = typeof id === 'string' && id ? id : 'codex'
    const poolLabel = name || (poolId === 'codex' ? 'Codex' : poolId.slice(0, 100))
    const windows = [['Primary', item?.primary], ['Secondary', item?.secondary]] as const
    return windows.flatMap(([window, rawWindow]) => {
      if (!rawWindow || typeof rawWindow !== 'object') return []
      const windowData = fields(rawWindow)
      const percent = windowData?.usedPercent
      const usedPercent = typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? percent : undefined
      const resetsAt = datasetReset(windowData?.resetsAt)
      if (usedPercent === undefined && resetsAt === undefined) return []
      const windowLabel = period(windowData?.windowDurationMins, window)
      return [{ label: `${poolLabel} ${windowLabel}`, poolId, poolLabel, windowLabel, usedPercent, resetsAt }]
    })
  })
  const status = limits.length ? 'available' : 'unavailable'
  return { limits, status }
}

export function codexRequestContext<Model = string>(info?: unknown, model?: Model) {
  const data = fields(info)
  if (!data) return
  const last = fields(data.last ?? data.last_token_usage)
  const used = last?.totalTokens ?? last?.total_tokens
  const size = data.modelContextWindow ?? data.model_context_window
  const total = fields(data.total ?? data.total_token_usage)
  const validSize = metricCount(size) && size > 0 ? size : undefined
  if (validSize !== undefined && (total?.totalTokens ?? total?.total_tokens) === validSize &&
      (total?.inputTokens ?? total?.input_tokens) === 0 && (total?.outputTokens ?? total?.output_tokens) === 0) {
    // The CLI fills the context window synthetically on overflow.
    return { model, used: validSize, size: validSize }
  }
  const requestTokens = Object.fromEntries(Object.entries({
    input: last?.inputTokens ?? last?.input_tokens,
    output: last?.outputTokens ?? last?.output_tokens,
    cacheRead: last?.cachedInputTokens ?? last?.cached_input_tokens,
    cacheWrite: last?.cacheWriteInputTokens ?? last?.cache_write_input_tokens,
    reasoning: last?.reasoningOutputTokens ?? last?.reasoning_output_tokens,
  }).filter((pair): pair is [string, number] => metricCount(pair[1])))
  const validUsed = metricCount(used) ? used : undefined
  if (validUsed === undefined && validSize === undefined && !Object.keys(requestTokens).length) return
  return { source: 'lastRequest' as const, model, used: validUsed, size: validSize, requestTokens }
}
