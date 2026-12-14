import { createHash } from 'node:crypto'

export function deepSeekBalanceCacheKey(apiKey: string) {
  return 'deepseek-balance:' + createHash('sha256').update(apiKey).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function amount(value: unknown) {
  return typeof value === 'string' && /^-?\d{1,24}(?:\.\d{1,12})?$/.test(value) ? value : undefined
}

function currencyBalance(row: unknown) {
  if (!record(row) || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)) return
  const total = amount(row.total)
  if (total === undefined) return
  const granted = amount(row.granted)
  const toppedUp = amount(row.toppedUp)
  return { currency: row.currency, total, ...(granted !== undefined ? { granted } : {}), ...(toppedUp !== undefined ? { toppedUp } : {}) }
}

export function sanitizeBalance(value: unknown) {
  if (!record(value) || typeof value.available !== 'boolean' || !Array.isArray(value.currencies)) return
  const currencies = value.currencies.map(currencyBalance)
  if ((value.available && !currencies.length) || !currencies.every(row => row !== undefined) ||
      new Set(currencies.map(row => row.currency)).size !== currencies.length) return
  return { available: value.available, currencies }
}

export async function queryDeepSeekBalance(apiKey: string, signal?: AbortSignal) {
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
  const data: unknown = await response.json()
  const balance = record(data) && Array.isArray(data.balance_infos) && sanitizeBalance({
    available: data.is_available,
    currencies: data.balance_infos.map((row: unknown) => record(row) ? {
      currency: row.currency, total: row.total_balance, granted: row.granted_balance, toppedUp: row.topped_up_balance,
    } : undefined),
  })
  if (!balance) throw new Error('DeepSeek returned an invalid balance')
  return { balance }
}
