const requestKeys = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const
type TokenCounts = Partial<Record<typeof requestKeys[number], number>>
export type ContextReport = {
  used?: number; size?: number; estimated?: boolean; model?: string; source?: 'native' | 'lastRequest'
  categories: { name: string; tokens: number }[]; requestTokens?: TokenCounts
}

function fields(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function label(text: unknown) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 120) || undefined : undefined
}

function count(tokens: unknown) {
  return typeof tokens === 'number' && Number.isSafeInteger(tokens) && tokens >= 0 ? tokens : undefined
}

export function normalizeContext(value: unknown): ContextReport | undefined {
  if (!fields(value)) return
  const categories = Array.isArray(value.categories) ? value.categories.flatMap((row: unknown) => {
    if (!fields(row)) return []
    const name = label(row.name)
    const tokens = count(row.tokens)
    return name && tokens !== undefined ? [{ name, tokens }] : []
  }) : []
  const requestTokens: TokenCounts = {}
  if (fields(value.requestTokens)) {
    for (const key of requestKeys) {
      const tokens = count(value.requestTokens[key])
      if (tokens !== undefined) requestTokens[key] = tokens
    }
  }
  const { source } = value
  const used = count(value.used)
  const size = count(value.size) || undefined
  if (used === undefined && size === undefined && !categories.length && !Object.keys(requestTokens).length) return
  return { used, size, categories, model: label(value.model),
    ...(used !== undefined && typeof value.estimated === 'boolean' ? { estimated: value.estimated } : {}),
    ...(source === 'native' || source === 'lastRequest' ? { source } : {}),
    ...(Object.keys(requestTokens).length ? { requestTokens } : {}) }
}
