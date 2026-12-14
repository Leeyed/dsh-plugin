import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildHandoffPackage, formatTranscriptMarkdown, handoffDisplayTurns } from '../server/handoff.mjs'
import { extractDirectMessages, extractNativeEvents, groupIntoTurns, mergeInheritedTurns } from '../server/handoff-messages.mts'

test('CLI handoff actions retain operation count and status without exporting tool details', () => {
  const messages = extractDirectMessages([
    { role: 'user', text: 'Keep ordinary text: lookup-needle and cli-option' },
    { role: 'assistant', text: 'Done with lookup-needle.', tools: [
      { kind: 'execute', title: 'raw-title', execution: { command: 'tool --cli-option "(exit 123456)"', exitCode: 7 } },
      { kind: 'search', title: 'raw-title', search: { query: 'lookup-needle' }, locations: [{ path: 'search-result-path' }] },
      { kind: 'search', title: 'other-title', search: { query: 'second-needle' } },
      { kind: 'read', title: 'raw-title', read: { path: 'src/one.ts' } },
      { kind: 'edit', title: 'raw-title', diffs: [{ path: 'src/two.ts' }] },
      { kind: 'edit', title: 'raw-title' },
      { kind: 'custom', title: 'raw-title', status: 'failed', locations: [{ path: 'result-path' }] },
    ] },
  ])
  assert.equal(messages[0].text, 'Keep ordinary text: lookup-needle and cli-option')
  assert.equal(messages[1].text, 'Done with lookup-needle.')
  const actions = messages[1].actions
  assert.equal(actions.length, 7)
  assert.equal(actions.filter(action => action.kind === 'search').length, 2)
  assert.deepEqual(actions.filter(action => action.paths?.length).map(action => action.paths), [['src/one.ts'], ['src/two.ts']])
  assert.match(actions[0].label, /exit 7/)
  assert.match(actions[6].label, /failed/)
  assert.doesNotMatch(JSON.stringify(actions), /cli-option|lookup-needle|second-needle|raw-title|search-result-path|result-path/)
})

test('DSH handoff actions omit arguments and tool names but keep necessary file paths', () => {
  const calls: [string, Record<string, string>][] = [
    ['exec_command', { cmd: 'tool --native-option' }],
    ['search_tool', { query: 'native-needle', path: 'search-result-path' }],
    ['search_tool', { pattern: 'another-needle' }],
    ['read_file', { path: 'src/one.ts' }],
    ['edit_file', { path: 'src/two.ts', replacement: 'private-argument' }],
    ['mystery_private_tool', { path: 'result-path', payload: 'private-argument' }],
  ]
  const events = [
    { type: 'user/message', data: { content: 'Keep ordinary text: native-needle' } },
    ...calls.flatMap(([name, args], index) => [
      { type: 'tool/call', data: { callId: String(index), name, arguments: JSON.stringify(args) } },
      { type: 'tool/result', data: { message: { callId: String(index), isError: index === 0 } } },
    ]),
    { type: 'assistant/message', data: { message: { content: 'Done with native-needle.' } } },
  ]
  const { messages } = extractNativeEvents(events)
  assert.equal(messages[0].text, 'Keep ordinary text: native-needle')
  assert.equal(messages[1].text, 'Done with native-needle.')
  const actions = messages[1].actions
  assert.equal(actions.length, 6)
  assert.deepEqual(actions.filter(action => action.paths?.length).map(action => action.paths), [['src/one.ts'], ['src/two.ts']])
  assert.match(actions[0].label, /failed/)
  assert.doesNotMatch(JSON.stringify(actions), /native-option|native-needle|another-needle|private-argument|mystery_private_tool|search-result-path|result-path/)
})

test('inherited legacy labels are minimized without mutating the verified export or changing omissions', () => {
  const oldActions = [
    { kind: 'command', label: 'ran `tool --legacy-option` (exit 0)' },
    { kind: 'search', label: 'searched legacy-needle', paths: ['result-path'] },
    { kind: 'search', label: 'searched other-needle' },
    { kind: 'edit', label: 'edited raw-title', paths: ['src/kept.ts'] },
    { kind: 'read', label: 'read raw-title' },
    { kind: 'tool', label: 'raw-tool-title (failed)', failed: true, paths: ['result-path'] },
  ]
  const inherited = [{ user: { text: 'Original text legacy-needle' }, assistant: { text: 'Original answer', actions: oldActions, omittedActions: 2 } }]
  const current = [{ user: { text: 'Current text' }, assistant: { text: 'Current answer' } }]
  const merged = mergeInheritedTurns(inherited, current)
  assert.equal(merged.length, 2)
  assert.equal(merged[0].user?.text, inherited[0].user.text)
  assert.equal(merged[0].assistant?.text, inherited[0].assistant.text)
  assert.equal(merged[0].assistant?.omittedActions, 2)
  assert.equal(merged[0].assistant?.actions?.length, 6)
  assert.equal(merged[1], current[0])
  assert.deepEqual(merged[0].assistant?.actions?.filter(action => action.paths?.length).map(action => action.paths), [['src/kept.ts']])
  assert.match(merged[0].assistant?.actions?.[0].label || '', /exit 0/)
  assert.doesNotMatch(JSON.stringify(merged[0].assistant?.actions), /legacy-option|legacy-needle|other-needle|raw-title|raw-tool-title|result-path/)
  assert.equal(oldActions[0].label, 'ran `tool --legacy-option` (exit 0)')
})

test('minimized actions flow into the prompt, Markdown and display context without changing prose', () => {
  const turns = groupIntoTurns(extractDirectMessages([
    { role: 'user', text: 'Keep ordinary prose unchanged.' },
    { role: 'assistant', text: 'Answer unchanged.', tools: [
      { kind: 'execute', execution: { command: 'tool --private-option', exitCode: 0 } },
      { kind: 'search', search: { query: 'private-query' } },
      { kind: 'read', read: { path: 'src/needed.ts' } },
    ] },
  ]))
  const transcript = { source: { engine: 'codex', sessionId: 'synthetic' }, turns }
  const outputs = [buildHandoffPackage(transcript).prompt, formatTranscriptMarkdown(transcript), JSON.stringify(handoffDisplayTurns(turns))]
  for (const output of outputs) {
    assert.match(output, /Keep ordinary prose unchanged/)
    assert.match(output, /Answer unchanged/)
    assert.match(output, /src\/needed\.ts/)
    assert.doesNotMatch(output, /private-option|private-query/)
  }
})
