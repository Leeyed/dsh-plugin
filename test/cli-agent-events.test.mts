import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EngineEvents } from '../engines/types.mjs'
import { claudeAgentEvents, codexAgentEvents } from '../server/cli-agent-events.mjs'

test('Codex remembers native agent ids independently of visible changes', () => {
  const events: EngineEvents['agent'][] = [], seen: (string | undefined)[] = []
  const {onItem} = codexAgentEvents((_, event) => events.push(event), id => seen.push(id))
  assert.equal(onItem({ type: 'commandExecution' }), false)
  assert.equal(onItem({ type: 'subAgentActivity', agentThreadId: 'agent', kind: 'started' }), true)
  for (const status of ['running', 'completed', 'completed', 'unknown']) {
    onItem({ type: 'collabAgentToolCall', agentsStates: { agent: { status, message: 'detail' } } })
  }
  assert.deepEqual(seen, Array(5).fill('agent'))
  assert.deepEqual(events.map(({ status, detail }) => [status, detail]), [
    ['running', undefined], ['running', 'detail'], ['completed', 'detail'],
  ])
})

test('Claude ignores an old run notification and a late launch result cannot undo completion', () => {
  const events: EngineEvents['agent'][] = []
  const { onTask, onToolResult } = claudeAgentEvents((_, event) => events.push(event))
  const tool = { name: 'Agent', input: { description: 'test' } }
  const base = { task_id: 'task', tool_use_id: 'tool', run_id: 'now' }
  onTask({ ...base, subtype: 'task_started', description: 'test' }, new Map([['tool', tool]]))
  onTask({ ...base, run_id: 'before', subtype: 'task_updated', patch: { status: 'failed' } })
  onToolResult({ tool_use_id: 'tool' }, { status: 'completed', handbackReport: { warning: 'warn', text: 'text' } }, tool)
  onToolResult({ tool_use_id: 'tool' }, { status: 'async_launched' }, tool)
  onTask({ ...base, subtype: 'task_notification', status: 'completed' })
  onTask({ ...base, subtype: 'task_updated', patch: {status:'running'} })
  onTask({ ...base, subtype: 'task_started', description: 'test', task_type: 'local_agent' })
  assert.equal(events.at(-1)?.status, 'completed')
  onTask({ ...base, subtype: 'task_started', description: 'test', run_id:'next', task_type: 'local_agent' })
  onTask({ ...base, subtype: 'task_notification', status: 'failed' })
  assert.deepEqual(events, [
    { id: 'task', name: 'test', status: 'running' },
    { id: 'task', name: 'test', status: 'completed', detail: 'warn\ntext' },
    { id: 'task', name: 'test', status: 'running' },
  ])
})
