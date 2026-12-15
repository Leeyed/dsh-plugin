import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachmentKind } from './attachments.mts'
import { applyEvent, projectActivity, type SessionState } from './session-events.mts'

type Update = Parameters<typeof projectActivity>[0][number]['update']
const update = (sessionUpdate: string, fields: Omit<Update, 'sessionUpdate'>) => ({ update: { sessionUpdate, ...fields } })
const chunk = (text: string) => ({ type: 'update' as const, data: update('agent_message_chunk', { content: { type: 'text', text } }) })
const snapshot = <T extends SessionState>(data: T) => ({ type: 'snapshot' as const, data })

test('side question binding updates do not roll back the main turn, queue or messages', () => {
  const main = { busy:true, messages:[{role:'user',text:'main'}],queue:[{id:'q'}] }
  const bindings = (enabled:boolean) => ({account:{id:'a',canSwitch:enabled},canSwitchConfig:enabled})
  const waiting = applyEvent(main,{type:'bindings',data:bindings(false)})
  assert.deepEqual(waiting,{...main,...bindings(false)})
  const done = applyEvent(waiting,{type:'done',data:{}})
  const restored = applyEvent(done,{type:'bindings',data:bindings(true)})
  assert.deepEqual(restored,{...done,...bindings(true)})
  assert.equal(restored.messages,main.messages)
})

test('agent observation follows the stream without changing local turn state or permissions', () => {
  const child = { id:'child', parentId:'parent', busy:false, capabilities:{readOnly:true}, observedAgentStatus:'unknown' }
  const running = applyEvent(child, {type:'observedAgentStatus', data:'running'})
  assert.deepEqual(running, { ...child, observedAgentStatus:'running' })
  assert.deepEqual(applyEvent({ ...running, busy:true }, {type:'observedAgentStatus', data:'completed'}),
    { ...child, busy:true, observedAgentStatus:'completed' })
  assert.equal(applyEvent(running, {type:'action_response', action:'configure', data:child}).observedAgentStatus, 'running')
  assert.equal(applyEvent(running, snapshot(child)).observedAgentStatus, 'unknown')
})

test('malformed thought chunks cannot corrupt the next activity step', () => {
  const thought = (text?: unknown) => update('agent_thought_chunk', { content: { type: 'text', text } })
  const activity = projectActivity([thought(), thought('valid'), thought(1), thought(), thought(' text')])
  assert.equal(activity.thought, 'valid text')
  assert.deepEqual(activity.steps, [{ kind: 'thought', text: 'valid text' }])
})

test('message deltas skip missing text and can extend a tool-only assistant row', () => {
  const initial = { messages: [{ role: 'assistant', tools: [] }], updates: [] }
  const malformed = update('agent_message_chunk', { content: { type: 'text' } })
  const next = applyEvent(initial, { type: 'update', data: malformed })
  assert.deepEqual(next, initial)
  assert.deepEqual(applyEvent(next, chunk('reply')).messages, [{ ...initial.messages[0], text: 'reply' }])
})

test('a reconnect replaces partial output before appending later chunks', () => {
  const initial = { messages: [{ role: 'user', text: 'Question' }], busy: true, permissions: [], updates: [] }
  const first = applyEvent(applyEvent(null, snapshot(initial)), chunk('Partial'))
  assert(first.messages)
  const missed = { ...initial, messages: [...first.messages.slice(0, 1), { role: 'assistant', text: 'Partial update' }] }
  const restored = applyEvent(first, snapshot(missed))
  const finished = applyEvent(applyEvent(restored, chunk('.')), { type: 'done', data: { stopReason: 'end_turn' } })
  assert(finished.messages)
  assert.equal(finished.messages[1].text, 'Partial update.')
  assert.equal(first.messages[1].text, 'Partial')
  assert.equal(finished.busy, false)
})

test('connection failures keep their localizable code until a snapshot clears it', () => {
  const base = applyEvent(null, snapshot({ messages: [] }))
  const failed = applyEvent(base, { type: 'error', data: { message: 'Cannot reach Antigravity.', code: 'agy_unreachable' } })
  assert.equal(failed.errorCode, 'agy_unreachable')
  const restored = applyEvent(failed, snapshot({ messages: [], error: 'Cannot reach Antigravity.', errorCode: 'agy_unreachable' }))
  assert.equal(restored.errorCode, 'agy_unreachable')
  const recovered = applyEvent(restored, snapshot({ messages: [] }))
  assert.equal(recovered.errorCode, undefined)
  assert.equal(applyEvent(restored, { type: 'error', data: { message: 'Other failure' } }).errorCode, undefined)
})

test('permissions from a snapshot and live events resolve by tool call ID', () => {
  const first = { toolCall: { toolCallId: 'a' } }
  const second = { toolCall: { toolCallId: 'b' }, options: [{ optionId: 'allow' }] }
  const session = applyEvent(null, snapshot({ permissions: [first], busy: true }))
  const pending = applyEvent(session, { type: 'permission', data: second })
  const resolved = applyEvent(pending, { type: 'permission_resolved', data: { id: 'a' } })
  assert.deepEqual(resolved.permissions, [second])
  assert.deepEqual(applyEvent(resolved, { type: 'error', data: { message: 'Fixture failure' } }).permissions, [])
})

test('live metrics and agent lists replace the previous server values', () => {
  const agent = { id: 'one', name: 'Explore', status: 'running' }
  const child = { id: 'two', sessionId: 'child', name: 'Review', status: 'completed' }
  const start = applyEvent(null, snapshot({ metrics: { cacheWriteTokens: 20 }, agents: [agent] }))
  const withMetrics = applyEvent(start, { type: 'metrics', data: { outputTokens: 30, tps: 12.5, cacheReadTokens: 0 } })
  const withAgents = applyEvent(withMetrics, { type: 'agents', data: [child] })
  assert.deepEqual(withAgents.metrics, { outputTokens: 30, tps: 12.5, cacheReadTokens: 0 })
  assert.deepEqual(withAgents.agents, [child])
  assert.deepEqual(start.agents, [agent])
  assert.deepEqual(applyEvent(withAgents, snapshot({ parentId: 'parent', agents: [] })), {
    parentId: 'parent', agents: [], error: '',
  })
})

test('live image capabilities update the attachment kind while preserving the transcript', () => {
  const messages = [{ role:'user',text:'Keep this message' }]
  const image = { size:10,type:'image/png' }
  const start = applyEvent(null,snapshot({messages,capabilities:{image:false}}))
  const capable = applyEvent(start,{type:'capabilities',data:{image:true,imageMimeTypes:['image/png']}})
  assert.equal(capable.messages,messages)
  assert(capable.capabilities)
  assert.equal(attachmentKind(image,capable.capabilities),'image')
  const textOnly = applyEvent(capable,{type:'capabilities',data:{image:false}})
  assert.equal(textOnly.messages,messages)
  assert(textOnly.capabilities)
  assert.equal(attachmentKind(image,textOnly.capabilities),'file')
  assert.equal(textOnly.capabilities.imageMimeTypes,undefined)
})

test('activity projects latest command catalog and usage, and folds tool updates', () => {
  const latestCommands = [{ name: 'help', description: 'Help' }]
  const activity = projectActivity([
    update('available_commands_update', { availableCommands: [] }),
    update('available_commands_update', { availableCommands: latestCommands }),
    update('usage_update', { used: 28, size: 100 }),
    update('tool_call', { title: 'Read file', toolCallId: 'a', status: 'pending' }),
    update('tool_call_update', { toolCallId: 'a', status: 'completed' }),
  ])
  assert.equal(activity.commands, latestCommands)
  assert(activity.usage)
  assert.equal(activity.usage.used, 28)
  assert.deepEqual(activity.tools.map(tool => [tool.title, tool.status]), [['Read file', 'completed']])
})

test('live command snapshots replace output in first-seen order and keep the final result', () => {
  const start = { toolCallId: 'one', kind: 'execute', status: 'in_progress', execution: { command: 'printf first' } }
  const second = { toolCallId: 'two', kind: 'execute', status: 'pending', execution: { command: 'printf second' } }
  const thought = update('agent_thought_chunk', { content: { type: 'text', text: 'Checking output.' } })
  const revision = { ...start.execution, stdout: 'first\n' }
  const initialUpdates = [update('tool_call', start), thought, update('tool_call', second),
    update('tool_call_update', { toolCallId: 'one', execution: revision })]
  const initial = applyEvent(null, snapshot({ messages: [], updates: initialUpdates }))
  assert(initial.updates)
  assert.equal(initial.updates.length, 3)
  assert.deepEqual(projectActivity(initial.updates).tools[0].execution, revision)

  const send = (session: SessionState, fields: Omit<Update, 'sessionUpdate'>) =>
    applyEvent(session, { type: 'update', data: update('tool_call_update', fields) })
  const settled = { ...revision, stdout: 'first\nlast\n', exitCode: 0 }
  const afterOutput = send(initial, { toolCallId: 'one', execution: settled })
  const finished = send(afterOutput, { toolCallId: 'one', status: 'completed' })
  assert(finished.updates)
  assert.equal(finished.updates.length, 3)
  const { tools, steps } = projectActivity(finished.updates)
  assert.deepEqual(steps.map(step => step.kind === 'tool' ? step.tool.toolCallId ?? step.kind : step.kind), ['one', 'thought', 'two'])
  assert.equal(tools[0].status, 'completed')
  assert.equal(tools[0].execution, settled)
  assert.equal(steps[0].kind, 'tool')
  assert.equal(steps[0].tool, tools[0])
  assert.equal(initial.updates.length, 3)
  assert.equal(initialUpdates.length, 4)
})

test('elicitations from snapshots and live events track and clear on completion', () => {
  const first = { id: 'el-1', message: 'One question', requestedSchema: { type: 'object', properties: {} } }
  const second = { id: 'el-2', message: 'Two questions', requestedSchema: { type: 'object', properties: {} } }
  const session = applyEvent(null, snapshot({ elicitations: [first], busy: true }))
  const pending = applyEvent(session, { type: 'elicitation', data: second })
  const resolved = applyEvent(pending, { type: 'elicitation_resolved', data: { id: 'el-1' } })
  assert.deepEqual(resolved.elicitations, [second])
  assert.deepEqual(applyEvent(resolved, { type: 'done', data: { stopReason: 'end_turn' } }).elicitations, [])
})

test('retry and error state clear on streaming and reconnect', () => {
  const errSession = applyEvent(null, { type: 'snapshot', data: { id: 's1', messages: [], error: '401 Unauthorized' } })
  assert.equal(errSession.error, '401 Unauthorized')
  const retrying = applyEvent(errSession, { type: 'retry', data: { attempt: 2, maxAttempts: 10, detail: '401 OpenCode Go' } })
  assert.deepEqual(retrying.retry, { attempt: 2, maxAttempts: 10, detail: '401 OpenCode Go' })
  const streaming = applyEvent(retrying, { type: 'update', data: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
  assert.equal(streaming.retry, null)
  const clearedSession = applyEvent(errSession, { type: 'snapshot', data: { id: 's1', messages: [] } })
  assert.equal(clearedSession.error, '')
})

test('late cancel and delivery responses preserve the streamed idle state and drained queue', () => {
  const pending = { id: 'session', busy: true, messages: [], queue: [{ id: 'queued' }] }
  const delivered = { ...pending, queue: [], messages: [{ role: 'user', queueItemId: 'queued' }] }
  const idle = applyEvent(applyEvent(null, snapshot(delivered)), { type: 'done', data: { stopReason: 'cancelled' } })
  for (const action of ['cancel', 'queue', 'prompt']) {
    const state = applyEvent(idle, { type: 'action_response', action, data: pending })
    assert.equal(state.busy, false)
    assert.deepEqual(state.queue, [])
    assert(state.messages)
    assert.equal(state.messages[0].queueItemId, 'queued')
  }
})

test('chat-send requests and grants follow only the current session snapshot', () => {
  const grant = { id: 'grant', title: 'Review', engine: 'codex', cwd: '/tmp/review' }
  const request = { id: 'request', text: 'Please review.', title: 'Review', engine: 'codex',
    targets: [{ ...grant, id: 'target', busy: false }] }
  const base = { id: 'source', messages: [], updates: [] }
  const next = applyEvent(null, snapshot({ ...base, chatSend: { request, grant } }))
  assert.deepEqual(applyEvent(next, chunk('Waiting')).chatSend, { request, grant })
  assert.deepEqual(applyEvent(next, { type: 'action_response', action: 'configure', data: base }).chatSend,
    { request, grant })
  const granted = applyEvent(next, snapshot({ ...base, chatSend: { grant } }))
  assert.deepEqual(granted.chatSend, { grant })
  const cleared = applyEvent(granted, snapshot(base))
  assert.equal(cleared.chatSend, undefined)
  assert.equal(applyEvent(cleared, { type: 'action_response', action: 'configure', data: next }).chatSend, undefined)
  assert.equal(applyEvent(next, snapshot({ ...base, id: 'other' })).chatSend, undefined)
  assert.equal(applyEvent(next, { type: 'action_response', action: 'configure', data: { ...next, id: 'other' } }).chatSend,
    undefined)
})
