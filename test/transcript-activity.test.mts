import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  activeTask, capabilityUpdates, compactMessages, compactTool, foldTurnActivity, forkTailIndex,
  hasDisplayActivity, isPendingToolStatus, restoreAgySteeringOrder, restoreCommandExecutions,
  restoreImportedCodexToolOrder, transcriptVersion,
  type TranscriptMessage, type TranscriptPlanEntry, type TranscriptTool,
} from '../server/transcript-activity.mts'

const user = (text: string): TranscriptMessage => ({ role: 'user', text })
const assistant = (text: string): TranscriptMessage => ({ role: 'assistant', text })

test('fork tail skips settled display-only rows but never crosses an unsettled or non-final row', () => {
  const reply = { ...assistant('reply'), phase: 'final_answer' as const }
  const thought = { ...assistant(''), thought: 'settled' }
  assert.equal(forkTailIndex([user('input'), reply, thought]), 1)
  assert.equal(forkTailIndex([user('input'), assistant('legacy reply')]), 1)
  assert.equal(forkTailIndex([user('input'), { ...assistant('legacy reply'), completedAt: 123 }, thought]), 1)
  assert.equal(forkTailIndex([user('input'), assistant('legacy reply'), thought]), undefined)

  const legacyStep = { kind: 'thought' as const, text: 'progress', tool: { toolCallId: 't', status: 'pending' } }
  const blockers: TranscriptMessage[] = [
    user('new input'), assistant(''), { ...assistant('progress'), phase: 'commentary' },
    { ...thought, interrupted: true }, { ...thought, branchUnavailable: true },
    { ...thought, attachments: [{ name: 'fixture.txt' }] },
    { ...thought, tools: [{ toolCallId: 't', status: 'in_progress' }] },
    { ...thought, plan: [{ content: 'step', status: 'interrupted' }] },
    { ...thought, steps: [{ kind: 'question', question: { id: 'q', status: 'cancelled' } }] },
    { ...thought, steps: [legacyStep] },
  ]
  for (const row of blockers) assert.equal(forkTailIndex([reply, row]), undefined)
})

test('preserves transcript versions, active statuses, capability order and display rules', () => {
  assert.deepEqual(['agy', 'codex', 'claude', 'other'].map(transcriptVersion), [11, 11, 10, 9])
  assert.deepEqual(['queued', 'running', 'waiting', 'completed', undefined].map(activeTask), [true, true, true, false, false])
  assert.deepEqual(['pending', 'in_progress', 'interrupted'].map(isPendingToolStatus), [true, true, false])
  const usage = { update: { sessionUpdate: 'usage_update', used: 5 }, fixture: 'usage' }
  const commands = { update: { sessionUpdate: 'available_commands_update', availableCommands: [] } }
  assert.deepEqual(capabilityUpdates([null, usage, {}, { update: { sessionUpdate: 'plan' } }, commands]), [usage, commands])
  assert.equal(capabilityUpdates([usage])[0], usage)
  assert.deepEqual(capabilityUpdates(undefined), [])
  assert.equal(hasDisplayActivity({ sessionUpdate: 'tool_call', toolCallId: 't' }), true)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'tool_call_update', toolCallId: '' }), false)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'plan', entries: [{ content: 'step' }] }), true)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'plan', entries: [] }), false)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' x ' } }), true)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '  ' } }), false)
  assert.equal(hasDisplayActivity({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text' } }), false)
})

test('compaction keeps display metadata and drops raw tool payloads in both tools and steps', () => {
  const raw = {
    toolCallId: 3,
    title: 'example',
    rawInput: { fixture: true },
    locations: [{ uri: '/fixture', line: 2 }, { path: '/fixture', line: 2 }],
    execution: { command: 'fixture', exitCode: 1, internal: true },
    error: ' <tool_use_error>sample</tool_use_error> ',
  }
  const expected = {
    toolCallId: 3, title: 'example', locations: [{ path: '/fixture', line: 2 }],
    execution: { command: 'fixture', exitCode: 1 }, error: 'sample',
  }
  const compacted = compactTool(raw)
  const compactedId: number = compacted.toolCallId
  assert.equal(compactedId, raw.toolCallId)
  assert.deepEqual(compacted, expected)
  assert.equal(compactTool(null), null)
  assert.equal(compactTool(undefined), undefined)
  const thought = { kind: 'thought' as const, text: 'thought' }
  const message = { ...assistant('reply'), tools: [raw], steps: [thought, { kind: 'tool' as const, tool: raw }], extra: 1 }
  const input = user('input')
  const [first, second] = compactMessages([input, message])
  assert.equal(first, input)
  assert.notEqual(second, message)
  assert.equal(second.steps?.[0], thought)
  assert.deepEqual(second, { ...message, tools: [expected], steps: [thought, { kind: 'tool', tool: expected }] })
  assert.equal(compactMessages([message])[0].extra, 1)
})

test('restored step executions remain independent even for repeated IDs and identical output', () => {
  const tool = { toolCallId:'same', execution:{output:'x'.repeat(12_000),exitCode:0} }
  const different = { ...tool, execution:{output:'earlier',exitCode:1} }
  const message = { ...assistant('done'), tools:[tool], steps:[different,tool].map(tool => ({kind:'tool' as const,tool})) }
  const [restored] = compactMessages([message])
  assert.deepEqual(restored,message)
  const step = restored.steps?.[1]
  assert.ok(step?.kind === 'tool' && step.tool.execution)
  step.tool.execution.exitCode = 2
  assert.equal(restored.tools?.[0].execution?.exitCode,0)
  assert.equal(tool.execution.exitCode,0)
})

test('folds updates into first-seen tool and plan positions and filters whitespace and cleared plans', () => {
  const firstPlan: TranscriptPlanEntry[] = [{ content: 'step', status: 'pending' }]
  const lastPlan: TranscriptPlanEntry[] = [{ content: 'step', status: 'completed' }]
  const result = foldTurnActivity([
    { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' first ' } } },
    { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'part\n' } } },
    { update: { sessionUpdate: 'tool_call', toolCallId: 'a', title: 'first tool', status: 'pending' } },
    { update: { sessionUpdate: 'plan', entries: firstPlan } },
    { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' second ' } } },
    { update: { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'second tool' } },
    { update: { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' } },
    { update: { sessionUpdate: 'plan', entries: lastPlan } },
    { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: ' ' } } },
  ])
  const firstTool = { sessionUpdate: 'tool_call_update', toolCallId: 'a', title: 'first tool', status: 'completed' }
  const secondTool = { sessionUpdate: 'tool_call', toolCallId: 'b', title: 'second tool' }
  assert.deepEqual(result, {
    thought: 'first part\n second', plan: lastPlan, tools: [firstTool, secondTool],
    steps: [
      { kind: 'thought', text: 'first part' }, { kind: 'tool', tool: firstTool }, { kind: 'plan', entries: lastPlan },
      { kind: 'thought', text: 'second' }, { kind: 'tool', tool: secondTool },
    ],
  })
  assert.equal(result.plan, lastPlan)
  assert.equal(result.steps[1].kind === 'tool' && result.steps[1].tool, result.tools[0])
  assert.deepEqual(foldTurnActivity([{ update: { sessionUpdate: 'plan', entries: firstPlan } }, { update: { sessionUpdate: 'plan', entries: [] } }]),
    { thought: '', plan: [], tools: [], steps: [] })
  assert.deepEqual(foldTurnActivity(undefined), { thought: '', plan: [], tools: [], steps: [] })
})

test('ignores thought chunks with missing or non-string text without dropping valid activity', () => {
  const chunk = (content: unknown) => ({ update: { sessionUpdate: 'agent_thought_chunk', content } })
  const missing = chunk({ type: 'text' })
  const nonString = chunk({ type: 'text', text: 42 })
  const tool = { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'completed' }
  assert.deepEqual(foldTurnActivity([missing, chunk({ type: 'text', text: 'first' }), nonString,
    { update: tool }, chunk({ type: 'text', text: 'second' }), missing]), {
    thought: 'firstsecond', plan: [], tools: [tool],
    steps: [{ kind: 'thought', text: 'first' }, { kind: 'tool', tool }, { kind: 'thought', text: 'second' }],
  })
})

test('Agy repairs unique adjacent steering inversions and preserves ambiguity', () => {
  const first = user('first')
  const steering = user('steer')
  const web = { ...assistant('answer'), timestamp: 3, completedAt: 4 }
  const nativeAnswer = { ...assistant('answer'), timestamp: 5 }
  const progress = { ...assistant(''), thought: 'progress' }
  const saved = [first, web, steering]
  restoreAgySteeringOrder(saved, [first, progress, steering, nativeAnswer])
  assert.deepEqual(saved, [first, progress, steering, { ...web, ...nativeAnswer }])
  const ambiguous = [first, web, steering]
  restoreAgySteeringOrder(ambiguous, [first, progress, steering, nativeAnswer, steering])
  assert.deepEqual(ambiguous, [first, web, steering])
})

test('Codex moves existing tools and steps only within a uniquely matched turn', () => {
  const keep = { toolCallId: 'a', status: 'completed' }
  const move = { toolCallId: 'b', status: 'failed', title: 'saved title' }
  const toolStep = (tool: TranscriptTool) => ({ kind: 'tool' as const, tool })
  const saved = [user('input'), {
    ...assistant('working'), phase: 'commentary' as const, tools: [keep, move], steps: [toolStep(keep), toolStep(move)],
  }, { ...assistant('reply'), thought: 'done' }]
  const native = [user('input'), assistant('working'), { ...assistant('reply'), tools: [{ ...move, title: 'native title' }] }]
  const ambiguous = structuredClone([...saved, ...saved])
  const before = structuredClone(ambiguous)
  restoreImportedCodexToolOrder(ambiguous, native)
  assert.deepEqual(ambiguous, before)
  restoreImportedCodexToolOrder(saved, native)
  assert.deepEqual(saved[1].tools, [keep])
  assert.deepEqual(saved[1].steps, [toolStep(keep)])
  assert.equal(saved[2].tools?.[0], move)
  assert.deepEqual(saved[2].steps, [toolStep(move), { kind: 'thought', text: 'done' }])
})

test('command repair matches stable IDs and unique native turns and preserves saved preview data', () => {
  const pending: TranscriptTool = { toolCallId: 'stable', status: 'pending', execution: { output: 'saved' } }
  const stable = { ...assistant('reply'), tools: [pending], steps: [{ kind: 'tool' as const, tool: pending }] }
  const source = { ...pending, execution: { command: 'stable cmd', output: 'native', exitCode: 0 }, status: 'completed' }
  const synthetic = { toolCallId: 'tool-1', status: 'pending', title: 'execute', kind: 'execute' }
  const live = { ...assistant('synthetic reply'), steps: [{ kind: 'tool' as const, tool: synthetic }] }
  const nativeTool = { ...synthetic, execution: { command: 'synthetic cmd', exitCode: 0 }, status: 'completed' }
  const saved = [stable, user('input'), live]
  restoreCommandExecutions(saved, [{ ...assistant('reply'), tools: [source] }, user('input'), { ...assistant('synthetic reply'), tools: [nativeTool] }], 'codex')
  assert.deepEqual(stable.tools[0], { ...source, execution: { ...source.execution, output: 'saved' } })
  assert.deepEqual(stable.steps[0], { kind: 'tool', tool: stable.tools[0] })
  assert.deepEqual(live.steps[0], { kind: 'tool', tool: nativeTool })
})

test('Agy command repair falls back to the unique command in a matching turn', () => {
  const live = { toolCallId: 'live', title: 'fixture command', kind: 'execute', status: 'pending', sessionUpdate: 'tool_call' }
  const native = { toolCallId: 'native', title: 'native title', kind: 'execute', execution: { command: 'fixture command', exitCode: 0 }, status: 'completed' }
  const saved = { ...assistant('reply'), tools: [live] }
  const source = { ...assistant('reply'), tools: [native] }
  const ambiguous = { ...saved, tools: [live, { ...live, toolCallId: 'other' }] }
  restoreCommandExecutions([user('input'), ambiguous], [user('input'), source], 'agy')
  assert.deepEqual(ambiguous.tools, [live, { ...live, toolCallId: 'other' }])
  restoreCommandExecutions([user('input'), saved], [user('input'), source], 'agy')
  assert.deepEqual(saved.tools, [{ ...live, execution: native.execution, status: 'completed' }])
})

test('repairs pending and missing status from a matched terminal result even when the preview is unchanged', () => {
  const tools: TranscriptTool[] = [
    { toolCallId: 'one', status: 'pending', execution: { command: 'one', exitCode: 0 } },
    { toolCallId: 'two', status: 'in_progress', execution: { command: 'two', exitCode: 1 } },
    { toolCallId: 'three', execution: { command: 'three', exitCode: 0 } },
  ]
  const expected = tools.map((tool, index) => ({ ...tool, status: index === 1 ? 'failed' : 'completed' }))
  const saved: TranscriptMessage = { ...assistant('reply'), tools, steps: tools.map(tool => ({ kind: 'tool', tool })) }
  const native = { ...assistant('reply'), tools: expected }
  restoreCommandExecutions([saved], [native], 'codex')
  assert.deepEqual(saved.tools, expected)
  assert.deepEqual(saved.steps, expected.map(tool => ({ kind: 'tool', tool })))
  const repairedTools = saved.tools
  restoreCommandExecutions([saved], [native], 'codex')
  assert.equal(saved.tools, repairedTools)
})

test('keeps existing terminal status and rejects a native status without terminal evidence', () => {
  const saved: TranscriptMessage = { ...assistant('reply'), tools: [
    { toolCallId: 'no-exit', status: 'pending' },
    { toolCallId: 'not-terminal', status: 'pending' },
    { toolCallId: 'invalid-exit', status: 'pending' },
    { toolCallId: 'completed', status: 'completed' },
    { toolCallId: 'failed', status: 'failed' },
    { toolCallId: 'step-completed', status: 'pending' },
  ], steps: [{ kind: 'tool', tool: { toolCallId: 'step-completed', status: 'completed' } }] }
  const native: TranscriptMessage = { ...assistant('reply'), tools: [
    { toolCallId: 'no-exit', status: 'completed', execution: { command: 'one' } },
    { toolCallId: 'not-terminal', status: 'in_progress', execution: { exitCode: 0 } },
    { toolCallId: 'invalid-exit', status: 'completed', execution: { exitCode: NaN } },
    { toolCallId: 'completed', status: 'failed', execution: { exitCode: 1 } },
    { toolCallId: 'failed', status: 'completed', execution: { exitCode: 0 } },
    { toolCallId: 'step-completed', status: 'failed', execution: { exitCode: 1 } },
  ] }
  restoreCommandExecutions([saved], [native], 'codex')
  assert.deepEqual(saved.tools?.map(tool => tool.status), ['pending', 'pending', 'pending', 'completed', 'failed', 'failed'])
  assert.equal(saved.tools?.[0].execution?.command, 'one')
  assert.deepEqual(saved.steps, [{ kind: 'tool', tool: { toolCallId: 'step-completed', status: 'completed', execution: { exitCode: 1 } } }])
})

test('skips ambiguous stable IDs on either side and repeated synthetic IDs within a turn', () => {
  const pending = (toolCallId: string) => ({ toolCallId, kind: 'execute', title: 'command', status: 'pending' })
  const completed = (toolCallId: string) => ({ ...pending(toolCallId), status: 'completed', execution: { exitCode: 0 } })
  const saved = [user('input'), { ...assistant('reply'), tools: [pending('duplicate-saved'), pending('duplicate-native'), pending('tool-1')] },
    { ...assistant(''), tools: [pending('duplicate-saved'), pending('tool-1')] }]
  const native = [user('input'), { ...assistant('reply'), tools: [completed('duplicate-saved'), completed('duplicate-native'), completed('tool-1')] },
    { ...assistant(''), tools: [completed('duplicate-native')] }]
  const before = structuredClone(saved)
  restoreCommandExecutions(saved, native, 'codex')
  assert.deepEqual(saved, before)
})

test('Agy command fallback cannot borrow terminal evidence already claimed by a stable ID', () => {
  const live = { toolCallId: 'live', title: 'shared command', kind: 'execute', status: 'pending', sessionUpdate: 'tool_call' }
  const existing = { toolCallId: 'native', title: 'native title', kind: 'execute', status: 'completed' }
  const source = { ...existing, execution: { command: 'shared command', exitCode: 0 } }
  const saved = { ...assistant('reply'), tools: [live, existing] }
  const native = { ...assistant('reply'), tools: [source] }
  restoreCommandExecutions([user('input'), saved], [user('input'), native], 'agy')
  assert.deepEqual(saved.tools, [live, source])
})
