import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { Agent, createServer, request, type ClientRequest, type IncomingMessage } from 'node:http'
import { Duplex, PassThrough, Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { GenerateOptions, ImageBlock, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { handleCodexResponses } from '../server/codex-dsh-responses.mjs'
import { codexRequest } from '../server/codex-responses-request.mjs'

type StreamOptions = GenerateOptions & { signal: AbortSignal }
type Upstream = (options: StreamOptions) => AsyncIterable<StreamChunk>
type Send = (body: unknown, onResponse: (response: IncomingMessage) => void) => ClientRequest
type Route = Parameters<typeof handleCodexResponses>[2]
type Overrides = Pick<Route, 'attachments' | 'imageSupported' | 'deferReasoningStop' | 'maxTokens'>
type Attachments = NonNullable<Overrides['attachments']>
type PromptBatch = Parameters<Attachments['admitPromptContent']>[0]

const route = {
  provider: 'dsh-account', model: 'vision',
  sessionId: brandString<NonNullable<GenerateOptions['sessionId']>>('chat-session'), reasoningEffort: ReasoningEffortId('high'),
}
const prompt = { model: 'codex-alias', instructions: 'Your instructions', stream: true, store: false, input: 'hello' }
const text = (value: string) => ({ type: 'input_text', text: value })
const image = (url = 'data:image/png;base64,aW1hZ2U=') => ({ type: 'input_image', image_url: url, detail: 'original' })

function serve(t: TestContext, stream: Upstream, overrides?: Overrides): Send {
  const llm: Route['llm'] = { stream, resolveModelInfo: async () => ({ systemPromptUpdate: 'in-history' }) }
  const server = createServer((req, res) => handleCodexResponses(req, res, { ...route, llm, ...overrides }))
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
    const client = request('http://127.0.0.1/v1/responses', { method: 'POST', agent }, onResponse)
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value))
  return value
}

function list(value: unknown): unknown[] {
  assert.ok(Array.isArray(value))
  return value
}

async function errorJson(response: Response): Promise<Record<string, unknown> & { message: string }> {
  const error = record(record(await response.json()).error)
  const { message } = error
  assert.ok(typeof message === 'string')
  return { ...error, message }
}

function events(value: string) {
  return value.trim().split('\n\n').map((event, index) => {
    const [name, data] = event.split('\n')
    const json = record(JSON.parse(data.slice('data: '.length)))
    assert.ok(typeof json.type === 'string')
    assert.equal(name, `event: ${json.type}`)
    assert.equal(json.sequence_number, index)
    return json
  })
}

test('streams Responses function calls, reconstructs reasoning replay, and accepts the next tool result', async t => {
  const requests: StreamOptions[] = []
  const callId = ToolCallId('call_7')
  const send = serve(t, async function* (options) {
    requests.push(options)
    if (requests.length > 1) {
      yield { type: 'text-delta', index: 0, text: 'Noon.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'reasoning-delta', index: 2, text: 'Check the clock.' }
    yield { type: 'block-end', index: 2, block: { type: 'reasoning', text: 'Check the clock.' } }
    const tool = options.tools?.[0]
    assert.ok(tool)
    yield { type: 'tool-call-delta', index: 4, id: callId, name: tool.name, argumentsDelta: '{"tz":' }
    yield { type: 'tool-call-delta', index: 4, id: callId, argumentsDelta: '"UTC"}' }
    yield { type: 'block-end', index: 4, block: { type: 'tool-call', id: callId, name: tool.name, arguments: '{"tz":"UTC"}' } }
    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 8, reasoningTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 } }
    yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: {
      response: { kind: 'deepseek-messages', version: 1, model: route.model },
      blocks: [{ type: 'reasoning', signature: 'upstream-signature' }, { type: 'tool-call' }],
    } }
  })
  const parameters = { type: 'object', properties: { tz: { type: 'string' } } }
  const tools = [{ type: 'namespace', name: 'mcp-clock', tools: [{ type: 'function', name: 'now', parameters }] }]
  const response = await post(send, { ...prompt, max_output_tokens: 100, tools,
    input: [{ role: 'developer', content: [text('Always use UTC.')] }, { role: 'user', content: [text('What time?')] }] })
  assert.equal(response.status, 200)
  const contentType = response.headers.get('content-type')
  assert.ok(contentType)
  assert.match(contentType, /text\/event-stream/)
  const sse = events(await response.text())
  assert.deepEqual(sse.map(event => event.type), [
    'response.created', 'response.output_item.added', 'response.reasoning_summary_part.added', 'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done',
    'response.output_item.done', 'response.completed',
  ])
  const initial = record(sse[0].response)
  const completed = record(sse.at(-1)?.response)
  assert.equal(initial.id, completed.id)
  assert.equal(completed.model, route.model)
  assert.equal(completed.end_turn, false)
  assert.deepEqual(completed.usage, { input_tokens: 15, input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
    output_tokens: 8, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 23 })
  const [reasoning, call] = list(completed.output).map(record)
  assert.ok(typeof reasoning.id === 'string' && typeof reasoning.encrypted_content === 'string')
  assert.match(reasoning.id, /^rs_/)
  assert.match(reasoning.encrypted_content, /^dsh-responses-v1:/)
  assert.deepEqual(reasoning.summary, [{ type: 'summary_text', text: 'Check the clock.' }])
  assert.deepEqual({ ...call, id: undefined }, { id: undefined, type: 'function_call', name: 'now', namespace: 'mcp-clock',
    call_id: 'call_7', arguments: '{"tz":"UTC"}', status: 'completed' })
  assert.equal(requests[0].reasoningEffort, 'high')
  assert.equal(requests[0].sessionId, route.sessionId)
  assert.equal(requests[0].maxTokens, 100)
  assert.equal(requests[0].system, undefined)
  const system = requests[0].messages[0].content[0]
  assert.ok(system?.type === 'text')
  assert.equal(system.text, 'Your instructions\n\nAlways use UTC.')
  const next = await post(send, { ...prompt, stream: false, tools, tool_choice: 'none', input: [
    { role: 'user', content: 'What time?' }, reasoning, call, { type: 'function_call_output', call_id: 'call_7', output: '12:00' },
  ] })
  assert.equal(next.status, 200)
  assert.equal(requests[1].tools, undefined)
  const [message] = list(record(await next.json()).output)
  const [part] = list(record(message).content)
  assert.equal(record(part).text, 'Noon.')
  const [, assistant, result] = requests[1].messages
  assert.ok(assistant?.role === 'assistant' && result?.role === 'tool')
  const [replay] = list(record(assistant.source.replayState).blocks)
  assert.equal(record(replay).signature, 'upstream-signature')
  const replayedCall = assistant.content[1]
  const upstreamTool = requests[0].tools?.[0]
  assert.ok(replayedCall?.type === 'tool-call' && upstreamTool)
  assert.equal(replayedCall.name, upstreamTool.name)
  assert.equal(replayedCall.id, result.toolCallId)
  assert.deepEqual(result.content, [{ type: 'text', text: '12:00' }])
})

test('only a three-field signature for the current route can restore reasoning replay', async t => {
  const encode = (value: unknown) => 'dsh-responses-v1:' + Buffer.from(JSON.stringify(value)).toString('base64url')
  const binding = { provider: 'a', model: 'b', llm: {} }
  const cases: [string, string, boolean][] = [
    ['valid tuple', encode(['a', 'b', 'sig']), true],
    ['iterable string', encode('abc'), false],
    ['extra field', encode(['a', 'b', 'sig', 'extra']), false],
    ['missing field', encode(['a', 'b']), false],
    ['non-string signature', encode(['a', 'b', 3]), false],
    ['empty signature', encode(['a', 'b', '']), false],
    ['different provider', encode(['other', 'b', 'sig']), false],
    ['different model', encode(['a', 'other', 'sig']), false],
    ['invalid JSON', 'dsh-responses-v1:eA', false],
  ]
  for (const [label, encrypted_content, valid] of cases) await t.test(label, async () => {
    const { options } = await codexRequest({ input: [
      { type: 'reasoning', summary: [], encrypted_content },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'visible history' }], encrypted_content },
      { role: 'user', content: 'continue' },
    ] }, binding, new AbortController().signal)
    const [assistant, user] = options.messages
    assert.ok(assistant.role === 'assistant' && user.role === 'user')
    const visible = { type: 'reasoning', text: 'visible history' }
    assert.deepEqual(assistant.content, valid ? [{ type: 'reasoning', text: '' }, visible] : [visible])
    const signedBlock = { type: 'reasoning', signature: 'sig' }
    assert.deepEqual(assistant.source.replayState, valid ? {
      response: { kind: 'deepseek-messages', version: 1, model: 'b' }, blocks: [signedBlock, signedBlock],
    } : undefined)
    assert.deepEqual(user.content, [{ type: 'text', text: 'continue' }])
  })
})

test('reserves distinct tool aliases across declarations, responses and replay', async t => {
  const namespace = 'example'
  const hash = createHash('sha256').update(JSON.stringify(['function', namespace, 'a!'])).digest('hex').slice(0, 16)
  const reserved = `example__a__${hash}`
  const tools = [{ type: 'function', name: reserved }, { type: 'namespace', name: namespace,
    tools: ['a_', 'a!', 'a!'].map(name => ({ type: 'function', name })) }]
  const requests: StreamOptions[] = []
  const send = serve(t, async function* (options) {
    requests.push(options)
    for (const [index, tool] of (options.tools ?? []).entries()) {
      yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(`call_${index}`), name: tool.name, arguments: '{}' } }
    }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  })
  const body = { ...prompt, stream: false, tools, tool_choice: 'auto' }
  const first = await post(send, body)
  const output = list(record(await first.json()).output).map(record)
  const aliases = requests[0].tools?.map(tool => tool.name) ?? []
  assert.equal(new Set(aliases).size, 3)
  assert.deepEqual(aliases.slice(0, 2), [reserved, 'example__a_'])
  for (const alias of aliases) assert.match(alias, /^[a-zA-Z0-9_-]{1,64}$/)
  assert.deepEqual(output.map(item => [item.namespace, item.name]), [[undefined, reserved], [namespace, 'a_'], [namespace, 'a!']])
  const replay = await post(send, { ...body, input: output })
  assert.equal(replay.status, 200)
  await replay.json()
  assert.deepEqual(requests[1].messages[0].content.map(part => part.type === 'tool-call' && part.name), aliases)
})

test('rejects every first tool signal when tool_choice is none', async t => {
  const id = ToolCallId('private_id')
  const signals: StreamChunk[] = [
    { type: 'block-start', blockType: 'tool-call', index: 1 },
    { type: 'tool-call-delta', id, name: 'private_tool', argumentsDelta: 'private_args', index: 1 },
    { type: 'block-end', block: { type: 'tool-call', id, name: 'private_tool', arguments: 'private_args' }, index: 1 },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
  for (const signal of signals) {
    for (const mode of ['json', 'early SSE', 'late SSE']) await t.test(`${signal.type}: ${mode}`, async t => {
      let consumedNext = false
      const send = serve(t, async function* () {
        if (mode === 'late SSE') yield { type: 'text-delta', index: 0, text: 'previous text' }
        yield signal
        consumedNext = true
        yield { type: 'finish', reason: { kind: 'stop' } }
      })
      const response = await post(send, { ...prompt, stream: mode !== 'json', tool_choice: 'none' })
      if (mode === 'late SSE') {
        const wire = await response.text()
        const frames = events(wire)
        assert.deepEqual(frames.map(frame => frame.type), ['response.created', 'response.output_item.added',
          'response.content_part.added', 'response.output_text.delta', 'response.failed'])
        assert.equal(record(frames[1].item).type, 'message')
        assert.equal(record(record(frames[4].response).error).code, 'server_error')
        assert.doesNotMatch(wire, /private_/)
      } else {
        assert.equal(response.status, 502)
        const error = await errorJson(response)
        assert.equal(error.code, 'server_error')
        assert.match(error.message, /disabled/i)
        assert.doesNotMatch(error.message, /private_/)
      }
      assert.equal(consumedNext, false)
    })
  }
})

test('round trips custom tools and client tool search names and payloads', async t => {
  const requests: StreamOptions[] = []
  const send = serve(t, async function* (options) {
    requests.push(options)
    if (requests.length === 1) {
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('call_patch'), name: 'apply_patch', arguments: '{"input":"patch text"}' } }
      yield { type: 'block-end', index: 2, block: { type: 'tool-call', id: ToolCallId('call_search'), name: 'tool_search', arguments: '{"query":"search terms"}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const tools = [{ type: 'custom', name: 'apply_patch', format: { type: 'grammar' } }, { type: 'tool_search', execution: 'client' }]
  const response = await post(send, { ...prompt, tools })
  assert.equal(response.status, 200)
  const sse = events(await response.text())
  const [custom, search] = list(record(sse.at(-1)?.response).output).map(record)
  assert.equal(custom.type, 'custom_tool_call')
  assert.equal(custom.call_id, 'call_patch')
  assert.equal(custom.input, 'patch text')
  const customDelta = sse.find(event => event.type === 'response.custom_tool_call_input.delta')
  assert.ok(customDelta)
  assert.equal(customDelta.delta, custom.input)
  assert.equal(search.type, 'tool_search_call')
  assert.equal(search.execution, 'client')
  assert.deepEqual(search.arguments, { query: 'search terms' })
  const discovered = [{ type: 'function', name: 'discovered_tool' }]
  const next = await post(send, { ...prompt, stream: false, tools, input: [{ role: 'user', content: 'hello' }, custom, search,
    { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'OK' },
    { type: 'tool_search_output', call_id: 'call_search', execution: 'client', status: 'completed', tools: discovered },
  ] })
  assert.equal(next.status, 200)
  await next.json()
  const customCall = requests[1].messages[1].content[0]
  const searchResult = requests[1].messages[3]
  assert.ok(customCall?.type === 'tool-call' && searchResult?.role === 'tool')
  assert.equal(customCall.arguments, '{"input":"patch text"}')
  assert.equal(searchResult.toolCallId, 'call_search')
  assert.ok(requests[1].tools?.some(tool => tool.name === 'discovered_tool'))
})

test('admits inline message and tool images and rejects history on text-only routes', async t => {
  const ref: ImageBlock['attachment'] = {
    attachmentId: brandString<ImageBlock['attachment']['attachmentId']>('sha256:fixture'), mediaType: 'image/png', bytes: 5, width: 1, height: 1,
  }
  const batches: PromptBatch[] = []
  let messages: GenerateOptions['messages'] | undefined
  const attachments: Attachments = {
    async admitPromptContent(parts) {
      batches.push(parts)
      return parts.map(part => part.type === 'image' ? { type: 'image', attachment: ref } : part)
    },
  }
  const body = { ...prompt, stream: false, input: [
    { role: 'user', content: [text('before'), image(), text('after')] },
    { type: 'function_call', name: 'inspect', call_id: 'call_1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: [image()] }, { role: 'user', content: 'Use the result.' },
  ] }
  const vision = serve(t, async function* (options) {
    messages = options.messages
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { attachments, imageSupported: true })
  const response = await post(vision, body)
  assert.equal(response.status, 200)
  await response.json()
  assert.equal(batches.length, 2)
  assert.deepEqual(batches[0][1], { type: 'image', mediaType: 'image/png', data: 'aW1hZ2U=' })
  assert.ok(messages)
  assert.deepEqual(messages[0].content, [{ type: 'text', text: 'before' }, { type: 'image', attachment: ref }, { type: 'text', text: 'after' }])
  assert.deepEqual(messages[2].content, [{ type: 'image', attachment: ref }])
  const reject = serve(t, () => assert.fail('Nonvision request reached DSH.'), { attachments, imageSupported: false })
  const textOnly = await post(reject, body)
  assert.equal(textOnly.status, 400)
  assert.match((await errorJson(textOnly)).message, /select an image-capable/i)
  const external = await post(vision, { ...body, input: [{ role: 'user', content: [image('https://example.test/x.png')] }] })
  assert.equal(external.status, 400)
  assert.match((await errorJson(external)).message, /base64 data URL/i)
  assert.equal(batches.length, 2)
})

test('starts text streaming before model completion and aborts the model on disconnect', { timeout: 5000 }, async t => {
  const { promise: cancellation, resolve: canceled } = Promise.withResolvers<boolean>()
  const send = serve(t, async function* ({ signal }) {
    const aborted = once(signal, 'abort')
    try {
      yield { type: 'text-delta', index: 0, text: 'First.' }
      await aborted
    } finally { canceled(signal.aborted) }
  })
  const client = send(prompt, response => {
    let data = ''
    response.setEncoding('utf8')
    response.on('data', (chunk: string) => {
      data += chunk
      if (data.includes('First.')) client.destroy()
    })
  })
  client.on('error', () => {})
  assert.equal(await cancellation, true)
})

test('translates upstream failures to HTTP errors before streaming and a terminal failed event afterward', async t => {
  let count = 0
  const send = serve(t, async function* () {
    if (count++) yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'private failure detail' } } }
  })
  const early = await post(send, prompt)
  assert.equal(early.status, 429)
  const error = await errorJson(early)
  assert.equal(error.code, 'rate_limit_exceeded')
  assert.doesNotMatch(error.message, /private failure detail/)
  const late = await post(send, prompt)
  assert.equal(late.status, 200)
  const sse = events(await late.text())
  const failed = sse.at(-1)
  assert.ok(failed)
  assert.equal(failed.type, 'response.failed')
  assert.deepEqual(record(failed.response).error, error)
})

test('rejects requests restricted to hosted search and response IDs from incremental transports', async t => {
  let count = 0
  const send = serve(t, async function* (options) {
    ++count
    assert.deepEqual(options.tools?.map(tool => tool.name), ['tool_search'])
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const search = { type: 'web_search_preview' }
  const local = { type: 'tool_search', execution: 'client' }
  for (const [shape, message] of [
    [{ tools: [search] }, /hosted web search/i],
    [{ tools: [search], input: [{ type: 'additional_tools', tools: [local] }, { role: 'user', content: 'search' }] }, /hosted web search/i],
    [{ tools: [local, search], tool_choice: search }, /hosted web search/i],
    [{ tools: [local, search], tool_choice: { type: 'allowed_tools', mode: 'required', tools: [search] } }, /hosted web search/i],
    [{ previous_response_id: 'resp_earlier' }, /complete input history/i],
  ] satisfies [object, RegExp][]) {
    const response = await post(send, { ...prompt, ...shape })
    assert.equal(response.status, 400)
    assert.match((await errorJson(response)).message, message)
  }
  assert.equal(count, 0)
  const mixed = await post(send, { ...prompt, tools: [search, local], tool_choice: 'auto' })
  assert.equal(mixed.status, 200)
  assert.equal(events(await mixed.text()).at(-1)?.type, 'response.completed')
  assert.equal(count, 1)
})

test('streams text immediately after reasoning when replay signatures are not deferred and clamps max_output_tokens', { timeout: 5000 }, async t => {
  let capturedOptions: StreamOptions | undefined
  const release = Promise.withResolvers<void>()
  t.after(() => release.resolve())
  const send = serve(t, async function* (options) {
    capturedOptions = options
    yield { type: 'reasoning-delta', index: 0, text: 'plan' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'plan' } }
    yield { type: 'text-delta', index: 1, text: 'live-answer' }
    await release.promise
    yield { type: 'block-end', index: 1, block: { type: 'text', text: 'live-answer' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }, { deferReasoningStop: false, maxTokens: 4096 })

  const seenTextBeforeFinish = Promise.withResolvers<boolean>()
  const finished = Promise.withResolvers<string>()
  send({ ...prompt, max_output_tokens: 32000 }, response => {
    let buffer = ''
    response.setEncoding('utf8')
    response.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.includes('live-answer')) {
        seenTextBeforeFinish.resolve(true)
        release.resolve()
      }
    })
    response.on('end', () => finished.resolve(buffer))
  })
  assert.equal(await seenTextBeforeFinish.promise, true)
  const sse = events(await finished.promise)
  assert.equal(sse.at(-1)?.type, 'response.completed')
  assert.ok(capturedOptions)
  assert.equal(capturedOptions.maxTokens, 4096)
})
