import assert from 'node:assert/strict'
import test from 'node:test'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { createDshGateway } from '../server/dsh-gateway.mjs'

type Gateway = ReturnType<typeof createDshGateway>
type Binding = Awaited<ReturnType<Gateway['launch']>>

function claudeEnv(env: Binding['env']) {
  assert('ANTHROPIC_BASE_URL' in env && 'ANTHROPIC_API_KEY' in env, 'expected Claude bridge environment')
  return env
}

function effortValues(binding: Binding) {
  const effort = binding.effort
  assert(effort)
  return effort.options.map((choice: { value: string }) => choice.value)
}

test('parallel sessions route to their selected model and credentials can be revoked independently', async t => {
  const requests: [string, string, GenerateOptions['sessionId']][] = []
  const llm = {
    listProviders: () => [{ id: 'test/route', name: 'Local' }, { id: 'offline', name: 'Offline' }],
    async listModels(provider: string) {
      if (provider === 'offline') throw new Error('Catalog unavailable')
      return [{ id: 'a:b', name: 'First' }, { id: 'b', name: 'Second' }]
    },
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push([options.provider, options.model, options.sessionId])
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const gateway = createDshGateway({ llm })
  t.after(() => gateway.dispose())
  const profiles = await gateway.refresh()
  const [profile] = profiles
  assert.deepEqual(profiles, [{ id: 'dsh:test%2Froute', name: 'dsh · Local', kind: 'dsh', provider: 'test/route',
    models: [{ id: 'a:b', name: 'First' }, { id: 'b', name: 'Second' }] }])
  const first = await gateway.launch(profile.id, 'alpha')
  const second = await gateway.launch(profile.id, 'beta', 'b')
  const firstEnv = claudeEnv(first.env), secondEnv = claudeEnv(second.env)
  assert.equal(firstEnv.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST, '1')
  assert.notEqual(firstEnv.ANTHROPIC_API_KEY, secondEnv.ANTHROPIC_API_KEY)
  const post = (env: ReturnType<typeof claudeEnv>, path = '/v1/messages', headers: Record<string, string> = {}) => fetch(env.ANTHROPIC_BASE_URL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY, ...headers },
    body: JSON.stringify({ model: 'ignored-cli-alias', max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }] }),
  })
  await Promise.all([firstEnv, secondEnv].map(async env => {
    const response = await post(env)
    assert.equal(response.status, 200, await response.text())
  }))
  assert.deepEqual(requests.sort(), [['test/route', 'a:b', 'alpha'], ['test/route', 'b', 'beta']])
  await first.setModel('b')
  assert.equal((await post(firstEnv)).status, 200)
  assert.deepEqual(requests.at(-1), ['test/route', 'b', 'alpha'])
  await assert.rejects(first.setModel('unknown'), /unavailable/)
  assert.equal((await post(firstEnv, '/v1/messages', { origin: 'http://example.test' })).status, 401)
  assert.equal((await post(secondEnv, '/v1/other')).status, 404)
  const replacementEnv = claudeEnv((await gateway.launch(profile.id, 'alpha')).env)
  gateway.revoke('alpha', firstEnv.ANTHROPIC_API_KEY)
  assert.equal((await post(replacementEnv)).status, 200)
  gateway.revoke('alpha', replacementEnv.ANTHROPIC_API_KEY)
  assert.equal((await post(replacementEnv)).status, 401)
  assert.equal((await post(firstEnv)).status, 401)
  assert.equal((await post(secondEnv)).status, 200)
  await assert.rejects(gateway.launch('dsh:missing', 'another'), /unavailable/)
})

test('the bridge preserves the provider default and forwards only supported session effort choices', async t => {
  const requests: GenerateOptions[] = []
  const gateway = createDshGateway({ llm: {
    listProviders: () => [{ id: 'route', name: 'Local' }],
    async listModels() { return [{ id: 'reasoning', name: 'Reasoning' }, { id: 'plain', name: 'Plain' }] },
    async resolveModelInfo(provider: string, model: string) {
      assert.equal(provider, 'route')
      return model === 'reasoning' ? { reasoning: { efforts: [{ id: 'default', name: 'Standard' }] } } : {}
    },
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      requests.push(options)
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  } })
  t.after(() => gateway.dispose())
  const binding = await gateway.launch('dsh:route', 'alpha', 'reasoning', 'obsolete')
  const env = claudeEnv(binding.env)
  const post = async () => {
    const response = await fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
      method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY },
      body: JSON.stringify({ model: 'ignored-model', max_tokens: 64,
        output_config: { effort: 'unsupported' }, messages: [{ role: 'user', content: 'Hello' }] }),
    })
    assert.equal(response.status, 200, await response.text())
  }
  assert(binding.effort)
  const providerDefault = binding.effort.currentValue
  assert.deepEqual(binding.effort.options, [{ value: providerDefault, name: 'Default' }, { value: 'default', name: 'Standard' }])
  assert.notEqual(providerDefault, 'default')
  await post()
  assert.throws(() => binding.setEffort('unsupported'), /unavailable/)
  binding.setEffort('default')
  await post()
  binding.setEffort(providerDefault)
  await post()
  binding.setEffort('default')
  await binding.setModel('plain')
  assert.equal(binding.effort, undefined)
  await post()
  assert.deepEqual(requests.map(options => [options.model, Object.hasOwn(options, 'reasoningEffort'), options.reasoningEffort]), [
    ['reasoning', false, undefined], ['reasoning', true, 'default'], ['reasoning', false, undefined], ['plain', false, undefined],
  ])
})

test('an older slow launch cannot replace a newer account binding', {timeout:2000}, async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  t.after(()=>release.resolve())
  const gateway = createDshGateway({llm:{
    listProviders:()=>['slow','new-account'].map(id=>({id,name:id})),
    listModels:async (provider: string)=>[{id:provider,name:provider}],
    async resolveModelInfo(provider: string) {
      if (provider==='slow') {
        started.resolve()
        await release.promise
      }
    },
    async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
      assert.equal(options.provider,'new-account')
      yield {type:'finish',reason:{kind:'stop'}}
    },
  }})
  t.after(()=>gateway.dispose())
  const stale = gateway.launch('dsh:slow','session')
  const rejected = assert.rejects(stale,{name:'AbortError'})
  await started.promise
  const current = await gateway.launch('dsh:new-account','session')
  release.resolve()
  await rejected
  const env = claudeEnv(current.env)
  const response = await fetch(env.ANTHROPIC_BASE_URL+'/v1/messages',{
    method:'POST',headers:{'x-api-key':env.ANTHROPIC_API_KEY},
    body:JSON.stringify({max_tokens:32,messages:[{role:'user',content:'Hello'}]}),
  })
  assert.equal(response.status,200,await response.text())
})

test('late vision metadata advertises only the image types accepted by the attachment store', { timeout: 2000 }, async t => {
  const visionInfo = Promise.withResolvers<{ inputModalities: ('text' | 'image')[] }>()
  const changed = Promise.withResolvers<{ sessionId: string; catalogChanged: boolean }>()
  let attachments: { imageLimits: { mediaTypes: string[] } } | undefined = {imageLimits:{mediaTypes:['image/png','image/svg+xml']}}
  const gateway = createDshGateway({
    get attachments() { return attachments },
    llm: {
      listProviders: () => [{id:'route',name:'Local'}],
      async listModels() { return [{id:'text',name:'Text'},{id:'vision',name:'Vision'}] },
      async resolveModelInfo(_provider: string,model: string) { return model==='vision' ? visionInfo.promise : {inputModalities:['text']} },
    },
  }, (sessionId,catalogChanged) => changed.resolve({sessionId,catalogChanged}))
  t.after(() => gateway.dispose())
  const binding = await gateway.launch('dsh:route','session')
  assert.deepEqual(binding.imageMimeTypes,[])
  await binding.setModel('vision')
  assert.deepEqual(binding.imageMimeTypes,[])
  visionInfo.resolve({inputModalities:['text','image']})
  assert.deepEqual(await changed.promise,{sessionId:'session',catalogChanged:false})
  assert.equal(binding.effort,undefined)
  assert.deepEqual(binding.imageMimeTypes,['image/png'])
  attachments = undefined
  assert.deepEqual(binding.imageMimeTypes,[])
})

test('selecting a provider shares bounded model prefetch across sessions and model changes', { timeout: 2000 }, async t => {
  const lookups: string[] = []
  const pending = Promise.withResolvers<void>()
  const changed = Promise.withResolvers<string>()
  let active = 0
  let peak = 0
  const models = ['working', 'stall-1', 'stall-2', 'stall-3', 'stall-4', 'broken', 'plain', 'queued']
  const gateway = createDshGateway({ llm: {
    listProviders: () => [{ id: 'route', name: 'Local' }],
    async listModels() { return models.map(id => ({ id, name: id })) },
    async resolveModelInfo(_provider: string, model: string) {
      lookups.push(model)
      peak = Math.max(peak, ++active)
      try {
        if (model.startsWith('stall-')) await pending.promise
        if (model === 'broken') throw new Error('No capabilities available')
        if (model === 'working' || model === 'queued') return { reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
      } finally {
        active--
      }
    },
  } }, changed.resolve)
  t.after(() => gateway.dispose())
  await gateway.refresh()
  assert.deepEqual(lookups, [])

  const [first, second] = await Promise.all([
    gateway.launch('dsh:route', 'first', 'working'),
    gateway.launch('dsh:route', 'second', 'working'),
  ])
  assert.equal(active, 4)
  assert.equal(peak, 4)
  assert.deepEqual(lookups, models.slice(0, 5))
  assert.deepEqual(effortValues(first), ['default', 'high'])

  await first.setModel('queued')
  assert.equal(first.model, 'queued')
  assert.equal(first.effort, undefined)
  assert.deepEqual(lookups, models.slice(0, 5))
  pending.resolve()
  assert.equal(await changed.promise, 'first')
  assert.deepEqual(effortValues(first), ['default', 'high'])
  await first.setModel('broken')
  assert.equal(first.effort, undefined)
  await first.setModel('plain')
  assert.equal(first.effort, undefined)
  await first.setModel('working')
  await second.setModel('plain')
  await second.setModel('working')
  assert.deepEqual(lookups, [...models.slice(0, 5), 'queued', 'broken', 'plain'])
})

test('provider settings reload live model choices and replace obsolete effort in existing bindings', { timeout: 2000 }, async t => {
  let modelLists = 0
  let version = 0
  const lookups: [number, string][] = []
  type Listener = (...args: unknown[]) => void
  const listeners = new Map<string, Listener>()
  function emit(event: string, ...args: unknown[]) {
    const listener = listeners.get(event)
    assert(listener)
    listener(...args)
  }
  const changed = Promise.withResolvers<void>()
  const notices: string[] = []
  const requests: string[] = []
  const gateway = createDshGateway({
    on(event, listener) {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    llm: {
      listProviders: () => [{ id: 'route', name: 'Local' }],
      listConfigurableProviders: () => [{ provider: 'route', settingsNs: 'provider-settings' }],
      async listModels() {
        modelLists++
        return [{ id: 'first', name: version ? 'Renamed' : 'First' },
          version ? { id: 'added', name: 'Added' } : { id: 'removed', name: 'Removed' }]
      },
      async resolveModelInfo(_provider: string, model: string) {
        lookups.push([version, model])
        if (model === 'first') return { reasoning: { defaultEffort: version ? 'medium' : 'low',
          efforts: version ? [{ id: 'medium', name: 'Medium' }] : [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }
      },
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        requests.push(options.model)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }, (sessionId: string) => {
    notices.push(sessionId)
    if (notices.length === 2) changed.resolve()
  })
  t.after(() => gateway.dispose())
  const first = await gateway.launch('dsh:route', 'first', 'first', 'high')
  const removed = await gateway.launch('dsh:route', 'removed', 'removed')
  assert.equal(first.reasoningEffort, 'high')
  emit('settings/document-updated', 'unrelated-settings', 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(modelLists, 1)

  version = 1
  emit('settings/document-updated', 'provider-settings', 1)
  emit('llm/adapters-updated')
  await changed.promise
  assert.deepEqual(notices.sort(), ['first', 'removed'])
  assert.equal(modelLists, 2)
  assert.deepEqual(first.models, [{ id: 'first', name: 'Renamed', routeMode:'converted' }, { id: 'added', name: 'Added', routeMode:'converted' }])
  assert.equal(first.reasoningEffort, undefined)
  assert.deepEqual(first.effort, { currentValue: 'medium', options: [{ value: 'medium', name: 'Medium' }] })
  await assert.rejects(first.setModel('removed'), /unavailable/)
  await first.setModel('added')
  assert.equal(first.effort, undefined)
  const env = claudeEnv(removed.env)
  const post = () => fetch(env.ANTHROPIC_BASE_URL + '/v1/messages', {
    method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY },
    body: JSON.stringify({ model: 'removed', max_tokens: 64, messages: [{ role: 'user', content: 'Hello' }] }),
  })
  const response = await post()
  assert.equal(response.status, 404, await response.text())
  assert.deepEqual(requests, [])
  assert.equal(removed.model, 'removed')
  assert.deepEqual(removed.models, first.models)
  await removed.setModel('added')
  assert.equal((await post()).status, 200)
  assert.deepEqual(requests, ['added'])
  assert.deepEqual(lookups, [[0, 'first'], [0, 'removed'], [1, 'first'], [1, 'added']])
})

test('a timed-out capability lookup can retry when the provider is selected again', { timeout: 2000 }, async t => {
  const lookupStarted = Promise.withResolvers<AbortSignal>()
  let attempts = 0
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const gateway = createDshGateway({ llm: {
    listProviders: () => [{ id: 'route', name: 'Local' }],
    async listModels() { return [{ id: 'model', name: 'Model' }] },
    async resolveModelInfo(_provider: string, _model: string, signal: AbortSignal) {
      if (++attempts !== 1) return { reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }
      lookupStarted.resolve(signal)
      await new Promise(() => {})
    },
  } })
  t.after(() => gateway.dispose())

  const first = gateway.launch('dsh:route', 'first')
  const abandoned = await lookupStarted.promise
  t.mock.timers.tick(3000)
  assert.equal((await first).effort, undefined)
  assert.equal(abandoned.aborted, true)

  const [second, third] = await Promise.all([
    gateway.launch('dsh:route', 'second'),
    gateway.launch('dsh:route', 'third'),
  ])
  assert.equal(attempts, 2)
  assert.deepEqual(effortValues(second), ['default', 'low'])
  assert.deepEqual(third.effort, second.effort)
})
