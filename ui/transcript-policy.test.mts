import assert from 'node:assert/strict'
import test from 'node:test'
import {
  forkTranscriptReply, groupTranscriptTurns, messageTimestamp, transcriptPolicy,
  turnActivitySummary, turnHasActivity, turnMessageActions, turnPresentation, turnReplyIndices, turnWithoutReply,
} from './transcript-policy.mts'
import { assistantFooter } from './turn-footer.mts'

type Message = NonNullable<Parameters<typeof groupTranscriptTurns>[0]>[number]
const message = (role: 'user' | 'assistant', extra: Omit<Message, 'role'> = {}) => ({ role, text: `${role} text`, ...extra })

test('transcriptPolicy follows DSH modes, legacy values and defaults', () => {
  assert.deepEqual(transcriptPolicy(undefined), {
    mode: 'detailed', foldCompletedTurns: true, stepGrouping: 'history',
    liveProcessDetail: true, settledReasoningPreview: true,
    collapseTiming: 'completion', foldedReplies: 'all', performanceUsage: 'detailed',
  })
  assert.equal(transcriptPolicy({ transcriptView: 'compact' }).mode, 'compact')
  assert.equal(transcriptPolicy({ transcriptView: 'normal' }).mode, 'standard')
  assert.equal(transcriptPolicy({ transcriptView: 'expanded' }).mode, 'verbose')
  assert.equal(transcriptPolicy({ transcriptView: 'unknown' }).mode, 'detailed')
  assert.equal(transcriptPolicy({ collapseTiming: 'next-input' }).collapseTiming, 'next-input')
  assert.equal(transcriptPolicy({ foldedReplies: 'final' }).foldedReplies, 'final')
  assert.equal(transcriptPolicy({ collapseTiming: 'later' }).collapseTiming, 'completion')
  assert.equal(transcriptPolicy({ foldedReplies: 'none' }).foldedReplies, 'all')
  assert.equal(transcriptPolicy({ performanceUsage: 'compact' }).performanceUsage, 'compact')
})

test('groupTranscriptTurns starts at each user message and keeps leading assistant turns', () => {
  const messages = [
    message('assistant', { text: 'imported' }),
    message('user', { text: 'one' }),
    message('assistant', { text: 'a' }),
    message('assistant', { text: 'b' }),
    message('user', { text: 'two' }),
    message('assistant', { text: 'c' }),
  ]
  const turns = groupTranscriptTurns(messages)
  assert.deepEqual(turns.map(turn => ({ key: turn.key, messages: turn.messages, user: turn.userIndices, assistant: turn.assistantIndices })), [
    { key: 0, messages: [0], user: [], assistant: [0] },
    { key: 1, messages: [1, 2, 3], user: [1], assistant: [2, 3] },
    { key: 4, messages: [4, 5], user: [4], assistant: [5] },
  ])
})

test('turnPresentation groups and folds by mode, timing and manual expansion', () => {
  const messages = [
    message('user'), message('assistant', { tools: [{ kind: 'read' }] }),
    message('user'), message('assistant', { tools: [{ kind: 'read' }] }),
  ]
  const turns = groupTranscriptTurns(messages)
  const last = turns.length - 1

  const detailedDone = turnPresentation(turns[last], last, turns, messages, { policy: transcriptPolicy({ transcriptView: 'detailed' }), busy: false })
  assert.deepEqual(detailedDone, {
    hasActivity: true, live: false, completed: true, deferCollapse: false, open: false,
    hideProcess: true, filterReplies: false, turnRow: true, liveGroup: false, collapsible: true,
  })

  const detailedDoneFinal = turnPresentation(turns[last], last, turns, messages, { policy: transcriptPolicy({ transcriptView: 'detailed', foldedReplies: 'final' }), busy: false })
  assert.equal(detailedDoneFinal.filterReplies, true)

  const detailedLive = turnPresentation(turns[last], last, turns, messages, { policy: transcriptPolicy({ transcriptView: 'detailed' }), busy: true })
  assert.deepEqual(detailedLive, {
    hasActivity: true, live: true, completed: false, deferCollapse: false, open: false,
    hideProcess: false, filterReplies: false, turnRow: false, liveGroup: false, collapsible: false,
  })
  assert.equal(turnPresentation(turns[0], 0, turns, messages, { policy: transcriptPolicy({ transcriptView: 'detailed' }), busy: true }).hideProcess, true)

  const nextInput = transcriptPolicy({ transcriptView: 'detailed', collapseTiming: 'next-input' })
  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, { policy: nextInput, busy: false }), {
    hasActivity: true, live: false, completed: true, deferCollapse: true, open: true,
    hideProcess: false, filterReplies: false, turnRow: true, liveGroup: false, collapsible: true,
  })
  assert.equal(turnPresentation(turns[0], 0, turns, messages, { policy: nextInput, busy: false }).hideProcess, true)

  const compactLive = transcriptPolicy({ transcriptView: 'compact' })
  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, { policy: compactLive, busy: true }), {
    hasActivity: true, live: true, completed: false, deferCollapse: false, open: false,
    hideProcess: true, filterReplies: false, turnRow: false, liveGroup: true, collapsible: true,
  })

  const compactNextInput = transcriptPolicy({ transcriptView: 'compact', collapseTiming: 'next-input' })
  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, { policy: compactNextInput, busy: false }), {
    hasActivity: true, live: false, completed: true, deferCollapse: true, open: false,
    hideProcess: true, filterReplies: false, turnRow: true, liveGroup: false, collapsible: true,
  })

  const verbose = transcriptPolicy({ transcriptView: 'verbose' })
  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, { policy: verbose, busy: false }), {
    hasActivity: true, live: false, completed: true, deferCollapse: false, open: false,
    hideProcess: false, filterReplies: false, turnRow: true, liveGroup: false, collapsible: false,
  })

  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, {
    policy: transcriptPolicy({ transcriptView: 'detailed' }), busy: false, override: 'open',
  }), {
    hasActivity: true, live: false, completed: true, deferCollapse: false, open: true,
    hideProcess: false, filterReplies: false, turnRow: true, liveGroup: false, collapsible: true,
  })

  assert.deepEqual(turnPresentation(turns[last], last, turns, messages, {
    policy: transcriptPolicy({ transcriptView: 'detailed', collapseTiming: 'next-input', foldedReplies: 'final' }), busy: false, override: 'closed',
  }), {
    hasActivity: true, live: false, completed: true, deferCollapse: true, open: false,
    hideProcess: true, filterReplies: true, turnRow: true, liveGroup: false, collapsible: true,
  })
})

test('turns without work steps never group or fold, even when timing allows it', () => {
  const messages = [message('user'), message('assistant', { text: 'plain' })]
  const turns = groupTranscriptTurns(messages)
  assert.equal(turnHasActivity(turns[0], messages), false)
  assert.deepEqual(turnPresentation(turns[0], 0, turns, messages, { policy: transcriptPolicy({}), busy: false }), {
    hasActivity: false, live: false, completed: true, deferCollapse: false, open: false,
    hideProcess: false, filterReplies: false, turnRow: false, liveGroup: false, collapsible: false,
  })
})

test('turnReplyIndices keeps all replies or only the final answer', () => {
  const messages = [
    message('user'),
    message('assistant', { text: 'commentary' }),
    message('assistant', { text: 'final', phase: 'final_answer' }),
  ]
  const [turn] = groupTranscriptTurns(messages)
  assert.deepEqual([...turnReplyIndices(turn, messages, 'all')], [1, 2])
  assert.deepEqual([...turnReplyIndices(turn, messages, 'final')], [2])

  const legacy = [message('user'), message('assistant', { text: 'a' }), message('assistant', { text: 'b' })]
  const [legacyTurn] = groupTranscriptTurns(legacy)
  assert.deepEqual([...turnReplyIndices(legacyTurn, legacy, 'final')], [2])

  const activityOnly = [message('user'), message('assistant', { text: '', tools: [{ kind: 'read' }] })]
  const [activityTurn] = groupTranscriptTurns(activityOnly)
  assert.deepEqual([...turnReplyIndices(activityTurn, activityOnly, 'final')], [1])
})

test('report empty work only on settled turns without replies, questions or failures', () => {
  const empty = message('assistant', { text:'  ', activityRef:'saved' })
  const check = (row:Message, state = {}) => {
    const messages = [message('user'), row]
    return turnWithoutReply(groupTranscriptTurns(messages)[0], messages, state)
  }
  assert.equal(check(empty), true)
  for (const state of [{busy:true}, {error:'failed'}, {stopReason:'cancelled'}, {permissions:[{}]}, {elicitations:[{}]}]) {
    assert.equal(check(empty, state), false)
  }
  assert.equal(check({ ...empty, steps:[{kind:'question'}] }), false)
  assert.equal(check({ ...empty, interrupted:true }), false)
  assert.equal(check({ ...empty, tools:[{status:'in_progress'}] }), false)
  assert.equal(check({ ...empty, steps:[{kind:'tool',tool:{status:'failed'}}] }), false)
  const messages = [message('user'), message('assistant'), { ...empty, phase:'final_answer' }]
  const [turn] = groupTranscriptTurns(messages)
  assert.equal(turnWithoutReply(turn, messages), false)
  assert.deepEqual([...turnReplyIndices(turn, messages, 'final')], [1])
})

test('turnActivitySummary counts tool steps without double-counting the fallback tools array', () => {
  const messages = [
    message('user'),
    message('assistant', { steps: [{ kind: 'thought' }, { kind: 'tool' }, { kind: 'tool' }] }),
    message('assistant', { tools: [{ kind: 'read' }, { kind: 'edit' }] }),
  ]
  const [turn] = groupTranscriptTurns(messages)
  assert.deepEqual(turnActivitySummary(turn, messages), { tools: 4, steps: 3 })
})

test('assistant actions anchor once at the visible tail but select only the last saved final message', () => {
  const finalText = '  First paragraph.\n\nSecond paragraph.  '
  const messages = [
    message('user'),
    message('assistant', { phase: 'commentary', text: 'Process' }),
    message('assistant', { phase: 'final_answer', text: 'Earlier final' }),
    message('assistant', { phase: 'final_answer', text: finalText, timestamp: 1796889600000 }),
    message('assistant', { text: '', tools: [{ kind: 'read' }] }),
  ]
  const [turn] = groupTranscriptTurns(messages)
  const present = (options: Parameters<typeof turnPresentation>[4]) => turnPresentation(turn, 0, [turn], messages, options)
  const verbose = present({ policy: transcriptPolicy({ transcriptView: 'verbose' }) })
  const folded = present({ policy: transcriptPolicy({ foldedReplies: 'final' }) })
  const actions = (presentation: ReturnType<typeof turnPresentation>, firstVisible = 0) => turnMessageActions(turn, messages, presentation, firstVisible,
    presentation.filterReplies ? turnReplyIndices(turn, messages, 'final') : null)
  assert.deepEqual(actions(verbose), { rowIndex: 4, finalIndex: 3 })
  assert.deepEqual(actions(folded), { rowIndex: 3, finalIndex: 3 })
  const finalIndex = actions(folded)?.finalIndex
  assert(finalIndex !== undefined)
  assert.equal(messages[finalIndex].text, finalText)
  assert.equal(actions(folded, 4), undefined)
  assert.equal(actions(present({ policy: transcriptPolicy({}), busy: true })), undefined)
})

test('pure commentary and activity-only turns never supply send text; terminal legacy text still works', () => {
  const cases: [Message[], ReturnType<typeof turnMessageActions>][] = [
    [[message('assistant', { phase: 'final_answer', interrupted: true })], undefined],
    [[message('assistant', { interrupted: true })], undefined],
    [[message('assistant', { phase: 'commentary' })], { rowIndex: 1, finalIndex: undefined }],
    [[message('assistant', { text: '', attachments: [{}], tools: [{}] })], { rowIndex: 1, finalIndex: undefined }],
    [[message('assistant', { phase: 'commentary' }), message('assistant', { text: ' ' })], { rowIndex: 2, finalIndex: undefined }],
    [[message('assistant'), message('assistant', { text: '', tools: [{}] })], { rowIndex: 2, finalIndex: undefined }],
    [[message('assistant', { phase: 'commentary' }), message('assistant')], { rowIndex: 2, finalIndex: 2 }],
  ]
  for (const [replies, expected] of cases) {
    const messages = [message('user'), ...replies]
    const [turn] = groupTranscriptTurns(messages)
    const presentation = turnPresentation(turn, 0, [turn], messages, { policy: transcriptPolicy({}) })
    assert.deepEqual(turnMessageActions(turn, messages, presentation, 0), expected)
  }
})

test('fork targets the server-approved reply rather than the row carrying the footer', () => {
  const turn = { start: 0, end: 3 }
  const session = { canFork: true, forkTailIndex: 2 }
  for (const rowIndex of [2, 3]) {
    assert.deepEqual(forkTranscriptReply(session, turn, { rowIndex, finalIndex: 2 }, { ready: true }), { index: 2, reason: undefined })
  }
  const legacyActions = { rowIndex: 3, finalIndex: undefined }
  assert.deepEqual(forkTranscriptReply(session, turn, legacyActions, { ready: true }), { index: 2, reason: undefined })
  assert.deepEqual(forkTranscriptReply(session, { start: 3, end: 4 }, legacyActions, { ready: true }), {})
  assert.deepEqual(forkTranscriptReply(session, turn, undefined, { ready: true }), {})
})

test('fork explains unsupported, busy, conflicted, historical and unsettled replies separately', () => {
  const turn = { start: 0, end: 2 }
  const actions = { rowIndex: 2, finalIndex: 2 }
  const session = { canFork: true, forkTailIndex: 2 }
  for (const [patch, reason] of [
    [{ canFork: undefined }, 'fork_unsupported'],
    [{ canFork: false, forkUnavailableReason: 'agy-acp' }, 'fork_agy_unsupported'],
    [{ busy: true }, 'fork_busy'], [{ queue: [{}] }, 'fork_busy'],
    [{ nativeConflict: true }, 'fork_conflict'],
    [{ forkTailIndex: 4 }, 'fork_old_reply'],
    [{ forkTailIndex: undefined }, 'fork_unsettled'],
    [{ stopReason: 'cancelled' }, 'fork_unsettled'],
    [{ archived: true }, 'fork_archived'],
    [{ capabilities: { readOnly: true } }, 'fork_read_only'],
    [{ forkUnavailableReason: 'native-history' }, 'fork_native_unavailable'],
  ] as const) assert.deepEqual(forkTranscriptReply({ ...session, ...patch }, turn, actions, { ready: true }), { index: 2, reason })
  assert.equal(forkTranscriptReply(session, turn, actions, { ready: false }).reason, 'fork_disconnected')
  assert.equal(forkTranscriptReply(session, turn, actions, { ready: true, pending: 'prompt' }).reason, 'fork_busy')
  assert.equal(forkTranscriptReply({ ...session, forkTailIndex: undefined }, turn, actions,
    { ready: true, historical: true }).reason, 'fork_old_reply')
})

test('the assistant footer prefers completion time and shows only saved turn usage in detailed mode', () => {
  const timestamp = 1796889600000
  const completedAt = timestamp + 60000
  const turnUsage = { totalTokens: 14, uncachedInputTokens: 6, cacheReadTokens: 5, outputTokens: 3 }
  const reply = { timestamp, completedAt, turnUsage }
  assert.deepEqual(assistantFooter(reply, 'detailed'), { time: completedAt, usage: turnUsage })
  assert.deepEqual(assistantFooter(reply, 'compact'), { time: completedAt, usage: undefined })
  assert.deepEqual(assistantFooter({ timestamp, completedAt: Infinity, metrics: turnUsage }), { time: timestamp, usage: undefined })
  assert.deepEqual(assistantFooter({ updatedAt: completedAt }), { time: undefined, usage: undefined })
})

test('message clocks use only a valid explicit millisecond timestamp', () => {
  const timestamp = 1796889600000
  assert.equal(messageTimestamp({ timestamp }), timestamp)
  assert.equal(messageTimestamp({ createdAt: timestamp, updatedAt: timestamp }), undefined)
  for (const invalid of [null, '', '1796889600000', NaN, Infinity, 8.65e15]) {
    assert.equal(messageTimestamp({ timestamp: invalid }), undefined)
  }
})
