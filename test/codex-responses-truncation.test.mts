import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { handleCodexResponses } from '../server/codex-dsh-responses.mjs'

test('Responses keeps completed tool items but never completes the open call on max-tokens', async t => {
  const server = createServer((req, res) => handleCodexResponses(req, res, { provider: 'fixture', model: 'fixture', llm: {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'block-end', index: 4, block: { type: 'tool-call', id: ToolCallId('done'), name: 'read', arguments: '{}' } }
      yield { type: 'tool-call-delta', index: 9, id: ToolCallId('open'), name: 'read', argumentsDelta: '{}' }
      yield { type: 'text-delta', index: 2, text: 'tail' }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    },
  } }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const send = (stream: boolean) => fetch(`http://127.0.0.1:${address.port}/v1/responses`, {
    method: 'POST', body: JSON.stringify({ stream, store: false, input: 'test' }),
  })
  type Item = { id: string; type: string; status: string; call_id?: string; content?: {text: string}[] }
  type Reply = { status: string; incomplete_details: { reason: string }; output: Item[] }
  type Frame = { type: string; item?: Item; item_id?: string; response?: Reply }
  const streamed = await send(true)
  assert.equal(streamed.status, 200)
  const frames: Frame[] = (await streamed.text()).trim().split('\n\n').map(event => JSON.parse(event.split('\ndata: ')[1]))
  const open = frames.find(f => f.type === 'response.output_item.added' && f.item?.call_id === 'open')?.item
  assert.ok(open)
  assert.equal(frames.some(f => f.type === 'response.function_call_arguments.done' && f.item_id === open.id), false)
  assert.equal(frames.some(f => f.type === 'response.output_item.done' && f.item?.id === open.id), false)
  assert.equal(frames.at(-1)?.type, 'response.incomplete')
  const collected = await send(false)
  assert.equal(collected.status, 200)
  for (const reply of [frames.at(-1)?.response, await collected.json() as Reply]) {
    assert.ok(reply)
    assert.equal(reply.status, 'incomplete')
    assert.deepEqual(reply.incomplete_details, { reason: 'max_output_tokens' })
    assert.deepEqual(reply.output.map(i => [i.type, i.status, i.call_id ?? i.content?.[0].text]), [
      ['function_call', 'completed', 'done'], ['message', 'incomplete', 'tail'],
    ])
  }
})
