import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import type { TurnRailItem } from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/turn-rail-items.ts'

const FOLLOW_THRESHOLD = 25
const SCROLL_SAMPLE_INTERVAL = 500
const TAIL_MESSAGES = 24
const PAGE_STEP = 32
const PAGE_EDGE_PX = 160
const JUMP_CONTEXT = 4
export const TRANSCRIPT_WINDOW_LIMIT = TAIL_MESSAGES + 2 * PAGE_STEP

type Message = {role:string; text?:string}
type TurnItem = Omit<TurnRailItem, 'response'> & { response: string }
type Viewport = Pick<Element,'scrollHeight'|'clientHeight'|'scrollTop'>
type ScrollViewport = Viewport & { scrollTo(options: { top: number; behavior: 'instant' }): void }
type AnchorRow = { getBoundingClientRect(): { top: number; bottom: number }; getAttribute(name: string): string | null }
type AnchorViewport = ScrollViewport & {
  getBoundingClientRect(): { top: number }
  querySelector(selector: string): AnchorRow | null
  querySelectorAll(selector: string): Iterable<AnchorRow>
}

export type TranscriptRange = { readonly start: number; readonly end: number }
export type TranscriptDirection = 'earlier' | 'later'
export type TranscriptAnchor = readonly { index: number; offset: number }[]

export function transcriptTailRange(count: number): TranscriptRange {
  return { start: Math.max(0, count - TAIL_MESSAGES), end: count }
}

export function clampTranscriptRange(range: TranscriptRange, count: number): TranscriptRange {
  if (range.end <= count) return range
  return { start: Math.max(0, count - (range.end - range.start)), end: count }
}

export function inTranscriptRange(index: number, { start, end }: TranscriptRange) {
  return start <= index && index < end
}

// groupTranscriptTurns uses inclusive ends; the message window is half-open.
export function transcriptVisibleTurns<T extends { start: number; end: number }>(turns: readonly T[], range: TranscriptRange) {
  let low = 0
  let high = turns.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (turns[mid].end < range.start) low = mid + 1
    else high = mid
  }
  const visible: { turn: T; turnIndex: number }[] = []
  if (range.start === range.end) return visible
  for (let index = low; index < turns.length && turns[index].start < range.end; index++) {
    visible.push({ turn: turns[index], turnIndex: index })
  }
  return visible
}

export function transcriptJumpRange(range: TranscriptRange, count: number, index: number): TranscriptRange {
  if (!Number.isInteger(index) || index < 0 || index >= count || inTranscriptRange(index, range)) return range
  const start = Math.max(0, Math.min(index - JUMP_CONTEXT, count - TRANSCRIPT_WINDOW_LIMIT))
  return { start, end: Math.min(count, start + TRANSCRIPT_WINDOW_LIMIT) }
}

export function transcriptPageRange(range: TranscriptRange, count: number, direction: TranscriptDirection): TranscriptRange {
  if (direction === 'earlier') {
    if (range.start === 0) return range
    const start = Math.max(0, range.start - PAGE_STEP)
    return { start, end: Math.min(range.end, start + TRANSCRIPT_WINDOW_LIMIT) }
  }
  if (range.end === count) return range
  const end = Math.min(count, range.end + PAGE_STEP)
  return { start: Math.max(range.start, end - TRANSCRIPT_WINDOW_LIMIT), end }
}

const previews = new WeakMap<Message, { text: string; preview: string }>()
function preview(message: Message, length: number) {
  const text = message.text || ''
  const previous = previews.get(message)
  if (previous?.text === text) return previous.preview
  // Each stream delta replaces the last message. Normalize only enough text for the rail.
  const trimmed = text.trim()
  let end = length
  let preview = trimmed.slice(0, end).replace(/\s+/g, ' ')
  while (preview.length < length && end < trimmed.length) {
    end *= 2
    preview = trimmed.slice(0, end).replace(/\s+/g, ' ')
  }
  preview = preview.slice(0, length)
  previews.set(message, { text, preview })
  return preview
}

export function transcriptTurnItems(messages:readonly Message[], range: TranscriptRange) {
  const items:TurnItem[] = []
  for (const [messageIndex, message] of messages.entries()) {
    if (message.role === 'user') {
      items.push({
        turn: items.length + 1,
        prompt: preview(message, 140),
        response: '',
        anchor: inTranscriptRange(messageIndex, range)
          ? { kind: 'loaded', key: String(messageIndex) }
          : { kind: 'unloaded', seq: SessionSeq(messageIndex) },
      })
    } else if (message.role === 'assistant' && items.length > 0) {
      const response = preview(message, 240)
      if (response) items[items.length-1].response = response
    }
  }
  return items
}

function transcriptFloor(node:Viewport) {
  return Math.max(0, node.scrollHeight - node.clientHeight)
}

export function transcriptScrollDirection(node: Viewport, previousTop: number, range: TranscriptRange, count: number): TranscriptDirection | null {
  if (node.scrollTop < previousTop && node.scrollTop < PAGE_EDGE_PX && range.start > 0) return 'earlier'
  if (node.scrollTop > previousTop && transcriptFloor(node) - node.scrollTop < PAGE_EDGE_PX && range.end < count) return 'later'
  return null
}

export function scrollTranscriptTo(node: ScrollViewport, top: number) {
  const target = Math.max(0, Math.min(top, transcriptFloor(node)))
  if (Math.abs(node.scrollTop - target) >= 0.5) node.scrollTo({ top: target, behavior: 'instant' })
}

export function captureTranscriptAnchor(node: AnchorViewport, retained?: TranscriptRange): TranscriptAnchor {
  const anchors: { index: number; offset: number }[] = []
  const { top } = node.getBoundingClientRect()
  const bottom = top + node.clientHeight
  for (const row of node.querySelectorAll('[data-message-index]')) {
    const index = Number(row.getAttribute('data-message-index'))
    if (retained && !inTranscriptRange(index, retained)) continue
    const rect = row.getBoundingClientRect()
    if (rect.top >= bottom) break
    if (rect.bottom > top && rect.bottom > rect.top) anchors.push({ index, offset: rect.top - top })
  }
  return anchors
}

export function restoreTranscriptAnchor(node: AnchorViewport, anchors: TranscriptAnchor) {
  const { top } = node.getBoundingClientRect()
  for (const anchor of anchors) {
    const row = node.querySelector(`[data-message-index="${anchor.index}"]`)
    if (!row) continue
    const rect = row.getBoundingClientRect()
    if (rect.bottom <= rect.top) continue
    scrollTranscriptTo(node, node.scrollTop + rect.top - top - anchor.offset)
    return true
  }
  return false
}

export function isNearTranscriptBottom(node:Viewport) {
  return transcriptFloor(node) - node.scrollTop <= FOLLOW_THRESHOLD
}

export function isAtTranscriptFloor(node: Viewport) {
  return Math.abs(transcriptFloor(node) - node.scrollTop) < 1
}

// Keep the last movement, not a page or anchor that can go stale during momentum.
export function createTranscriptTouch(onIdle: (previousTop: number | null) => void) {
  let held = false
  let previousTop: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  function clearTimer() {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  function cancel() {
    clearTimer()
    held = false
    previousTop = null
  }

  function settle() {
    if (held || timer === null) return
    const last = previousTop
    cancel()
    onIdle(last)
  }

  function waitForIdle() {
    clearTimer()
    timer = setTimeout(settle, 120)
  }

  return {
    get active() { return held || timer !== null },
    start() {
      clearTimer()
      held = true
    },
    move(top: number) {
      if (!held && timer === null) return
      previousTop = top
      if (!held) waitForIdle()
    },
    end(remaining: number) {
      if (!held || remaining) return
      held = false
      waitForIdle()
    },
    settle,
    cancel,
  }
}

export function createTranscriptFollow(onChange:(next:boolean)=>void, onSample?: (next:boolean)=>void) {
  let following = true
  let sampleTimer:ReturnType<typeof setTimeout> | null = null

  function cancelSample() {
    if (sampleTimer === null) return
    clearTimeout(sampleTimer)
    sampleTimer = null
  }

  function setFollowing(next:boolean) {
    cancelSample()
    if (following === next) return
    following = next
    onChange(next)
  }

  function settle(node:Viewport) {
    if (sampleTimer === null) return
    const next = isNearTranscriptBottom(node)
    setFollowing(next)
    onSample?.(next)
  }

  return {
    get following() { return following },
    get pending() { return sampleTimer !== null },
    setFollowing,
    settle,
    cancelSample,
    observe(node:Viewport) {
      if (isAtTranscriptFloor(node)) setFollowing(true)
      else sampleTimer ??= setTimeout(() => settle(node), SCROLL_SAMPLE_INTERVAL)
    },
    toBottom(node:ScrollViewport) {
      const top = transcriptFloor(node)
      if (node.scrollTop !== top) node.scrollTo({ top, behavior: 'instant' })
      setFollowing(true)
      return node.scrollTop
    },
  }
}
