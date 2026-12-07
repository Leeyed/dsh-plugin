import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { handleAgyGemini } from '../server/agy-dsh-gemini.mjs'

function textReply() {
  return [{type:'block-end',index:0,block:{type:'text',text:'hello'}},{type:'finish',reason:{kind:'stop'}}]
}

async function endpoint(t, binding) {
  const server = createServer((req,res)=>handleAgyGemini(req,res,binding))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>new Promise(resolve=>server.close(resolve)))
  return (body, method='generateContent')=>fetch('http://127.0.0.1:'+server.address().port+'/v1beta/models/test:'+method,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  })
}

test('Gemini routes AGY tool history, tool images and upper-case schemas to the session model', async t=>{
  let call
  const image = {type:'image',attachment:{attachmentId:'one'}}
  const send = await endpoint(t,{model:'team/vision',provider:'fixture',reasoningEffort:'medium',maxTokens:4096,imageSupported:true,
    attachments:{async admitPromptContent(parts){assert.equal(parts[0].mediaType,'image/png');return [image]}},
    llm:{async *stream(options){call=options;yield* textReply()}}})
  const response=await send({systemInstruction:{parts:[{text:'system'}]},tools:[{functionDeclarations:[
    {name:'read',parameters:{type:'OBJECT',properties:{path:{type:'STRING'}}}},
  ]}],contents:[{role:'user',parts:[{text:'look'}]},
    {role:'model',parts:[{functionCall:{name:'read',args:{path:'x'}}}]},
    {role:'model',parts:[{functionResponse:{name:'read',response:{output:'screenshot'},parts:[{inlineData:{mimeType:'image/png',data:'YQ=='}}]}}]}]})
  assert.equal(response.status,200)
  assert.equal((await response.json()).candidates[0].content.parts[0].text,'hello')
  assert.equal(call.model,'team/vision')
  assert.equal(call.maxTokens,4096)
  assert.equal(call.reasoningEffort,'medium')
  assert.equal(call.messages[2].toolCallId,call.messages[1].content[0].id)
  assert.deepEqual(call.messages[2].content[1],image)
  assert.deepEqual(call.tools[0].parameters,{type:'object',properties:{path:{type:'string'}}})
})

test('Gemini streams complete function calls and refuses image history for a text model', async t=>{
  const send=await endpoint(t,{model:'text',provider:'fixture',llm:{async *stream(){
    yield {type:'block-end',index:0,block:{type:'tool-call',id:'c',name:'read',arguments:'{"path":"x"}'}}
    yield {type:'finish',reason:{kind:'tool-calls'}}
  }}})
  const response=await send({contents:[{role:'user',parts:[{text:'go'}]}]},'streamGenerateContent')
  assert.equal(response.status,200)
  const events=(await response.text()).trim().split('\n\n').map(line=>JSON.parse(line.slice(6)))
  assert.deepEqual(events[0].candidates[0].content.parts,[{functionCall:{id:'c',name:'read',args:{path:'x'}}}])
  assert.equal(events.at(-1).candidates[0].finishReason,'STOP')
  const bad=await send({contents:[{role:'user',parts:[{inlineData:{mimeType:'image/png',data:'YQ=='}}]},{role:'user',parts:[{text:'again'}]}]})
  assert.equal(bad.status,400)
  assert.match((await bad.json()).error.message,/image-capable/)
})

test('Gemini streams thoughts before text, preserves cache/thought usage and replay signatures, and survives truncated tool JSON', async t => {
  const calls = []
  const send = await endpoint(t, {
    model: 'deepseek-r1', provider: 'deepseek-account', deferReasoningStop: true,
    llm: {
      async *stream(options) {
        calls.push(options)
        if (calls.length === 1) {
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
        yield { type: 'tool-call-delta', index: 0, id: 'c1', name: 'read', argumentsDelta: '{"path":"trun' }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      },
    },
  })
  const first = await send({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 'streamGenerateContent')
  assert.equal(first.status, 200)
  const events = (await first.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)))
  const streamedParts = events.flatMap(event => event.candidates[0].content.parts)
  assert.deepEqual(streamedParts.slice(0, 3), [
    { thought: true, text: 'think first ' },
    { thought: true, text: 'then answer' },
    { text: 'final answer' },
  ])
  assert.equal(streamedParts[3].thought, true)
  assert.equal(streamedParts[3].text, '')
  assert.ok(streamedParts[3].thoughtSignature)
  assert.deepEqual(events.at(-1).usageMetadata, {
    promptTokenCount: 16,
    candidatesTokenCount: 20,
    totalTokenCount: 36,
    cachedContentTokenCount: 4,
    thoughtsTokenCount: 8,
  })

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
  const secondEvents = (await second.text()).trim().split('\n\n').map(line => JSON.parse(line.slice(6)))
  assert.equal(secondEvents.at(-1).candidates[0].finishReason, 'MAX_TOKENS')
  assert.equal(calls[1].messages[1].content.length, 2)
  assert.equal(calls[1].messages[1].source.replayState.blocks[0].signature, 'sig-123')
})
