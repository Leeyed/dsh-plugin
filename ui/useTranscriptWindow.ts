import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  captureTranscriptAnchor, clampTranscriptRange, createTranscriptFollow, createTranscriptTouch, isAtTranscriptFloor,
  restoreTranscriptAnchor, scrollTranscriptTo, transcriptJumpRange, transcriptPageRange,
  transcriptScrollDirection, transcriptTailRange,
  type TranscriptAnchor, type TranscriptDirection, type TranscriptRange,
} from './transcript-scroll.mts'

type Options = { sessionKey?: string | null; messageCount: number; enabled: boolean }
type Selection = {
  key: Options['sessionKey']
  range: TranscriptRange
  move?: { index: number } | { direction: TranscriptDirection; anchor: TranscriptAnchor }
}

export function useTranscriptWindow({ sessionKey, messageCount, enabled }: Options) {
  const viewportRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [storedSelection, setSelection] = useState<Selection | null>(null)
  const [followingTail, setFollowingTail] = useState(true)
  const onTouchIdle = useRef<((previousTop: number | null) => void) | null>(null)
  const [touch] = useState(() => createTranscriptTouch(top => onTouchIdle.current?.(top)))
  const [follow] = useState(() => createTranscriptFollow(setFollowingTail, next => {
    if (next && !touch.active) setSelection(null)
  }))

  const selection = storedSelection?.key === sessionKey ? storedSelection : null
  const range = useMemo(() => selection
    ? clampTranscriptRange(selection.range, messageCount)
    : transcriptTailRange(messageCount), [selection, messageCount])
  const atTail = range.end === messageCount
  const pending = useRef<Selection | null>(null)
  const anchor = useRef<TranscriptAnchor>([])
  const lastTop = useRef(0)
  const lastFloor = useRef<number | null>(null)
  const syncViewport = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    follow.setFollowing(true)
    setSelection(current => current?.key === sessionKey ? current : null)
    pending.current = null
    anchor.current = []
    lastTop.current = 0
    lastFloor.current = null
    return () => follow.cancelSample()
  }, [follow, sessionKey])

  // Restore after every commit: disclosure settings and streamed text can change
  // layout without changing either endpoint. ResizeObserver handles later reflow.
  useLayoutEffect(() => {
    function sync() {
      const node = viewportRef.current
      if (!enabled || !node || !node.clientHeight || (pending.current && pending.current !== selection)) return
      if (touch.active && !pending.current) return
      if (!atTail) follow.setFollowing(false)

      const move = pending.current?.move
      const floor = node.scrollHeight - node.clientHeight
      pending.current = null
      if (move && 'index' in move) {
        const row = node.querySelector(`[data-message-index="${move.index}"]`)
        if (row) {
          scrollTranscriptTo(node, node.scrollTop + row.getBoundingClientRect().top - node.getBoundingClientRect().top - 16)
        }
      } else if (move) {
        if (!restoreTranscriptAnchor(node, move.anchor)) {
          scrollTranscriptTo(node, move.direction === 'earlier' ? node.scrollHeight : 0)
        }
      } else if (atTail && follow.following && !follow.pending) {
        // Sampling within the native follow tolerance isn't a request to scroll.
        if (floor !== lastFloor.current) follow.toBottom(node)
      } else {
        restoreTranscriptAnchor(node, anchor.current)
      }
      lastTop.current = node.scrollTop
      lastFloor.current = floor
      anchor.current = atTail && follow.following && !follow.pending ? [] : captureTranscriptAnchor(node)
    }
    syncViewport.current = sync
    sync()
    return () => { syncViewport.current = null }
  })

  useLayoutEffect(() => {
    const node = viewportRef.current
    if (!enabled || !node) return
    const start = () => touch.start()
    const end = (event: TouchEvent) => {
      // A finger outside the transcript will release outside this listener too.
      const remaining = Array.from(event.touches).filter(t => t.target instanceof Node && node.contains(t.target))
      touch.end(remaining.length)
    }
    const settle = () => touch.active ? touch.settle() : follow.settle(node)
    node.addEventListener('touchstart', start, { passive: true, capture: true })
    node.addEventListener('touchend', end, { passive: true, capture: true })
    node.addEventListener('touchcancel', end, { passive: true, capture: true })
    node.addEventListener('scrollend', settle)
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => syncViewport.current?.()) : null
    observer?.observe(node)
    if (contentRef.current) observer?.observe(contentRef.current)
    return () => {
      touch.cancel()
      follow.cancelSample()
      observer?.disconnect()
      node.removeEventListener('touchstart', start, true)
      node.removeEventListener('touchend', end, true)
      node.removeEventListener('touchcancel', end, true)
      node.removeEventListener('scrollend', settle)
    }
  }, [enabled, follow, sessionKey, touch])

  const page = useCallback((direction: TranscriptDirection) => {
    const node = viewportRef.current
    if (!enabled || !node || pending.current) return
    const next = transcriptPageRange(range, messageCount, direction)
    if (next === range) return
    touch.cancel()
    pending.current = { key: sessionKey, range: next, move: { direction, anchor: captureTranscriptAnchor(node, next) } }
    follow.setFollowing(false)
    setSelection(pending.current)
  }, [enabled, follow, messageCount, range, sessionKey, touch])

  useLayoutEffect(() => {
    onTouchIdle.current = previousTop => {
      const node = viewportRef.current
      if (!enabled || !node || pending.current) return
      if (previousTop === null) {
        syncViewport.current?.()
        return
      }
      const direction = transcriptScrollDirection(node, previousTop, range, messageCount)
      if (direction) return page(direction)
      anchor.current = captureTranscriptAnchor(node)
      if (atTail) {
        follow.observe(node)
        follow.settle(node)
        if (follow.following) setSelection(null)
      } else follow.setFollowing(false)
    }
    return () => { onTouchIdle.current = null }
  }, [atTail, enabled, follow, messageCount, page, range])

  const onScroll = useCallback((node: HTMLDivElement) => {
    const previousTop = lastTop.current
    lastTop.current = node.scrollTop
    if (!enabled || node !== viewportRef.current || pending.current || node.scrollTop === previousTop) return

    if (touch.active) {
      touch.move(previousTop)
    } else {
      const direction = transcriptScrollDirection(node, previousTop, range, messageCount)
      if (direction) return page(direction)
      if (atTail && isAtTranscriptFloor(node)) {
        anchor.current = []
        follow.setFollowing(true)
        setSelection(null)
        return
      }
      anchor.current = captureTranscriptAnchor(node)
    }

    // Pin the committed endpoints before the delayed follow sample, not after the
    // next stream update has already shifted the tail range.
    if (!selection) setSelection({ key: sessionKey, range })
    if (atTail) follow.observe(node)
  }, [atTail, enabled, follow, messageCount, page, range, selection, sessionKey, touch])

  const jumpToMessage = useCallback((index: number) => {
    if (!enabled || !Number.isInteger(index) || index < 0 || index >= messageCount) return
    touch.cancel()
    pending.current = { key: sessionKey, range: transcriptJumpRange(range, messageCount, index), move: { index } }
    follow.setFollowing(false)
    setSelection(pending.current)
  }, [enabled, follow, messageCount, range, sessionKey, touch])

  const returnToBottom = useCallback(() => {
    touch.cancel()
    lastFloor.current = null
    pending.current = null
    anchor.current = []
    follow.setFollowing(true)
    setSelection(null)
    const node = viewportRef.current
    if (enabled && node && atTail) lastTop.current = follow.toBottom(node)
  }, [atTail, enabled, follow, touch])

  return {
    range, atTail, followingTail, viewportRef, contentRef, onScroll, jumpToMessage, returnToBottom,
    loadEarlier: () => page('earlier'), loadLater: () => page('later'),
  }
}
