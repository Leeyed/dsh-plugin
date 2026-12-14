import type { sanitizeBalance } from '../server/deepseek-balance.mjs'
import type { AccountLimit } from './session-status.mts'

export const ACCOUNT_REFRESH_MS = 60_000
const INITIAL_LOAD_DELAY = 1_000
const priority = { cached: 0, background: 1, revalidate: 2, refresh: 2 }
const empty = Object.freeze({ report: null, refreshing: false, failed: false })

type UsageMode = keyof typeof priority
type AccountKey = string | null | undefined
type Balance = NonNullable<ReturnType<typeof sanitizeBalance>>
type UsageReport = {
  status: string; limits: readonly AccountLimit[]; observedAt?: number | null; stale?: boolean; refreshFailed?: boolean
  kind?: string; balance?: Balance; reason?: string
}
type UsageLoader = (sessionId: string, mode: UsageMode, profileId?: string | null) => UsageReport | Promise<UsageReport>
type Snapshot = { report: UsageReport | null; refreshing: boolean; failed: boolean }
type Pending = { mode: UsageMode; work: Promise<void> }
type Entry = { snapshot: Snapshot; listeners: Set<() => void>; lastQueryAt: number; pending?: Pending | null }
type Visibility = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'string' || (isRecord(value) && Symbol.iterator in value && typeof value[Symbol.iterator] === 'function')
}

export function accountReportKey(engine?: AccountKey, profileId?: AccountKey) {
  return engine && profileId ? JSON.stringify([engine, profileId]) : undefined
}

async function fetchUsage(sessionId: string, mode: UsageMode, profileId?: string | null): Promise<UsageReport> {
  const params = new URLSearchParams()
  if (priority[mode] >= priority.refresh) params.set('refresh', '1')
  else if (mode === 'cached') params.set('cached', '1')
  if (profileId) params.set('profileId', profileId)
  const query = params.size ? '?' + params.toString() : ''
  const response = await fetch(`/api/direct-chat/sessions/${encodeURIComponent(sessionId)}/usage${query}`)
  if (!response.ok) throw new Error('Usage request failed')
  return response.json()
}

export function hasAccountLimits(report: unknown): report is { status: 'available'; limits: readonly unknown[] } {
  const usage = fields(report)
  return usage?.status === 'available' && Array.isArray(usage.limits) && usage.limits.length > 0
}

export function hasAccountBalance(report: unknown): report is { kind: 'balance'; status: 'available'; balance: { available: boolean } } {
  const usage = fields(report)
  return usage?.kind === 'balance' && usage.status === 'available' && typeof fields(usage.balance)?.available === 'boolean'
}

const hasAccountReading = (report: unknown) => hasAccountLimits(report) || hasAccountBalance(report)

export function accountObservedAt(report: unknown) {
  const observedAt = fields(report)?.observedAt
  return typeof observedAt === 'number' && Number.isSafeInteger(observedAt) && observedAt > 0 && observedAt <= 8.64e15
    ? observedAt : undefined
}

export function accountExpiresAt(report: unknown) {
  const observedAt = accountObservedAt(report)
  if (observedAt === undefined) return
  let expiresAt = observedAt + ACCOUNT_REFRESH_MS
  const limits = fields(report)?.limits ?? []
  if (!isIterable(limits)) throw new TypeError('Account usage limits are not iterable')
  for (const limit of limits) {
    const resetsAt = fields(limit)?.resetsAt
    if (typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > observedAt) expiresAt = Math.min(expiresAt, resetsAt)
  }
  return expiresAt
}

export function accountUsageStale(report: unknown, now = Date.now()) {
  if (!hasAccountReading(report)) return false
  if (fields(report)?.stale === true) return true
  const expiresAt = accountExpiresAt(report)
  return expiresAt !== undefined && now >= expiresAt
}

export function createAccountReportStore(load: UsageLoader = fetchUsage) {
  const entries = new Map<AccountKey, Entry>()
  const getEntry = (engine: AccountKey) => {
    let entry = entries.get(engine)
    if (!entry) {
      entry = { snapshot: empty, listeners: new Set(), lastQueryAt: -Infinity }
      entries.set(engine, entry)
    }
    return entry
  }
  const publish = (entry: Entry, snapshot: Snapshot) => {
    entry.snapshot = snapshot
    for (const listener of entry.listeners) listener()
  }

  return {
    getSnapshot: (engine: AccountKey) => entries.get(engine)?.snapshot ?? empty,
    subscribe(engine: AccountKey, listener: () => void) {
      if (!engine) return () => {}
      const { listeners } = getEntry(engine)
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    request(engine: AccountKey, sessionId: string, mode: UsageMode, profileId?: string | null) {
      const entry = getEntry(engine)
      if (entry.pending && priority[entry.pending.mode] >= priority[mode]) return entry.pending.work
      const now = Date.now()
      if ((mode === 'background' || mode === 'revalidate') && now - entry.lastQueryAt < ACCOUNT_REFRESH_MS) {
        const expiresAt = mode === 'revalidate' ? accountExpiresAt(entry.snapshot.report) : undefined
        if (expiresAt === undefined || !(expiresAt > entry.lastQueryAt && expiresAt <= now)) return Promise.resolve()
      }
      if (mode !== 'cached') entry.lastQueryAt = now
      const work = Promise.resolve().then(() => load(sessionId, mode, profileId)).then(response => {
        if (entry.pending !== pending) return
        const { report: previous, failed } = entry.snapshot
        const newer = (accountObservedAt(response) ?? 0) >= (accountObservedAt(previous) ?? 0)
        const usage = fields(response)
        const refreshFailed = usage?.refreshFailed === true
        // A balance reported by the host already includes its last good reading, if it has one for the current credential.
        const keepPrevious = usage?.kind !== 'balance' && usage?.reason !== 'noSubscriptionQuota' &&
          hasAccountLimits(previous) && (!hasAccountLimits(response) || !newer)
        entry.pending = null
        publish(entry, {
          report: keepPrevious ? previous : response,
          refreshing: false,
          failed: refreshFailed || (mode !== 'cached' && keepPrevious && !hasAccountLimits(response)) ||
            (failed && (keepPrevious || (mode === 'cached' && usage?.stale === true))),
        })
      }, () => {
        if (entry.pending !== pending) return
        entry.pending = null
        publish(entry, { ...entry.snapshot, refreshing: false, failed: mode !== 'cached' || entry.snapshot.failed })
      })
      const pending: Pending = { mode, work }
      entry.pending = pending
      if (mode !== 'cached') publish(entry, { ...entry.snapshot, refreshing: true })
      return pending.work
    },
  }
}

export function observeAccountUsage(visibility: Visibility, mode: 'cached' | 'live' | 'open', request: (mode: UsageMode) => Promise<unknown>, getReport: () => unknown) {
  const open = mode === 'open'
  let generation = 0
  let interval: ReturnType<typeof setInterval> | undefined
  let initialLoad: ReturnType<typeof setTimeout> | undefined
  const pause = () => {
    generation++
    clearInterval(interval)
    clearTimeout(initialLoad)
  }
  const sync = () => {
    pause()
    if (visibility.hidden) return
    if (mode === 'cached') return void request('cached')
    const current = generation
    if (open) void request('refresh')
    else void request('cached').then(() => {
      if (current !== generation || visibility.hidden) return
      const report = getReport()
      if (accountUsageStale(report)) void request('revalidate')
      else if (fields(report)?.reason !== 'noSubscriptionQuota' && !hasAccountReading(report)) initialLoad = setTimeout(() => {
        if (!visibility.hidden && !hasAccountReading(getReport())) void request('background')
      }, INITIAL_LOAD_DELAY)
    })
    interval = setInterval(() => {
      if (!visibility.hidden && fields(getReport())?.reason !== 'noSubscriptionQuota' && (open || hasAccountReading(getReport()))) void request('refresh')
    }, ACCOUNT_REFRESH_MS)
  }
  visibility.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    pause()
    visibility.removeEventListener('visibilitychange', sync)
  }
}
