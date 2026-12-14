import assert from 'node:assert/strict'
import { test } from 'node:test'
import { geminiOptions, type GeminiRequestBinding } from '../server/gemini-dsh-request.mts'

const route = { provider: 'fixture', model: 'team/model' }
const signal = new AbortController().signal
const image = (data: string) => ({ inlineData: { mimeType: 'image/png', data } })
const ref = (attachmentId: string) => ({
  type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
})

test('maps system, sampling, token caps and Gemini function declarations directly to DSH options', async () => {
  const rawSchema = { type: 'object', properties: { value: { const: 'STRING', nullable: true } } }
  const options = await geminiOptions({
    contents: [{ parts: [{ text: 'hi' }] }],
    systemInstruction: { parts: [{ text: 'one' }, { text: 'two' }] },
    generationConfig: { maxOutputTokens: 4096, stopSequences: ['END'], temperature: 1.5, topP: 0 },
    tools: [{ functionDeclarations: [
      { name: 'lookup', parameters: { type: 'OBJECT', properties: {
        values: { type: 'ARRAY', items: { anyOf: [{ type: 'NUMBER', nullable: true }, { type: 'STRING' }] } },
      } } },
      { name: 'raw', description: 'unchanged schema', parametersJsonSchema: rawSchema },
      { name: 'default' },
      { name: 'legacy', parameters: [] },
    ] }],
  }, { ...route, sessionId: 'session', reasoningEffort: 'low', maxTokens: 1024 }, signal)
  assert.deepEqual(options, {
    ...route, sessionId: 'session', reasoningEffort: 'low', signal, maxTokens: 1024,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    system: 'one\n\ntwo', stop: ['END'], temperature: 1.5, topP: 0,
    tools: [{ name: 'lookup', description: '', parameters: { type: 'object', properties: {
      values: { type: 'array', items: { anyOf: [{ type: ['number', 'null'] }, { type: 'string' }] } },
    } } }, { name: 'raw', description: 'unchanged schema', parameters: rawSchema },
    { name: 'default', description: '', parameters: { type: 'object', properties: {} } },
    { name: 'legacy', description: '', parameters: {} }],
  })
  const defaults = await geminiOptions({
    contents: [{ parts: [{ text: 'hi' }] }], generationConfig: [], systemInstruction: 'ignored',
  }, route, signal)
  assert.equal(defaults.maxTokens, 8192)
  assert.deepEqual(defaults.tools, [])
  assert.equal(Object.hasOwn(defaults, 'topP'), false)
  assert.equal(Object.hasOwn(defaults, 'system'), false)
})

test('clamps output tokens before validation and preserves legacy sampling passthrough', async () => {
  const contents = [{ parts: [{ text: 'hi' }] }]
  for (const maxOutputTokens of [1024.5, Number.MAX_SAFE_INTEGER + 1, '4096']) {
    const options = await geminiOptions({ contents, generationConfig: { maxOutputTokens } }, { ...route, maxTokens: 1024 }, signal)
    assert.equal(options.maxTokens, 1024)
  }
  const coerced = await geminiOptions({ contents, generationConfig: { maxOutputTokens: '16' } }, route, signal)
  assert.equal(coerced.maxTokens, 16)
  await assert.rejects(geminiOptions({ contents, generationConfig: { maxOutputTokens: 15.5 } }, route, signal), { status: 400 })

  for (const generationConfig of [{ temperature: -1, topP: 1.25 }, { temperature: null, topP: '0.9' }]) {
    const { temperature, topP } = await geminiOptions({ contents, generationConfig }, route, signal)
    assert.deepEqual({ temperature, topP }, generationConfig)
  }
})

test('matches parallel calls by explicit ID or first pending name and preserves mixed role boundaries', async () => {
  const { messages } = await geminiOptions({ contents: [
    { parts: [{ text: 'start' }] },
    { role: 'model', parts: [
      { functionCall: { name: 'lookup' } },
      { functionCall: { name: 'lookup', args: { q: 2 } } },
      { functionCall: { id: 'named', name: 'lookup', args: { q: 3 } } },
    ] },
    { role: 'model', parts: [
      { text: 'before' },
      { functionResponse: { id: 'named', name: 'ignored', response: { error: 'failed' } } },
      { text: 'after' },
    ] },
    { parts: [
      { functionResponse: { name: 'lookup' } },
      { text: 'between results' },
      { functionResponse: { name: 'lookup', response: { ok: true } } },
      { text: 'done' },
    ] },
    { parts: [{ text: 'separate turn' }] },
  ] }, route, signal)
  assert.deepEqual(messages.map(({ role }) => role), ['user', 'assistant', 'assistant', 'tool', 'assistant', 'tool', 'user', 'tool', 'user', 'user'])
  assert.deepEqual(messages[1].content, [
    { type: 'tool-call', name: 'lookup', id: 'call_1_0', arguments: '{}' },
    { type: 'tool-call', name: 'lookup', id: 'call_1_1', arguments: '{"q":2}' },
    { type: 'tool-call', name: 'lookup', id: 'named', arguments: '{"q":3}' },
  ])
  assert.deepEqual(messages.filter(message => message.role === 'tool').map(({ source, toolCallId, isError, content }) =>
    ({ source, toolCallId, isError, content })), [
    { source: { kind: 'tool', callId: 'named' }, toolCallId: 'named', isError: true, content: [{ type: 'text', text: '{"error":"failed"}' }] },
    { source: { kind: 'tool', callId: 'call_1_0' }, toolCallId: 'call_1_0', isError: false, content: [{ type: 'text', text: '{}' }] },
    { source: { kind: 'tool', callId: 'call_1_1' }, toolCallId: 'call_1_1', isError: false, content: [{ type: 'text', text: '{"ok":true}' }] },
  ])
  assert.deepEqual(messages.slice(8).map(({ content }) => content), [
    [{ type: 'text', text: 'done' }], [{ type: 'text', text: 'separate turn' }],
  ])
})

function historySignature(provider: string, model: string, signature: string): string {
  const envelope = 'dsh-deepseek-v1:' + Buffer.from(JSON.stringify([provider, model, signature])).toString('base64url')
  return Buffer.from(envelope).toString('base64')
}

test('unwraps existing inline and split history signatures without crossing a tool-result boundary', async () => {
  const signature = (value: string) => historySignature(route.provider, route.model, value)
  const { messages } = await geminiOptions({ contents: [
    { role: 'model', parts: [
      { thought: true, text: 'inline', thoughtSignature: signature('first') },
      { thought: true, text: 'streamed' }, { text: 'visible' },
      { thought: true, text: '', thoughtSignature: signature('second') },
      { thought: true, text: 'unsigned' }, { functionCall: { name: 'lookup' } },
      { functionResponse: { name: 'lookup' } },
      { thought: true, thoughtSignature: signature('separate') },
    ] },
    { role: 'model', parts: [
      { thought: true, text: 'other provider', thoughtSignature: historySignature('other', route.model, 'foreign') },
      { thought: true, text: 'other model', thoughtSignature: historySignature(route.provider, 'old-model', 'foreign') },
      { thought: true, text: 'non-DSH', thoughtSignature: Buffer.from('opaque').toString('base64') },
    ] },
  ] }, route, signal)
  const [first, result, second, foreign] = messages
  assert.ok(first.role === 'assistant' && result.role === 'tool' && second.role === 'assistant' && foreign.role === 'assistant')
  assert.deepEqual(first.content, [
    { type: 'reasoning', text: 'inline' }, { type: 'reasoning', text: 'streamed' }, { type: 'text', text: 'visible' },
    { type: 'reasoning', text: 'unsigned' }, { type: 'tool-call', id: 'call_0_5', name: 'lookup', arguments: '{}' },
  ])
  const response = { kind: 'deepseek-messages', version: 1, model: route.model }
  assert.deepEqual(first.source, { kind: 'model', ...route, replayState: { response, blocks: [
    { type: 'reasoning', signature: 'first' }, { type: 'reasoning', signature: 'second' }, { type: 'text' },
    { type: 'reasoning' }, { type: 'tool-call' },
  ] } })
  assert.deepEqual(second.content, [{ type: 'reasoning', text: '' }])
  assert.deepEqual(second.source.replayState, { response, blocks: [{ type: 'reasoning', signature: 'separate' }] })
  assert.deepEqual(foreign.source, { kind: 'model', ...route })
})

test('batches user images across adjacent tool results and preserves their positions', async () => {
  const batches: string[][] = []
  const binding: GeminiRequestBinding = { ...route, imageSupported: true, attachments: {
    async admitPromptContent(parts) {
      for (const part of parts) assert.deepEqual(part, { type: 'image', mediaType: 'image/png', data: part.data })
      batches.push(parts.map(part => part.data))
      return parts.map(part => ref(part.data))
    },
  } }
  const request = { contents: [
    { parts: [image('YQ==')] },
    { parts: [{ text: 'second' }, image('Yg==')] },
    { role: 'model', parts: [
      { functionCall: { name: 'read' } }, { functionCall: { name: 'next' } },
    ] },
    { parts: [
      image('Yw=='),
      { functionResponse: { name: 'read', parts: [image('ZA==')] } },
      { functionResponse: { name: 'next', parts: [{ text: 'label' }] } },
    ] },
    { parts: [image('ZQ==')] },
  ] }
  const { messages } = await geminiOptions(request, binding, signal)
  assert.deepEqual(batches, [['YQ=='], ['Yg=='], ['Yw==', 'ZA=='], ['ZQ==']])
  assert.deepEqual(messages.filter(message => message.role !== 'assistant').map(({ content }) => content), [
    [ref('YQ==')], [{ type: 'text', text: 'second' }, ref('Yg==')],
    [ref('Yw==')], [{ type: 'text', text: '{}' }, ref('ZA==')], [{ type: 'text', text: '{}' }, { type: 'text', text: 'label' }],
    [ref('ZQ==')],
  ])
  await assert.rejects(geminiOptions(request, { ...binding, attachments: {
    async admitPromptContent(parts) {
      if (parts.length > 1) throw { code: 'TOO_MANY_IMAGES' }
      return parts.map(part => ref(part.data))
    },
  } }, signal), { status: 400, message: /image count limit/ })
})

test('splits model-role tool result image batches at both assistant text and calls', async () => {
  const batches: string[][] = []
  const { messages } = await geminiOptions({ contents: [{ role: 'model', parts: [
    { functionCall: { name: 'read' } }, { functionCall: { name: 'lookup' } },
    { functionResponse: { name: 'read', parts: [image('YQ==')] } },
    { text: 'between results' },
    { functionResponse: { name: 'lookup', parts: [image('Yg==')] } },
    { functionCall: { name: 'next' } },
    { functionResponse: { name: 'next', parts: [image('Yw==')] } },
  ] }] }, { ...route, imageSupported: true, attachments: {
    async admitPromptContent(parts) {
      if (parts.length > 1) throw { code: 'TOO_MANY_IMAGES' }
      batches.push(parts.map(part => part.data))
      return parts.map(part => ref(part.data))
    },
  } }, signal)
  assert.deepEqual(batches, [['YQ=='], ['Yg=='], ['Yw==']])
  assert.deepEqual(messages.map(message => message.role), ['assistant', 'tool', 'assistant', 'tool', 'assistant', 'tool'])
  assert.deepEqual(messages.filter(message => message.role === 'tool').map(message => message.content[1]), [ref('YQ=='), ref('Yg=='), ref('Yw==')])
})

test('rejects malformed requests before admitting an earlier valid image', async () => {
  let admissionCalls = 0
  const binding: GeminiRequestBinding = { ...route, imageSupported: true, attachments: {
    async admitPromptContent() { admissionCalls++; return [ref('unexpected')] },
  } }
  const contents = [{ parts: [image('YQ==')] }]
  for (const fields of [
    { tools: [{ googleSearch: {} }] },
    { tools: [{ functionDeclarations: [{ name: 'x', parametersJsonSchema: [] }] }] },
    { generationConfig: { stopSequences: [''] } },
    { generationConfig: { maxOutputTokens: 0 } },
    { systemInstruction: { parts: [image('Yg==')] } },
    { contents: [...contents, { role: 'system', parts: [{ text: 'bad role' }] }] },
    { contents: [...contents, { role: 'model', parts: [image('Yg==')] }] },
    { contents: [...contents, { role: 'model', parts: [{ functionCall: { name: 'x', args: [] } }] }] },
    { contents: [...contents, { parts: [{ functionResponse: { id: 'unknown' } }] }] },
    { contents: [...contents, { parts: [image('')] }] },
    { contents: [{ parts: [] }] },
  ]) {
    await assert.rejects(geminiOptions({ contents, ...fields }, binding, signal), { status: 400 }, JSON.stringify(fields))
    assert.equal(admissionCalls, 0)
  }
  await assert.rejects(geminiOptions({ contents }, { ...binding, imageSupported: false }, signal), { status: 400, message: /image-capable/ })
  assert.equal(admissionCalls, 0)
})

test('does not start the next native image batch after cancellation', async () => {
  const controller = new AbortController()
  const reason = new Error('cancelled')
  let batches = 0
  await assert.rejects(geminiOptions({ contents: [{ parts: [image('YQ==')] }, { parts: [image('Yg==')] }] }, {
    ...route, imageSupported: true, attachments: { async admitPromptContent() {
      batches++
      controller.abort(reason)
      return [ref('first')]
    } },
  }, controller.signal), reason)
  assert.equal(batches, 1)
})
