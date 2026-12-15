// Plain text, not a DSH snapshot. No title, workspace or transcript in the prompt.
export function sessionMention(id: string, label: string, alias: '会话' | 'session') {
  const clean = label.replace(/[\p{Cc}\p{Cf}「」@\[\]]/gu, ' ').replace(/\s+/g, ' ').trim()
  return `@${alias}「${Array.from(clean).slice(0, 56).join('') || alias}」[${encodeURIComponent(id)}]`
}

// A malformed or over-limit selection must never fall back to a title search.
export function mentionedSessions(text: string): string[] | null {
  const targets = new Set<string>()
  for (const match of text.matchAll(/@(?:会话|session)「(?:[^「」\r\n@]{1,112}」\[([^\s\[\]]{1,2400})\])?/gu)) {
    if (!match[1]) return null
    let id: string
    try { id = decodeURIComponent(match[1]) } catch { return null }
    if (id.length > 263 || /[\p{Cc}]/u.test(id) || encodeURIComponent(id) !== match[1]) return null
    targets.add(id)
    if (targets.size > 3) return null
  }
  return [...targets]
}

export function selectedSession(ids: readonly string[], supplied: string) {
  if (!supplied && ids.length === 1) return ids[0]
  const matches = ids.filter(id => id === supplied || encodeURIComponent(id) === supplied)
  return matches.length === 1 ? matches[0] : undefined
}
