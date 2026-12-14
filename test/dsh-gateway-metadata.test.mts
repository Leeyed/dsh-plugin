import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { request } from 'node:http'
import { createDshGateway } from '../server/dsh-gateway.mjs'

function metadata(defaultEffort: string, ...others: string[]) {
  return { reasoning: { defaultEffort, efforts: [defaultEffort, ...others].map(id => ({ id, name: id })) } }
}

function fixture(resolveModelInfo: (provider: string, model: string) => Promise<ReturnType<typeof metadata>>) {
  const changed = Promise.withResolvers<void>()
  const sent: (string | undefined)[] = []
  let invalidate: () => void = () => assert.fail('missing adapter listener')
  const gateway = createDshGateway({
    on(event: string, listener: () => void) {
      if (event === 'llm/adapters-updated') invalidate = listener
    },
    llm: {
      listProviders: () => [{ id: 'route', name: 'Route' }],
      listModels: async () => ['a', 'b'].map(id => ({ id, name: id })),
      resolveModelInfo,
      async *stream(options) {
        sent.push(options.reasoningEffort)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }, (_session: string, catalogChanged: boolean) => { if (catalogChanged) changed.resolve() })
  return { gateway, invalidate, refreshed: changed.promise, sent }
}

for (const [refresh, preference, expected] of [[true, 'high', 'high'], [false, 'high', 'high'], [true, 'obsolete', undefined]] as const) {
test(`first request validates pending ${preference} effort (refresh=${refresh})`, { timeout: 3000 }, async t => {
  const fresh = Promise.withResolvers<ReturnType<typeof metadata>>()
  const started = Promise.withResolvers<void>()
  const { gateway, invalidate, sent, refreshed } = fixture(async (_, model) => {
    if (model === 'a') return metadata('low')
    return fresh.promise
  })
  t.after(() => gateway.dispose())
  const binding = await gateway.launch('dsh:route', 'session')
  await binding.setModel('b', preference)
  if (refresh) invalidate()
  assert.ok('ANTHROPIC_BASE_URL' in binding.env)
  const result = Promise.withResolvers<number | undefined>()
  const req = request(binding.env.ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST', headers: { 'x-api-key': binding.env.ANTHROPIC_API_KEY, expect: '100-continue' },
  }, res => {
    res.resume()
    res.on('end', () => result.resolve(res.statusCode))
  })
  req.on('error', result.reject)
  req.on('continue', started.resolve)
  req.flushHeaders()
  await started.promise
  req.end(JSON.stringify({ max_tokens: 64, messages: [{role:'user',content:'hello'}] }))
  fresh.resolve(metadata('low', 'high'))
  assert.equal(await result.promise, 200)
  if (refresh) await refreshed
  assert.equal(binding.reasoningEffort, expected)
  assert.deepEqual(sent, [expected])
})
}

test('a catalog refresh resolves a pending remembered effort against the new model metadata', { timeout: 2000 }, async t => {
  const stale = Promise.withResolvers<ReturnType<typeof metadata>>()
  let calls = 0
  const { gateway, invalidate, refreshed } = fixture(async (_, model) => {
    if (model === 'b' && ++calls === 1) return stale.promise
    return metadata('low', 'high')
  })
  t.after(() => gateway.dispose())
  const binding = await gateway.launch('dsh:route', 'session')
  await binding.setModel('b', 'high')
  const initialEffort = binding.effort
  assert.equal(initialEffort, undefined)
  invalidate()
  await refreshed
  stale.resolve(metadata('obsolete'))
  await setImmediate()
  assert.equal(calls, 2)
  assert.equal(binding.reasoningEffort, 'high')
  assert.equal(binding.effort?.currentValue, 'high')
})

test('model and effort changes during refresh take precedence over the original selection', { timeout: 2000 }, async t => {
  const started = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<ReturnType<typeof metadata>>()
  let refreshing = false
  const { gateway, invalidate, refreshed } = fixture(async (_, model) => {
    if (refreshing && model === 'a') {
      started.resolve()
      return waiting.promise
    }
    return metadata('low', 'medium', 'high')
  })
  t.after(() => gateway.dispose())
  const binding = await gateway.launch('dsh:route', 'session')
  refreshing = true
  invalidate()
  await started.promise
  await binding.setModel('b', 'medium')
  binding.setEffort('high')
  waiting.resolve(metadata('low'))
  await refreshed
  assert.equal(binding.model, 'b')
  assert.equal(binding.reasoningEffort, 'high')
})
