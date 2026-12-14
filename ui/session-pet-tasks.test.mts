import assert from 'node:assert/strict'
import test from 'node:test'
import { elicitationQuestions, schemaContentToNativeQuestionAnswer } from './elicitation.mts'
import { createNativeFailures, petTerminalKey } from './pet-failures.mts'
import { buildPetTaskEntries } from './pet-task-entries.mts'
import { sessionPetCounts, sessionPetTasks, type NativeStatus } from './session-pet-tasks.mts'

function snapshot(): Parameters<typeof sessionPetTasks>[0] {
  return {
    direct: [], native: { byId: {} }, live: { byId: {} }, status: new Map<string, NativeStatus>(),
    engines: [{ id: 'codex', label: 'Codex' }], failures: createNativeFailures().getSnapshot(),
  }
}

test('pet combines independent native and direct tasks by priority, then newest first', () => {
  const failures = createNativeFailures()
  failures.fail('blank', 'failed before first turn')
  const tasks = sessionPetTasks({
    ...snapshot(), failures: failures.getSnapshot(), archived: ['hidden'],
    direct: [{ id: 'same', engine: 'codex', title: '', cwd: '/fixture', updatedAt: 10, state: 'running' }],
    native: { byId: {
      same: { id: 'same', title: 'old', displayTitle: 'current', running: true, updatedAt: 11 },
      blank: { id: 'blank', blank: true, running: true },
      empty: { id: 'empty', blank: true, running: true },
      hidden: { id: 'hidden', running: true },
      archived: { id: 'archived', archived: true, completed: true },
      done: { id: 'done', completed: true, updatedAt: 100 },
      pending: { id: 'pending', pendingInteraction: 'approval', running: true },
    } },
  })
  assert.deepEqual(tasks.map(item => [item.key, item.state, item.title]), [
    ['native:pending', 'attention', 'DSH'], ['native:blank', 'error', 'DSH'],
    ['native:same', 'running', 'current'], ['direct:same', 'running', 'Codex'], ['native:done', 'done', 'DSH'],
  ])
  assert.equal(tasks[1].error, 'failed before first turn')
  assert.deepEqual(sessionPetCounts(tasks, new Set()), {
    attention: 1, error: 1, unseenError: 1, running: 2, done: 1, unseenDone: 1,
  })
})

test('live rows replace fallback rows, and explicit false statuses supersede stale flags', () => {
  const tasks = sessionPetTasks({
    ...snapshot(), native: { byId: { stale: { id: 'stale', running: true } } },
    live: { byId: { idle: { id: 'idle', running: true, completed: true }, active: { id: 'active' } } },
    status: new Map<string, NativeStatus>([
      ['idle', { running: false, completionUnread: false }], ['active', { completionUnread: true }],
    ]),
  })
  assert.deepEqual(tasks.map(item => [item.id, item.state]), [['active', 'done']])
})

test('seen completions stay read while a repeated native failure gets a new badge', () => {
  const failures = createNativeFailures()
  const tasks = () => sessionPetTasks({
    ...snapshot(), failures: failures.getSnapshot(), native: { byId: { fail: { id: 'fail' }, done: { id: 'done', completed: true } } },
  })
  failures.fail('fail', 'failure')
  const initial = tasks()
  const seen = new Set(initial.map(petTerminalKey).filter(key => key !== null))
  assert.equal(sessionPetCounts(initial, seen).unseenError, 0)
  failures.fail('fail', 'failure')
  assert.deepEqual(sessionPetCounts(tasks(), seen), {
    attention: 0, error: 1, unseenError: 1, running: 0, done: 1, unseenDone: 0,
  })
})

function entries(pendingInteraction: NonNullable<NativeStatus['pendingInteraction']>) {
  const [item] = sessionPetTasks({
    ...snapshot(), live: { byId: { native: { id: 'native' } } }, status: new Map([['native', { pendingInteraction }]]),
  })
  assert.equal(item.state, 'attention')
  return buildPetTaskEntries(item, key => key)
}

test('only actionable native approvals expose choices; linked calls and plans require the conversation', () => {
  const approval = { kind: 'approval', key: 'a', answer() {} }
  assert.equal(entries(approval)[0].kind, 'permission')
  const linked = { ...approval, callId: 'linked' }
  assert.equal(entries(linked)[0].kind, 'native-review')
  assert.equal(entries({ kind: 'plan-review', key: 'plan' })[0].kind, 'plan-review')
  assert.deepEqual(entries({ kind: 'approval', key: 'a' }), [])
  assert.deepEqual(entries({ ...approval, kind: 'other' }), [])
})

test('native question choices and original answer receiver survive projection', () => {
  const pending = {
    key: 'q', kind: 'question', questions: [{ id: 'host_other', question: 'Pick', options: [{ label: 'A' }] }],
    answer() { return this.key },
  }
  const [entry] = entries(pending)
  assert.ok(entry.kind === 'elicitation' && entry.ownerKind === 'native')
  const [question] = elicitationQuestions(entry.elicit.requestedSchema)
  assert.equal(question.choices[0].value, 'A')
  const answer = schemaContentToNativeQuestionAnswer(entry.nativePending.questions, { [question.key]: 'A' })
  assert.deepEqual(answer, { answers: [{ id: 'host_other', selected: ['A'] }] })
  assert.equal(entry.nativePending.answer?.(answer), 'q')
})
