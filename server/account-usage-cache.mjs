import { createHash } from 'node:crypto'

export function excludesSubscriptionQuota(engine, provider, env) {
  if (engine === 'codex') return Boolean((provider && provider !== 'openai') || env.OPENAI_API_KEY || env.CODEX_API_KEY || env.CODEX_ACCESS_TOKEN)
  if (engine !== 'claude') return false
  return Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_API_KEY_FILE_DESCRIPTOR || env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR) ||
    ['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(key => /^(?:true|1)$/i.test(env[key]))
}

const freshFor = 30_000
const retryAfter = 30_000

export function deepSeekBalanceCacheKey(apiKey) {
  return 'deepseek-balance:' + createHash('sha256').update(apiKey).digest('hex')
}

function currencyBalance(row) {
  const amount = value => typeof value === 'string' && /^-?\d{1,24}(?:\.\d{1,12})?$/.test(value) ? value : undefined
  if (typeof row?.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)) return
  const total = amount(row.total)
  if (total === undefined) return
  const granted = amount(row.granted)
  const toppedUp = amount(row.toppedUp)
  return { currency: row.currency, total, ...(granted !== undefined ? { granted } : {}), ...(toppedUp !== undefined ? { toppedUp } : {}) }
}

function sanitizeBalance(value) {
  if (typeof value?.available !== 'boolean' || !Array.isArray(value.currencies)) return
  const currencies = value.currencies.map(currencyBalance)
  if (currencies.some(row => !row) || (value.available && !currencies.length) ||
      new Set(currencies.map(row => row.currency)).size !== currencies.length) return
  return { available: value.available, currencies }
}

export async function queryDeepSeekBalance(apiKey, signal) {
  const timeout = AbortSignal.timeout(8_000)
  const response = await fetch('https://api.deepseek.com/user/balance', {
    method: 'GET', redirect: 'error',
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error('Could not read DeepSeek balance')
  }
  const data = await response.json()
  const balance = sanitizeBalance({ available: data?.is_available, currencies: Array.isArray(data?.balance_infos)
    ? data.balance_infos.map(row => ({ currency: row?.currency, total: row?.total_balance,
        granted: row?.granted_balance, toppedUp: row?.topped_up_balance })) : undefined })
  if (!balance) throw new Error('DeepSeek returned an invalid balance')
  return { balance }
}

function sanitizeLimits(value) {
  const label = text => typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined : undefined
  if (!Array.isArray(value?.limits)) return []
  return value.limits.flatMap(row => {
    const name = label(row?.label)
    const usedPercent = Number.isFinite(row?.usedPercent) && row.usedPercent >= 0 ? row.usedPercent : undefined
    const resetsAt = Number.isSafeInteger(row?.resetsAt) && row.resetsAt > 0 ? row.resetsAt : undefined
    if (!name || (usedPercent === undefined && resetsAt === undefined)) return []
    return [{ label: name, poolId: label(row.poolId), poolLabel: label(row.poolLabel), windowLabel: label(row.windowLabel), usedPercent, resetsAt }]
  })
}

export function createAccountUsageCache(now = Date.now) {
  const entries = new Map()
  return async function read(account, { cachedOnly, force, readLocal, query, kind }) {
    let entry = entries.get(account)
    if (!entry) {
      entry = { limits: [], observedAt: null, failedAt: null, checkedLocalAt: null }
      entries.set(account, entry)
    }
    const store = (value, fromDisk) => {
      const limits = sanitizeLimits(value)
      const balance = kind === 'balance' ? sanitizeBalance(value?.balance) : undefined
      const time = value?.observedAt
      const stamped = Number.isSafeInteger(time) && time > 0 && time <= now()
      if ((!limits.length && !balance) || (fromDisk && !stamped)) return false
      const observedAt = stamped ? time : now()
      if (fromDisk && entry.observedAt !== null && observedAt <= entry.observedAt) return false
      if (entry.observedAt === null || observedAt >= entry.observedAt) {
        Object.assign(entry, { limits, balance, observedAt, failedAt: null })
      }
      return true
    }
    const snapshot = () => {
      const available = entry.observedAt !== null
      const expiredWindow = entry.limits.some(row => row.resetsAt > entry.observedAt && row.resetsAt <= now())
      return { limits: entry.limits, status: available ? 'available' : 'unavailable',
        observedAt: entry.observedAt, stale: available && (entry.failedAt !== null || now() - entry.observedAt >= freshFor || expiredWindow),
        refreshing: Boolean(entry.pending), refreshFailed: entry.failedAt !== null,
        ...(kind === 'balance' ? { kind, ...(entry.balance ? { balance: entry.balance } : {}) } : {}) }
    }
    if (readLocal && !entry.pending && (entry.observedAt === null || snapshot().stale)) {
      if (!entry.local && (entry.checkedLocalAt === null || now() - entry.checkedLocalAt >= retryAfter)) {
        entry.checkedLocalAt = now()
        entry.local = Promise.resolve().then(readLocal).then(value => store(value, true)).catch(() => {}).finally(() => { entry.local = null })
      }
      if (entry.local) await entry.local
    }
    const current = snapshot()
    if (cachedOnly) return current
    if (!force && ((current.status === 'available' && !current.stale) ||
        (entry.failedAt !== null && now() - entry.failedAt < retryAfter))) return current
    if (!entry.pending) {
      entry.pending = Promise.resolve().then(query).then(value => {
        entry.failedAt = store(value, false) ? null : now()
      }).catch(() => { entry.failedAt = now() }).finally(() => { entry.pending = null })
    }
    if (force || entry.observedAt === null) await entry.pending
    return snapshot()
  }
}
