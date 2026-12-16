import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { readCodexContinuation } from '../server/codex-continuation.mjs'
import { inspectContinuation } from '../server/native-continuation.mjs'
import { messages } from '../server/codex-transcript.mjs'

const line = (type: string, payload: object, timestamp = 1800000000000) => JSON.stringify({ type, timestamp, payload }) + '\n'
const header = line('session_meta', { id: 'test', padding: 'x'.repeat(1024 * 1024) })
function turn(n: number) {
  const event = (type: string, fields = {}) => line('event_msg', { type, turn_id: String(n), ...fields }, 1800000000000 + n * 60000)
  const usage = (i: number) => ({ input_tokens: 20*i, output_tokens: 3*i, cached_input_tokens: 0, total_tokens: 23*i })
  return event('task_started') + event('user_message', { message: `ask ${n}` }) +
    event('token_count', { info: { total_token_usage: usage(n), last_token_usage: usage(1) } }) +
    event('agent_message', { message: `answer ${n}`, phase: 'final_answer' }) + event('task_complete')
}

test('an insertion immediately after a checkpoint replays the anchors and preserves the later web prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-gap-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const entry = { file: join(dir, 'rollout.jsonl'), remoteId: 'test' }
  await writeFile(entry.file, header + turn(1) + turn(2))
  const first = await readCodexContinuation(entry, [])
  const cursor = first.checkpoint?.(first.rows)
  assert.ok(cursor)
  await appendFile(entry.file, turn(3) + turn(4))
  const native = await messages(entry)
  const web = [...first.rows, ...native.slice(-2)]
  const offsets: number[] = []
  const inspected = await inspectContinuation(web, { switched: false }, async position => {
    const window = await readCodexContinuation(entry, web, position)
    offsets.push(window.start)
    return window
  }, cursor)
  assert.deepEqual(offsets, [first.rows.length, 0])
  assert.ok(inspected?.result.status === 'synced')
  assert.deepEqual(inspected.result.messages, native)
  assert.equal(inspected.result.messages.at(-2), web.at(-2))
})

test('large Codex continuations verify both prefixes, preserve usage and replay rollbacks or edits in full', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-continuation-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const entry = { file: join(dir, 'rollout.jsonl'), remoteId: 'test' }
  const initial = header + turn(1)
  await writeFile(entry.file, initial)
  const first = await readCodexContinuation(entry, [])
  const web = first.rows
  const cursor = first.checkpoint?.(web)
  assert.ok(cursor)
  assert.equal(first.checkpoint?.(web.slice(0, 1)), undefined)
  await appendFile(entry.file, turn(2))
  const next = await readCodexContinuation(entry, web, cursor)
  assert.equal(next.start, web.length)
  assert.deepEqual(next.rows, (await messages(entry)).slice(web.length))
  const reply = next.rows.at(-1)
  assert.ok(reply?.role === 'assistant' && reply.turnUsage?.totalTokens === 23)
  assert.equal((await readCodexContinuation(entry, [{ ...web[0], text: 'changed' }, web[1]], cursor)).start, 0)
  assert.equal((await readCodexContinuation({ ...entry, remoteId: 'other' }, web, cursor)).start, 0)
  await appendFile(entry.file, line('event_msg', { type: 'thread_rolled_back', num_turns: 2 }) + turn(3))
  const replay = await readCodexContinuation(entry, web, cursor)
  assert.equal(replay.start, 0)
  assert.deepEqual(replay.rows, await messages(entry))
  await writeFile(entry.file, initial.replace('ask 1', 'ask 9') + turn(2))
  const rewrite = await readCodexContinuation(entry, web, cursor)
  assert.equal(rewrite.start, 0)
  assert.equal(rewrite.rows[0].text, 'ask 9')
})
