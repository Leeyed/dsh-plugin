import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EngineEmit } from '../engines/types.mjs'
import { claudeLiveUsage } from '../server/claude-live-usage.mjs'
import { codexLiveUsage } from '../server/codex-live-usage.mjs'

function capture() {
  type Event = Parameters<EngineEmit<'update' | 'usage' | 'turn_usage'>>
  const events: Event[] = []
  return { events, emit: (...event: Event) => { events.push(event) } }
}

const tokens = (n: number) => ({ inputTokens: 8 * n, outputTokens: 2 * n, cachedInputTokens: n, totalTokens: 10 * n })
const footer = { totalTokens: 10, uncachedInputTokens: 7, outputTokens: 2, cacheReadTokens: 1 }

test('Codex resumes from the replayed baseline without assigning stale or repeated totals to a new turn', () => {
  const { events, emit } = capture()
  const usage = codexLiveUsage(true, emit)
  const turn = { id: 'next', usage: {} }
  usage.observe({ total: tokens(20) }, 'model', 'previous')
  usage.observe({ total: tokens(21), last: tokens(1) }, 'model', 'previous', turn)
  assert.deepEqual(turn.usage, {})
  const next = { total: tokens(22), last: tokens(1) }
  usage.observe(next, 'model', turn.id, turn)
  usage.observe(next, 'model', turn.id, turn)
  assert.equal(usage.context()?.used, 10)
  usage.flush(turn)
  usage.flush(turn)
  usage.finishSegment(turn, false)
  usage.publishFooter(turn)
  assert.deepEqual(events.filter(([type]) => type === 'usage'), [['usage', {
    sessionTokens: { input: 176, output: 44, total: 220, cacheRead: 22 }, outputTokens: 2, cacheReadTokens: 1, inputTokens: 8,
  }]])
  assert.deepEqual(events.filter(([type]) => type === 'turn_usage'), [['turn_usage', footer]])
})

test('Codex tracks real usage on cancellation but excludes it from the success footer', () => {
  const { events, emit } = capture()
  const usage = codexLiveUsage(false, emit)
  const turn = { id: 'cancel', usage: {}, cancelled: true }
  usage.observe({ total: tokens(1), last: tokens(1) }, 'model', turn.id, turn)
  usage.flush(turn)
  usage.finishSegment(turn, false)
  usage.publishFooter(turn)
  assert.equal(events.filter(([type]) => type === 'usage').length, 1)
  assert.equal(events.filter(([type]) => type === 'turn_usage').length, 0)
})

test('Claude keeps result totals separate from the last request and suppresses success-only events on cancel', async () => {
  const { events, emit } = capture()
  let reads = 0
  const usage = claudeLiveUsage(async () => { reads++; return {} }, emit)
  usage.enableSummary('2.1.315')
  const message = { subtype: 'success', usage: { input_tokens: 12, output_tokens: 4, cache_read_input_tokens: 5 } }
  const last = { model: 'model', usage: { input_tokens: 2, output_tokens: 1 } }
  usage.finish(message, false, last)
  assert.deepEqual(events, [
    ['turn_usage', { totalTokens: 21, uncachedInputTokens: 12, outputTokens: 4, cacheReadTokens: 5 }],
    ['update', { update: { sessionUpdate: 'usage_update', used: 3, size: undefined } }],
    ['usage', { outputTokens: 4, cacheReadTokens: 5, inputTokens: 17, contextUsed: 3 }],
  ])
  events.length = 0
  usage.finish(message, true, last)
  assert.deepEqual(events, [['usage', { outputTokens: 4, cacheReadTokens: 5, inputTokens: 17 }]])
  assert.equal((await usage.context())?.used, 3)
  assert.equal(reads, 0)
})

test('Claude falls back to the native summary for placeholder input, not output or turn totals', async () => {
  const { events, emit } = capture()
  const usage = claudeLiveUsage(async () => ({totalTokens:3200, rawMaxTokens:200000}), emit)
  usage.enableSummary('2.1.347')
  const result = { subtype:'success', modelUsage:{model:{contextWindow:200000}}, usage:{input_tokens:90000, output_tokens:110} }
  for (const output_tokens of [0, 15]) {
    events.length = 0
    usage.invalidate()
    usage.finish(result, false, {model:'model', usage:{input_tokens:0, output_tokens}})
    await usage.context()
    assert.deepEqual(events.filter(([type]) => type === 'update').map(([, data]) => data), [
      {update:{sessionUpdate:'usage_update', used:undefined, size:200000}},
      {update:{sessionUpdate:'usage_update', used:3200, size:200000}},
    ])
  }
  events.length = 0
  usage.finish(result, false, {model:'model', usage:{input_tokens:0, cache_read_input_tokens:230, output_tokens:6}})
  assert.ok(events.some(([type, data]) => type === 'usage' && data.contextUsed === 236))
})

test('Claude coalesces summary reads and discards a reply from before a model or prompt change', async () => {
  const requests: PromiseWithResolvers<unknown>[] = []
  const { events, emit } = capture()
  const usage = claudeLiveUsage(() => {
    const request = Promise.withResolvers<unknown>()
    requests.push(request)
    return request.promise
  }, emit)
  usage.enableSummary('2.1.316')
  usage.finish({ subtype: 'success' })
  const stale = usage.context()
  assert.equal(requests.length, 1)
  usage.invalidate()
  const current = usage.context()
  requests[0].resolve({ totalTokens: 999 })
  requests[1].resolve({ totalTokens: 5 })
  assert.equal(await stale, undefined)
  assert.equal((await current)?.used, 5)
  assert.equal((await usage.context())?.used, 5)
  assert.equal(requests.length, 2)
  assert.deepEqual(events, [])
})
