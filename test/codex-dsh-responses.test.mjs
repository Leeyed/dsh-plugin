import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Agent, createServer, request } from 'node:http'
import { Duplex, PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { handleCodexResponses } from '../server/codex-dsh-responses.mjs'

const route = { provider: 'dsh-account', model: 'vision', sessionId: 'chat-session', reasoningEffort: 'high' }
const prompt = { model: 'codex-alias', instructions: 'Your instructions', stream: true, store: false, input: 'hello' }
const text = value => ({ type: 'input_text', text: value })
const image = (url = 'data:image/png;base64,aW1hZ2U=') => ({ type: 'input_image', image_url: url, detail: 'original' })

function serve(t, stream, overrides) {
  const llm = { stream, resolveModelInfo: async () => ({ systemPromptUpdate: 'in-history' }) }
  const server = createServer((req, res) => handleCodexResponses(req, res, { ...route, llm, ...overrides }))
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
    const client = request('http://127.0.0.1/v1/responses', { method: 'POST', agent }, onResponse)
    client.end(JSON.stringify(body))
    return client
  }
}

function post(send, body) {
  return new Promise((resolve, reject) => {
    send(body, res => resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }))).once('error', reject)
  })
}

function events(value) {
  return value.trim().split('\n\n').map((event, index) => {
    const [name, data] = event.split('\n')
    const json = JSON.parse(data.slice('data: '.length))
    assert.equal(name, `event: ${json.type}`)
    assert.equal(json.sequence_number, index)
    return json
  })
}

test('streams Responses function calls, reconstructs reasoning replay, and accepts the next tool result', async t => {
  const requests = []
  const send = serve(t, async function* (options) {
    requests.push(options)
    if (requests.length > 1) {
      yield { type: 'text-delta', index: 0, text: 'Noon.' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'reasoning-delta', index: 2, text: 'Check the clock.' }
    yield { type: 'block-end', index: 2, block: { type: 'reasoning', text: 'Check the clock.' } }
    yield { type: 'tool-call-delta', index: 4, id: 'call_7', name: options.tools[0].name, argumentsDelta: '{"tz":' }
    yield { type: 'tool-call-delta', index: 4, id: 'call_7', argumentsDelta: '"UTC"}' }
    yield { type: 'block-end', index: 4, block: { type: 'tool-call', id: 'call_7', name: options.tools[0].name, arguments: '{"tz":"UTC"}' } }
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
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const sse = events(await response.text())
  assert.deepEqual(sse.map(event => event.type), [
    'response.created', 'response.output_item.added', 'response.reasoning_summary_part.added', 'response.reasoning_summary_text.delta',
    'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
    'response.output_item.added', 'response.function_call_arguments.delta', 'response.function_call_arguments.done',
    'response.output_item.done', 'response.completed',
  ])
  const initial = sse[0].response
  const completed = sse.at(-1).response
  assert.equal(initial.id, completed.id)
  assert.equal(completed.model, route.model)
  assert.equal(completed.end_turn, false)
  assert.deepEqual(completed.usage, { input_tokens: 15, input_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 },
    output_tokens: 8, output_tokens_details: { reasoning_tokens: 3 }, total_tokens: 23 })
  const [reasoning, call] = completed.output
  assert.match(reasoning.id, /^rs_/)
  assert.match(reasoning.encrypted_content, /^dsh-responses-v1:/)
  assert.deepEqual(reasoning.summary, [{ type: 'summary_text', text: 'Check the clock.' }])
  assert.deepEqual({ ...call, id: undefined }, { id: undefined, type: 'function_call', name: 'now', namespace: 'mcp-clock',
    call_id: 'call_7', arguments: '{"tz":"UTC"}', status: 'completed' })
  assert.equal(requests[0].reasoningEffort, 'high')
  assert.equal(requests[0].sessionId, route.sessionId)
  assert.equal(requests[0].maxTokens, 100)
  assert.equal(requests[0].system, undefined)
  assert.equal(requests[0].messages[0].content[0].text, 'Your instructions\n\nAlways use UTC.')
  const next = await post(send, { ...prompt, stream: false, tools, input: [
    { role: 'user', content: 'What time?' }, reasoning, call, { type: 'function_call_output', call_id: 'call_7', output: '12:00' },
  ] })
  assert.equal(next.status, 200)
  assert.equal((await next.json()).output[0].content[0].text, 'Noon.')
  const [, assistant, result] = requests[1].messages
  assert.equal(assistant.source.replayState.blocks[0].signature, 'upstream-signature')
  assert.equal(assistant.content[1].name, requests[0].tools[0].name)
  assert.equal(assistant.content[1].id, result.toolCallId)
  assert.deepEqual(result.content, [{ type: 'text', text: '12:00' }])
})

test('round trips custom tools and client tool search names and payloads', async t => {
  let requests = []
  const send = serve(t, async function* (options) {
    requests.push(options)
    if (requests.length === 1) {
      yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_patch', name: 'apply_patch', arguments: '{"input":"patch text"}' } }
      yield { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_search', name: 'tool_search', arguments: '{"query":"search terms"}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const tools = [{ type: 'custom', name: 'apply_patch', format: { type: 'grammar' } }, { type: 'tool_search', execution: 'client' }]
  const response = await post(send, { ...prompt, tools })
  assert.equal(response.status, 200)
  const sse = events(await response.text())
  const [custom, search] = sse.at(-1).response.output
  assert.equal(custom.type, 'custom_tool_call')
  assert.equal(custom.call_id, 'call_patch')
  assert.equal(custom.input, 'patch text')
  assert.equal(sse.find(event => event.type === 'response.custom_tool_call_input.delta').delta, custom.input)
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
  assert.equal(requests[1].messages[1].content[0].arguments, '{"input":"patch text"}')
  assert.equal(requests[1].messages[3].toolCallId, 'call_search')
  assert.ok(requests[1].tools.some(tool => tool.name === 'discovered_tool'))
})

test('admits inline message and tool images and rejects history on text-only routes', async t => {
  const ref = { attachmentId: 'sha256:fixture', mediaType: 'image/png', bytes: 5, width: 1, height: 1 }
  const batches = []
  let messages
  const attachments = { admitPromptContent(parts) {
    batches.push(parts)
    return parts.map(part => part.type === 'image' ? { type: 'image', attachment: ref } : part)
  } }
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
  assert.deepEqual(messages[0].content, [{ type: 'text', text: 'before' }, { type: 'image', attachment: ref }, { type: 'text', text: 'after' }])
  assert.deepEqual(messages[2].content, [{ type: 'image', attachment: ref }])
  const reject = serve(t, () => assert.fail('Nonvision request reached DSH.'), { attachments, imageSupported: false })
  const textOnly = await post(reject, body)
  assert.equal(textOnly.status, 400)
  assert.match((await textOnly.json()).error.message, /select an image-capable/i)
  const external = await post(vision, { ...body, input: [{ role: 'user', content: [image('https://example.test/x.png')] }] })
  assert.equal(external.status, 400)
  assert.match((await external.json()).error.message, /base64 data URL/i)
  assert.equal(batches.length, 2)
})

test('starts text streaming before model completion and aborts the model on disconnect', { timeout: 5000 }, async t => {
  let canceled
  const cancellation = new Promise(resolve => { canceled = resolve })
  const send = serve(t, async function* ({ signal }) {
    const aborted = once(signal, 'abort')
    try {
      yield { type: 'text-delta', index: 0, text: 'First.' }
      await aborted
    } finally { canceled(signal.aborted) }
  })
  const client = send(prompt, response => {
    let data = ''
    response.on('data', chunk => {
      data += chunk.toString()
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
  const error = (await early.json()).error
  assert.equal(error.code, 'rate_limit_exceeded')
  assert.doesNotMatch(error.message, /private failure detail/)
  const late = await post(send, prompt)
  assert.equal(late.status, 200)
  const sse = events(await late.text())
  assert.equal(sse.at(-1).type, 'response.failed')
  assert.deepEqual(sse.at(-1).response.error, error)
})

test('rejects requests restricted to hosted search and response IDs from incremental transports', async t => {
  let count = 0
  const send = serve(t, async function* (options) {
    ++count
    assert.deepEqual(options.tools.map(tool => tool.name), ['tool_search'])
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
  ]) {
    const response = await post(send, { ...prompt, ...shape })
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, message)
  }
  assert.equal(count, 0)
  const mixed = await post(send, { ...prompt, tools: [search, local], tool_choice: 'auto' })
  assert.equal(mixed.status, 200)
  assert.equal(events(await mixed.text()).at(-1).type, 'response.completed')
  assert.equal(count, 1)
})

test('streams text immediately after reasoning when replay signatures are not deferred and clamps max_output_tokens', { timeout: 5000 }, async t => {
  let capturedOptions
  const release = Promise.withResolvers()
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

  const seenTextBeforeFinish = Promise.withResolvers()
  const finished = Promise.withResolvers()
  send({ ...prompt, max_output_tokens: 32000 }, response => {
    let buffer = ''
    response.on('data', chunk => {
      buffer += chunk.toString()
      if (buffer.includes('live-answer')) {
        seenTextBeforeFinish.resolve(true)
        release.resolve()
      }
    })
    response.on('end', () => finished.resolve(buffer))
  })
  assert.equal(await seenTextBeforeFinish.promise, true)
  const sse = events(await finished.promise)
  assert.equal(sse.at(-1).type, 'response.completed')
  assert.equal(capturedOptions.maxTokens, 4096)
})
