import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { messages } from '../server/codex-transcript.mts'

const timestamp = '2026-10-04T08:04:02.345Z'
const event = (type: string, fields: Record<string, unknown>, time?: string) =>
  ({ type: 'event_msg', timestamp: time, payload: { type, ...fields } })
const response = (type: string, fields: Record<string, unknown>) => ({ type: 'response_item', payload: { type, ...fields } })

async function replay(t: TestContext, entries: unknown[], compressed = false) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-transcript-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, compressed ? 'rollout.jsonl.zst' : 'rollout.jsonl')
  const jsonl = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  await writeFile(file, compressed ? zstdCompressSync(jsonl) : jsonl)
  return messages({ file })
}

test('replays mixed Codex records without duplicating messages, reasoning or shell wrappers', async t => {
  const command = { type: 'CommandExecution', id: 7, command: ['echo', 'hello world'], source: 'unified_exec_startup' }
  const rows = await replay(t, [
    response('message', { role: 'user', content: '  Question  ' }),
    event('item_completed', { item: { type: 'UserMessage', id: 'user', content: [{ type: 'Text', text: '  Question  ' }] } }, timestamp),
    event('agent_message', { message: 'Checking' }),
    event('agent_reasoning', { text: ' Inspect ' }),
    response('reasoning', { summary: [{ text: 'Inspect' }] }),
    response('custom_tool_call', { name: 'exec', call_id: 'wrapper', input: 'fixture wrapper' }),
    response('function_call', { name: 'exec_command', call_id: 7, arguments: '{"cmd":"echo initial"}' }),
    event('item_started', { item: command }),
    event('terminal_interaction', { call_id: 7, stdin: 'fixture input' }),
    response('function_call_output', { call_id: 7, output: 'Wall time: 1 seconds\nProcess exited with code 2\nOutput:\nprovisional' }),
    response('custom_tool_call_output', { call_id: 'wrapper' }),
    response('message', { role: 'assistant', id: 'answer', content: 'Done' }),
    event('item_completed', { item: { ...command, stdout: 'finished', exit_code: 0 } }),
    event('agent_message', { id: 'answer', message: 'Do not replace original text', phase: 'final_answer' }, timestamp),
  ])

  const tool = { toolCallId: 7, title: 'Shell: echo hello world', status: 'completed', kind: 'execute',
    execution: { command: "echo 'hello world'", input: 'fixture input', stdout: 'finished', exitCode: 0 } }
  assert.deepEqual(rows, [
    { role: 'user', text: '  Question  ', timestamp: Date.parse(timestamp) },
    { role: 'assistant', text: 'Checking', phase: 'commentary' },
    { role: 'assistant', text: 'Done', phase: 'final_answer', timestamp: Date.parse(timestamp), thought: 'Inspect',
      tools: [tool], steps: [{ kind: 'thought', text: 'Inspect' }, { kind: 'tool', tool }] },
  ])
  const reply = rows[2]
  assert.equal(reply.role, 'assistant')
  const step = reply.steps?.[1]
  assert.equal(step?.kind, 'tool')
  assert.equal(step.tool, reply.tools?.[0])
})

test('replays both Codex web search history layouts and preserves the following answer', async t => {
  const url = 'https://example.test/manual'
  const rawUrl = 'https://fixture-user:fixture-pass@example.test/manual?token=fixture-token#fixture-anchor'
  const search = { type: 'search', query: 'fixture manual', queries: ['fixture manual', 'fixture setup'] }
  const open = { type: 'open_page', url: rawUrl }
  const rows = await replay(t, [
    event('task_started', { turn_id: 'search-turn' }),
    event('user_message', { message: 'Find the manual.' }),
    event('agent_message', { message: 'Checking.', phase: 'commentary' }),
    event('web_search_begin', { call_id: 'search' }),
    event('web_search_end', { call_id: 'search', query: 'fixture manual', action: search }),
    response('web_search_call', { id: 'search', status: 'completed', action: search }),
    event('item_completed', { item: { type: 'WebSearch', id: 'open', query: rawUrl, action: open } }),
    response('web_search_call', { id: 'open', status: 'completed', action: open }),
    response('function_call', { namespace: 'web', name: 'run', call_id: 'extension' }),
    event('item_completed', { item: { type: 'Extension', kind: 'web.search', id: 'extension', query: '',
      action: { type: 'findInPage', url: rawUrl, pattern: 'setup' } } }),
    response('web_search_call', { status: 'completed', action: { type: 'find_in_page', url: rawUrl, pattern: 'install' } }),
    event('item_completed', { item: { type: 'webSearch', id: 'fallback', query: 'legacy query', action: null } }),
    event('item_completed', { item: { type: 'AgentMessage', id: 'answer', phase: 'final_answer',
      content: [{ type: 'Text', text: 'See the manual.' }] } }),
    response('message', { id: 'answer', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'See the manual.' }] }),
    event('task_complete', { turn_id: 'search-turn' }, timestamp),
  ])
  assert.deepEqual(rows.map(row => row.text), ['Find the manual.', 'Checking.', 'See the manual.'])
  const reply = rows[2]
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.phase, 'final_answer')
  assert.equal(reply.completedAt, Date.parse(timestamp))
  assert.deepEqual(reply.tools?.map(tool => [tool.kind, tool.status, tool.title, tool.locations]), [
    ['search', 'completed', 'Web search: fixture manual; fixture setup', undefined],
    ['search', 'completed', `Web search: ${url}`, undefined],
    ['search', 'completed', `Web search: 'setup' in ${url}`, undefined],
    ['search', 'completed', `Web search: 'install' in ${url}`, undefined],
    ['search', 'completed', 'Web search: legacy query', undefined],
  ])
  assert.deepEqual(reply.steps, reply.tools?.map(tool => ({ kind: 'tool', tool })))
})

test('retains the completed footer across rollback and distinguishes aborted and open turns', async t => {
  const usage = { input_tokens: 9, cached_input_tokens: 2, output_tokens: 4, reasoning_output_tokens: 1, total_tokens: 13 }
  const turn = (id: string) => [event('task_started', { turn_id: id }), event('user_message', { message: id }),
    event('agent_message', { message: `${id} reply`, phase: 'final_answer' })]
  const rows = await replay(t, [
    { type: 'session_meta', payload: {} }, ...turn('completed'),
    event('token_count', { info: { total_token_usage: usage, last_token_usage: usage } }),
    event('task_complete', { turn_id: 'completed' }, timestamp),
    ...turn('discarded'), event('thread_rolled_back', { num_turns: 1 }),
    ...turn('aborted'), event('turn_aborted', { turn_id: 'aborted' }, timestamp),
    ...turn('open'),
  ])
  assert.deepEqual(rows, [
    { role: 'user', text: 'completed' },
    { role: 'assistant', text: 'completed reply', phase: 'final_answer', completedAt: Date.parse(timestamp),
      turnUsage: { totalTokens: 13, uncachedInputTokens: 7, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 1 } },
    { role: 'user', text: 'aborted' },
    { role: 'assistant', text: 'aborted reply', phase: 'final_answer', interrupted: true },
    { role: 'user', text: 'open' },
    { role: 'assistant', text: 'open reply', phase: 'final_answer', branchUnavailable: true },
  ])
})

test('falls back to legacy text in compressed transcripts with only modern activity', async t => {
  const rows = await replay(t, [
    { type: 'message', role: 'user', content: '  <environment_context>hidden' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Question' }] },
    { type: 'message', role: 'assistant', content: 'Progress' },
    { type: 'message', role: 'assistant', content: 'Answer', timestamp },
    response('message', { role: 'assistant', channel: 'analysis', content: 'Discard' }),
    response('custom_tool_call', { name: 'exec', input: 'fixture without visible answer' }),
  ], true)
  assert.deepEqual(rows, [
    { role: 'user', text: 'Question' },
    { role: 'assistant', text: 'Progress', phase: 'commentary' },
    { role: 'assistant', text: 'Answer', timestamp: Date.parse(timestamp) },
  ])
})

test('preserves replay errors for malformed falsy IDs and null write_stdin arguments', async t => {
  for (const id of [0, false, '']) {
    await assert.rejects(replay(t, [event('user_message', { id, message: 'Question' })]), { name: 'TypeError', message: /reading 'role'/ })
  }
  await assert.rejects(replay(t, [response('function_call', { name: 'write_stdin', arguments: 'null' })]), {
    name: 'TypeError', message: /reading 'chars'/,
  })
})
