import assert from 'node:assert/strict'
import { test } from 'node:test'
import { codexStream } from '../server/codex-stream.mts'
import { foldTurnActivity } from '../server/transcript-activity.mts'

function fixture() {
  type Sinks = Parameters<typeof codexStream>[0]
  const tools: Parameters<Sinks['publish']>[0][] = [], chunks: Parameters<Sinks['update']>[] = []
  const stream = codexStream({ publish: event => tools.push(event), update: (...chunk) => chunks.push(chunk) })
  const turn: Parameters<typeof stream.content>[2] = { id: 'one', items: new Map(), streamed: new Set() }
  return { stream, tools, chunks, turn }
}

test('Codex matches delta and completion per item, preserving phase and plan text', () => {
  const { stream, turn, chunks } = fixture()
  const item = { id: 'a', type: 'agentMessage', phase: 'commentary' } as const
  stream.content('item/started', { item }, turn)
  stream.content('item/agentMessage/delta', { itemId: 'a', delta: 'first' }, turn)
  stream.content('item/completed', { item: { ...item, text: 'first' } }, turn)
  stream.content('item/plan/delta', { itemId: 'p', delta: 'draft' }, turn)
  stream.content('item/completed', { item: { type: 'plan', id: 'p', text: 'final plan' } }, turn)
  stream.content('item/completed', { item: { type: 'reasoning', id: 'r', summary: ['a', 'b'] } }, turn)
  stream.content('item/completed', { item: { type: 'agentMessage', id: 'b', text: 'final', phase: 'final_answer' } }, turn)
  assert.equal(turn.planText, 'final plan')
  assert.equal(turn.reviewText, true)
  assert.deepEqual(chunks, [
    ['agent_message_chunk', 'first', { messageId: 'a', phase: 'commentary' }],
    ['agent_message_chunk', 'draft', { messageId: 'p', phase: undefined }],
    ['agent_thought_chunk', 'a\nb'], ['agent_message_chunk', 'final', { messageId: 'b', phase: 'final_answer' }],
  ])
})

test('Codex streams web activity details and keeps the following final answer separate', () => {
  const { stream, turn, tools, chunks } = fixture()
  const item = { id: 'search', type: 'webSearch', query: '', action: null }
  stream.content('item/started', { item }, turn)
  stream.content('item/completed', { item: { ...item, action: {
    type: 'search', query: null, queries: ['fixture manual', 'fixture setup', 'fixture manual'],
  } } }, turn)
  const url = 'https://fixture-user:fixture-pass@example.test/manual?token=fixture-token#fixture-anchor'
  const open = { ...item, id: 'open', action: { type: 'openPage', url } }
  stream.content('item/started', { item: open }, turn)
  stream.content('item/completed', { item: { ...open, query: 'opened page', action: null } }, turn)
  stream.content('item/completed', { item: { ...item, id: 'find', action: {
    type: 'findInPage', url, pattern: 'setup',
  } } }, turn)
  const invalid = 'https://[invalid?token=fixture-token'
  stream.content('item/completed', { item: { ...item, id: 'invalid', query: invalid, action: { type: 'openPage', url: invalid } } }, turn)
  stream.content('item/completed', { item: { ...item, id: 'fallback', query: '  old query  ', action: { type: 'other' } } }, turn)
  stream.content('item/completed', { item: { ...item, id: 'unknown', action: { type: 'other', query: {} } } }, turn)
  const reply = { id: 'reply', type: 'agentMessage', phase: 'final_answer' } as const
  stream.content('item/started', { item: reply }, turn)
  stream.content('item/agentMessage/delta', { itemId: reply.id, delta: 'See the ' }, turn)
  stream.content('item/agentMessage/delta', { itemId: reply.id, delta: 'manual.' }, turn)
  stream.content('item/completed', { item: { ...reply, text: 'See the manual.' } }, turn)

  assert.deepEqual(chunks, ['See the ', 'manual.'].map(text =>
    ['agent_message_chunk', text, { messageId: reply.id, phase: reply.phase }]))
  assert.deepEqual(tools[0], { sessionUpdate: 'tool_call', toolCallId: 'search', title: 'Web search', kind: 'search', status: 'in_progress' })
  assert.equal(tools[2].sessionUpdate, 'tool_call')
  assert.equal(tools[2].title, 'Web search: https://example.test/manual')
  const activity = foldTurnActivity(tools.map(update => ({ update })))
  assert.deepEqual(activity.tools.map(tool => [tool.toolCallId, tool.kind, tool.status, tool.title, tool.locations]), [
    ['search', 'search', 'completed', 'Web search: fixture manual; fixture setup', undefined],
    ['open', 'search', 'completed', 'Web search: https://example.test/manual', undefined],
    ['find', 'search', 'completed', "Web search: 'setup' in https://example.test/manual", undefined],
    ['invalid', 'search', 'completed', 'Web search', undefined],
    ['fallback', 'search', 'completed', 'Web search: old query', undefined],
    ['unknown', 'search', 'completed', 'Web search', undefined],
  ])
})

test('Codex bounds and normalizes web activity summaries before saving them', () => {
  const { stream, turn, tools } = fixture()
  stream.content('item/completed', { item: { id: 'long', type: 'webSearch', action: {
    type: 'search', queries: [null, ' \n ', ` fixture\nquery ${'x'.repeat(2048)}`],
  } } }, turn)
  assert.deepEqual(tools[0], { sessionUpdate: 'tool_call_update', toolCallId: 'long', kind: 'search', status: 'completed',
    title: `Web search: fixture query ${'x'.repeat(495)}...` })
})

test('a background command accepts late output and completion only for its owner but accepts terminal input from the active turn', () => {
  const { stream, turn, tools } = fixture()
  const item = { id: 'cmd', type: 'commandExecution', command: 'test' }
  stream.command('item/started', { item }, 'one', turn)
  const next = { ...turn, id: 'two', items: new Map() }
  stream.command('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'wrong' }, 'two', next)
  stream.command('item/commandExecution/terminalInteraction', { itemId: 'cmd', stdin: 'in' }, 'two', next)
  stream.command('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'live' }, 'one', next)
  stream.command('item/completed', { item: { ...item, stdout: 'out', exitCode: 0 } }, 'one', next)
  stream.command('item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'late' }, 'one', next)
  assert.equal(next.items.size, 0)
  assert.deepEqual(tools.map(e => e.execution), [
    { command: 'test' }, { command: 'test', input: 'in' }, { command: 'test', input: 'in', output: 'live' },
    { command: 'test', input: 'in', stdout: 'out', exitCode: 0 },
  ])
})

test('Codex retains unfinished command ownership beyond both the turn and the preview cache', () => {
  const { stream, turn, tools } = fixture()
  const item = { type:'commandExecution', id:'detached', command:'fixture' }
  stream.command('item/started',{item},turn.id,turn)
  stream.finishTurn(turn.id!,true)
  assert.deepEqual(tools.at(-1), {sessionUpdate:'tool_call_update',toolCallId:item.id,status:'in_progress',
    execution:{command:'fixture',background:true}})
  const next = {...turn,id:'two',items:new Map()}
  for (let i=0;i<128;i++) stream.command('item/started',{item:{...item,id:String(i)}},next.id,next)
  tools.length=0
  stream.command('item/completed',{item},next.id,next)
  assert.equal(tools.length,0)
  stream.finishTurn(next.id,false)
  assert.equal(tools.length,128)
  tools.length=0
  stream.command('item/completed',{item},turn.id,next)
  assert.deepEqual(tools.map(e=>'status' in e && e.status),['completed'])
})

test('the command tracker evicts the oldest item after 128 launches', () => {
  const { stream, turn, tools } = fixture()
  for (let i = 0; i < 129; i++) stream.command('item/started', { item: { type: 'commandExecution', id: String(i) } }, 'one', turn)
  tools.length = 0
  for (const itemId of ['0', '1']) stream.command('item/commandExecution/outputDelta', { itemId, delta: 'tail' }, 'one')
  assert.deepEqual(tools, [{ sessionUpdate: 'tool_call_update', toolCallId: '1', execution: { output: 'tail' } }])
})
