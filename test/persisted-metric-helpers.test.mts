import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { codexSessionTokens, metricCount, recentTranscript, summedUsage, totalInput, turnMetrics } from '../server/persisted-metrics.mts'

test('metricCount narrows unknown values and totalInput validates the individual counts', () => {
  const raw: unknown[] = [null, undefined, '2', 1n, -1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1, 0, 2]
  const valid: number[] = raw.filter(metricCount)
  assert.deepEqual(valid, [0, 2])
  assert.equal(totalInput(), 0)
  assert.equal(totalInput(...valid), 2)
  assert.equal(totalInput(1, null), undefined)
  assert.equal(totalInput(Number.MAX_SAFE_INTEGER, 1), Number.MAX_SAFE_INTEGER + 1)
})

test('summedUsage accepts selectors or keys and omits missing, invalid, or overflowing sums', () => {
  const requests = [{ input: 1, output: 2, cache: 0, large: Number.MAX_SAFE_INTEGER }, { input: 2, output: 3, cache: null, large: 1 }]
  assert.deepEqual(summedUsage(requests, {
    inputTokens: 'input', outputTokens: request => request.output, cacheReadTokens: 'cache',
    missing: 'missing', overflow: 'large',
  }), { inputTokens: 3, outputTokens: 5 })
  assert.deepEqual(summedUsage([], { inputTokens: 'input' }), {})
  assert.deepEqual(summedUsage([requests[0], undefined], { inputTokens: 'input' }), {})
})

test('codexSessionTokens resolves aliases and drops invalid or inconsistent counts', () => {
  assert.deepEqual(codexSessionTokens({ inputTokens: null, input_tokens: 4, outputTokens: 3, output_tokens: 5,
    cachedInputTokens: 5, reasoning_output_tokens: 2, total_tokens: 7 }), { input: 4, output: 3, reasoning: 2, total: 7 })
  assert.deepEqual(codexSessionTokens({ inputTokens: '4', input_tokens: 4, reasoningOutputTokens: 0 }), { reasoning: 0 })
  assert.equal(codexSessionTokens({ input_tokens: 0, output_tokens: 0, total_tokens: 100 }), undefined)
  assert.equal(codexSessionTokens({}), undefined)
})

test('turnMetrics preserves counts and calculates throughput only with a usable duration', () => {
  const counts = { outputTokens: 2, contextUsed: 4 }
  assert.deepEqual(turnMetrics(counts, 300), { ...counts, turnMs: 300, tps: 6.7 })
  assert.deepEqual(turnMetrics(counts, 0), { ...counts, turnMs: 0 })
  assert.deepEqual(turnMetrics(counts, '300'), counts)
  assert.deepEqual(turnMetrics({ outputTokens: null }, 1), { outputTokens: null, turnMs: 1 })
  assert.equal(turnMetrics({}, -1), undefined)
  assert.deepEqual(counts, { outputTokens: 2, contextUsed: 4 })
})

test('recentTranscript keeps objects and arrays, and skips clipped or invalid lines', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'direct-chat-metric-helpers-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const plain = join(directory, 'transcript.jsonl')
  const compressed = `${plain}.zst`
  const rows = '{"id":1}\nnot json\nnull\n3\n[2]\n{"id":3}'
  const expected = [{ id: 1 }, [2], { id: 3 }]
  for (const content of [rows, `{"clipped":"${'x'.repeat(2 * 1024 * 1024)}"}\n${rows}`]) {
    await writeFile(plain, content)
    await writeFile(compressed, zstdCompressSync(Buffer.from(content)))
    assert.deepEqual(await recentTranscript(plain), expected)
    assert.deepEqual(await recentTranscript(compressed), expected)
  }
})
