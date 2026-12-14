type Reply = { role?: string; phase?: string | null; text?: string; interrupted?: boolean }
type TranscriptRow = Reply & { timestamp?: number; completedAt?: number; turnUsage?: unknown; attachments?: readonly unknown[] }

// Imported transcripts may lack phase markers. Only a text tail, never a
// process update preceding it, is a final reply in that case.
export function finalReplyIndex(messages: readonly Reply[], assistantIndices: readonly number[]) {
  const tail = assistantIndices.at(-1)
  if (tail === undefined || messages[tail]?.interrupted) return
  const hasText = (i: number) => !messages[i]?.interrupted && typeof messages[i]?.text === 'string' && Boolean(messages[i].text.trim())
  return assistantIndices.findLast(i => messages[i]?.phase === 'final_answer' && hasText(i))
    ?? (messages[tail]?.phase == null && hasText(tail) ? tail : undefined)
}

function turnAssistantIndices(messages: readonly Reply[], index: number) {
  let start = index
  while (start > 0 && messages[start - 1]?.role !== 'user') start--
  const assistants = []
  for (let i = start; i < messages.length && messages[i]?.role !== 'user'; i++) {
    if (messages[i]?.role === 'assistant') assistants.push(i)
  }
  return assistants
}

export function isFinalReply(messages: readonly Reply[], index: number) {
  return finalReplyIndex(messages, turnAssistantIndices(messages, index)) === index
}

export function hasLocalAttachmentPaths(text: string) {
  return /^[\t ]*Attached files \(local paths\):[\t ]*\r?$/m.test(text)
}

// A handoff is all-or-nothing: never silently drop unsafe or interrupted text.
export function turnMessageText(messages: readonly Reply[], finalIndex: unknown) {
  if (!Array.isArray(messages) || typeof finalIndex !== 'number' || !Number.isSafeInteger(finalIndex) || finalIndex < 0 || finalIndex >= messages.length) return
  const assistants = turnAssistantIndices(messages, finalIndex)
  if (finalReplyIndex(messages, assistants) !== finalIndex) return
  const parts = []
  for (const index of assistants) {
    const { text, interrupted } = messages[index]
    if (interrupted) return
    if (typeof text !== 'string' || !text.trim()) continue
    if (text.trimStart().startsWith('<conversation_handoff>') || hasLocalAttachmentPaths(text) ||
        /^\s*\/[\w:-]+(?:\s|$)/u.test(text)) return
    parts.push(text)
  }
  return parts.join('\n\n')
}

export function restoreReplyMetadata(web: TranscriptRow[], native: readonly TranscriptRow[]) {
  if (web.length !== native.length || !web.every((row,i) => row.role === native[i]?.role && row.text === native[i]?.text &&
      (!row.phase || !native[i].phase || row.phase === native[i].phase) && !row.attachments?.length && !native[i].attachments?.length)) return
  for (const [i,row] of web.entries()) {
    const saved = native[i]
    if (row.timestamp == null && Number.isSafeInteger(saved.timestamp)) row.timestamp = saved.timestamp
    if (row.role !== 'assistant' || row.interrupted || saved.interrupted || !row.text?.trim()) continue
    if (row.completedAt == null && Number.isSafeInteger(saved.completedAt)) row.completedAt = saved.completedAt
    if (row.turnUsage == null && saved.turnUsage) row.turnUsage = saved.turnUsage
  }
}
