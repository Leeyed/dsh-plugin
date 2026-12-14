import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  artifactDisplay, buildAgyFeedbackText, buildAgyProceedText, formatAgyReviewQuote,
  pendingAgyReviewArtifacts, placeAgyReviewArtifacts,
} from './agy-review.mts'

const t = (key: string, params: Record<string, string> = {}) => `${key}:${JSON.stringify(params)}`

test('artifactDisplay prefers heading title and identifies implementation plans', () => {
  const plan = artifactDisplay({
    name: 'implementation_plan.md',
    title: 'Add AGY Review UI',
    summary: 'Show review cards in turns.',
    artifactType: 'ARTIFACT_TYPE_IMPLEMENTATION_PLAN',
  }, t)
  assert.equal(plan.isPlan, true)
  assert.equal(plan.title, 'Add AGY Review UI')
  assert.equal(plan.summary, 'Show review cards in turns.')
  assert.match(plan.subtitle, /implementation_plan\.md/)

  const fallbackPlan = artifactDisplay({ name: 'implementation_plan.md' }, t)
  assert.equal(fallbackPlan.isPlan, true)
  assert.match(fallbackPlan.title, /^agy\.planTitle:/)

  const generic = artifactDisplay({ name: 'design.md' }, t)
  assert.equal(generic.isPlan, false)
  assert.equal(generic.title, 'design.md')
})

test('placeAgyReviewArtifacts attaches artifacts to matching assistant turn or falls back to last assistant', () => {
  const plan = { path: '/brain/1/implementation_plan.md', name: 'implementation_plan.md', updatedAt: 10 }
  const extra = { path: '/brain/1/notes.md', name: 'notes.md', updatedAt: 20 }
  const messages = [
    { role: 'user', text: 'Make a plan' },
    { role: 'assistant', text: 'Drafted the plan.', tools: [{ locations: [{ path: '/brain/1/implementation_plan.md' }] }] },
    { role: 'user', text: 'Proceed' },
    { role: 'assistant', text: 'Done implementing.' },
  ]

  const placed = placeAgyReviewArtifacts(messages, [plan, extra])
  assert.deepEqual(placed.byMessage.get(1), [plan])
  assert.deepEqual(placed.byMessage.get(3), [extra])
  assert.deepEqual(placed.unplaced, [])

  const noAssistant = placeAgyReviewArtifacts([{ role: 'user', text: 'Hi' }], [plan])
  assert.equal(noAssistant.byMessage.size, 0)
  assert.deepEqual(noAssistant.unplaced, [plan])
})

test('pendingAgyReviewArtifacts hides cards while busy, readOnly, elicited, or dismissed for current mtime', () => {
  const a1 = { path: '/brain/1/implementation_plan.md', updatedAt: 100, pending: true }
  const a2 = { path: '/brain/1/other.md', updatedAt: 90, pending: false }
  assert.deepEqual(pendingAgyReviewArtifacts([a1, a2], {}), [a1])
  assert.deepEqual(pendingAgyReviewArtifacts([a1, a2], { busy: true }), [])
  assert.deepEqual(pendingAgyReviewArtifacts([a1, a2], { readOnly: true }), [])
  assert.deepEqual(pendingAgyReviewArtifacts([a1, a2], { hasElicitations: true }), [])
  assert.deepEqual(pendingAgyReviewArtifacts([a1, a2], { dismissed: { [a1.path]: 100 } }), [])
  // A newer updatedAt re-activates the pending banner even if an older revision was dismissed.
  assert.deepEqual(pendingAgyReviewArtifacts([{ ...a1, updatedAt: 150 }], { dismissed: { [a1.path]: 100 } }), [{ ...a1, updatedAt: 150 }])
})

test('formatAgyReviewQuote and prompt builders normalize whitespace and empty input', () => {
  const artifact = { name: 'implementation_plan.md' }
  assert.equal(formatAgyReviewQuote(artifact, '   '), '')
  assert.equal(
    formatAgyReviewQuote(artifact, 'Line 1\nLine 2'),
    '> [implementation_plan.md]\n> Line 1\n> Line 2\n\n',
  )
  assert.match(buildAgyProceedText(artifact, t), /implementation_plan\.md/)
  assert.equal(buildAgyFeedbackText(artifact, '  ', t), '')
  assert.match(buildAgyFeedbackText(artifact, 'Update step 2', t), /Update step 2/)
})
