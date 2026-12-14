import assert from 'node:assert/strict'
import test from 'node:test'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { generateGemini, type GeminiPacket } from '../server/gemini-dsh-response.mts'

const context = { provider: 'fixture-provider', model: 'fixture-model', signal: new AbortController().signal }
const stop = { type: 'finish', reason: { kind: 'stop' } } as const
const maxTokens = { type: 'finish', reason: { kind: 'max-tokens' } } as const
const toolCalls = { type: 'finish', reason: { kind: 'tool-calls' } } as const
const zeroUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }
type Part = GeminiPacket['candidates'][0]['content']['parts'][number]
type UsageMetadata = NonNullable<GeminiPacket['usageMetadata']>

async function* chunksOf(chunks: StreamChunk[]) {
  yield* chunks
}

function packet(parts: Part[], finishReason?: 'STOP' | 'MAX_TOKENS', usageMetadata: UsageMetadata = zeroUsage): GeminiPacket {
  return {
    candidates: [{ content: { role: 'model', parts }, index: 0, ...(finishReason ? { finishReason } : {}) }],
    ...(finishReason ? { usageMetadata } : {}),
  }
}

function call(id: string, args: Record<string, unknown>): Part {
  return { functionCall: { id, name: 'read', args } }
}

function endCall(index: number, id: string, args: string): StreamChunk {
  return { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(id), name: 'read', arguments: args } }
}

function callDelta(index: number, id: string, args: string, name?: string): StreamChunk {
  return { type: 'tool-call-delta', index, id: ToolCallId(id), name, argumentsDelta: args }
}

async function streamed(chunks: StreamChunk[], options: Parameters<typeof generateGemini>[1] = context) {
  const updates: GeminiPacket[] = []
  const terminal = await generateGemini(chunksOf(chunks), options, async value => { updates.push(value) })
  return { updates, terminal }
}

test('commits buffered concurrent parts in first-seen order in both modes', async () => {
  const chunks: StreamChunk[] = [
    { type: 'block-start', index: 41, blockType: 'tool-call' },
    { type: 'reasoning-delta', index: 9, text: 'think' },
    { type: 'block-end', index: 9, block: { type: 'reasoning', text: 'think!' } },
    callDelta(41, 'first', '{"path":'),
    { type: 'text-delta', index: 2, text: 'ans' },
    callDelta(41, 'first', '', 'read'),
    endCall(31, 'second', ''),
    { type: 'block-end', index: 2, block: { type: 'text', text: 'answer' } },
    { type: 'text-delta', index: 2, text: 'ignored after end' },
    endCall(41, 'first', '{"path":"x"}'),
    toolCalls,
  ]
  assert.deepEqual(await streamed(chunks), {
    updates: [
      packet([call('first', { path: 'x' })]),
      packet([{ thought: true, text: 'think!' }]),
      packet([{ text: 'answer' }]),
      packet([call('second', {})]),
    ],
    terminal: packet([], 'STOP'),
  })
  assert.deepEqual(await generateGemini(chunksOf(chunks), context), packet([
    call('first', { path: 'x' }), { thought: true, text: 'think!' }, { text: 'answer' }, call('second', {}),
  ], 'STOP'))
})

test('awaits intermediate writes and returns the terminal packet without writing it', async () => {
  let writes = 0
  async function* source(): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'answer' }
    assert.equal(writes, 1)
    yield endCall(1, 'held', '{}')
    assert.equal(writes, 1, 'a complete call must not escape before finish')
    yield toolCalls
    assert.fail('read beyond finish')
  }
  const terminal = await generateGemini(source(), context, async value => {
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(value, packet([writes === 0 ? { text: 'answer' } : call('held', {})]))
    writes += 1
  })
  assert.equal(writes, 2)
  assert.deepEqual(terminal, packet([], 'STOP'))
})

test('uses the last usage and counts uncached, cached and cache-written input without double-counting thoughts', async () => {
  const chunks: StreamChunk[] = [
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 200 } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 4, cacheWriteTokens: 2, reasoningTokens: 8 } },
    stop,
  ]
  const expected = packet([], 'STOP', {
    promptTokenCount: 16, candidatesTokenCount: 20, totalTokenCount: 36,
    cachedContentTokenCount: 4, thoughtsTokenCount: 8,
  })
  assert.deepEqual(await streamed(chunks), { updates: [], terminal: expected })
  assert.deepEqual(await generateGemini(chunksOf(chunks), context), expected)
  for (const reasoningTokens of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const { terminal } = await streamed([
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens } }, stop,
    ])
    assert.deepEqual(terminal, packet([], 'STOP'))
  }
})

test('binds replay signatures by first-seen position and emits them after thought text', async () => {
  const replay = {
    response: { kind: 'deepseek-messages', version: 1, model: context.model },
    blocks: [{ type: 'reasoning', signature: 'sig-first' }, { type: 'text' }, { type: 'reasoning', signature: 'sig-last' }],
  }
  const chunks: StreamChunk[] = [
    { type: 'block-end', index: 100, block: { type: 'reasoning', text: 'first' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } },
    { type: 'reasoning-delta', index: 2, text: 'last' },
    { ...stop, replayState: replay },
  ]
  const encode = (value: string) => Buffer.from('dsh-deepseek-v1:' +
    Buffer.from(JSON.stringify([context.provider, context.model, value])).toString('base64url')).toString('base64')
  const signaturePacket = (value: string) => packet([{ thought: true, text: '', thoughtSignature: encode(value) }])
  const updates = [packet([{ thought: true, text: 'first' }]), packet([{ text: 'answer' }]), packet([{ thought: true, text: 'last' }])]
  for (const deferReasoningStop of [undefined, true, false]) {
    const options = { ...context, deferReasoningStop }
    const { updates: actual } = await streamed(chunks, options)
    assert.deepEqual(actual, [...updates, ...(deferReasoningStop === false ? [] : [signaturePacket('sig-first')]), signaturePacket('sig-last')])
    assert.deepEqual(await generateGemini(chunksOf(chunks), options), packet([
      { thought: true, text: 'first', thoughtSignature: encode('sig-first') },
      { text: 'answer' }, { thought: true, text: 'last', thoughtSignature: encode('sig-last') },
    ], 'STOP'))
  }
  assert.deepEqual((await streamed([...chunks.slice(0, -1), stop])).updates, updates)
})

test('uses conflicting final arguments offline but preserves the streamed deltas', async () => {
  const chunks = [callDelta(0, 'c', '{"path":"delta"}', 'read'), endCall(0, 'c', '{"path":"end"}'), toolCalls]
  assert.deepEqual(await streamed(chunks), { updates: [packet([call('c', { path: 'delta' })])], terminal: packet([], 'STOP') })
  assert.deepEqual(await generateGemini(chunksOf(chunks), context), packet([call('c', { path: 'end' })], 'STOP'))
})

test('max-tokens omits all calls, even completed ones, without hiding later text', async () => {
  const chunks: StreamChunk[] = [
    endCall(0, 'complete', '{"path":"x"}'),
    callDelta(1, 'broken', '{"path":', 'read'),
    callDelta(2, 'open', '{}', 'read'),
    callDelta(3, 'unnamed', '{}'),
    { type: 'text-delta', index: 4, text: 'blocked in stream' },
    endCall(5, 'blocked', '{}'),
    maxTokens,
  ]
  assert.deepEqual(await streamed(chunks), {
    updates: [packet([{ text: 'blocked in stream' }])],
    terminal: packet([], 'MAX_TOKENS'),
  })
  assert.deepEqual(await generateGemini(chunksOf(chunks), context), packet([{ text: 'blocked in stream' }], 'MAX_TOKENS'))
})

test('suppresses invalid streamed tool JSON, then rejects successful finishes with the legacy error', async () => {
  for (const invalid of ['{"path":', '[]', 'null', '3', '"text"']) {
    const chunks: StreamChunk[] = [endCall(0, 'bad', invalid), { type: 'text-delta', index: 1, text: 'still sent' }, toolCalls]
    const updates: GeminiPacket[] = []
    await assert.rejects(generateGemini(chunksOf(chunks), context, async value => { updates.push(value) }), {
      status: 502, message: 'The DSH model request failed.',
    })
    assert.deepEqual(updates, [packet([{ text: 'still sent' }])])
    await assert.rejects(generateGemini(chunksOf(chunks), context), {
      status: 502, message: 'The DSH model returned an invalid response.',
    })
  }
})

test('reports model failures before a terminal packet even after output or unusable JSON', async () => {
  const failure: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'provider detail' } } }
  const expected = { status: 429, message: 'The DSH model provider rate limit was exceeded.' }
  for (const prefix of [[], [endCall(0, 'valid', '{}'), endCall(2, 'bad', '['), { type: 'text-delta', index: 1, text: 'partial' } as const]]) {
    const updates: GeminiPacket[] = []
    await assert.rejects(generateGemini(chunksOf([...prefix, failure]), context, async value => { updates.push(value) }), expected)
    assert.deepEqual(updates, prefix.length ? [packet([{ text: 'partial' }])] : [])
  }
})

test('rejects a missing finish, missing tool identity, and unsupported or mismatched block types', async () => {
  const malformed = { status: 502, message: 'The DSH model returned an invalid response.' }
  const cases: StreamChunk[][] = [
    [{ type: 'text-delta', index: 0, text: 'missing finish' }],
    [callDelta(0, 'unnamed', '{}'), toolCalls],
    [{ type: 'block-start', index: 0, blockType: 'image' }, stop],
    [{ type: 'text-delta', index: 0, text: 'x' }, { type: 'reasoning-delta', index: 0, text: 'mismatch' }, stop],
  ]
  for (const chunks of cases) {
    await assert.rejects(streamed(chunks), malformed)
    await assert.rejects(generateGemini(chunksOf(chunks), context), malformed)
  }
})

test('honors an aborted signal without writing a packet', async () => {
  const controller = new AbortController()
  const cause = new Error('fixture cancellation')
  controller.abort(cause)
  await assert.rejects(generateGemini(chunksOf([
    { type: 'text-delta', index: 0, text: 'not sent' }, stop,
  ]), { ...context, signal: controller.signal }, async () => assert.fail('wrote after cancellation')), error => error === cause)
})
