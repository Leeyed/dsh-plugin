import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDshGateway } from '../server/dsh-gateway.mjs'

const profileId = 'dsh:fixture'
const provider = { id: 'fixture', name: 'Fixture' }
const models = [{ id: 'model', name: 'Model' }]

test('a bridge token cannot select another wire protocol or its auxiliary paths', async t => {
  let streams = 0
  const gateway = createDshGateway({ llm: {
    listProviders: () => [provider], listModels: async () => models,
    async *stream() { streams++; yield {type:'finish', reason:{kind:'stop'}} },
  } })
  t.after(() => gateway.dispose())
  const paths = {
    claude: ['/v1/messages', '/v1/messages/count_tokens'],
    codex: ['/v1/responses', '/v1/responses/compact'],
    agy: ['/v1beta/models/model:generateContent', '/v1beta/models/model:streamGenerateContent'],
  }
  for (const engine of Object.keys(paths)) {
    const {env} = await gateway.launch(profileId, engine, undefined, undefined, undefined, engine)
    const values: NodeJS.ProcessEnv = env
    const url = values.ANTHROPIC_BASE_URL ?? values.OPENAI_BASE_URL ?? values.GOOGLE_GEMINI_BASE_URL
    const key = values.ANTHROPIC_API_KEY ?? values.DSH_CODEX_API_KEY ?? values.GEMINI_API_KEY
    assert.ok(url && key)
    for (const [target, endpoints] of Object.entries(paths)) {
      if (engine === target) continue
      for (const path of endpoints) {
        const res = await fetch(new URL(path, url), {method:'POST',headers:{authorization:'Bearer '+key},body:'{}'})
        await res.text()
        assert.equal(res.status, 404, `${engine}: ${path}`)
      }
    }
  }
  assert.equal(streams, 0)
})

test('gateway profiles and warm are limited to explicitly supported protocol engines', async t => {
  const routeChecks: string[] = []
  const gateway = createDshGateway({ llm: {
    listProviders: () => [provider],
    listModels: async () => models,
  } }, undefined, undefined, undefined, (engine: string) => {
    routeChecks.push(engine)
    return { mode: 'converted' }
  })
  t.after(() => gateway.dispose())
  await gateway.refresh()

  for (const engine of ['external', 'constructor', '__proto__', '']) {
    assert.deepEqual(gateway.profiles(engine), [])
    gateway.warm(engine, profileId)
    assert.equal(gateway.supports(engine), false)
  }
  assert.deepEqual(routeChecks, [])

  const defaults = gateway.profiles()
  assert.equal(defaults[0]?.id, profileId)
  for (const engine of ['claude', 'codex', 'agy']) {
    assert.equal(gateway.supports(engine), true)
    assert.deepEqual(gateway.profiles(engine), defaults)
  }
  gateway.warm('claude', profileId)
  assert.deepEqual(routeChecks, ['claude', 'claude', 'codex', 'agy', 'claude'])
})

test('unsupported launch rejects before reading a cold provider directory', async t => {
  const reads: string[] = []
  const gateway = createDshGateway({ llm: {
    listProviders: () => { reads.push('providers'); return [provider] },
    listModels: async () => { reads.push('models'); return models },
    resolveModelInfo: async () => { reads.push('metadata'); return {} },
  } })
  t.after(() => gateway.dispose())

  await assert.rejects(gateway.launch(profileId, 'session', undefined, undefined, undefined, 'external'), /unsupported/i)
  assert.deepEqual(reads, [])
})

test('unsupported launch leaves the existing credential and pending replacement intact', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const gateway = createDshGateway({ llm: {
    listProviders: () => [provider, { id: 'replacement', name: 'Replacement' }],
    listModels: async () => models,
    async resolveModelInfo(id: string) {
      if (id === 'replacement') {
        started.resolve()
        await release.promise
      }
      return {}
    },
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } },
  } })
  t.after(() => gateway.dispose())
  const binding = await gateway.launch(profileId, 'session')
  const env = binding.env
  assert.ok('ANTHROPIC_BASE_URL' in env && 'ANTHROPIC_API_KEY' in env, 'expected Claude bridge environment')
  const post = async () => {
    const response = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': env.ANTHROPIC_API_KEY },
      body: JSON.stringify({ model: 'model', max_tokens: 16, messages: [{ role: 'user', content: 'Hello' }] }),
    })
    await response.text()
    return response.status
  }
  assert.equal(await post(), 200)

  const replacement = gateway.launch('dsh:replacement', 'session')
  try {
    await started.promise
    await assert.rejects(gateway.launch(profileId, 'session', undefined, undefined, undefined, 'constructor'), /unsupported/i)
    assert.equal(await post(), 200)
  } finally {
    release.resolve()
    await replacement
  }
  assert.equal(await post(), 401)
})
