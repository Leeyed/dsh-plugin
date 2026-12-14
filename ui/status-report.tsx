import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { Button, IconRefreshOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { accountReportKey, accountObservedAt, createAccountReportStore, hasAccountBalance, hasAccountLimits, observeAccountUsage } from './account-report.mts'
import { accountLimitGroups, accountRemainingPercent, type AccountLimit } from './session-status.mts'
import type { ContextReport } from '../server/session-context.mjs'
import type { sanitizeBalance } from '../server/deepseek-balance.mjs'

const accountReports = createAccountReportStore()

type Translate = (key: string, params?: Record<string, string | number>) => string
type Mode = Parameters<typeof accountReports.request>[2]
export function useAccountReport(sessionId: string | undefined, engine: string, profileId: string | undefined, mode: Parameters<typeof observeAccountUsage>[1]) {
  const key = accountReportKey(engine, profileId)
  const subscribe = useCallback((listener: () => void) => accountReports.subscribe(key, listener), [key])
  const getSnapshot = useCallback(() => accountReports.getSnapshot(key), [key])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const request = useCallback((mode: Mode) => sessionId && key ? accountReports.request(key, sessionId, mode, profileId)
    : Promise.resolve(), [key, sessionId, profileId])
  const observedAt = accountObservedAt(snapshot.report)

  useEffect(() => {
    if (!key || !sessionId) return
    return observeAccountUsage(document, mode, request, () => getSnapshot().report)
  }, [key, getSnapshot, mode, request, sessionId])

  return { ...snapshot, observedAt, canRefresh: Boolean(key && sessionId),
    refresh: () => { if (key && sessionId && !document.hidden) void request('refresh') } }
}

export function useContextReport(sessionId: string | undefined, open: boolean) {
  const [report, setReport] = useState<{ key: string; data: ContextReport } | null>(null)
  const key = open && sessionId ? sessionId : null
  useEffect(() => {
    setReport(null)
    if (!key) return
    const controller = new AbortController()
    fetch('/api/direct-chat/sessions/' + encodeURIComponent(key) + '/context', { signal: controller.signal })
      .then((response): Promise<ContextReport> => {
        if (!response.ok) throw new Error()
        return response.json()
      })
      .then(data => { if (!controller.signal.aborted) setReport({ key, data }) })
      .catch(() => { if (!controller.signal.aborted) setReport({ key, data: { categories: [] } }) })
    return () => controller.abort()
  }, [key])
  return key && report?.key === key ? report.data : null
}

function formatResetTime(resetsAt: number | undefined, t: Translate) {
  if (resetsAt === undefined || !Number.isFinite(resetsAt)) return null
  const date = new Date(resetsAt)
  const diffMs = resetsAt - Date.now()
  const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (diffMs > 0) {
    const totalMinutes = Math.max(1, Math.round(diffMs / 60_000))
    if (totalMinutes < 60) {
      return { text: t('status.accountResetInMinutes', { minutes: totalMinutes, time: timeStr }), full: date.toLocaleString() }
    }
    const hours = Math.floor(totalMinutes / 60)
    const minutes = totalMinutes % 60
    if (hours < 24) {
      return {
        text: t('status.accountResetInHours', { hours, minutes, time: timeStr }),
        full: date.toLocaleString(),
      }
    }
    const days = Math.floor(hours / 24)
    const remHours = hours % 24
    const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' })
    return {
      text: t('status.accountResetInDays', { days, hours: remHours, time: `${dateStr} ${timeStr}` }),
      full: date.toLocaleString(),
    }
  }
  return { text: t('status.accountReset', { time: date.toLocaleString() }), full: date.toLocaleString() }
}

export function AccountReport({ account, t }: { account: ReturnType<typeof useAccountReport>; t: Translate }) {
  const { report, refreshing, failed, observedAt, canRefresh, refresh } = account
  const date = observedAt === undefined ? undefined : new Date(observedAt)
  const hasLimits = hasAccountLimits(report)
  const hasBalance = hasAccountBalance(report)
  const isBalance = report?.kind === 'balance'
  const hasReading = hasLimits || hasBalance
  let status
  if (refreshing) status = 'status.accountRefreshing'
  else if (failed) status = hasReading ? 'status.accountShowingOld' : isBalance ? 'status.balanceFailed' : 'status.accountFailed'
  else if (report?.reason === 'noSubscriptionQuota') status = 'status.noSubscriptionQuota'
  else if (!hasReading) status = !report ? 'status.accountLoading' : isBalance ? 'status.balanceUnavailable' : 'status.accountUnavailable'
  return <>
    <div className="dchat-quota-observation">
      {date && <time className="dchat-quota-meta" dateTime={date.toISOString()}>
        {t('status.accountObserved', { time: date.toLocaleString() })}
      </time>}
      <Tooltip label={t(refreshing ? 'status.accountRefreshing' : 'status.accountRefresh')} side="bottom">
        <Button size="sm" className="dchat-quota-refresh" aria-label={t('status.accountRefresh')}
          aria-disabled={!canRefresh || refreshing} onClick={() => { if (canRefresh && !refreshing) refresh() }}>
          <IconRefreshOutlineRegular size={15} aria-hidden="true" />
        </Button>
      </Tooltip>
    </div>
    {status && <p className="dchat-quota-status" role="status">{t(status)}</p>}
    {hasBalance && <AccountBalance balance={report.balance} t={t} />}
    {hasLimits && <AccountLimits limits={report.limits} t={t} />}
  </>
}

function AccountBalance({ balance, t }: { balance: NonNullable<ReturnType<typeof sanitizeBalance>>; t: Translate }) {
  return <>
    {!balance.available && <p className="dchat-quota-status" role="status">{t('status.balanceApiUnavailable')}</p>}
    <div className="dchat-quota-list">
      {balance.currencies.map(({ currency, total, granted, toppedUp }) => <div className="dchat-quota-item" key={currency}>
        <div className="dchat-quota-header">
          <span className="dchat-quota-name">{t('status.balanceTotal')}</span>
          <strong className="dchat-balance-amount">{total} {currency}</strong>
        </div>
        {granted !== undefined && <div className="dchat-quota-header">
          <span>{t('status.balanceGranted')}</span><span className="dchat-balance-amount">{granted} {currency}</span>
        </div>}
        {toppedUp !== undefined && <div className="dchat-quota-header">
          <span>{t('status.balanceToppedUp')}</span><span className="dchat-balance-amount">{toppedUp} {currency}</span>
        </div>}
      </div>)}
    </div>
  </>
}

function AccountLimits({ limits, t }: { limits: readonly AccountLimit[]; t: Translate }) {
  const groups = accountLimitGroups(limits)
  return <div className="dchat-quota-list">
    {groups.map(group => <div className="dchat-quota-item" key={group.key}>
      <div className="dchat-quota-title">
        <span className="dchat-quota-name">{group.name}</span>
      </div>
      <div className="dchat-quota-windows">
        {group.windows.map((limit, index) => {
          const remaining = accountRemainingPercent(limit.usedPercent)
          const tone = remaining === undefined ? 'normal' : remaining <= 10 ? 'critical' : remaining <= 25 ? 'warning' : 'normal'
          const reset = formatResetTime(limit.resetsAt, t)
          return <div className="dchat-quota-window" key={index} data-tone={tone}>
            <div className="dchat-quota-header">
              <span className="dchat-quota-window-label">
                {limit.windowLabel && <span className="dchat-quota-badge">{limit.windowLabel}</span>}
                {reset && <span className="dchat-quota-meta" title={reset.full}>{reset.text}</span>}
              </span>
              {remaining !== undefined && <span className="dchat-quota-percent">
                {t('status.accountRemaining', { value: remaining })}
              </span>}
            </div>
            {remaining !== undefined && <meter className="dchat-quota-bar" min={0} max={100} value={remaining}
              aria-label={[group.name, limit.windowLabel].filter(Boolean).join(' · ')}
              aria-valuetext={t('status.accountRemaining', { value: remaining })} />}
          </div>
        })}
      </div>
    </div>)}
  </div>
}
