import type { EngineEmit, EngineUsage } from '../engines/types.mjs'
import { tokenCounts, turnUsage } from '../engines/turn-usage.mjs'
import { claudeContextSummary } from './claude-native.mjs'
import { claudeContextSize, claudeInput, claudeRequestContext } from './claude-usage.mjs'

type Result = {
  subtype?: unknown; is_error?: unknown; modelUsage?: unknown
  usage?: { output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; output_tokens_details?: { thinking_tokens?: unknown } }
}

export function claudeLiveUsage(readSummary: () => Promise<unknown>, emit: EngineEmit<'update' | 'usage' | 'turn_usage'>) {
  let generation = 0, summaryEnabled = false
  let cache: { generation: number; work: Promise<ReturnType<typeof claudeContextSummary>> } | undefined
  let lastRequest: ReturnType<typeof claudeRequestContext>

  function enableSummary(version: string) {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:$|[+ -])/.exec(version)
    if (!match) return
    const [, major, minor, patch] = match.map(Number)
    // Older builds can ignore summary and make paid token-count requests.
    summaryEnabled = major > 2 || (major === 2 && (minor > 1 || (minor === 1 && patch >= 316)))
  }

  async function nativeContext() {
    if (!summaryEnabled) return
    if (cache?.generation !== generation) cache = { generation, work: readSummary().then(claudeContextSummary).catch(() => undefined) }
    const cached = cache
    const result = await cached.work
    if (!result && cache === cached) cache = undefined
    if (cached.generation === generation) return result
  }

  function publishContext(used?: number, size?: number) {
    if (used !== undefined || size !== undefined) emit('update', { update: { sessionUpdate: 'usage_update', used, size } })
  }

  async function refreshContext(used?: number, size?: number) {
    const result = await nativeContext()
    if (result) publishContext(used ?? result.used, size ?? result.size)
  }

  function finish(message: Result, cancelled?: boolean, request?: Record<string, unknown> & { model?: string }) {
    const usage = message.usage
    const counts: EngineUsage = tokenCounts(usage?.output_tokens, usage?.cache_read_input_tokens, usage?.cache_creation_input_tokens, claudeInput(usage))
    if (!cancelled && message.subtype === 'success' && !message.is_error) {
      const footer = turnUsage({ ...counts, reasoningTokens: usage?.output_tokens_details?.thinking_tokens })
      if (footer) emit('turn_usage', footer)
      const size = claudeContextSize(message.modelUsage, request?.model)
      const report = claudeRequestContext(request, size)
      lastRequest = report ?? lastRequest
      const used = report?.used
      if (used !== undefined) counts.contextUsed = used
      if (size !== undefined) counts.contextSize = size
      publishContext(used, size)
      if (summaryEnabled && (used === undefined || size === undefined)) void refreshContext(used, size)
    }
    if (Object.keys(counts).length) emit('usage', counts)
  }

  return { enableSummary, invalidate() { generation++ }, context: async () => await nativeContext() ?? lastRequest, finish }
}
