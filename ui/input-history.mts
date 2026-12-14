import { questionReply } from './codex-transcript.mts'

type Message = { role: string; text?: string }
type HistoryIndex = number | 'bottom' | null
type HistoryInput = {
  history: readonly string[]; index: HistoryIndex; draft: string; key: string
  shiftKey?: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; disabled?: boolean
}
type HistoryStep = { handled: false; nextIndex: null } | { handled: true; nextIndex: number | 'bottom'; nextText: string }

/** Collect non-empty user prompts from the current session, deduplicating consecutive repeats. */
export function sessionInputHistory(messages?: readonly Message[] | null) {
  const entries: string[] = []
  const list: readonly Message[] = Array.isArray(messages) ? messages : []
  for (const message of list) {
    if (message?.role !== 'user' || typeof message.text !== 'string') continue
    if (questionReply(message.text)) continue
    if (!message.text.trim()) continue
    if (entries.at(-1) !== message.text) entries.push(message.text)
  }
  return entries
}

/**
 * Step session input history when the box is empty or already in history-browsing mode.
 * Pressing any key other than unmodified ArrowUp/ArrowDown exits history-browsing mode.
 */
export function stepInputHistory({
  history,
  index,
  draft,
  key,
  shiftKey = false,
  ctrlKey = false,
  altKey = false,
  metaKey = false,
  disabled = false,
}: HistoryInput): HistoryStep {
  if (disabled || (key !== 'ArrowUp' && key !== 'ArrowDown')) {
    return { handled: false, nextIndex: null }
  }
  if (shiftKey || ctrlKey || altKey || metaKey) {
    return { handled: false, nextIndex: null }
  }
  if (!Array.isArray(history) || history.length === 0) {
    return { handled: false, nextIndex: null }
  }

  const atBottom = index === 'bottom' && draft === ''
  if (atBottom) {
    if (key === 'ArrowDown') return { handled: true, nextIndex: 'bottom', nextText: '' }
    const nextIndex = history.length - 1
    return { handled: true, nextIndex, nextText: history[nextIndex] }
  }

  const browsing = typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < history.length && history[index] === draft
  if (!browsing) {
    if (draft !== '') return { handled: false, nextIndex: null }
    const nextIndex = key === 'ArrowUp' ? history.length - 1 : 0
    return { handled: true, nextIndex, nextText: history[nextIndex] }
  }

  if (key === 'ArrowUp') {
    const nextIndex = index > 0 ? index - 1 : 0
    return { handled: true, nextIndex, nextText: history[nextIndex] }
  }

  if (index + 1 < history.length) {
    const nextIndex = index + 1
    return { handled: true, nextIndex, nextText: history[nextIndex] }
  }
  return { handled: true, nextIndex: 'bottom', nextText: '' }
}
