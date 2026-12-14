import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  codexUsageSnapshot, combinedTurnUsage, recordCodexTurnUsage, tokenCounts, turnUsage, zeroCodexUsage,
  type CodexTurnCounter,
} from '../engines/turn-usage.mts'

test('tokenCounts keeps only nonnegative safe integers, independently per field', () => {
  assert.deepEqual(tokenCounts(1, 2, 3, 4), { outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 3, inputTokens: 4 })
  assert.deepEqual(tokenCounts(0, null, undefined, Number.MAX_SAFE_INTEGER), { outputTokens: 0, inputTokens: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(tokenCounts('1', -1, 0.5, Number.MAX_SAFE_INTEGER + 1), {})
})

test('turnUsage distinguishes absent and zero counts and omits unsupported reasoning', () => {
  assert.equal(turnUsage(), undefined)
  assert.equal(turnUsage({ inputTokens: 1, outputTokens: null }), undefined)
  assert.equal(turnUsage({ inputTokens: 1, outputTokens: '2' }), undefined)
  assert.equal(turnUsage({ inputTokens: 1, outputTokens: 2, cacheReadTokens: 2 }), undefined)
  assert.equal(turnUsage({ inputTokens: 1, outputTokens: 2, cacheWriteTokens: -1 }), undefined)
  assert.equal(turnUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 }), undefined)
  assert.equal(turnUsage({ inputTokens: 0, outputTokens: 0 }), undefined)
  assert.deepEqual(turnUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null }, true),
    { totalTokens: 0, uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })
  assert.deepEqual(turnUsage({ inputTokens: 3, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1, reasoningTokens: 3 }),
    { totalTokens: 5, uncachedInputTokens: 1, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1 })
})

test('combinedTurnUsage requires every part and sums only fully reported fields', () => {
  const first = turnUsage({ inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 2 })
  const second = turnUsage({ inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, reasoningTokens: 1 })
  const empty = turnUsage({ inputTokens: 0, outputTokens: 0 }, true)
  assert.ok(first && second && empty)
  assert.equal(combinedTurnUsage([]), undefined)
  assert.equal(combinedTurnUsage([first, undefined]), undefined)
  assert.equal(combinedTurnUsage([first, null]), undefined)
  assert.equal(combinedTurnUsage([empty]), undefined)
  assert.equal(combinedTurnUsage([empty, empty]), undefined)
  assert.equal(combinedTurnUsage([first]), first)
  assert.deepEqual(combinedTurnUsage([first, second]),
    { totalTokens: 10, uncachedInputTokens: 3, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 3 })
  assert.equal(combinedTurnUsage([turnUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 }), second]), undefined)
})

const live = { inputTokens: 5, outputTokens: 3, cachedInputTokens: 2, totalTokens: 8 }

test('codexUsageSnapshot uses stored counts first and preserves optional raw values', () => {
  const raw: unknown = { ...live, input_tokens: 6, output_tokens: null, cached_input_tokens: 1, total_tokens: 9,
    cache_write_input_tokens: null, cacheWriteInputTokens: null, reasoning_output_tokens: '2' }
  assert.deepEqual(codexUsageSnapshot(raw),
    { inputTokens: 6, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: null, reasoningTokens: '2', totalTokens: 9 })
  assert.deepEqual(codexUsageSnapshot(live),
    { inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: undefined, reasoningTokens: undefined, totalTokens: 8 })
  for (const invalid of [undefined, null, 'usage', [], {}, { ...live, cachedInputTokens: null }, { ...live, totalTokens: 9 },
    { ...live, cacheWriteInputTokens: 4 }, { ...live, cacheWriteInputTokens: -1 }, { ...live, input_tokens: '5' }]) {
    assert.equal(codexUsageSnapshot(invalid), undefined)
  }
})

test('recordCodexTurnUsage skips duplicate totals and accumulates verified advances', () => {
  const turn: CodexTurnCounter = {}
  const first = codexUsageSnapshot({ ...live, reasoningOutputTokens: 1 })
  const duplicate = codexUsageSnapshot({ ...live, reasoningOutputTokens: 3 })
  assert.ok(first && duplicate)
  recordCodexTurnUsage(turn, first, duplicate, undefined)
  assert.deepEqual(turn, {})
  recordCodexTurnUsage(turn, zeroCodexUsage, first, first)
  const second = codexUsageSnapshot({ inputTokens: 10, outputTokens: 6, cachedInputTokens: 4, totalTokens: 16,
    cacheWriteInputTokens: null, reasoningOutputTokens: 2 })
  recordCodexTurnUsage(turn, first, second, first)
  assert.deepEqual(turn.counts, { inputTokens: 10, outputTokens: 6, cacheReadTokens: 4, totalTokens: 16,
    cacheWriteTokens: 0, reasoningTokens: 2 })
  recordCodexTurnUsage(turn, second, first, first)
  assert.equal(turn.invalid, true)
  assert.equal(turn.counts?.totalTokens, 16)
})

test('recordCodexTurnUsage rejects missing or mismatched snapshots', () => {
  const first = codexUsageSnapshot(live)
  const mismatch = codexUsageSnapshot({ ...live, cachedInputTokens: 0 })
  for (const [previous, current, last] of [[null, first, first], [zeroCodexUsage, undefined, first],
    [zeroCodexUsage, first, undefined], [zeroCodexUsage, first, mismatch]] as const) {
    const turn: CodexTurnCounter = {}
    recordCodexTurnUsage(turn, previous, current, last)
    assert.deepEqual(turn, { invalid: true })
  }
})

test('recordCodexTurnUsage preserves null reasoning coercion and drops unknown reasoning for the turn', () => {
  const first = codexUsageSnapshot({ ...live, reasoningOutputTokens: 2 })
  const turn: CodexTurnCounter = {}
  const previous = { ...zeroCodexUsage, reasoningTokens: null }
  const current = codexUsageSnapshot({ ...live, reasoningOutputTokens: '2' })
  recordCodexTurnUsage(turn, previous, current, first)
  assert.equal(turn.counts?.reasoningTokens, 2)

  const missing = codexUsageSnapshot({ inputTokens: 10, outputTokens: 6, cachedInputTokens: 4, totalTokens: 16 })
  recordCodexTurnUsage(turn, current, missing, first)
  assert.equal(turn.counts?.reasoningTokens, null)
  recordCodexTurnUsage(turn, zeroCodexUsage, first, first)
  assert.equal(turn.counts?.reasoningTokens, null)
  assert.equal(turn.counts?.totalTokens, 24)
  assert.equal(turn.invalid, undefined)
})
