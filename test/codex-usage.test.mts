import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexRateLimits, codexRequestContext } from '../server/codex-usage.mts'

test('prefers named buckets and preserves order, label caps, and partial windows', () => {
  const poolId = 'x'.repeat(101)
  assert.deepEqual(codexRateLimits({
    rateLimits: { primary: { usedPercent: 9 } },
    rateLimitsByLimitId: {
      codex: {
        limitName: '   ',
        primary: { usedPercent: 0, resetsAt: 1.125, windowDurationMins: 1440 },
        secondary: { usedPercent: 105.5, resetsAt: '2', windowDurationMins: 120 },
      },
      [poolId]: { primary: { usedPercent: -1, resetsAt: 2, windowDurationMins: 15 } },
      named: { limitName: `  ${'n'.repeat(101)}  `, secondary: { usedPercent: 4, windowDurationMins: '60' } },
    },
  }), {
    status: 'available',
    limits: [
      { poolId: 'codex', poolLabel: 'Codex', windowLabel: '1d', label: 'Codex 1d', usedPercent: 0, resetsAt: 1125 },
      { poolId: 'codex', poolLabel: 'Codex', windowLabel: '2h', label: 'Codex 2h', usedPercent: 105.5, resetsAt: undefined },
      { poolId, poolLabel: poolId.slice(0, 100), windowLabel: '15 min', label: `${poolId.slice(0, 100)} 15 min`, usedPercent: undefined, resetsAt: 2000 },
      { poolId: 'named', poolLabel: 'n'.repeat(100), windowLabel: 'Secondary', label: `${'n'.repeat(100)} Secondary`, usedPercent: 4, resetsAt: undefined },
    ],
  })
})

test('falls back only for empty buckets and handles invalid rate-limit data', () => {
  const rateLimits = {
    limitId: 7,
    primary: { usedPercent: 1, resetsAt: Symbol('invalid'), windowDurationMins: 0 },
    secondary: { usedPercent: Infinity, resetsAt: 1n },
  }
  assert.deepEqual(codexRateLimits({ rateLimitsByLimitId: {}, rateLimits }), {
    status: 'available',
    limits: [{ poolId: 'codex', poolLabel: 'Codex', windowLabel: 'Primary', label: 'Codex Primary', usedPercent: 1, resetsAt: undefined }],
  })
  const unavailable = { status: 'unavailable', limits: [] }
  assert.deepEqual(codexRateLimits(), unavailable)
  for (const reply of [null, 42, { rateLimitsByLimitId: { broken: null }, rateLimits },
    { rateLimits: { primary: { usedPercent: '1', resetsAt: 0.0001 }, secondary: { resetsAt: Number.MAX_SAFE_INTEGER } } }]) {
    assert.deepEqual(codexRateLimits(reply), unavailable)
  }
})

test('accepts camelCase and snake_case context fields with nullish precedence', () => {
  assert.deepEqual(codexRequestContext({
    modelContextWindow: 256,
    model_context_window: 512,
    last: { totalTokens: 0, total_tokens: 10, inputTokens: null, input_tokens: 4, outputTokens: 6,
      cached_input_tokens: 2, cacheWriteInputTokens: 1, reasoning_output_tokens: 3 },
    last_token_usage: { total_tokens: 20 },
  }, 'synthetic-model'), {
    source: 'lastRequest', model: 'synthetic-model', used: 0, size: 256,
    requestTokens: { input: 4, output: 6, cacheRead: 2, cacheWrite: 1, reasoning: 3 },
  })
  assert.deepEqual(codexRequestContext({
    last: null, last_token_usage: { total_tokens: 7, cache_write_input_tokens: 0 },
    modelContextWindow: null, model_context_window: 64,
  }), { source: 'lastRequest', model: undefined, used: 7, size: 64, requestTokens: { cacheWrite: 0 } })
})

test('does not coerce invalid counts or fall through non-nullish aliases', () => {
  assert.deepEqual(codexRequestContext({
    modelContextWindow: 0, model_context_window: 64,
    last: { totalTokens: '10', inputTokens: -1, input_tokens: 3, outputTokens: 0,
      cachedInputTokens: 1.5, cacheWriteInputTokens: Infinity, reasoningOutputTokens: Number.MAX_SAFE_INTEGER + 1 },
  }), { source: 'lastRequest', model: undefined, used: undefined, size: undefined, requestTokens: { output: 0 } })
  assert.deepEqual(codexRequestContext({ model_context_window: 32 }), {
    source: 'lastRequest', model: undefined, used: undefined, size: 32, requestTokens: {},
  })
  for (const info of [undefined, null, 'bad', [], { last: false, last_token_usage: { total_tokens: 7 } }]) {
    assert.equal(codexRequestContext(info), undefined)
  }
})

test('returns a full window only for the synthetic overflow counters', () => {
  const info = { model_context_window: 128, last: { totalTokens: 4 },
    total_token_usage: { total_tokens: 128, input_tokens: 0, output_tokens: 0 } }
  assert.deepEqual(codexRequestContext(info, 'synthetic-model'), { model: 'synthetic-model', used: 128, size: 128 })
  assert.deepEqual(codexRequestContext({ ...info, total: { totalTokens: 128, inputTokens: 0, outputTokens: 1 } }), {
    source: 'lastRequest', model: undefined, used: 4, size: 128, requestTokens: {},
  })
})
