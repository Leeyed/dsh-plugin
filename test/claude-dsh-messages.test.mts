import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Agent, createServer, request, type ClientRequest, type IncomingMessage } from 'node:http'
import { Duplex, PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { GenerateOptions, ImageBlock, StreamChunk, SystemPromptUpdate, ToolCallBlock } from '@deepseek-ai/dsh-llm/types'
import { handleClaudeMessages } from '../server/claude-dsh-messages.mjs'

const route = { provider: 'deepseek-account', model: 'deepseek-v4-flash', sessionId: brandString<NonNullable<GenerateOptions['sessionId']>>('direct-chat-session') }
const prompt = { model: 'claude-sonnet', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] }

type StreamOptions = GenerateOptions & { signal: AbortSignal }
type Upstream = (options: StreamOptions) => AsyncIterable<StreamChunk>
type ModelInfo = { systemPromptUpdate?: SystemPromptUpdate }
type Capabilities = Pick<Parameters<typeof handleClaudeMessages>[2], 'attachments' | 'imageSupported' | 'maxTokens' | 'deferReasoningStop'>
type Attachments = NonNullable<Capabilities['attachments']>
type Send = (body: unknown, onResponse: (response: IncomingMessage) => void) => ClientRequest

type WireUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  output_tokens_details?: { thinking_tokens: number }
}
type WireBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
type WireDelta =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; thinking: string }
  | { type: 'input_json_delta'; partial_json: string }
  | { type: 'signature_delta'; signature: string }
type WireMessage = { stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | null; content: WireBlock[]; usage: WireUsage }
type WireError = { type: 'error'; error: { type: string; message: string } }
type WireEvent =
  | { type: 'message_start'; message: { model: string } }
  | { type: 'content_block_start'; index: number; content_block: WireBlock }
  | { type: 'content_block_delta'; index: number; delta: WireDelta }
  | { type: 'content_block_stop'; index: number }
  | { type: 'message_delta'; delta: Pick<WireMessage, 'stop_reason'>; usage: WireUsage }
  | { type: 'message_stop' }
  | WireError

function serve(t: TestContext, stream: Upstream, modelInfo?: ModelInfo, capabilities?: Capabilities): Send {
  const llm = { stream, resolveModelInfo: async () => modelInfo }
  const server = createServer((req, res) => handleClaudeMessages(req, res, { ...route, llm, ...capabilities }))
  // Exercise Node's HTTP request and response classes over paired memory streams.
  return (body, onResponse) => {
    const incoming = new PassThrough()
    const outgoing = new PassThrough()
    const clientSocket = Duplex.from({ readable: incoming, writable: outgoing })
    const serverSocket = Duplex.from({ readable: outgoing, writable: incoming })
    for (const socket of [clientSocket, serverSocket]) {
      Object.assign(socket, { setTimeout: () => socket, setNoDelay: () => socket })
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

function post(send: Send, body: unknown): Promise<Response> {
  return new Promise((resolve, reject) => {
    send(body, res => {
      const headers = new Headers()
      for (let index = 0; index < res.rawHeaders.length; index += 2) {
        headers.append(res.rawHeaders[index], res.rawHeaders[index + 1])
      }
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers }))
    }).once('error', reject)
  })
}

async function messageJson(response: Response): Promise<WireMessage> {
  return (await response.json()) as WireMessage
}

async function errorJson(response: Response): Promise<WireError> {
  return (await response.json()) as WireError
}

function events(body: string): WireEvent[] {
  return body.trim().split('\n\n').map(event => {
    const [name, data] = event.split('\n')
    const parsed = JSON.parse(data.slice('data: '.length)) as WireEvent
    assert.equal(name, `event: ${parsed.type}`)
    return parsed
  })
}

function toolArguments(stream: WireEvent[]): string {
  return stream.flatMap(e => e.type === 'content_block_delta' && e.delta.type === 'input_json_delta' ? [e.delta.partial_json] : []).join('')
}

test('streams tool calls, signatures and usage, then translates the tool results on the next turn', async t => {
  const calls: StreamOptions[] = []
  const callId = ToolCallId('call_1')
  const send = serve(t, async function* (options) {
    calls.push(options)
    if (calls.length === 1) {
      yield { type: 'block-start', index: 4, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 4, text: 'look up time' }
      yield { type: 'block-end', index: 4, block: { type: 'reasoning', text: 'look up time' } }
      yield { type: 'block-start', index: 6, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 6, id: callId, name: 'clock', argumentsDelta: '{"tz":' }
      yield { type: 'tool-call-delta', index: 6, id: callId, argumentsDelta: '"UTC"}' }
      yield { type: 'block-end', index: 6, block: { type: 'tool-call', id: callId, name: 'clock', arguments: '{"tz":"UTC"}' } }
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
  const contentType = response.headers.get('content-type')
  assert.ok(contentType)
  assert.match(contentType, /text\/event-stream/)
  const stream = events(await response.text())
  assert.ok(stream[0]?.type === 'message_start')
  assert.equal(stream[0].message.model, route.model)
  assert.deepEqual(stream.map(e => e.type), [
    'message_start', 'content_block_start', 'content_block_delta', 'content_block_delta',
    'content_block_stop', 'content_block_start', 'content_block_delta',
    'content_block_stop', 'message_delta', 'message_stop',
  ])
  const tool = stream.find(e => e.type === 'content_block_start' && e.content_block.type === 'tool_use')
  assert.deepEqual(tool, { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_1', name: 'clock', input: {} } })
  assert.equal(toolArguments(stream), '{"tz":"UTC"}')
  const signatureEvent = stream.find(e => e.type === 'content_block_delta' && e.delta.type === 'signature_delta')
  assert.ok(signatureEvent?.type === 'content_block_delta' && signatureEvent.delta.type === 'signature_delta')
  const { signature } = signatureEvent.delta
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
  const completed = await messageJson(followup)
  assert.equal(completed.stop_reason, 'end_turn')
  assert.deepEqual(completed.content, [{ type: 'text', text: 'Noon.' }])
  const [, assistant, result, user] = calls[1].messages
  assert.ok(assistant?.role === 'assistant' && result?.role === 'tool')
  assert.ok(assistant.id)
  assert.equal(assistant.source.kind, 'model')
  const replay = assistant.source.replayState
  assert.ok(replay && typeof replay === 'object' && 'blocks' in replay && Array.isArray(replay.blocks))
  const reasoning: unknown = replay.blocks[0]
  assert.ok(reasoning && typeof reasoning === 'object' && 'signature' in reasoning)
  assert.equal(reasoning.signature, 'opaque-upstream-signature')
  assert.deepEqual(assistant.content[1], { type: 'tool-call', id: 'call_1', name: 'clock', arguments: '{"tz":"UTC"}' })
  assert.ok(result.id)
  assert.deepEqual(result.source, { kind: 'tool', callId: 'call_1' })
  assert.equal(result.toolCallId, 'call_1')
  assert.equal(result.isError, true)
  assert.deepEqual(result.content, [{ type: 'text', text: 'clock unavailable' }])
  assert.deepEqual(user, { role: 'user', content: [{ type: 'text', text: 'Try anyway.' }] })
})

test('streams visible text before the upstream finish', { timeout: 5000 }, async t => {
  const { promise: pending, resolve: finish } = Promise.withResolvers<void>()
  t.after(() => finish())
  const send = serve(t, async function* () {
    yield { type: 'text-delta', index: 3, text: 'Hello' }
    await pending
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const response = await post(send, { ...prompt, stream: true })
  assert.ok(response.body)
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
  const terminal = events(body).at(-2)
  assert.ok(terminal?.type === 'message_delta')
  assert.equal(terminal.delta.stop_reason, 'max_tokens')
})

test('preserves Claude Code system reminders in history snapshots or the provider system prompt', async t => {
  const calls: StreamOptions[] = []
  async function* stream(requestOptions: StreamOptions): AsyncIterable<StreamChunk> {
    calls.push(requestOptions)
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
  const reply = (await messageJson(response)).content[0]
  assert.ok(reply?.type === 'text')
  assert.equal(reply.text, 'Done')
  const expectedPrompt = [body.system, reminder.text, nextReminder].join('\n\n')
  assert.equal(calls[0].system, expectedPrompt)
  assert.deepEqual(calls[0].messages.map(message => message.role), ['user', 'assistant', 'user'])

  const withHistory = await post(serve(t, stream, { systemPromptUpdate: 'in-history' }), body)
  assert.equal(withHistory.status, 200)
  await withHistory.json()
  const options = calls[1]
  assert.equal(options.system, undefined)
  assert.deepEqual(options.messages.map(message => message.role), ['system', 'user', 'system', 'assistant', 'user', 'system'])
  const systemMessages = options.messages.filter(message => message.role === 'system')
  assert.deepEqual(systemMessages.map(message => {
    const block = message.content[0]
    assert.ok(block?.type === 'text')
    return block.text
  }), [
    body.system, [body.system, reminder.text].join('\n\n'), expectedPrompt,
  ])
  assert.ok(systemMessages.every(message => message.id && message.source.kind === 'system-prompt'))
})

test('uses the completed tool arguments and omits truncated tools from JSON responses', async t => {
  const tool: ToolCallBlock = { type: 'tool-call', id: ToolCallId('call_1'), name: 'clock', arguments: '{ "tz": "UTC" }' }
  const send = serve(t, async function* ({ messages }) {
    yield { type: 'tool-call-delta', index: 0, id: tool.id, name: tool.name, argumentsDelta: '{ "tz":' }
    const block = messages[0].content[0]
    assert.ok(block?.type === 'text')
    const truncated = block.text === 'truncated'
    if (!truncated) yield { type: 'block-end', index: 0, block: tool }
    yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : 'tool-calls' } }
  })
  const response = await post(send, { ...prompt, stream: true })
  const stream = events(await response.text())
  assert.equal(toolArguments(stream), tool.arguments)

  const json = await messageJson(await post(send, prompt))
  assert.deepEqual(json.content, [{ type: 'tool_use', id: tool.id, name: tool.name, input: { tz: 'UTC' } }])

  const truncated = await messageJson(await post(send, { ...prompt, messages: [{ role: 'user', content: 'truncated' }] }))
  assert.equal(truncated.stop_reason, 'max_tokens')
  assert.deepEqual(truncated.content, [])
})

test('max_tokens drops completed and pending tools without gaps in the remaining SSE blocks', async t => {
  const send = serve(t, async function* () {
    yield { type: 'text-delta', index: 8, text: 'before' }
    yield { type: 'block-end', index: 9, block: { type: 'tool-call', name: 'clock', id: ToolCallId('c1'), arguments: '{}' } }
    yield { type: 'tool-call-delta', index: 5, name: 'clock', id: ToolCallId('c2'), argumentsDelta: '{}' }
    yield { type: 'block-start', index: 4, blockType: 'tool-call' }
    yield { type: 'text-delta', index: 2, text: 'after' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })
  const frames = events(await (await post(send, { ...prompt, stream: true })).text())
  assert.deepEqual(frames.filter(f => f.type === 'content_block_start').map(f => [f.index, f.content_block.type]), [[0, 'text'], [1, 'text']])
  assert.deepEqual(frames.filter(f => f.type === 'content_block_delta').map(f => [f.index, f.delta]), [
    [0, { type: 'text_delta', text: 'before' }], [1, { type: 'text_delta', text: 'after' }],
  ])
  assert.deepEqual(frames.filter(f => f.type === 'content_block_stop').map(f => f.index), [0, 1])
  const terminal = frames.at(-2)
  assert.ok(terminal?.type === 'message_delta')
  assert.equal(terminal.delta.stop_reason, 'max_tokens')
  const body = await messageJson(await post(send, prompt))
  assert.deepEqual(body.content, [{ type: 'text', text: 'before' }, { type: 'text', text: 'after' }])
  assert.equal(body.stop_reason, 'max_tokens')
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
  const terminal = stream.at(-1)
  assert.ok(terminal?.type === 'error')
  assert.equal(terminal.error.type, 'rate_limit_error')
  assert.ok(!stream.some(e => e.type === 'message_stop'))
})

test('validates unsupported input before calling the configured provider', async t => {
  const send = serve(t, () => assert.fail('Invalid requests must not call the model.'))
  const response = await post(send, { ...prompt, messages: [{ role: 'user', content: [{ type: 'image' }] }] })
  assert.equal(response.status, 400)
  assert.equal((await errorJson(response)).error.type, 'invalid_request_error')
})

test('honors auto and none tool choice and preserves provider-owned cache accounting', async t => {
  const calls: StreamOptions[] = []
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
    assert.deepEqual((await messageJson(response)).usage, {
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
  const calls: StreamOptions[] = []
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
  assert.equal(calls[0].tools?.length, 1)
  assert.equal(calls[1].tools?.length, 1)
  for (const [tool_choice, message] of [
    [{ type: 'tool', name: 'inspect' }, /forcing a specific tool/i],
    [{ type: 'auto', disable_parallel_tool_use: 'true' }, /boolean disable_parallel/i],
    [{ type: 'other' }, /tool_choice/i],
  ] satisfies [unknown, RegExp][]) {
    const response = await post(send, { ...body, tool_choice })
    assert.equal(response.status, 400)
    assert.match((await errorJson(response)).error.message, message)
  }
  assert.equal(calls.length, 2)
})

test('does not emit a model tool call when Claude disables tools', async t => {
  const send = serve(t, async function* () {
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: 'inspect', id: ToolCallId('call_1'), arguments: '{}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  for (const tool_choice of [{ type: 'none' }, { type: 'auto', disable_parallel_tool_use: true }]) {
    const response = await post(send, { ...prompt, stream: true, tool_choice })
    assert.equal(response.status, 502)
    assert.match((await errorJson(response)).error.message, /tool calls were disabled/i)
  }
})

const claudeImage = (data = 'aW1hZ2U=') => ({
  type: 'image', source: { type: 'base64', media_type: 'image/png', data },
})

const imageRef = (id: number): ImageBlock['attachment'] => ({
  attachmentId: brandString<ImageBlock['attachment']['attachmentId']>(`image-${id}`), mediaType: 'image/png', bytes: 5, width: 1, height: 1,
})

test('admits user and tool-result images in message batches and preserves their positions', async t => {
  const sent: Parameters<Attachments['admitPromptContent']>[0][] = []
  const refs = [1, 2, 3].map(imageRef)
  const attachments = {
    async admitPromptContent(parts): Promise<ImageBlock[]> {
      const start = sent.flat().length
      sent.push(parts)
      return parts.map((_, index) => ({ type: 'image', attachment: refs[start + index] }))
    },
  } satisfies Attachments
  let messages: GenerateOptions['messages'] | undefined
  const send = serve(t, async function* (options) {
    messages = options.messages
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, undefined, { attachments, imageSupported: true })
  const text = (value: string) => ({ type: 'text', text: value })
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
  assert.ok(messages)
  assert.deepEqual(messages.map(message => [message.role, message.content]), [
    ['user', [text('first'), { type: 'image', attachment: refs[0] }, text('second')]],
    ['tool', [text('tool start'), { type: 'image', attachment: refs[1] }, text('tool end')]],
    ['user', [text('last')]],
    ['user', [{ type: 'image', attachment: refs[2] }]],
  ])
  const result = messages[1]
  assert.ok(result?.role === 'tool')
  assert.equal(result.toolCallId, 'call_1')
  assert.equal(result.isError, true)
})

test('rejects image input on text-only routes and disallows remote image sources', async t => {
  const stream = () => assert.fail('Rejected image input reached the model.')
  const attachments = { admitPromptContent: () => assert.fail('Rejected image input reached the attachment store.') }
  const body = (image: unknown) => ({ ...prompt, stream: true, messages: [{ role: 'user', content: [image] }] })
  const textRoute = serve(t, stream, undefined, { attachments, imageSupported: false })
  const textOnly = await post(textRoute, body(claudeImage()))
  assert.equal(textOnly.status, 400)
  assert.match((await errorJson(textOnly)).error.message, /conversation contains images.*select an image-capable/i)
  const replay = await post(textRoute, { ...prompt, messages: [
    ...body(claudeImage()).messages,
    { role: 'assistant', content: 'I see it.' },
    { role: 'user', content: 'What color?' },
  ] })
  assert.equal(replay.status, 400)
  assert.match((await errorJson(replay)).error.message, /conversation contains images.*select an image-capable/i)

  const vision = serve(t, stream, undefined, { attachments, imageSupported: true })
  const remote = await post(vision, body({ type: 'image', source: { type: 'url', url: 'https://example.com/picture.png' } }))
  assert.equal(remote.status, 400)
  assert.match((await errorJson(remote)).error.message, /base64/i)
  const malformed = await post(vision, body({ type: 'image', source: { type: 'base64', data: '' } }))
  assert.equal(malformed.status, 400)
  assert.equal((await errorJson(malformed)).error.type, 'invalid_request_error')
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
  ] satisfies [string, number, string, RegExp][]) {
    const attachments = { admitPromptContent() { throw Object.assign(new Error('private storage detail'), { code }) } }
    const response = await post(serve(t, stream, undefined, { attachments, imageSupported: true }), body)
    const result = await errorJson(response)
    assert.equal(response.status, status, code)
    assert.equal(result.error.type, type, code)
    assert.match(result.error.message, message)
    assert.doesNotMatch(result.error.message, /private storage detail/)
  }
  const attachments = { async admitPromptContent(): Promise<ImageBlock[]> { return [{ type: 'image', attachment: imageRef(1) }] } }
  const send = serve(t, async function* () {
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'IMAGE_OFFLOAD_REQUIRED', message: 'Fixture image budget exceeded.' } } }
  }, undefined, { attachments, imageSupported: true })
  const response = await post(send, body)
  assert.equal(response.status, 413)
  assert.match((await errorJson(response)).error.message, /image budget/i)
})

test('cancels the upstream stream on HTTP disconnect', { timeout: 5000 }, async t => {
  const { promise: cancellation, resolve: aborted } = Promise.withResolvers<boolean>()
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
  let captured: StreamOptions | undefined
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
  const terminal = stream.at(-2)
  assert.ok(terminal?.type === 'message_delta')
  assert.deepEqual(terminal.usage.output_tokens_details, { thinking_tokens: 6 })
  assert.ok(captured)
  assert.equal(captured.maxTokens, 8192)
  assert.deepEqual(captured.messages[1].content, [{ type: 'text', text: 'prior' }])
})

test('skips hosted Claude server tools mixed with custom tools and rejects hosted-only tool lists', async t => {
  const calls: StreamOptions[] = []
  const send = serve(t, async function* (options) {
    calls.push(options)
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const hosted = { type: 'web_search_20250305', name: 'web_search' }
  const custom = { name: 'inspect', input_schema: { type: 'object', properties: {} } }
  const mixed = await post(send, { ...prompt, tools: [hosted, custom] })
  assert.equal(mixed.status, 200)
  assert.deepEqual(calls[0].tools?.map(tool => tool.name), ['inspect'])

  const onlyHosted = await post(send, { ...prompt, tools: [hosted] })
  assert.equal(onlyHosted.status, 400)
  assert.match((await errorJson(onlyHosted)).error.message, /hosted claude tools/i)
  assert.equal(calls.length, 1)
})
