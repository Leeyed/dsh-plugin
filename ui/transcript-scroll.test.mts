import test from 'node:test'
import assert from 'node:assert/strict'
import {
  captureTranscriptAnchor, clampTranscriptRange, createTranscriptFollow, createTranscriptTouch, isNearTranscriptBottom,
  restoreTranscriptAnchor, transcriptJumpRange, transcriptPageRange, transcriptScrollDirection,
  transcriptTailRange, transcriptTurnItems, transcriptVisibleTurns, TRANSCRIPT_WINDOW_LIMIT,
} from './transcript-scroll.mts'

test('long streamed rail previews preserve whitespace and the exact UTF-16 cutoffs', () => {
  for (const text of ['  ', 'ab\n\t'.repeat(150000), 'a'.repeat(139)+'  b', 'a'.repeat(239)+'  b',
    'a'+' \n'.repeat(20000)+'b', '\u00a0'+ 'x'.repeat(139)+'\u{1f600}', 'a'.repeat(800000)]) {
    const [turn] = transcriptTurnItems([{role:'user',text},{role:'assistant',text}],{start:0,end:2})
    const normalized = text.trim().replace(/\s+/g,' ')
    assert.equal(turn.prompt, normalized.slice(0,140))
    assert.equal(turn.response, normalized.slice(0,240))
  }
})

test('the turn rail keeps its numbering and previews when an earlier turn enters the transcript window', () => {
  const messages = [
    { role: 'assistant', text: 'An initial notice' },
    { role: 'user', text: ' First\n question ' },
    { role: 'assistant', text: 'First fragment' },
    { role: 'assistant', text: ' Final\t answer ' },
    { role: 'assistant', text: '   ' },
    { role: 'user', attachments: [{ name: 'log.txt' }] },
  ]
  const firstTurn = { turn: 1, prompt: 'First question', response: 'Final answer' }
  const secondTurn = { turn: 2, prompt: '', response: '', anchor: { kind: 'loaded', key: '5' } }
  assert.deepEqual(transcriptTurnItems(messages, { start: 3, end: messages.length }), [
    { ...firstTurn, anchor: { kind: 'unloaded', seq: 1 } }, secondTurn,
  ])
  assert.deepEqual(transcriptTurnItems(messages, { start: 1, end: messages.length }), [
    { ...firstTurn, anchor: { kind: 'loaded', key: '1' } }, secondTurn,
  ])
  assert.deepEqual(transcriptTurnItems(messages, { start: 1, end: 5 }), [
    { ...firstTurn, anchor: { kind: 'loaded', key: '1' } },
    { ...secondTurn, anchor: { kind: 'unloaded', seq: 5 } },
  ])
})

test('a first-turn jump mounts a bounded range using original message indices', () => {
  const count = 100_000
  const tail = transcriptTailRange(count)
  assert.deepEqual(tail, { start: count - 24, end: count })
  assert.deepEqual(transcriptJumpRange(tail, count, 0), { start: 0, end: TRANSCRIPT_WINDOW_LIMIT })
  assert.deepEqual(transcriptJumpRange(tail, count, 100), { start: 96, end: 96 + TRANSCRIPT_WINDOW_LIMIT })
  assert.equal(transcriptJumpRange(tail, count, count - 1), tail)
  for (const invalid of [-1, count, 0.5, NaN]) {
    assert.equal(transcriptJumpRange(tail, count, invalid), tail)
  }
  assert.deepEqual(transcriptTailRange(0), { start: 0, end: 0 })
  assert.deepEqual(transcriptTailRange(13), { start: 0, end: 13 })
})

test('paging in both directions keeps overlap and never grows beyond the cap', () => {
  const count = 310
  let range = transcriptTailRange(count)
  range = transcriptPageRange(range, count, 'earlier')
  assert.deepEqual(range, { start: count - 56, end: count })
  for (const direction of ['earlier', 'later'] as const) {
    for (let i = 0; i < 12; i++) {
      const next = transcriptPageRange(range, count, direction)
      assert.ok(next.start < range.end && range.start < next.end)
      assert.ok(next.start >= 0 && next.end <= count && next.end - next.start <= TRANSCRIPT_WINDOW_LIMIT)
      if (direction === 'earlier') assert.ok(next.start <= range.start && next.end <= range.end)
      else assert.ok(next.start >= range.start && next.end >= range.end)
      range = next
    }
    assert.equal(direction === 'earlier' ? range.start : range.end, direction === 'earlier' ? 0 : count)
    assert.equal(transcriptPageRange(range, count, direction), range)
  }
  assert.deepEqual(transcriptTailRange(count), { start: count - 24, end: count })
})

test('a reading range does not move on append and clamps if history shrinks', () => {
  const range = { start: 100, end: 180 }
  assert.equal(clampTranscriptRange(range, 181), range)
  assert.equal(clampTranscriptRange(range, 100_000), range)
  assert.deepEqual(clampTranscriptRange(range, 160), { start: 80, end: 160 })
  assert.deepEqual(clampTranscriptRange(range, 15), { start: 0, end: 15 })
  assert.deepEqual(clampTranscriptRange(range, 0), { start: 0, end: 0 })
})

test('visible turns preserve full-transcript indices and include turns crossing either edge', () => {
  const turns = [{ start: 0, end: 5 }, { start: 6, end: 12 }, { start: 13, end: 15 }, { start: 16, end: 30 }]
  assert.deepEqual(transcriptVisibleTurns(turns, { start: 8, end: 16 }), [
    { turn: turns[1], turnIndex: 1 }, { turn: turns[2], turnIndex: 2 },
  ])
  assert.deepEqual(transcriptVisibleTurns(turns, { start: 12, end: 14 }), [
    { turn: turns[1], turnIndex: 1 }, { turn: turns[2], turnIndex: 2 },
  ])
  assert.deepEqual(transcriptVisibleTurns(turns, { start: 12, end: 12 }), [])
})

test('paging requires movement toward an edge with more history', () => {
  const viewport = { scrollTop: 80, clientHeight: 400, scrollHeight: 1200 }
  const range = { start: 32, end: 120 }
  assert.equal(transcriptScrollDirection(viewport, 100, range, 200), 'earlier')
  assert.equal(transcriptScrollDirection(viewport, 60, range, 200), null)
  viewport.scrollTop = 690
  assert.equal(transcriptScrollDirection(viewport, 650, range, 200), 'later')
  assert.equal(transcriptScrollDirection(viewport, 710, range, 200), null)
  assert.equal(transcriptScrollDirection(viewport, 650, range, 120), null)
  assert.equal(transcriptScrollDirection(viewport, 690, range, 200), null)
})

test('touch paging waits for the last finger and momentum, using only the final movement', ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const samples: (number | null)[] = []
  const touch = createTranscriptTouch(top => samples.push(top))
  touch.start()
  touch.move(300)
  touch.end(1)
  touch.settle()
  mock.timers.tick(600)
  assert.deepEqual(samples, [])
  touch.end(0)
  mock.timers.tick(90)
  touch.move(80)
  mock.timers.tick(90)
  assert.deepEqual(samples, [])
  touch.settle()
  mock.timers.tick(500)
  assert.deepEqual(samples, [80])
  assert.equal(touch.active, false)
})

test('touch paging falls back without scrollend and cancels on explicit navigation or cleanup', ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const samples: (number | null)[] = []
  const touch = createTranscriptTouch(top => samples.push(top))
  touch.start()
  touch.move(200)
  touch.end(0)
  touch.cancel()
  touch.end(0)
  mock.timers.tick(500)
  assert.deepEqual(samples, [])
  touch.start()
  touch.move(60)
  touch.end(0)
  mock.timers.tick(200)
  assert.deepEqual(samples, [60])
})

function transcript() {
  return {
    scrollHeight: 1000,
    clientHeight: 400,
    scrollTop: 600,
    scrollTo({ top, behavior }:{top:number;behavior:'instant'}) {
      assert.equal(behavior, 'instant')
      this.scrollTop = top
    },
  }
}

function anchoredTranscript() {
  const node = transcript()
  const rows = new Map<number, [top: number, height: number]>()
  function row(index: number, [offset, height]: [number, number]) {
    return {
      getAttribute: () => String(index),
      getBoundingClientRect: () => {
        const top = offset - node.scrollTop + 50
        return { top, bottom: top + height }
      },
    }
  }
  return Object.assign(node, {
    rows,
    getBoundingClientRect: () => ({ top: 50 }),
    querySelectorAll: () => Array.from(rows, ([index, rect]) => row(index, rect)),
    querySelector: (selector: string) => {
      const index = Number(selector.match(/"(\d+)"/)?.[1])
      const rect = rows.get(index)
      return rect ? row(index, rect) : null
    },
  })
}

test('stream growth below the viewport does not move the reading anchor', () => {
  const node = anchoredTranscript()
  node.rows.set(40, [580, 80]).set(41, [660, 100]).set(42, [1040, 100])
  const anchor = captureTranscriptAnchor(node)
  node.scrollHeight += 3000
  node.rows.set(42, [1040, 3000])
  assert.equal(restoreTranscriptAnchor(node, anchor), true)
  assert.equal(node.scrollTop, 600)
})

test('paging or resizing restores a surviving visible message rather than the height delta', () => {
  const node = anchoredTranscript()
  node.rows.set(40, [580, 80]).set(41, [660, 100]).set(42, [760, 120])
  const anchor = captureTranscriptAnchor(node, { start: 41, end: 120 })
  node.rows.delete(40)
  node.rows.delete(41)
  node.rows.set(42, [360, 120])
  node.scrollHeight += 800
  assert.equal(restoreTranscriptAnchor(node, anchor), true)
  assert.equal(node.scrollTop, 200)
  assert.equal(restoreTranscriptAnchor(node, anchor), true)
  node.rows.delete(42)
  assert.equal(restoreTranscriptAnchor(node, anchor), false)
  assert.equal(node.scrollTop, 200)
})

test('following is sampled when scrolling settles, with the native 25px tolerance', () => {
  const node = transcript()
  const changes:boolean[] = []
  const follow = createTranscriptFollow(following => changes.push(following))
  node.scrollTop = 574
  follow.observe(node)
  assert.equal(follow.pending, true)
  assert.equal(follow.following, true)
  follow.settle(node)
  assert.deepEqual(changes, [false])

  node.scrollTop = 575
  assert.equal(isNearTranscriptBottom(node), true)
  follow.observe(node)
  follow.settle(node)
  assert.deepEqual(changes, [false, true])
})

test('a near-bottom sample reports settlement even when following did not change', () => {
  const node = transcript()
  const changes: boolean[] = []
  const samples: boolean[] = []
  const follow = createTranscriptFollow(next => changes.push(next), next => samples.push(next))
  node.scrollTop = 595
  follow.observe(node)
  follow.settle(node)
  follow.settle(node)
  assert.deepEqual(changes, [])
  assert.deepEqual(samples, [true])
})

test('reaching the floor or jumping there restores following and cancels the pending sample', () => {
  const node = transcript()
  const changes:boolean[] = []
  const follow = createTranscriptFollow(following => changes.push(following))
  follow.setFollowing(false)
  node.scrollTop = 200
  follow.observe(node)
  node.scrollHeight = 1100
  assert.equal(follow.toBottom(node), 700)
  assert.equal(node.scrollTop, 700)
  assert.equal(follow.pending, false)

  follow.setFollowing(false)
  node.scrollTop = 650
  follow.observe(node)
  node.scrollTop = 700
  follow.observe(node)
  assert.equal(follow.pending, false)
  assert.deepEqual(changes, [false, true, false, true])
})

test('the fallback samples after 500ms and cleanup cancels outstanding work', ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] })
  const node = transcript()
  const follow = createTranscriptFollow(() => {})
  node.scrollTop = 200
  follow.observe(node)
  mock.timers.tick(499)
  assert.equal(follow.following, true)
  mock.timers.tick(1)
  assert.equal(follow.following, false)

  node.scrollTop = 590
  follow.observe(node)
  follow.cancelSample()
  mock.timers.tick(500)
  assert.equal(follow.pending, false)
  assert.equal(follow.following, false)
})
