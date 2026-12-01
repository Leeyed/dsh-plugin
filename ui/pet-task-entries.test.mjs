import assert from 'node:assert/strict'
import test from 'node:test'
import { claudeExitPlanRequest, codexPlanConfirmationRequest } from '../server/elicitation.mjs'
import { buildPetTaskEntries } from './pet-task-entries.mjs'

const t = key => key

test('Claude and Codex plan requests have a conversation-only task action', () => {
  const claude = claudeExitPlanRequest('# Full plan')
  const codex = codexPlanConfirmationRequest()
  assert.equal(claude.kind, 'plan-review')
  assert.equal(codex.kind, 'plan-review')
  assert.equal(claude.requestedSchema.properties.decision.description, '# Full plan')
  assert.equal(codex.requestedSchema.properties.decision.oneOf[0].const, 'implement')

  const question = { id: 'direct-question', mode: 'form', requestedSchema: { type: 'object', properties: {} } }
  const item = {
    id: 'direct-chat', kind: 'direct', state: 'attention', permissions: [],
    elicitations: [{ id: 'claude-plan', kind: claude.kind }, { id: 'codex-plan', kind: codex.kind }, question],
  }
  const entries = buildPetTaskEntries(item, t)
  assert.deepEqual(entries.map(entry => entry.kind), ['plan-review', 'plan-review', 'elicitation'])
  assert.ok(entries.slice(0, 2).every(entry => entry.kindLabel === 'pet.reviewPlan' && !Object.hasOwn(entry, 'elicit')))
  assert.equal(entries[2].elicit, question)
})

test('native plan review opens the conversation while plain questions remain answerable', () => {
  const pending = {
    kind: 'plan-review', key: 'native:plan', answer() {},
    questions: [{ id: 'plan', question: 'Approve this plan?', detail: '# Full plan' }],
  }
  const native = { id: 'native-chat', kind: 'native', state: 'attention', nativePending: pending }
  const [planEntry] = buildPetTaskEntries(native, t)
  assert.equal(planEntry.kind, 'plan-review')
  assert.equal(planEntry.kindLabel, 'pet.reviewPlan')
  assert.ok(!Object.hasOwn(planEntry, 'elicit'))
  assert.ok(!Object.hasOwn(planEntry, 'nativePending'))

  const nativeQuestion = { ...pending, kind: 'question', questions: [{ id: 'q', question: 'Which label?' }] }
  const [questionEntry] = buildPetTaskEntries({ ...native, nativePending: nativeQuestion }, t)
  assert.equal(questionEntry.kind, 'elicitation')
  assert.equal(questionEntry.elicit.requestedSchema.properties.question_1.title, 'Which label?')
  assert.equal(questionEntry.nativePending, nativeQuestion)
})
