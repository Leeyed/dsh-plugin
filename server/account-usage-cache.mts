import { sanitizeBalance } from './deepseek-balance.mjs'

const freshFor = 30_000
const retryAfter = 30_000

function label(text: unknown) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined : undefined
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function sanitizeLimits(limits: unknown) {
  if (!Array.isArray(limits)) return []
  return limits.flatMap((row: unknown) => {
    if (!row || typeof row !== 'object' || !('label' in row)) return []
    const name = label(row.label)
    const percent = 'usedPercent' in row ? row.usedPercent : undefined
    const usedPercent = typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 ? percent : undefined
    const resetsAt = 'resetsAt' in row && timestamp(row.resetsAt) ? row.resetsAt : undefined
    if (!name || (usedPercent === undefined && resetsAt === undefined)) return []
    return [{ label: name, poolId: label('poolId' in row && row.poolId), poolLabel: label('poolLabel' in row && row.poolLabel),
      windowLabel: label('windowLabel' in row && row.windowLabel), usedPercent, resetsAt }]
  })
}

type Entry = {
  limits: ReturnType<typeof sanitizeLimits>
  balance?: ReturnType<typeof sanitizeBalance>
  observedAt: number | null
  failedAt: number | null
  checkedLocalAt: number | null
  local?: Promise<void>
  pending?: Promise<void>
}
type ReadOptions = {
  cachedOnly?: boolean; force?: boolean; kind?: 'balance'
  readLocal?(): unknown
  query(): unknown
}

export function createAccountUsageCache(now = Date.now) {
  const entries = new Map<string, Entry>()
  return async function read(account: string, { cachedOnly, force, readLocal, query, kind }: ReadOptions) {
    let entry = entries.get(account)
    if (!entry) {
      entry = { limits: [], observedAt: null, failedAt: null, checkedLocalAt: null }
      entries.set(account, entry)
    }
    const store = (value: unknown, fromDisk: boolean) => {
      if (!value || typeof value !== 'object') return false
      const limits = sanitizeLimits('limits' in value ? value.limits : undefined)
      const balance = kind === 'balance' && 'balance' in value ? sanitizeBalance(value.balance) : undefined
      const time = 'observedAt' in value ? value.observedAt : undefined
      const stamped = timestamp(time) && time <= now()
      if ((!limits.length && !balance) || (fromDisk && !stamped)) return false
      const observedAt = stamped ? time : now()
      if (fromDisk && entry.observedAt !== null && observedAt <= entry.observedAt) return false
      if (entry.observedAt === null || observedAt >= entry.observedAt) {
        Object.assign(entry, { limits, balance, observedAt, failedAt: null })
      }
      return true
    }
    const snapshot = () => {
      const { observedAt } = entry
      const available = observedAt !== null
      const expiredWindow = available && entry.limits.some(({ resetsAt }) => resetsAt !== undefined && resetsAt > observedAt && resetsAt <= now())
      return { limits: entry.limits, status: available ? 'available' : 'unavailable',
        observedAt, stale: available && (entry.failedAt !== null || now() - observedAt >= freshFor || expiredWindow),
        refreshing: Boolean(entry.pending), refreshFailed: entry.failedAt !== null,
        ...(kind === 'balance' ? { kind, ...(entry.balance ? { balance: entry.balance } : {}) } : {}) }
    }
    if (readLocal && !entry.pending && (entry.observedAt === null || snapshot().stale)) {
      if (!entry.local && (entry.checkedLocalAt === null || now() - entry.checkedLocalAt >= retryAfter)) {
        entry.checkedLocalAt = now()
        entry.local = Promise.resolve().then(readLocal).then(value => { store(value, true) })
          .catch(() => {}).finally(() => { entry.local = undefined })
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
      }).catch(() => { entry.failedAt = now() }).finally(() => { entry.pending = undefined })
    }
    if (force || entry.observedAt === null) await entry.pending
    return snapshot()
  }
}
