import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { nativeCatalog } from '../server/native-history.mjs'
import { createEngineRegistry } from '../registry.mjs'

const timestamp = '2026-11-20T02:30:45.000Z'
const jsonl = (rows: readonly unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'direct-chat-metrics-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

type Catalog = ReturnType<typeof nativeCatalog>
type FixtureEntry = Parameters<Catalog['metrics']>[0] & { file: string }
type PersistedMessage = Awaited<ReturnType<Catalog['messages']>>[number] & {
  turnUsage?: unknown
  completedAt?: unknown
  branchUnavailable?: unknown
}

function fixtureEntry(engine: string, file: string, remoteId = 'fixture'): FixtureEntry {
  return {
    engine, file, remoteId, id: `${engine}:${remoteId}`, cwd: dirname(file), title: 'Fixture',
    nativeTitle: undefined, createdAt: undefined, updatedAt: Date.parse(timestamp),
    nativeParent: undefined, parentId: undefined,
  }
}

async function assistantReplies(catalog: Catalog, entry: FixtureEntry) {
  const replies: readonly PersistedMessage[] = await catalog.messages(entry)
  return replies.filter(row => row.role === 'assistant')
}

test('Codex uses validated per-turn differences, excluding duplicate snapshots, rollback and unfinished work', async t => {
  const directory = await scratch(t)
  const file = join(directory, 'rollout.jsonl.zst')
  const event = <T extends object>(type: string, fields: T) => ({ type: 'event_msg', timestamp, payload: { type, ...fields } })
  const start = (turn_id: string) => event('task_started', { turn_id })
  const complete = (turn_id: string, duration_ms: number) => event('task_complete', { turn_id, duration_ms })
  const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
    input_tokens: input, output_tokens: output, cached_input_tokens: cacheRead, cache_write_input_tokens: cacheWrite,
  })
  type Counts = ReturnType<typeof usage> & { total_tokens?: number }
  const update = (total: Counts, last_token_usage: Counts, model_context_window?: number) => event('token_count', { info: {
    total_token_usage: { ...total, total_tokens: total.input_tokens + total.output_tokens }, last_token_usage,
    model_context_window,
  } })
  const baseline = usage(100, 20, 7, 1)
  const initial = update(baseline, baseline)
  const first = update(usage(160, 50, 15, 5), usage(60, 30, 8, 4))
  const second = update(usage(180, 60, 15, 7), { ...usage(20, 10, 0, 2), total_tokens: 30 }, 300)
  const third = update(usage(200, 88, 33, 7), usage(20, 28, 18, 0))
  await writeFile(file, zstdCompressSync(Buffer.from(jsonl([
    { type: 'session_meta', payload: { id: randomUUID() } }, start('first'), initial, complete('first', 4000),
    start('selected'), initial, first, first, second, complete('selected', 2000),
    start('discarded'), third, complete('discarded', 500), event('thread_rolled_back', { num_turns: 1 }),
    start('unfinished'), update(usage(205, 91, 40, 8), usage(5, 3, 7, 1)),
  ]))))
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['codex'] }) })
  assert.deepEqual(await catalog.metrics(fixtureEntry('codex', file)), {
    contextUsed: 30, contextSize: 300, inputTokens: 80, outputTokens: 40, cacheReadTokens: 8, cacheWriteTokens: 6, turnMs: 2000, tps: 20,
    sessionTokens: { input: 205, output: 91, cacheRead: 40, total: 296 },
  })

  // A capped tail with no turn baseline can still supply the native cumulative counts.
  const plain = join(directory, 'rollout.jsonl')
  await writeFile(plain, jsonl([
    { type: 'session_meta', payload: { id: randomUUID() } },
    { type: 'response_item', payload: { content: 'a'.repeat(2 * 1024 * 1024) } },
    start('last'), first, complete('last', 3500),
  ]))
  assert.deepEqual(await catalog.metrics(fixtureEntry('codex', plain)), {
    turnMs: 3500, sessionTokens: { input: 160, output: 50, cacheRead: 15, total: 210 },
  })
})

test('Codex reads native session counts without a completed turn and omits synthetic window totals', async t => {
  const directory = await scratch(t)
  const file = join(directory, 'rollout.jsonl')
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['codex'] }) })
  const metrics = async (total_token_usage: {
    input_tokens: number; output_tokens: number; cached_input_tokens?: number; reasoning_output_tokens?: number; total_tokens?: number
  }) => {
    await writeFile(file, jsonl([{ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage } } }]))
    return catalog.metrics(fixtureEntry('codex', file))
  }
  assert.deepEqual(await metrics({ input_tokens: 40, output_tokens: 10, cached_input_tokens: 25,
    reasoning_output_tokens: 7, total_tokens: 50 }), {
    sessionTokens: { input: 40, output: 10, cacheRead: 25, reasoning: 7, total: 50 },
  })
  assert.deepEqual(await metrics({ input_tokens: 40, output_tokens: 10, cached_input_tokens: -1 }), {
    sessionTokens: { input: 40, output: 10 },
  })
  assert.equal(await metrics({ input_tokens: 0, output_tokens: 0, total_tokens: 128000 }), undefined)
})

test('Codex history stamps only bounded turns and rejects replay, synthetic totals, and ambiguous deltas', async t => {
  const directory = await scratch(t)
  const file = join(directory, 'rollout.jsonl')
  const completedAt = '2026-11-20T02:32:00.000Z'
  const event = (type: string, fields: Record<string, unknown>, time = timestamp) => ({ type: 'event_msg', timestamp: time, payload: { type, ...fields } })
  const counts = (input: number, output: number, cached = 0, total = input + output) => ({ input_tokens: input, output_tokens: output,
    cached_input_tokens: cached, total_tokens: total })
  type Counts = ReturnType<typeof counts>
  const usage = (total_token_usage: Counts, last_token_usage: Counts) => event('token_count', { info: { total_token_usage, last_token_usage } })
  const turn = (id: string, ...usageRows: ReturnType<typeof usage>[]) => [event('task_started', { turn_id: id }), event('user_message', { message: `Ask ${id}` }),
    ...usageRows, event('agent_message', { message: `Reply ${id}`, phase: 'final_answer' }),
    event('task_complete', { turn_id: id }, completedAt)]
  const first = counts(50, 10, 15)
  const second = counts(75, 15, 19)
  await writeFile(file, jsonl([
    { type: 'session_meta', payload: { id: randomUUID() } },
    ...turn('validated', usage(first, first), usage(first, first), usage(second, counts(25, 5, 4))),
    ...turn('rolled back', usage(counts(80, 17, 19), counts(5, 2))), event('thread_rolled_back', { num_turns: 1 }),
    ...turn('missing baseline', usage(counts(100, 20, 20), counts(10, 3))),
    ...turn('unchanged replay', usage(counts(100, 20, 20), counts(10, 3))),
    ...turn('ambiguous', usage(counts(125, 25, 20), counts(6, 2))),
    ...turn('synthetic', usage(counts(130, 30, 20, 999), counts(5, 5))),
    ...turn('partial', usage(counts(150, 36, 20), counts(20, 6))).slice(0, -1),
  ]))
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['codex'] }) })
  const replies = await assistantReplies(catalog, fixtureEntry('codex', file))
  assert.deepEqual(replies.map(row => [row.text, row.turnUsage]), [
    ['Reply validated', { totalTokens: 90, uncachedInputTokens: 56, outputTokens: 15, cacheReadTokens: 19 }],
    ['Reply missing baseline', undefined], ['Reply unchanged replay', undefined], ['Reply ambiguous', undefined],
    ['Reply synthetic', undefined], ['Reply partial', undefined],
  ])
  assert.equal(replies[0].timestamp, Date.parse(timestamp))
  assert.equal(replies[0].completedAt, Date.parse(completedAt))
  const lastReply = replies.at(-1)
  assert.ok(lastReply)
  assert.equal(lastReply.completedAt, undefined)
  assert.equal(lastReply.branchUnavailable, true)
})

test('Claude follows the active branch and counts each model response once', async t => {
  const directory = await scratch(t)
  const remoteId = randomUUID()
  const file = join(directory, remoteId + '.jsonl')
  const row = (type: string, uuid: string, parentUuid: string | null, fields: Record<string, unknown> = {}) =>
    ({ type, uuid, parentUuid, sessionId: remoteId, ...fields })
  const usage = (input_tokens: number, output_tokens: number, cache_read_input_tokens: number, cache_creation_input_tokens: number) => ({
    input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens,
  })
  const assistant = (uuid: string, parentUuid: string, id: string, counts: ReturnType<typeof usage>, stop_reason: string) =>
    row('assistant', uuid, parentUuid, { message: { id, usage: counts, stop_reason, content: [{ type: 'text', text: uuid }] } })
  const user = (uuid: string, parentUuid: string | null) => row('user', uuid, parentUuid, { message: { content: 'New prompt' } })
  const first = usage(9, 20, 11, 4)
  await writeFile(file, jsonl([
    user('start', null), assistant('tool-text', 'start', 'request-1', first, 'tool_use'),
    assistant('tool-block', 'tool-text', 'request-1', first, 'tool_use'),
    row('user', 'tool-result', 'tool-block', { message: { content: [{ type: 'tool_result' }] } }),
    assistant('final', 'tool-result', 'request-2', usage(41, 15, 19, 1), 'end_turn'),
    row('system', 'duration', 'final', { subtype: 'turn_duration', durationMs: 5000, timestamp }),
    assistant('discarded-branch', 'tool-block', 'request-3', usage(200, 200, 200, 200), 'end_turn'),
    user('unfinished-input', 'duration'), assistant('unfinished-tool', 'unfinished-input', 'request-4', usage(50, 60, 0, 2), 'tool_use'),
    row('assistant', 'agent-finish', 'unfinished-tool', { isSidechain: true, message: { id: 'agent', stop_reason: 'end_turn' } }),
  ]))
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['claude'] }) })
  const entry = fixtureEntry('claude', file, remoteId)
  assert.deepEqual(await catalog.metrics(entry), {
    contextUsed: 76, inputTokens: 85, outputTokens: 35, cacheReadTokens: 30, cacheWriteTokens: 5, turnMs: 5000, tps: 7,
  })
  const replies = await assistantReplies(catalog, entry)
  assert.deepEqual(replies.filter(row => row.turnUsage).map(row => [row.text, row.completedAt, row.turnUsage]), [
    ['final', Date.parse(timestamp), { totalTokens: 120, uncachedInputTokens: 50, outputTokens: 35, cacheReadTokens: 30, cacheWriteTokens: 5 }],
  ])
  assert.equal(replies.some(row => row.text === 'discarded-branch'), false)
})

test('AGY sums planner calls within a completed user turn and omits unrecorded latency', async t => {
  const directory = await scratch(t)
  const remoteId = randomUUID()
  const file = join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(file), { recursive: true })
  const row = (type: string, step_index: number, source: string, fields: Record<string, unknown> = {}) =>
    ({ type, step_index, source, created_at: timestamp, status: 'DONE', ...fields })
  const user = (index: number) => row('USER_INPUT', index, 'USER_EXPLICIT', { content: `Prompt ${index}` })
  const planner = (index: number, input_tokens: number, output_tokens: number, tool_calls?: string[]) => row('PLANNER_RESPONSE', index, 'MODEL', {
    input_tokens, output_tokens, cache_read_tokens: 1, ...(tool_calls ? { tool_calls } : { content: 'Terminal answer' }),
  })
  await writeFile(file, jsonl([
    user(0), planner(1, 12, 20, ['tool']), row('GENERIC', 2, 'MODEL'), planner(3, 25, 35),
    row('SYSTEM_MESSAGE', 4, 'SYSTEM'), planner(5, 300, 500), user(6), planner(7, 900, 410, ['another tool']),
  ]))
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['agy'] }) })
  const index = join(directory, 'conversation_summaries.db')
  const entry = fixtureEntry('agy', index, remoteId)
  assert.deepEqual(await catalog.metrics(entry), {
    inputTokens: 39, outputTokens: 55, cacheReadTokens: 2,
  })
  const replies = (await assistantReplies(catalog, entry)).filter(row => row.text)
  assert.deepEqual(replies.map(row => [row.text, row.completedAt, row.turnUsage]), [
    ['Terminal answer', undefined, { totalTokens: 94, uncachedInputTokens: 37, outputTokens: 55, cacheReadTokens: 2 }],
    ['Terminal answer', undefined, undefined],
  ])
  assert.equal(await catalog.metrics(fixtureEntry('agy', index, randomUUID())), undefined)
})

test('AGY metrics and replay do not bridge a corrupt line within a turn', async t => {
  const directory = await scratch(t)
  const remoteId = randomUUID()
  const file = join(directory, 'brain', remoteId, '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(dirname(file), { recursive: true })
  const catalog = nativeCatalog({ registry: createEngineRegistry({ engines: ['agy'] }) })
  const entry = fixtureEntry('agy', join(directory, 'conversation_summaries.db'), remoteId)
  const user = (step_index: number) => ({ step_index, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'Prompt' })
  const answer = (step_index: number) => ({ step_index, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
    content: 'Reply', input_tokens: 5, cache_read_tokens: 0, output_tokens: step_index })
  for (const invalid of ['{"broken":', 'null', 'false']) {
    const damaged = jsonl([user(0)]) + invalid + '\n' + jsonl([answer(1)])
    await writeFile(file, damaged)
    assert.deepEqual((await assistantReplies(catalog, entry)).map(row => row.turnUsage), [undefined])
    assert.equal(await catalog.metrics(entry), undefined)
    await writeFile(file, damaged + jsonl([user(2)]) + '  \n' + jsonl([answer(3), user(4)]) + invalid + '\n' + jsonl([answer(5)]))
    assert.deepEqual((await assistantReplies(catalog, entry)).map(row => !!row.turnUsage), [false, true, false])
    assert.deepEqual(await catalog.metrics(entry), { inputTokens: 5, cacheReadTokens: 0, outputTokens: 3 })
  }
})

test('catalog listing does not read usage until a session is opened', async () => {
  let reads = 0
  const registry = createEngineRegistry({ engines: [] })
  registry.register({
    id: 'fixture', label: 'Fixture', start() { throw new Error('Metrics tests must not start an engine') },
    history: {
      list: () => [{ remoteId: 'session', cwd: tmpdir() }], messages: () => [],
      metrics: () => { reads++; return { outputTokens: 20 } },
    },
  })
  const catalog = nativeCatalog({ registry })
  const [entry] = (await catalog.list()).values()
  assert.equal(reads, 0)
  assert.deepEqual(await catalog.metrics(entry), { outputTokens: 20 })
  assert.equal(reads, 1)
})
