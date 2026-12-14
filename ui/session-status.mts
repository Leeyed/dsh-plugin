import type { EngineEvents, EngineUsage } from '../engines/types.mjs'

type Metrics = EngineUsage & { contextEstimated?: boolean; turnMs?: number; tps?: number }
export type AccountLimit = { poolId?: string; windowLabel?: string; usedPercent?: number; resetsAt?: number } & (
  { label: string; poolLabel?: string } | { label?: string; poolLabel: string }
)
type AccountGroup<T> = { key: string; name: string | undefined; windows: T[] }
type AccountWindow = { remaining: number; pool: string | undefined; window: string | undefined }
type TranscriptMessage = { role: string; text?: string; phase?: string | null; tools?: readonly unknown[] }

const tokenCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
const measurement = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
const positiveCount = (value: number | undefined) => tokenCount(value) || undefined

export function contextPercent(used?: number, size?: number) {
  if (used === undefined || size === undefined || !Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) return
  const percent = 100 * used / size
  return percent < 1 ? percent : Math.min(100, Math.round(percent))
}

export function sessionStatus(metrics?: Metrics, usage?: { used?: number; size?: number }, engine?: string,
  capabilities?: { cacheWriteOptional?: boolean }) {
  const input = tokenCount(metrics?.inputTokens)
  const output = tokenCount(metrics?.outputTokens)
  const cacheRead = tokenCount(metrics?.cacheReadTokens)
  const cacheWrite = tokenCount(metrics?.cacheWriteTokens)
  const reasoning = tokenCount(metrics?.reasoningTokens)
  const reportedUsed = tokenCount(usage?.used)
  const used = reportedUsed ?? tokenCount(metrics?.contextUsed)
  const size = positiveCount(usage?.size) ?? positiveCount(metrics?.contextSize)
  const percent = contextPercent(used, size)
  const context = used !== undefined || size !== undefined
    ? { used, size, percent, estimated: used !== undefined && reportedUsed === undefined && metrics?.contextEstimated === true }
    : undefined
  const cacheHit = input !== undefined && input > 0 && cacheRead !== undefined && cacheRead <= input ? cacheRead / input : undefined
  const cacheWriteOptional = capabilities?.cacheWriteOptional ?? engine === 'codex'
  const write = cacheWrite ?? (cacheWriteOptional ? 0 : undefined)
  const cached = cacheRead !== undefined && write !== undefined ? cacheRead + write : undefined
  return {
    input, output, cacheRead, cacheWrite, context, cacheHit,
    reasoning: reasoning !== undefined && output !== undefined && reasoning > output ? undefined : reasoning,
    uncachedInput: input !== undefined && cached !== undefined ? tokenCount(input - cached) : undefined,
    turnMs: measurement(metrics?.turnMs),
    tps: measurement(metrics?.tps),
    total: input !== undefined && output !== undefined ? tokenCount(input + output) : undefined,
  }
}

export function turnTokenUsage(status: ReturnType<typeof sessionStatus>): EngineEvents['turn_usage'] | undefined {
  if (status.uncachedInput === undefined || status.output === undefined || status.total === undefined) return
  return {
    uncachedInputTokens: status.uncachedInput,
    outputTokens: status.output,
    totalTokens: status.total,
    cacheReadTokens: status.cacheRead,
    cacheWriteTokens: status.cacheWrite,
    reasoningTokens: status.reasoning,
  }
}

export function accountLimitGroups<T extends AccountLimit>(limits: readonly T[]) {
  const groups: AccountGroup<T>[] = []
  const pools = new Map<string, AccountGroup<T>>()
  for (const [index, limit] of limits.entries()) {
    let group = limit.poolId ? pools.get(limit.poolId) : undefined
    if (!group) {
      group = {
        key: limit.poolId ? `pool:${limit.poolId}` : `row:${index}`,
        name: limit.poolLabel || limit.label,
        windows: [],
      }
      if (limit.poolId) pools.set(limit.poolId, group)
      groups.push(group)
    }
    group.windows.push(limit)
  }
  return groups
}

export function accountRemainingPercent(used: number | undefined) {
  return used !== undefined && Number.isFinite(used) && used >= 0 ? Math.round((100 - Math.min(100, used)) * 10) / 10 : undefined
}

function modelKey(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : ''
}

export function modelAccountWindows(engine: string, model?: string, displayName?: string, limits: readonly AccountLimit[] = []) {
  const id = modelKey(model)
  if (!id) return []
  const names = [id, modelKey(displayName)].filter(Boolean)
  const pools = accountLimitGroups(limits)
  const exact = pools.filter(pool => names.includes(modelKey(pool.name)) ||
    (engine === 'codex' && names.includes(modelKey(pool.windows[0]?.poolId))))
  let applicable = exact
  if (engine === 'agy' && !exact.length && !id.includes('orchestrator')) {
    const family = /^gemini /.test(id) ? 'gemini models' :
      /^(claude|gpt) /.test(id) ? 'claude and gpt models' : undefined
    applicable = pools.filter(pool => family && modelKey(pool.name) === family)
  } else if (engine === 'claude') {
    applicable = pools.filter(pool => {
      const poolId = pool.windows[0]?.poolId
      if (poolId === 'subscription') return true
      if (!poolId?.startsWith('model:')) return false
      const key = modelKey(pool.name)
      return exact.includes(pool) || (['opus','sonnet','haiku'].includes(key) && names.some(name => name.split(' ').includes(key)))
    })
  }
  if (engine !== 'claude' && applicable.length !== 1) return []
  const windows: AccountWindow[] = []
  for (const pool of applicable) {
    for (const row of pool.windows) {
      const remaining = accountRemainingPercent(row.usedPercent)
      if (remaining !== undefined) {
        windows.push({ remaining, pool: pool.name, window: row.windowLabel })
      }
    }
  }
  return windows
}

export function modelAccountWindow(engine: string, model?: string, displayName?: string, limits: readonly AccountLimit[] = []) {
  let tightest: AccountWindow | undefined
  for (const row of modelAccountWindows(engine, model, displayName, limits)) {
    if (!tightest || row.remaining < tightest.remaining) tightest = row
  }
  return tightest
}

export function transcriptCounts(messages: readonly TranscriptMessage[] | null = []) {
  const counts = { turns: 0, replies: 0, commentary: 0, tools: 0 }
  for (const message of messages ?? []) {
    if (message.role === 'user') counts.turns++
    if (message.role !== 'assistant') continue
    if (message.text?.trim()) {
      if (message.phase === 'commentary') counts.commentary++
      else counts.replies++
    }
    counts.tools += message.tools?.length ?? 0
  }
  return counts
}
