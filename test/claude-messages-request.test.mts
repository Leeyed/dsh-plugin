import assert from 'node:assert/strict'
import test from 'node:test'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ImageBlock } from '@deepseek-ai/dsh-llm/types'
import { claudeRequest, type ClaudeRequestBinding } from '../server/claude-messages-request.mjs'

test('validates Claude options before model lookup and resolves system history before storing images', async () => {
  const signal = new AbortController().signal
  const effects: string[] = []
  const lookupError = new Error('fixture lookup failed')
  const attachment: ImageBlock['attachment'] = {
    attachmentId: brandString<ImageBlock['attachment']['attachmentId']>('fixture'), mediaType: 'image/png', width: 1, height: 1, bytes: 1,
  }
  let failLookup = true
  const binding: ClaudeRequestBinding = {
    model: 'fixture-model', provider: 'fixture-provider', imageSupported: true,
    llm: { async resolveModelInfo(provider, model, lookupSignal) {
      assert.deepEqual([provider, model], ['fixture-provider', 'fixture-model'])
      assert.equal(lookupSignal, signal)
      effects.push('lookup')
      if (failLookup) throw lookupError
      return { systemPromptUpdate: 'in-history' }
    } },
    attachments: { async admitPromptContent(images) {
      effects.push('admit')
      return images.map(() => ({ type: 'image', attachment }))
    } },
  }
  const input = { max_tokens: 32, system: 'base', messages: [
    { role: 'system', content: 'reminder' },
    { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] },
  ] }
  await assert.rejects(claudeRequest({ ...input, stop_sequences: [false] }, binding, signal), { status: 400 })
  assert.deepEqual(effects, [])
  await assert.rejects(claudeRequest(input, binding, signal), error => error === lookupError)
  assert.deepEqual(effects, ['lookup'])
  failLookup = false
  const { options } = await claudeRequest(input, binding, signal)
  assert.deepEqual(effects, ['lookup', 'lookup', 'admit'])
  assert.equal(options.system, undefined)
  assert.deepEqual(options.messages.map(({ role, content }) => [role, content]), [
    ['system', [{ type: 'text', text: 'base' }]], ['system', [{ type: 'text', text: 'base\n\nreminder' }]],
    ['user', [{ type: 'image', attachment }]],
  ])
})
