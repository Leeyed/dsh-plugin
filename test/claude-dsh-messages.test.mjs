import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Agent, createServer, request } from 'node:http'
import { Duplex, PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { handleClaudeMessages } from '../server/claude-dsh-messages.mjs'

const route = { provider: 'deepseek-account', model: 'deepseek-v4-flash', sessionId: 'direct-chat-session' }
const prompt = { model: 'claude-sonnet', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] }

function serve(t, stream, modelInfo, capabilities) {
  const llm = { stream, resolveModelInfo: () => modelInfo }
  const server = createServer((req, res) => handleClaudeMessages(req, res, { ...route, llm, ...capabilities }))
  // Exercise Node's HTTP request and response classes over paired memory streams.
  return (body, onResponse) => {
    const incoming = new PassThrough()
    const outgoing = new PassThrough()
    const clientSocket = Duplex.from({ readable: incoming, writable: outgoing })
    const serverSocket = Duplex.from({ readable: outgoing, writable: incoming })
    for (const socket of [clientSocket, serverSocket]) {
      socket.setTimeout = () => socket
      socket.setNoDelay = () => socket
    }
    const agent = new Agent()
    agent.createConnection = () => clientSocket
    t.after(() => agent.destroy())
    server.emit('connection', serverSocket)
    const client = request('http://127.0.0.1/v1/messages', { method: 'POST', agent }, onResponse)
    client.end(JSON.stringify(body))
    return client
  }
}

function post(send, body) {
  return new Promise((resolve, reject) => {
    send(body, res => resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }))).once('error', reject)
  })
}

function events(body) {
  return body.trim().split('\n\n').map(event => {
    const [name, data] = event.split('\n')
    const parsed = JSON.parse(data.slice('data: '.length))
    assert.equal(name, `event: ${parsed.type}`)
    return parsed
  })
}

test('streams tool calls, signatures and usage, then translates the tool results on the next turn', async t => {
  const calls = []
  const send = serve(t, async function* (options) {
    calls.push(options)
    if (calls.length === 1) {
      yield { type: 'block-start', index: 4, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 4, text: 'look up time' }
      yield { type: 'block-end', index: 4, block: { type: 'reasoning', text: 'look up time' } }
      yield { type: 'block-start', index: 6, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 6, id: 'call_1', name: 'clock', argumentsDelta: '{"tz":' }
      yield { type: 'tool-call-delta', index: 6, id: 'call_1', argumentsDelta: '"UTC"}' }
      yield { type: 'block-end', index: 6, block: { type: 'tool-call', id: 'call_1', name: 'clock', arguments: '{"tz":"UTC"}' } }
      yield { type: 'usage', usage: { inputTokens: 19, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 5 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: {
        response: { kind: 'deepseek-messages', version: 1, model: route.model },
        blocks: [{ type: 'reasoning', signature: 'opaque-upstream-signature' }, { type: 'tool-call' }],
      } }
      return
    }
    yield { type: 'text-delta', index: 0, text: 'Noon.' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const schema = { type: 'object', properties: { tz: { type: 'string' } } }
  const response = await post(send, {
    ...prompt, stream: true, system: [{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }],
    tools: [{ name: 'clock', input_schema: schema, defer_loading: true }],
    temperature: 0.4, stop_sequences: ['done'],
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const stream = events(await response.text())
  assert.equal(stream[0].message.model, route.model)
  assert.deepEqual(stream.map(e => e.type), [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_start',
    'content_block_delta', 'content_block_delta', 'content_block_stop', 'content_block_delta',
    'content_block_stop', 'message_delta', 'message_stop',
  ])
  const tool = stream.find(e => e.content_block?.type === 'tool_use')
  assert.deepEqual(tool, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_1', name: 'clock', input: {} } })
  assert.equal(stream.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join(''), '{"tz":"UTC"}')
  const signature = stream.find(e => e.delta?.type === 'signature_delta').delta.signature
  assert.deepEqual(stream.at(-2), {
    type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { input_tokens: 19, output_tokens: 7, cache_read_input_tokens: 3, cache_creation_input_tokens: 5 },
  })
  const { signal, ...options } = calls[0]
  assert.ok(signal instanceof AbortSignal)
  assert.deepEqual(options, {
    ...route, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], maxTokens: 1024,
    system: 'one\n\ntwo', tools: [{ name: 'clock', parameters: schema, description: '', deferLoading: true }],
    temperature: 0.4, stop: ['done'],
  })

  const followup = await post(send, { ...prompt, messages: [
    ...prompt.messages,
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'look up time', signature },
      { type: 'tool_use', id: 'call_1', name: 'clock', input: { tz: 'UTC' } },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'call_1', is_error: true, content: 'clock unavailable' },
      { type: 'text', text: 'Try anyway.' },
    ] },
  ] })
  assert.equal(followup.status, 200)
  const completed = await followup.json()
  assert.equal(completed.stop_reason, 'end_turn')
  assert.deepEqual(completed.content, [{ type: 'text', text: 'Noon.' }])
  const [, assistant, result, user] = calls[1].messages
  assert.ok(assistant.id)
  assert.equal(assistant.source.kind, 'model')
  assert.equal(assistant.source.replayState.blocks[0].signature, 'opaque-upstream-signature')
  assert.deepEqual(assistant.content[1], { type: 'tool-call', id: 'call_1', name: 'clock', arguments: '{"tz":"UTC"}' })
  assert.ok(result.id)
  assert.deepEqual(result.source, { kind: 'tool', callId: 'call_1' })
  assert.equal(result.toolCallId, 'call_1')
  assert.equal(result.isError, true)
  assert.deepEqual(result.content, [{ type: 'text', text: 'clock unavailable' }])
  assert.deepEqual(user, { role: 'user', content: [{ type: 'text', text: 'Try anyway.' }] })
})

test('streams visible text before the upstream finish', { timeout: 5000 }, async t => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  t.after(finish)
  const send = serve(t, async function* () {
    yield { type: 'text-delta', index: 3, text: 'Hello' }
    await pending
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const response = await post(send, { ...prompt, stream: true })
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let body = ''
  while (!body.includes('Hello')) {
    const part = await reader.read()
    assert.equal(part.done, false)
    body += decoder.decode(part.value, { stream: true })
  }
  assert.ok(!body.includes('message_stop'))
  finish()
  for (;;) {
    const part = await reader.read()
    if (part.done) break
    body += decoder.decode(part.value, { stream: true })
  }
  assert.equal(events(body).at(-2).delta.stop_reason, 'max_tokens')
})

test('preserves Claude Code system reminders in history snapshots or the provider system prompt', async t => {
  let options
  async function* stream(requestOptions) {
    options = requestOptions
    yield { type: 'text-delta', index: 0, text: 'Done' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const reminder = { type: 'text', text: '<system-reminder>Current workspace</system-reminder>' }
  const nextReminder = '<system-reminder>Current mode</system-reminder>'
  const body = {
    ...prompt, system: 'Primary system prompt',
    messages: [
      ...prompt.messages, { role: 'system', content: [reminder] },
      { role: 'assistant', content: 'Understood' }, { role: 'user', content: 'Continue' },
      { role: 'system', content: nextReminder },
    ],
  }
  const response = await post(serve(t, stream), body)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).content[0].text, 'Done')
  const expectedPrompt = [body.system, reminder.text, nextReminder].join('\n\n')
  assert.equal(options.system, expectedPrompt)
  assert.deepEqual(options.messages.map(message => message.role), ['user', 'assistant', 'user'])

  const withHistory = await post(serve(t, stream, { systemPromptUpdate: 'in-history' }), body)
  assert.equal(withHistory.status, 200)
  await withHistory.json()
  assert.equal(options.system, undefined)
  assert.deepEqual(options.messages.map(message => message.role), ['system', 'user', 'system', 'assistant', 'user', 'system'])
  const systemMessages = options.messages.filter(message => message.role === 'system')
  assert.deepEqual(systemMessages.map(message => message.content[0].text), [
    body.system, [body.system, reminder.text].join('\n\n'), expectedPrompt,
  ])
  assert.ok(systemMessages.every(message => message.id && message.source.kind === 'system-prompt'))
})

test('uses the completed tool arguments and omits truncated tools from JSON responses', async t => {
  const tool = { type: 'tool-call', id: 'call_1', name: 'clock', arguments: '{ "tz": "UTC" }' }
  const send = serve(t, async function* ({ messages }) {
    yield { type: 'tool-call-delta', index: 0, id: tool.id, name: tool.name, argumentsDelta: '{ "tz":' }
    const truncated = messages[0].content[0].text === 'truncated'
    if (!truncated) yield { type: 'block-end', index: 0, block: tool }
    yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : 'tool-calls' } }
  })
  const response = await post(send, { ...prompt, stream: true })
  const stream = events(await response.text())
  assert.equal(stream.filter(e => e.delta?.type === 'input_json_delta').map(e => e.delta.partial_json).join(''), tool.arguments)

  const json = await (await post(send, prompt)).json()
  assert.deepEqual(json.content, [{ type: 'tool_use', id: tool.id, name: tool.name, input: { tz: 'UTC' } }])

  const truncated = await (await post(send, { ...prompt, messages: [{ role: 'user', content: 'truncated' }] })).json()
  assert.equal(truncated.stop_reason, 'max_tokens')
  assert.deepEqual(truncated.content, [])
})

test('returns a JSON error before any SSE event and an error event after streaming starts', async t => {
  let count = 0
  const send = serve(t, async function* () {
    if (count++) yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'private provider details' } } }
  })
  const first = await post(send, { ...prompt, stream: true })
  assert.equal(first.status, 429)
  assert.deepEqual(await first.json(), { type: 'error', error: {
    type: 'rate_limit_error', message: 'The DSH model provider rate limit was exceeded.',
  } })
  const second = await post(send, { ...prompt, stream: true })
  assert.equal(second.status, 200)
  const stream = events(await second.text())
  assert.equal(stream.at(-1).error.type, 'rate_limit_error')
  assert.ok(!stream.some(e => e.type === 'message_stop'))
})

test('validates unsupported input before calling the configured provider', async t => {
  const send = serve(t, () => assert.fail('Invalid requests must not call the model.'))
  const response = await post(send, { ...prompt, messages: [{ role: 'user', content: [{ type: 'image' }] }] })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.type, 'invalid_request_error')
})

test('honors auto and none tool choice and preserves provider-owned cache accounting', async t => {
  const calls = []
  const send = serve(t, async function* (options) {
    calls.push(options)
    yield { type: 'text-delta', index: 0, text: 'Done' }
    yield { type: 'usage', usage: { inputTokens: 15, cacheReadTokens: 10, cacheWriteTokens: 3, outputTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const cache = { type: 'ephemeral', ttl: '1h' }
  const tool = { name: 'inspect', description: 'Inspect', input_schema: { type: 'object' }, cache_control: cache }
  const body = { ...prompt, cache_control: cache, system: [{ type: 'text', text: 'Remember', cache_control: cache }], tools: [tool],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello', cache_control: cache }] }] }
  for (const request of [
    { ...body, tool_choice: { type: 'auto', disable_parallel_tool_use: false } },
    { ...body, tool_choice: { type: 'none', disable_parallel_tool_use: true } },
    { ...body, tools: [], tool_choice: { type: 'auto', disable_parallel_tool_use: true } },
  ]) {
    const response = await post(send, request)
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).usage, {
      input_tokens: 15, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 2,
    })
  }
  assert.deepEqual(calls[0].tools, [{ name: 'inspect', description: 'Inspect', parameters: { type: 'object' } }])
  assert.equal(calls[1].tools, undefined)
  assert.deepEqual(calls[2].tools, [])
  for (const call of calls) {
    assert.equal(call.system, 'Remember')
    assert.deepEqual(call.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
    assert.doesNotMatch(JSON.stringify(call), /cache_control|cacheControl/)
  }
})

test('degrades soft tool constraints to auto while rejecting forced specific tool choice', async t => {
  const calls = []
  const send = serve(t, async function* (options) {
    calls.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const body = { ...prompt, tools: [{ name: 'inspect', input_schema: { type: 'object' } }] }
  for (const tool_choice of [{ type: 'any' }, { type: 'auto', disable_parallel_tool_use: true }]) {
    const response = await post(send, { ...body, tool_choice })
    assert.equal(response.status, 200)
  }
  assert.equal(calls.length, 2)
  assert.equal(calls[0].tools.length, 1)
  assert.equal(calls[1].tools.length, 1)
  for (const [tool_choice, message] of [
    [{ type: 'tool', name: 'inspect' }, /forcing a specific tool/i],
    [{ type: 'auto', disable_parallel_tool_use: 'true' }, /boolean disable_parallel/i],
    [{ type: 'other' }, /tool_choice/i],
  ]) {
    const response = await post(send, { ...body, tool_choice })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, message)
  }
  assert.equal(calls.length, 2)
})

test('does not emit a model tool call when Claude disables tools', async t => {
  const send = serve(t, async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: 'inspect', id: 'call_1', arguments: '{}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  for (const tool_choice of [{ type: 'none' }, { type: 'auto', disable_parallel_tool_use: true }]) {
    const response = await post(send, { ...prompt, stream: true, tool_choice })
    assert.equal(response.status, 502)
    assert.match((await response.json()).error.message, /tool calls were disabled/i)
  }
})

const claudeImage = (data = 'aW1hZ2U=') => ({
  type: 'image', source: { type: 'base64', media_type: 'image/png', data },
})

test('admits user and tool-result images in message batches and preserves their positions', async t => {
  const sent = []
  const refs = [1, 2, 3].map(id => ({ attachmentId: `image-${id}`, mediaType: 'image/png', bytes: 5, width: 1, height: 1 }))
  const attachments = {
    async admitPromptContent(parts) {
      const start = sent.flat().length
      sent.push(parts)
      return parts.map((_, index) => ({ type: 'image', attachment: refs[start + index] }))
    },
  }
  let messages
  const send = serve(t, async function* (options) {
    messages = options.messages
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, undefined, { attachments, imageSupported: true })
  const text = value => ({ type: 'text', text: value })
  const response = await post(send, { ...prompt, messages: [
    { role: 'user', content: [text('first'), claudeImage(), text('second'), {
      type: 'tool_result', tool_use_id: 'call_1', is_error: true,
      content: [text('tool start'), claudeImage('dG9vbA=='), text('tool end')],
    }, text('last')] },
    { role: 'user', content: [claudeImage('bmV4dA==')] },
  ] })
  assert.equal(response.status, 200)
  await response.json()
  assert.deepEqual(sent, [
    ['aW1hZ2U=', 'dG9vbA=='].map(data => ({ type: 'image', mediaType: 'image/png', data })),
    [{ type: 'image', mediaType: 'image/png', data: 'bmV4dA==' }],
  ])
  assert.deepEqual(messages.map(message => [message.role, message.content]), [
    ['user', [text('first'), { type: 'image', attachment: refs[0] }, text('second')]],
    ['tool', [text('tool start'), { type: 'image', attachment: refs[1] }, text('tool end')]],
    ['user', [text('last')]],
    ['user', [{ type: 'image', attachment: refs[2] }]],
  ])
  assert.equal(messages[1].toolCallId, 'call_1')
  assert.equal(messages[1].isError, true)
})

test('rejects image input on text-only routes and disallows remote image sources', async t => {
  const stream = () => assert.fail('Rejected image input reached the model.')
  const attachments = { admitPromptContent: () => assert.fail('Rejected image input reached the attachment store.') }
  const body = image => ({ ...prompt, stream: true, messages: [{ role: 'user', content: [image] }] })
  const textRoute = serve(t, stream, undefined, { attachments, imageSupported: false })
  const textOnly = await post(textRoute, body(claudeImage()))
  assert.equal(textOnly.status, 400)
  assert.match((await textOnly.json()).error.message, /conversation contains images.*select an image-capable/i)
  const replay = await post(textRoute, { ...prompt, messages: [
    ...body(claudeImage()).messages,
    { role: 'assistant', content: 'I see it.' },
    { role: 'user', content: 'What color?' },
  ] })
  assert.equal(replay.status, 400)
  assert.match((await replay.json()).error.message, /conversation contains images.*select an image-capable/i)

  const vision = serve(t, stream, undefined, { attachments, imageSupported: true })
  const remote = await post(vision, body({ type: 'image', source: { type: 'url', url: 'https://example.com/picture.png' } }))
  assert.equal(remote.status, 400)
  assert.match((await remote.json()).error.message, /base64/i)
  const malformed = await post(vision, body({ type: 'image', source: { type: 'base64', data: '' } }))
  assert.equal(malformed.status, 400)
  assert.equal((await malformed.json()).error.type, 'invalid_request_error')
})

test('maps host image admission failures and request budgets to Claude errors', async t => {
  const body = { ...prompt, stream: true, messages: [{ role: 'user', content: [claudeImage()] }] }
  const stream = () => assert.fail('Image input refused by the attachment store reached the model.')
  for (const [code, status, type, message] of [
    ['INVALID_IMAGE_BASE64', 400, 'invalid_request_error', /base64/i],
    ['IMAGE_TYPE_MISMATCH', 400, 'invalid_request_error', /media type/i],
    ['TOO_MANY_IMAGES', 400, 'invalid_request_error', /image count/i],
    ['IMAGE_TOO_MANY_PIXELS', 400, 'invalid_request_error', /pixel/i],
    ['IMAGE_TOO_LARGE', 413, 'request_too_large', /byte limit/i],
    ['IMAGES_TOO_LARGE', 413, 'request_too_large', /byte limit/i],
    ['ATTACHMENT_WRITE_FAILED', 502, 'api_error', /attachment/i],
  ]) {
    const attachments = { admitPromptContent() { throw Object.assign(new Error('private storage detail'), { code }) } }
    const response = await post(serve(t, stream, undefined, { attachments, imageSupported: true }), body)
    const result = await response.json()
    assert.equal(response.status, status, code)
    assert.equal(result.error.type, type, code)
    assert.match(result.error.message, message)
    assert.doesNotMatch(result.error.message, /private storage detail/)
  }
  const attachments = { admitPromptContent: () => [{ type: 'image', attachment: { attachmentId: 'image-1' } }] }
  const send = serve(t, async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'IMAGE_OFFLOAD_REQUIRED' } } }
  }, undefined, { attachments, imageSupported: true })
  const response = await post(send, body)
  assert.equal(response.status, 413)
  assert.match((await response.json()).error.message, /image budget/i)
})

test('cancels the upstream stream on HTTP disconnect', { timeout: 5000 }, async t => {
  let aborted
  const cancellation = new Promise(resolve => { aborted = resolve })
  const send = serve(t, async function* ({ signal }) {
    const cancelled = once(signal, 'abort')
    try {
      yield { type: 'text-delta', index: 0, text: 'first' }
      await cancelled
    } finally {
      aborted(signal.aborted)
    }
  })
  const client = send({ ...prompt, stream: true }, response => response.once('data', () => client.destroy()))
  client.on('error', () => {})
  assert.equal(await cancellation, true)
})

test('closes reasoning sequentially when deferReasoningStop is false, clamps max_tokens, skips redacted_thinking, and reports thinking tokens', async t => {
  let captured
  const send = serve(t, async function* (options) {
    captured = options
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: 'think' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } }
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'text-delta', index: 1, text: 'answer' }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 15, reasoningTokens: 6 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, undefined, { maxTokens: 8192, deferReasoningStop: false })
  const response = await post(send, {
    ...prompt,
    stream: true,
    max_tokens: 64000,
    messages: [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'opaque' }, { type: 'text', text: 'prior' }] },
      { role: 'user', content: 'second' },
    ],
  })
  assert.equal(response.status, 200)
  const stream = events(await response.text())
  assert.deepEqual(stream.map(e => e.type === 'content_block_start' || e.type === 'content_block_stop' ? `${e.type}:${e.index}` : e.type), [
    'message_start',
    'content_block_start:0', 'content_block_delta', 'content_block_stop:0',
    'content_block_start:1', 'content_block_delta', 'content_block_stop:1',
    'message_delta', 'message_stop',
  ])
  assert.deepEqual(stream.at(-2).usage.output_tokens_details, { thinking_tokens: 6 })
  assert.equal(captured.maxTokens, 8192)
  assert.deepEqual(captured.messages[1].content, [{ type: 'text', text: 'prior' }])
})

test('skips hosted Claude server tools mixed with custom tools and rejects hosted-only tool lists', async t => {
  const calls = []
  const send = serve(t, async function* (options) {
    calls.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const hosted = { type: 'web_search_20250305', name: 'web_search' }
  const custom = { name: 'inspect', input_schema: { type: 'object', properties: {} } }
  const mixed = await post(send, { ...prompt, tools: [hosted, custom] })
  assert.equal(mixed.status, 200)
  assert.deepEqual(calls[0].tools.map(tool => tool.name), ['inspect'])

  const onlyHosted = await post(send, { ...prompt, tools: [hosted] })
  assert.equal(onlyHosted.status, 400)
  assert.match((await onlyHosted.json()).error.message, /hosted claude tools/i)
  assert.equal(calls.length, 1)
})
