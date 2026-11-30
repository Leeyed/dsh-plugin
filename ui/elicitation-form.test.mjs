import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildElicitationContent, canSubmitElicitation, initialElicitationValues,
  parseElicitationQuestions, splitRecommendedLabel, updateChoiceValue, updateOtherText,
} from './elicitation-form.mjs'

const sampleSchema = {
  type: 'object',
  required: ['q0', 'q1'],
  properties: {
    q0: {
      type: 'string',
      title: 'Layout choice',
      description: 'How should the figures be arranged?',
      enum: ['(Recommended) Keep 04 compare figure', 'Merge into 00'],
    },
    q0_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: Layout choice',
    },
    q1: {
      type: 'array',
      title: 'Included panels',
      items: {
        type: 'string',
        enum: ['Polar strip', 'Curve plot', 'Gallery'],
      },
    },
    q1_other: {
      type: 'string',
      title: 'Other',
      description: 'Optional free-form answer to: Included panels',
    },
    q2: {
      type: 'boolean',
      title: 'Generate PDF copy?',
      default: true,
    },
  },
}

test('parses AGY-style question schemas, pairs *_other fields, and strips Recommended marker cleanly', () => {
  const questions = parseElicitationQuestions(sampleSchema)
  assert.equal(questions.length, 3)
  assert.equal(questions[0].key, 'q0')
  assert.equal(questions[0].otherKey, 'q0_other')
  assert.equal(questions[0].multiple, false)
  assert.equal(questions[0].required, true)
  assert.deepEqual(questions[0].options, [
    { value: '(Recommended) Keep 04 compare figure', label: 'Keep 04 compare figure', recommended: true },
    { value: 'Merge into 00', label: 'Merge into 00', recommended: false },
  ])
  assert.equal(questions[1].key, 'q1')
  assert.equal(questions[1].multiple, true)
  assert.equal(questions[1].otherKey, 'q1_other')
  assert.equal(questions[2].kind, 'boolean')
  assert.deepEqual(splitRecommendedLabel('Choice A (Recommended)'), { recommended: true, text: 'Choice A' })
})

test('single-select and *_other alternate cleanly, multi-select allows combining, and buildElicitationContent omits empty values', () => {
  const questions = parseElicitationQuestions(sampleSchema)
  let draft = initialElicitationValues(questions)
  assert.equal(draft.q2, true)
  assert.equal(canSubmitElicitation(questions, draft), false)

  draft = updateChoiceValue(questions[0], draft, '(Recommended) Keep 04 compare figure')
  draft = updateOtherText(questions[0], draft, 'Custom layout note')
  assert.equal(draft.q0, '')
  assert.equal(draft.q0_other, 'Custom layout note')

  draft = updateChoiceValue(questions[1], draft, 'Polar strip')
  draft = updateChoiceValue(questions[1], draft, 'Gallery')
  draft = updateOtherText(questions[1], draft, 'Extra overlay')
  assert.equal(canSubmitElicitation(questions, draft), true)

  assert.deepEqual(buildElicitationContent(questions, draft), {
    q0_other: 'Custom layout note',
    q1: ['Polar strip', 'Gallery'],
    q1_other: 'Extra overlay',
    q2: true,
  })

  draft = updateChoiceValue(questions[0], draft, 'Merge into 00')
  assert.equal(draft.q0_other, '')
  assert.equal(draft.q0, 'Merge into 00')
})
