import assert from 'node:assert/strict'
import test from 'node:test'
import { claudeExitPlanRequest, codexPlanConfirmationRequest } from '../server/elicitation.mjs'
import { buildPetTaskEntries } from './pet-task-entries.mts'

const t = (key: string) => key
type NativeItem = Extract<Parameters<typeof buildPetTaskEntries>[0], { kind: 'native' }>

test('Claude and Codex plan requests have a conversation-only task action', () => {
  const claude = claudeExitPlanRequest('# Full plan')
  const codex = codexPlanConfirmationRequest('')
  assert.equal(claude.kind, 'plan-review')
  assert.equal(codex.kind, 'plan-review')
  assert.equal(claude.requestedSchema.properties.decision.description, '# Full plan')
  assert.equal(codex.requestedSchema.properties.decision.oneOf[0].const, 'implement')

  const question = { id: 'direct-question', mode: 'form', requestedSchema: { type: 'object', properties: {} } }
  const item = {
    id: 'direct-chat', kind: 'direct', state: 'attention', permissions: [],
    elicitations: [{ id: 'claude-plan', kind: claude.kind }, { id: 'codex-plan', kind: codex.kind }, question],
  } satisfies Parameters<typeof buildPetTaskEntries>[0]
  const entries = buildPetTaskEntries(item, t)
  assert.deepEqual(entries.map(entry => entry.kind), ['plan-review', 'plan-review', 'elicitation'])
  assert.ok(entries.slice(0, 2).every(entry => entry.kindLabel === 'pet.reviewPlan' && !Object.hasOwn(entry, 'elicit')))
  assert.ok(entries[2].kind === 'elicitation')
  assert.equal(entries[2].elicit, question)
})

test('native plan review opens the conversation while plain questions remain answerable', () => {
  const pending: NonNullable<NativeItem['nativePending']> = {
    kind: 'plan-review', key: 'native:plan', answer() {},
    questions: [{ id: 'plan', question: 'Approve this plan?', detail: '# Full plan' }],
  }
  const native: NativeItem = { id: 'native-chat', kind: 'native', state: 'attention', nativePending: pending }
  const [planEntry] = buildPetTaskEntries(native, t)
  assert.equal(planEntry.kind, 'plan-review')
  assert.equal(planEntry.kindLabel, 'pet.reviewPlan')
  assert.ok(!Object.hasOwn(planEntry, 'elicit'))
  assert.ok(!Object.hasOwn(planEntry, 'nativePending'))

  const nativeQuestion: NonNullable<NativeItem['nativePending']> = {
    ...pending, kind: 'question', questions: [{ id: 'q', question: 'Which label?' }],
  }
  const [questionEntry] = buildPetTaskEntries({ ...native, nativePending: nativeQuestion }, t)
  assert.equal(questionEntry.kind, 'elicitation')
  assert.ok(questionEntry.kind === 'elicitation' && questionEntry.ownerKind === 'native')
  const { properties } = questionEntry.elicit.requestedSchema
  assert.ok('question_1' in properties)
  const question = properties.question_1
  assert.ok(typeof question === 'object' && question !== null && 'title' in question)
  assert.equal(question.title, 'Which label?')
  assert.equal(questionEntry.nativePending, nativeQuestion)
})
