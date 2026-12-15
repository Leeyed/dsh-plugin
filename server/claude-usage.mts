import { metricCount, totalInput } from './persisted-metrics.mjs'

const fields = (value: unknown) => value && typeof value === 'object' ? value as Record<string,unknown> : undefined

export function claudeInput(raw: unknown): number | undefined {
  const usage = fields(raw)
  return totalInput(usage?.input_tokens, usage?.cache_read_input_tokens ?? 0, usage?.cache_creation_input_tokens ?? 0)
}

export function claudeContextUsed(usage: unknown) {
  // A completed request with no input (even cached) has no usable prompt reading.
  const input = claudeInput(usage)
  if (input === 0) return
  const used = totalInput(input, fields(usage)?.output_tokens)
  return metricCount(used) ? used : undefined
}

export function claudeRequestContext(message: Record<string,unknown> | undefined, size?: number) {
  const usage = fields(message?.usage)
  const used = claudeContextUsed(usage)
  const requestTokens = Object.fromEntries(Object.entries({
    input: claudeInput(usage), output: usage?.output_tokens,
    cacheRead: usage?.cache_read_input_tokens, cacheWrite: usage?.cache_creation_input_tokens,
    reasoning: fields(usage?.output_tokens_details)?.thinking_tokens,
  }).filter((pair): pair is [string,number] => metricCount(pair[1])))
  if (used === undefined && !Object.keys(requestTokens).length && size === undefined) return
  return { source: 'lastRequest' as const, model: message?.model, used, size, requestTokens }
}

export function claudeContextSize(modelUsage: unknown, model?: string) {
  const entries = Object.entries(fields(modelUsage) ?? {})
  const byModel = entries.find(([id]) => id === model)?.[1]
  const canonical = model && entries.filter(([, usage]) => fields(usage)?.canonicalModel === model)
  const matched = byModel ?? (canonical?.length === 1 ? canonical[0][1] : undefined)
  const size = fields(matched ?? (!model && entries.length === 1 ? entries[0][1] : undefined))?.contextWindow
  return metricCount(size) && size > 0 ? size : undefined
}
