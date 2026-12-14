import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test, { type TestContext } from 'node:test'
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { handleAgyGemini } from '../server/agy-dsh-gemini.mjs'

type GeminiPart = { text?: string; thought?: boolean; thoughtSignature?: string; functionCall?: unknown }
type GeminiPacket = {
  candidates: { content: { parts: GeminiPart[] }; finishReason?: string }[]
  usageMetadata?: unknown
}

function textReply(): StreamChunk[] {
  return [{type:'block-end',index:0,block:{type:'text',text:'hello'}},{type:'finish',reason:{kind:'stop'}}]
}

async function endpoint(t: TestContext, binding: Parameters<typeof handleAgyGemini>[2]) {
  const server = createServer((req,res)=>handleAgyGemini(req,res,binding))
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  server.listen(0, '127.0.0.1')
  await once(server,'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return (body: unknown, method: 'generateContent' | 'streamGenerateContent' = 'generateContent')=>fetch(`http://127.0.0.1:${address.port}/v1beta/models/test:${method}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  })
}

async function ssePackets(response: Response): Promise<GeminiPacket[]> {
  return (await response.text()).trim().split('\n\n').map(frame => {
    assert.ok(frame.startsWith('data: '))
    return JSON.parse(frame.slice(6)) as GeminiPacket
  })
}

test('closing a Gemini SSE response cancels the running DSH stream', { timeout: 5000 }, async t => {
  const stopped = Promise.withResolvers<boolean>()
  const send = await endpoint(t, { model: 'fixture', provider: 'local', llm: { async *stream({ signal }) {
    assert.ok(signal)
    const cancelled = once(signal, 'abort')
    try {
      yield { type: 'text-delta', index: 0, text: 'first' }
      await cancelled
    } finally { stopped.resolve(signal.aborted) }
  } } })
  const response = await send({ contents: [{ parts: [{ text: 'hello' }] }] }, 'streamGenerateContent')
  assert.ok(response.body)
  const reader = response.body.getReader()
  assert.equal((await reader.read()).done, false)
  await reader.cancel()
  assert.equal(await stopped.promise, true)
})

test('Gemini reports the same provider failure before and after the first stream packet', async t => {
  let attempts = 0
  const send = await endpoint(t, { model: 'text', provider: 'fixture', llm: { async *stream() {
    if (attempts++) yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'fixture detail' } } }
  } } })
  const request = { contents: [{ parts: [{ text: 'hello' }] }] }
  const error = { error: { code: 429, message: 'The DSH model provider rate limit was exceeded.' } }
  const first = await send(request, 'streamGenerateContent')
  assert.equal(first.status, 429)
  assert.deepEqual(await first.json(), error)
  const second = await send(request, 'streamGenerateContent')
  assert.equal(second.status, 200)
  const packets = (await second.text()).trim().split('\n\n').map(frame => JSON.parse(frame.slice(6)))
  assert.deepEqual(packets, [{ candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] }, index: 0 }] }, error])
})

test('Gemini routes AGY tool history, tool images and upper-case schemas to the session model', async t=>{
  let call: GenerateOptions | undefined
  const image = {type:'image',attachment:{attachmentId:'one'}}
  const send = await endpoint(t,{model:'team/vision',provider:'fixture',reasoningEffort:ReasoningEffortId('medium'),maxTokens:4096,imageSupported:true,
    attachments:{async admitPromptContent(parts){assert.equal(parts[0].mediaType,'image/png');return [image]}},
    llm:{async *stream(options){call=options;yield* textReply()}}})
  const response=await send({systemInstruction:{parts:[{text:'system'}]},tools:[{functionDeclarations:[
    {name:'read',parameters:{type:'OBJECT',properties:{path:{type:'STRING'}}}},
  ]}],contents:[{role:'user',parts:[{text:'look'}]},
    {role:'model',parts:[{functionCall:{name:'read',args:{path:'x'}}}]},
    {role:'model',parts:[{functionResponse:{name:'read',response:{output:'screenshot'},parts:[{inlineData:{mimeType:'image/png',data:'YQ=='}}]}}]}]})
  assert.equal(response.status,200)
  const reply = await response.json() as GeminiPacket
  assert.equal(reply.candidates[0].content.parts[0].text,'hello')
  assert.ok(call)
  assert.equal(call.model,'team/vision')
  assert.equal(call.maxTokens,4096)
  assert.equal(call.reasoningEffort,'medium')
  const toolCall = call.messages[1].content[0]
  const toolResult = call.messages[2]
  assert.ok(toolCall.type === 'tool-call' && toolResult.role === 'tool')
  assert.equal(toolResult.toolCallId,toolCall.id)
  assert.deepEqual(toolResult.content[1],image)
  assert.deepEqual(call.tools?.[0]?.parameters,{type:'object',properties:{path:{type:'string'}}})
})

test('Gemini streams complete function calls and refuses image history for a text model', async t=>{
  const send=await endpoint(t,{model:'text',provider:'fixture',llm:{async *stream(){
    yield {type:'block-end',index:0,block:{type:'tool-call',id:ToolCallId('c'),name:'read',arguments:'{"path":"x"}'}}
    yield {type:'finish',reason:{kind:'tool-calls'}}
  }}})
  const response=await send({contents:[{role:'user',parts:[{text:'go'}]}]},'streamGenerateContent')
  assert.equal(response.status,200)
  const events=await ssePackets(response)
  assert.deepEqual(events[0].candidates[0].content.parts,[{functionCall:{id:'c',name:'read',args:{path:'x'}}}])
  assert.equal(events.at(-1)?.candidates[0].finishReason,'STOP')
  const bad=await send({contents:[{role:'user',parts:[{inlineData:{mimeType:'image/png',data:'YQ=='}}]},{role:'user',parts:[{text:'again'}]}]})
  assert.equal(bad.status,400)
  const failure = await bad.json() as { error: { message: string } }
  assert.match(failure.error.message,/image-capable/)
})

test('Gemini streams thoughts before text, preserves cache/thought usage and replay signatures, and survives truncated tool JSON', async t => {
  const calls: GenerateOptions[] = []
  const send = await endpoint(t, {
    model: 'deepseek-r1', provider: 'deepseek-account', deferReasoningStop: true,
    llm: {
      async *stream(options) {
        calls.push(options)
        if (options.messages.length === 1) {
          yield { type: 'block-start', index: 0, blockType: 'reasoning' }
          yield { type: 'reasoning-delta', index: 0, text: 'think first ' }
          yield { type: 'reasoning-delta', index: 0, text: 'then answer' }
          yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think first then answer' } }
          yield { type: 'block-start', index: 1, blockType: 'text' }
          yield { type: 'text-delta', index: 1, text: 'final answer' }
          yield { type: 'block-end', index: 1, block: { type: 'text', text: 'final answer' } }
          yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 4, cacheWriteTokens: 2, reasoningTokens: 8 } }
          yield { type: 'finish', reason: { kind: 'stop' }, replayState: {
            response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-r1' },
            blocks: [{ type: 'reasoning', signature: 'sig-123' }, { type: 'text' }],
          } }
          return
        }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: ToolCallId('c1'), name: 'read', argumentsDelta: '{"path":"trun' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  })
  const prompt = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], generationConfig: { topP: 0.75 } }
  const first = await send(prompt, 'streamGenerateContent')
  assert.equal(first.status, 200)
  const events = await ssePackets(first)
  const streamedOptions = calls[0]
  assert.ok(streamedOptions && 'topP' in streamedOptions)
  assert.equal(streamedOptions.topP, 0.75)
  const streamedParts = events.flatMap(event => event.candidates[0].content.parts)
  assert.deepEqual(streamedParts.slice(0, 3), [
    { thought: true, text: 'think first ' },
    { thought: true, text: 'then answer' },
    { text: 'final answer' },
  ])
  assert.equal(streamedParts[3].thought, true)
  assert.equal(streamedParts[3].text, '')
  assert.ok(streamedParts[3].thoughtSignature)
  const terminal = events.at(-1)
  assert.ok(terminal)
  assert.deepEqual(terminal.usageMetadata, {
    promptTokenCount: 16,
    candidatesTokenCount: 20,
    totalTokenCount: 36,
    cachedContentTokenCount: 4,
    thoughtsTokenCount: 8,
  })

  const nonStreaming = await send(prompt)
  assert.equal(nonStreaming.status, 200)
  const fullReply = await nonStreaming.json() as GeminiPacket
  assert.deepEqual(fullReply.candidates[0].content.parts, [
    { thought: true, text: 'think first then answer', thoughtSignature: streamedParts[3].thoughtSignature },
    streamedParts[2],
  ])
  assert.equal(fullReply.candidates[0].finishReason, terminal.candidates[0].finishReason)
  assert.deepEqual(fullReply.usageMetadata, terminal.usageMetadata)

  // Replay the split thought + text + trailing signature part on the next turn; verify signature folds onto thinking block and truncated tool_use ends as MAX_TOKENS.
  const second = await send({ contents: [
    { role: 'user', parts: [{ text: 'hi' }] },
    { role: 'model', parts: [
      { thought: true, text: 'think first then answer' },
      { text: 'final answer' },
      streamedParts[3],
    ] },
    { role: 'user', parts: [{ text: 'next' }] },
  ] }, 'streamGenerateContent')
  assert.equal(second.status, 200)
  const secondEvents = await ssePackets(second)
  assert.equal(secondEvents.at(-1)?.candidates[0].finishReason, 'MAX_TOKENS')
  const assistant = calls.at(-1)?.messages[1]
  assert.ok(assistant?.role === 'assistant')
  assert.equal(assistant.content.length, 2)
  assert.deepEqual(assistant.source.replayState, {
    response: { kind: 'deepseek-messages', version: 1, model: 'deepseek-r1' },
    blocks: [{ type: 'reasoning', signature: 'sig-123' }, { type: 'text' }],
  })
})
