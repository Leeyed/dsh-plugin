import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EngineEvents } from '../engines/types.mjs'
import { claudeShellTasks, claudeStream, type ClaudeStreamTurn, type ClaudeStreamUpdate } from '../server/claude-stream.mts'
import { claudeAgentEvents } from '../server/cli-agent-events.mts'

type OnToolResult = Parameters<typeof claudeStream>[0]['onToolResult']
type Message = Parameters<ReturnType<typeof claudeStream>>[0]
type Blocks = Extract<NonNullable<Message['message']>['content'], readonly unknown[]>

function fixture() {
  const turn: ClaudeStreamTurn = { items: new Map(), streamed: new Set() }
  const updates: ClaudeStreamUpdate[] = []
  const order: string[] = []
  const chunks: [string, string][] = []
  const checkedPaths: string[] = []
  const results: Parameters<OnToolResult>[] = []
  const agents: EngineEvents['agent'][] = []
  const agentEvents = claudeAgentEvents((_, agent) => { agents.push(agent) })
  const handle = claudeStream({
    registerShell: claudeShellTasks(() => {}).register,
    update: (kind, text) => { chunks.push([kind, text]); order.push(text) },
    publish: update => {
      updates.push(update)
      order.push('toolCallId' in update ? `${update.sessionUpdate}:${update.toolCallId}` : update.sessionUpdate)
    },
    isPlanPath: path => { checkedPaths.push(path); return path === '.claude/plans/demo.md' },
    onToolResult: (...args) => {
      results.push(args)
      order.push(`result:${args[0].tool_use_id}`)
      agentEvents.onToolResult(...args)
    },
  })
  const send = (message: Message) => handle(message, turn)
  const stream = (event: NonNullable<Message['event']>) => send({ type: 'stream_event', event })
  const assistant = (...content: Blocks) => send({ type: 'assistant', message: { content } })
  const start = (index: number, content_block: ReturnType<typeof tool>) => stream({ type: 'content_block_start', index, content_block })
  const partial = (index: number, partial_json: unknown) => stream({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })
  const stop = (index: number) => stream({ type: 'content_block_stop', index })
  return { turn, updates, order, chunks, checkedPaths, results, agents, send, stream, assistant, start, partial, stop }
}

const tool = (id: string, name: string, input: unknown = {}) => ({ type: 'tool_use', id, name, input })
const text = (text: string) => ({ type: 'text', text })
const thinking = (thinking: string) => ({ type: 'thinking', thinking })
const result = (tool_use_id: string, content?: unknown, is_error = false) => ({ type: 'tool_result', tool_use_id, content, is_error })

test('Claude honors early shell failure and ignores a notification after rejected launch', () => {
  const { turn, assistant, send, updates } = fixture()
  const terminal: unknown[] = []
  const tasks = claudeShellTasks(update => terminal.push(update))
  for (const id of ['early','rejected']) {
    assistant(tool(id, 'Bash', {command:'fixture'}))
    tasks.onTask({subtype:'task_started', task_type:'local_bash', task_id:id, tool_use_id:id}, turn)
    if (id === 'early') tasks.onTask({subtype:'task_updated',task_id:id,patch:{status:'failed'}})
    send({type:'user',message:{content:[result(id, 'launch', id === 'rejected')]}})
    tasks.onTask({subtype:'task_notification',task_id:id,status:'completed'})
  }
  tasks.close()
  assert.deepEqual(terminal, [{sessionUpdate:'tool_call_update',toolCallId:'early',status:'failed'}])
  assert.deepEqual(updates.flatMap(row => row.sessionUpdate === 'tool_call_update' ? [row.status] : []), ['failed','failed'])
})

test('Claude deduplicates assistant blocks by streamed index, type, and accumulated text', () => {
  const { stream, assistant, chunks, turn } = fixture()
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello ' } })
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'world' } })
  stream({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'checking' } })
  assistant(text('index wins'), thinking('index also wins'), text('world'), thinking('check'), text('fallback'), thinking('unstreamed'))
  assert.deepEqual(chunks, [
    ['agent_message_chunk', 'Hello '], ['agent_message_chunk', 'world'], ['agent_thought_chunk', 'checking'],
    ['agent_message_chunk', 'fallback'], ['agent_thought_chunk', 'unstreamed'],
  ])
  stream({ type: 'message_start' })
  assert.deepEqual([...turn.streamed], [])
  assert.equal(turn.streamedText, '')
  assert.equal(turn.streamedThinking, '')
  assert.equal(turn.hasText, true)
  stream({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'unindexed' } })
  stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'also unindexed' } })
  assistant(text('type wins'), thinking('type also wins'))
  assert.equal(chunks.length, 7)
})

test('Claude keeps the latest real context request and records assistant errors without displaying their text', () => {
  const { send, turn, chunks } = fixture()
  const body = { id: 'request', model: 'model', usage: { input_tokens: 5 }, content: [text('visible')] }
  send({ type: 'assistant', message: body })
  send({ type: 'assistant', message: { id: 'synthetic', model: '<synthetic>', content: [] } })
  send({ type: 'assistant', error: 'overloaded', apiErrorStatus: 529, message: {
    id: 'error', content: [thinking('ignore'), null, text('try again'), text('not the first')],
  } })
  assert.equal(turn.contextRequest, body)
  assert.equal(turn.claudeError, '529 \u00b7 overloaded \u00b7 try again')
  assert.deepEqual(chunks, [['agent_message_chunk', 'visible']])
})

test('Claude merges final cumulative usage only within the same streamed request', () => {
  const { send, stream, turn } = fixture()
  const message = { id:'first', model:'model', usage:{input_tokens:0, output_tokens:0} }
  stream({type:'message_start', message})
  send({type:'assistant', message})
  stream({type:'message_delta', usage:{input_tokens:150, cache_read_input_tokens:30, output_tokens:2}})
  stream({type:'message_delta', usage:{output_tokens:6}})
  send({type:'assistant', message})
  assert.deepEqual(turn.contextRequest?.usage, {input_tokens:150, cache_read_input_tokens:30, output_tokens:6})
  stream({type:'message_start', message:{id:'second', model:'model', usage:{input_tokens:21}}})
  stream({type:'message_delta', usage:{output_tokens:3}})
  assert.deepEqual(turn.contextRequest?.usage, {input_tokens:21, output_tokens:3})
  send({type:'assistant', message:{id:'third', usage:{input_tokens:8, output_tokens:4}}})
  stream({type:'message_delta', usage:{output_tokens:99}})
  assert.deepEqual(turn.contextRequest?.usage, {input_tokens:8, output_tokens:4})
})

test('Claude streams interleaved tool input and deduplicates starts while retaining or replacing parsed input', () => {
  const { stream, assistant, start, partial, stop, turn, updates, order } = fixture()
  stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Checking.' } })
  start(0, tool('read', 'Read'))
  start(0, tool('read', 'Read'))
  partial(0, '{"file_path":"notes')
  start(1, tool('shell', 'Bash'))
  partial(1, '{"command":"echo partial"}')
  partial(0, '.md","offset":5}')
  stop(1)
  stop(0)
  stop(0)
  assistant(tool('read', 'Read'), tool('shell', 'Bash', { command: 'echo final' }))
  assert.deepEqual(order, [
    'Checking.', 'tool_call:read', 'tool_call:shell', 'tool_call_update:shell', 'tool_call_update:read',
    'tool_call_update:read', 'tool_call_update:shell',
  ])
  assert.deepEqual(updates.slice(2), [
    { sessionUpdate: 'tool_call_update', toolCallId: 'shell', title: 'Bash: echo partial', kind: 'execute', execution: { command: 'echo partial' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', title: 'Read: notes.md', kind: 'read', locations: [{ path: 'notes.md', line: 5 }] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', title: 'Read: notes.md', kind: 'read', locations: [{ path: 'notes.md', line: 5 }] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'shell', title: 'Bash: echo final', kind: 'execute', execution: { command: 'echo final' } },
  ])
  assert.deepEqual(turn.items.get('read'), tool('read', 'Read', { file_path: 'notes.md', offset: 5 }))
  assert.equal(turn.streamingBlocks?.size, 0)
})

test('Claude falls back to the assistant frame for incomplete and non-object JSON and clears unfinished input', () => {
  const { stream, assistant, start, partial, stop, turn, updates } = fixture()
  for (const [index, json] of ['{"file_path":', '[]', 'null', '23'].entries()) {
    start(index, tool(`read-${index}`, 'Read', { file_path: 'initial.md' }))
    partial(index, 5)
    partial(index, json)
    stop(index)
  }
  start(5, tool('reset', 'Read'))
  partial(5, '{"file_path":"stale.md"}')
  stream({ type: 'message_start' })
  stop(5)
  assert.equal(updates.length, 5)
  assistant(tool('read-0', 'Read', { file_path: 'fallback.md' }), tool('read-1', 'Read'))
  assert.deepEqual(turn.items.get('read-0'), tool('read-0', 'Read', { file_path: 'fallback.md' }))
  assert.deepEqual(turn.items.get('read-1'), tool('read-1', 'Read', { file_path: 'initial.md' }))
  assert.deepEqual(turn.items.get('reset'), tool('reset', 'Read'))
})

test('Claude stops accepting tool fragments after reaching the existing buffer threshold', () => {
  const { start, partial, stop, turn } = fixture()
  const limit = 256 * 1024
  start(0, tool('read', 'Read'))
  partial(0, ' '.repeat(limit - 1))
  partial(0, '{"file_path":"notes.md"}')
  partial(0, 'not appended')
  stop(0)
  assert.deepEqual(turn.items.get('read'), tool('read', 'Read', { file_path: 'notes.md' }))
})

test('Claude keeps TodoWrite plans tied to the assistant frame, not the recovered input', () => {
  const { assistant, start, partial, stop, updates } = fixture()
  start(0, tool('todo', 'TodoWrite'))
  partial(0, '{"todos":[{"content":"partial","status":"in_progress"}]}')
  stop(0)
  assistant(tool('todo', 'TodoWrite'))
  assert.ok(updates.every(update => update.sessionUpdate !== 'plan'))
  assistant(tool('todo', 'TodoWrite', { todos: [
    { content: 'done', status: 'completed' }, { content: 'next', status: 'in_progress' },
    { content: 12, status: 'invalid' }, { content: '' }, null,
  ] }))
  assert.deepEqual(updates.at(-1), { sessionUpdate: 'plan', entries: [
    { content: 'done', status: 'completed', priority: 'medium' },
    { content: 'next', status: 'in_progress', priority: 'medium' },
    { content: '12', status: 'pending', priority: 'medium' },
  ] })
})

test('Claude preserves single-result diff, read, search, shell, and error metadata and checks only successful edit paths', () => {
  const { assistant, send, updates, turn, checkedPaths } = fixture()
  const path = '.claude/plans/demo.md'
  assistant(tool('write', 'Write', { file_path: path, content: 'new' }), tool('edit', 'Edit', { file_path: 'other.md' }),
    tool('read', 'Read'), tool('glob', 'Glob'), tool('shell', 'Bash', { command: 'echo fixture' }))
  assert.deepEqual(updates[0], {
    sessionUpdate: 'tool_call', toolCallId: 'write', title: `Write: ${path}`, status: 'in_progress',
    kind: 'write', locations: [{ path }], diffs: [{ path, oldText: null, newText: 'new' }],
  })
  const finish = (id: string, tool_use_result: unknown, content?: unknown, failed?: boolean) =>
    send({ type: 'user', message: { content: [text('not a result'), result(id, content, failed)] }, tool_use_result })
  finish('write', { type: 'update', originalFile: 'old' })
  finish('edit', undefined, { type: 'text', text: '<tool_use_error>denied</tool_use_error>' }, true)
  finish('read', { file: { filePath: 'notes.md', content: 'line\n', startLine: 4, totalLines: 6 } })
  finish('glob', { filenames: ['notes.md'], numFiles: 2, truncated: true })
  finish('shell', { stdout: 'out\n', stderr: 'err\n' }, 'unused')
  assert.deepEqual(checkedPaths, [path])
  assert.equal(turn.planFile, path)
  assert.deepEqual(updates.slice(5), [
    { sessionUpdate: 'tool_call_update', toolCallId: 'write', status: 'completed', diffs: [{ path, oldText: 'old', newText: 'new' }] },
    { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'failed', error: 'denied' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed', locations: [{ path: 'notes.md', line: 4 }],
      read: { label: 'notes.md', lines: [{ number: 4, text: 'line' }], totalLines: 6 } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'glob', status: 'completed',
      search: { kind: 'paths', paths: ['notes.md'], total: 2, truncated: true } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'completed', execution: { command: 'echo fixture', stdout: 'out\n', stderr: 'err\n' } },
  ])
})

test('Claude keeps multi-result display metadata per block and forwards shared output unchanged to the real agent callback', () => {
  const { assistant, send, turn, results, agents, order, updates } = fixture()
  assistant(tool('shell', 'Bash', { command: 'echo fixture' }), tool('read', 'Read', { file_path: 'read.md', offset: 3 }),
    tool('agent', 'Agent', { description: 'Helper' }))
  const shell = result('shell', [text('Exit code 7\n'), text('shell error')], true)
  const read = result('read', 'local content')
  const agent = result('agent')
  const output = { stdout: 'shared stdout', file: { content: 'shared file' }, agentId: 'agent-id', status: 'completed', content: [text('summary')] }
  send({ type: 'user', message: { content: [shell, result('unknown'), read, agent] }, tool_use_result: output })
  for (const [index, block] of [shell, read, agent].entries()) {
    assert.equal(results[index][0], block)
    assert.equal(results[index][1], output)
    assert.equal(results[index][2], turn.items.get(block.tool_use_id))
  }
  assert.equal(results.length, 3)
  assert.deepEqual(agents, [{ id: 'agent-id', status: 'completed', name: 'Helper', detail: 'summary' }])
  assert.deepEqual(order.slice(3), [
    'result:shell', 'tool_call_update:shell', 'result:read', 'tool_call_update:read', 'result:agent', 'tool_call_update:agent',
  ])
  assert.deepEqual(updates.slice(3), [
    { sessionUpdate: 'tool_call_update', toolCallId: 'shell', status: 'failed', execution: { command: 'echo fixture', output: 'shell error', exitCode: 7 } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed',
      read: { label: 'read.md', lines: [{ number: 3, text: 'local content' }], totalLines: 3 } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'agent', status: 'completed' },
  ])
  const readUpdate = updates.at(-2)
  send({ type: 'user', message: { content: [read, result('untracked')] }, tool_use_result: output })
  assert.deepEqual(updates.at(-1), readUpdate)
})
