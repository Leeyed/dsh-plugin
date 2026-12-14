import { metricCount } from './persisted-metrics.mjs'

type Fields = Record<string, unknown>
type Limit = {label: string; poolId: string; poolLabel: string; windowLabel: string; usedPercent?: number; resetsAt?: number}
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object'

const rateWindows = [
  ['five_hour', '5-hour window', 'subscription', 'Claude', '5h'],
  ['seven_day', '7-day window', 'subscription', 'Claude', '7d'],
  ['seven_day_oauth_apps', 'OAuth apps · 7 days', 'oauth-apps', 'OAuth apps', '7d'],
  ['seven_day_opus', 'Opus · 7 days', 'model:Opus', 'Opus', '7d'],
  ['seven_day_sonnet', 'Sonnet · 7 days', 'model:Sonnet', 'Sonnet', '7d'],
] as const

export function claudeAccountUsage(result: unknown): {limits: Limit[]; status: 'available'|'unavailable'} {
  const limits: Limit[] = []
  if (!fields(result) || result.rate_limits_available !== true || !fields(result.rate_limits)) return { limits, status: 'unavailable' }
  const rateLimits = result.rate_limits
  function add(value: unknown, label: string, poolId: string, poolLabel: string, windowLabel: string) {
    if (!fields(value) || limits.some(item => item.poolId === poolId && item.windowLabel === windowLabel)) return
    const { utilization } = value
    const limit: Limit = { label, poolId, poolLabel, windowLabel }
    if (typeof utilization === 'number' && Number.isFinite(utilization) && utilization >= 0 && utilization <= 100) limit.usedPercent = utilization
    const resetsAt = typeof value.resets_at === 'string' ? Date.parse(value.resets_at) : NaN
    if (Number.isFinite(resetsAt) && resetsAt > 0) limit.resetsAt = resetsAt
    if (limit.usedPercent !== undefined || limit.resetsAt !== undefined) limits.push(limit)
  }
  for (const [key, label, poolId, poolLabel, windowLabel] of rateWindows) add(rateLimits[key], label, poolId, poolLabel, windowLabel)
  for (const model of Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : []) {
    const name = typeof model?.display_name === 'string' ? model.display_name.trim() : ''
    if (name) add(model, `${name} · 7 days`, `model:${name}`, name, '7d')
  }
  return { limits, status: limits.length ? 'available' : 'unavailable' }
}

export function claudeCachedAccountUsage(config: unknown, now = Date.now()) {
  if (!fields(config) || !fields(config.cachedUsageUtilization) || !fields(config.oauthAccount)) return
  const cached = config.cachedUsageUtilization
  const accountUuid = config.oauthAccount.accountUuid
  const observedAt = cached.fetchedAtMs
  // Claude Code accepts the saved observation for at most an hour, for its active account only.
  if (typeof accountUuid !== 'string' || !accountUuid || cached?.accountUuid !== accountUuid ||
      typeof observedAt !== 'number' || !Number.isSafeInteger(observedAt) || observedAt <= 0 || observedAt > now || now - observedAt > 60 * 60_000) return
  const report = claudeAccountUsage({ rate_limits_available: true, rate_limits: cached.utilization })
  const limits = report.limits.filter(limit => limit.resetsAt === undefined || limit.resetsAt > now)
  if (limits.length) return { status: 'available', limits, observedAt }
}

export function claudeContextSummary(result: unknown) {
  if (!fields(result)) return
  const categories: {name: string; tokens: number}[] = []
  for (const row of Array.isArray(result.categories) ? result.categories : []) {
    if (fields(row) && row.kind === 'used' && typeof row.name === 'string' && row.name.trim() && metricCount(row.tokens)) {
      categories.push({ name: row.name, tokens: row.tokens })
    }
  }
  const used = result.totalTokens
  const size = result.rawMaxTokens ?? result.maxTokens
  if (!categories.length && !metricCount(used) && !(metricCount(size) && size > 0)) return
  return { source: 'native', categories, ...(typeof result.model === 'string' && result.model ? { model: result.model } : {}),
    ...(metricCount(used) ? { used } : {}), ...(metricCount(size) && size > 0 ? { size } : {}) }
}
