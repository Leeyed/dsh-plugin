import { messageTextIssue } from '../shared/message-text.mjs'

type Row = { role?: string; text?: string; interrupted?: boolean }
export type DraftMessage = { role: 'user' | 'assistant'; text: string }

// Read backwards from the verified selection. Never serialize a whole message object.
export function draftContext(index: number, read: (index: number) => Row | undefined) {
  const lines: DraftMessage[] = []
  let remaining = 24_000
  for (let i = index; i >= 0 && remaining > 0 && lines.length < 24; i--) {
    const row = read(i)
    if (!row || row.interrupted || (row.role !== 'user' && row.role !== 'assistant')) continue
    const text = row.text
    if (!text || messageTextIssue(text)) continue
    const excerpt = text.length > remaining ? `[...]${text.slice(-remaining)}` : text
    lines.push({role:row.role, text:excerpt})
    remaining -= excerpt.length
  }
  return lines.reverse()
}
