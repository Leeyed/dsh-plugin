import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  elicitationQuestions, initialElicitationValues, buildElicitationContent, resolvePreviewChoice, nativeApprovalDetail,
  nativeQuestionsToSchema, schemaContentToNativeQuestionAnswer, canUseNativeQuestionComposer, toNativeQuestionItems,
  fromNativeQuestionAnswer,
} from './elicitation.mts'

test('elicitationQuestions groups paired _other fields and buildElicitationContent validates answers', () => {
  const schema = {
    type: 'object',
    properties: {
      q1: { type: 'string', title: 'Scope', oneOf: [{ const: 'a', title: 'Alpha' }, { const: 'b', title: 'Beta' }] },
      q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Scope' },
      q2: { type: 'array', title: 'Extras', items: { anyOf: [{ const: 'x', title: 'X' }, { const: 'y', title: 'Y' }] } },
      q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Extras' },
      q3: { type: 'string', title: 'Notes' },
    },
    required: ['q1'],
  }
  const questions = elicitationQuestions(schema)
  assert.equal(questions.length, 3)
  assert.equal(questions[0].otherKey, 'q1_other')
  assert.equal(questions[1].kind, 'multi')
  assert.equal(questions[2].kind, 'text')
  assert.equal(buildElicitationContent(questions, {}).valid, false)
  assert.deepEqual(buildElicitationContent(questions, { q1_other: '  custom scope  ' }), {
    content: { q1_other: 'custom scope' },
    valid: true,
  })
  assert.deepEqual(buildElicitationContent(questions, { q1: 'a', q2: ['x', 'y'], q3: '  ready  ' }), {
    content: { q1: 'a', q2: ['x', 'y'], q3: 'ready' },
    valid: true,
  })
  assert.equal(canUseNativeQuestionComposer(questions), true)
  const nativeItems = toNativeQuestionItems(questions)
  assert.deepEqual(nativeItems, [
    { id: 'q1', question: 'Scope', options: [{ label: 'Alpha' }, { label: 'Beta' }] },
    { id: 'q2', question: 'Extras', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
    { id: 'q3', question: 'Notes' },
  ])
  assert.deepEqual(fromNativeQuestionAnswer(questions, {
    answers: [
      { id: 'q1', selected: ['Beta'] },
      { id: 'q2', selected: ['X'], custom: '  custom extra  ' },
      { id: 'q3', selected: [], custom: '  done  ' },
    ],
  }), {
    q1: 'b',
    q2: ['x'],
    q2_other: 'custom extra',
    q3: 'done',
  })
  const described = elicitationQuestions({
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        header: 'Mode',
        title: 'Choose mode',
        oneOf: [{ const: 'Fast', title: 'Fast', description: 'Quick pass' }],
      },
    },
  })
  assert.deepEqual(toNativeQuestionItems(described), [
    { id: 'mode', header: 'Mode', question: 'Choose mode', options: [{ label: 'Fast', description: 'Quick pass' }] },
  ])
  const freeText = elicitationQuestions({
    type: 'object',
    properties: {
      goal: { type: 'string', title: 'Describe your goal', description: 'Optional context' },
    },
    required: ['goal'],
  })
  assert.equal(freeText[0].kind, 'text')
  assert.equal(canUseNativeQuestionComposer(freeText), true)
  assert.deepEqual(toNativeQuestionItems(freeText), [
    { id: 'goal', question: 'Describe your goal', detail: 'Optional context' },
  ])
  assert.deepEqual(fromNativeQuestionAnswer(freeText, {
    answers: [{ id: 'goal', selected: [], custom: '  ship v2  ' }],
  }), { goal: 'ship v2' })
  const previewSchema = elicitationQuestions({
    type: 'object',
    properties: {
      layout: {
        type: 'string',
        title: 'Choose layout',
        description: 'Pick a panel layout',
        oneOf: [
          { const: 'Split', title: 'Split', description: 'Two columns', preview: '```\nA | B\n```' },
          { const: 'Stack', title: 'Stack', preview: 'A\n---\nB' },
        ],
      },
      token: { type: 'string', title: 'Secret token', format: 'password' },
    },
  })
  assert.equal(canUseNativeQuestionComposer(previewSchema), false)
  assert.equal(canUseNativeQuestionComposer([previewSchema[0]]), false)
  const previewNative = toNativeQuestionItems([previewSchema[0]])
  assert.equal(previewNative[0].detail, 'Pick a panel layout')
  assert.equal(resolvePreviewChoice(previewSchema[0])?.value, 'Split')
  assert.equal(resolvePreviewChoice(previewSchema[0], 'Stack')?.value, 'Stack')
  assert.equal(resolvePreviewChoice(previewSchema[0], 'Split', 'Stack')?.value, 'Stack')
  assert.equal(resolvePreviewChoice(previewSchema[0], ['Split', 'Stack'])?.value, 'Stack')

  assert.equal(nativeApprovalDetail({ displayReason: { zh: '执行命令', en: 'Run command' } }, 'zh-CN'), '执行命令')
  assert.equal(nativeApprovalDetail({ reason: 'Fallback reason' }, 'en'), 'Fallback reason')

  const pendingNativeQuestions = [
    {
      id: 'mode',
      header: 'Mode',
      question: 'Pick mode',
      detail: 'Select one option',
      options: [
        { label: 'Fast', description: 'Quick pass' },
        { label: 'Deep' },
      ],
    },
    {
      id: 'tags',
      question: 'Pick tags',
      multiSelect: true,
      options: [{ label: 'UI' }, { label: 'API' }],
    },
    { id: 'note', question: 'Extra note' },
    {
      id: 'plan',
      question: 'Approve plan?',
      detail: 'Step 1',
      options: [{ label: 'Approve' }, { label: 'Changes' }],
      intent: { kind: 'plan-review', approve: 'Approve' },
    },
  ]
  const converted = elicitationQuestions(nativeQuestionsToSchema(pendingNativeQuestions))
  assert.equal(converted.length, 4)
  assert.equal(converted[0].otherKey, 'question_1_other')
  assert.equal(converted[1].otherKey, 'question_2_other')
  assert.equal(converted[3].otherKey, undefined)
  assert.deepEqual(
    schemaContentToNativeQuestionAnswer(pendingNativeQuestions, {
      [converted[0].key]: 'Fast',
      [converted[1].key]: ['UI', 'API'],
      [converted[1].otherKey]: 'Docs',
      [converted[2].key]: 'Ship it',
      [converted[3].key]: 'Approve',
    }),
    {
      answers: [
        { id: 'mode', selected: ['Fast'] },
        { id: 'tags', selected: ['UI', 'API'], custom: 'Docs' },
        { id: 'note', selected: [], custom: 'Ship it' },
        { id: 'plan', selected: ['Approve'] },
      ],
    },
  )
  assert.deepEqual(
    schemaContentToNativeQuestionAnswer([pendingNativeQuestions[0]], { [converted[0].key]: 'Fast', [converted[0].otherKey]: 'Custom choice' }),
    { answers: [{ id: 'mode', selected: [], custom: 'Custom choice' }] },
  )

  const overlappingNativeQuestions = [
    pendingNativeQuestions[0],
    { id: 'mode_other', question: 'What is the display name?' },
    { id: '__proto__', question: 'What is the label?' },
  ]
  const overlappingFields = elicitationQuestions(nativeQuestionsToSchema(overlappingNativeQuestions))
  assert.deepEqual(overlappingFields.map(field => field.title), [
    'Pick mode', 'What is the display name?', 'What is the label?',
  ])
  const [mode, displayName, label] = overlappingFields
  assert.equal(buildElicitationContent(overlappingFields, { [mode.key]: 'Fast' }).valid, false)
  const overlappingAnswer = buildElicitationContent(overlappingFields, {
    [mode.key]: 'Fast',
    [displayName.key]: 'Nightly build',
    [label.key]: 'Production',
  })
  assert.equal(overlappingAnswer.valid, true)
  assert.deepEqual(schemaContentToNativeQuestionAnswer(overlappingNativeQuestions, overlappingAnswer.content), {
    answers: [
      { id: 'mode', selected: ['Fast'] },
      { id: 'mode_other', selected: [], custom: 'Nightly build' },
      { id: '__proto__', selected: [], custom: 'Production' },
    ],
  })
})

test('duplicate display labels use the form that preserves distinct option values', () => {
  const questions = elicitationQuestions({ properties: {
    mode: { type: 'string', oneOf: [{ const: 'one', title: 'Same' }, { const: 'two', title: 'Same' }] },
  } })
  assert.equal(canUseNativeQuestionComposer(questions), false)
  assert.deepEqual(buildElicitationContent(questions, { mode: 'two' }).content, { mode: 'two' })
})

test('secret companion answers use masked inputs and avoid the native plain-text composer', () => {
  const questions = elicitationQuestions({ properties: {
    pick: { type:'string', enum:['a'] }, pick_other: { type:'string', format:'password' },
    token: { type:'string', writeOnly:true },
  } })
  assert.ok(questions.every(q => q.secret))
  assert.equal(canUseNativeQuestionComposer(questions), false)
})

test('a paired custom answer appearing before the choice is not also a separate question', () => {
  const questions = elicitationQuestions({ properties: {
    q_other: { type: 'string' }, q: { type: 'string', enum: ['yes', 'no'] }, note_other: { type: 'string' },
  } })
  assert.deepEqual(questions.map(q => q.key), ['q', 'note_other'])
  assert.equal(questions[0].otherKey, 'q_other')
})

test('both answer paths preserve field names that overlap Object properties', () => {
  const questions = elicitationQuestions({ properties: {
    ['__proto__']: { type: 'string', default: 'first' }, constructor: { type: 'string', default: 'second' },
  }, required: ['__proto__', 'constructor'] })
  const content = { ['__proto__']: 'first', constructor: 'second' }
  assert.deepEqual(initialElicitationValues(questions), content)
  assert.equal(buildElicitationContent(questions, {}).valid, false)
  assert.deepEqual(buildElicitationContent(questions, content), { content, valid: true })
  assert.deepEqual(fromNativeQuestionAnswer(questions, { answers: [
    { id: '__proto__', custom: 'first' }, { id: 'constructor', custom: 'second' },
  ] }), content)
})
