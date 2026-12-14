import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, IncomingMessage, request, type Server, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm/types'
import { createDshGateway } from '../server/dsh-gateway.mjs'

const modelIds = ['fixture/model', 'conversion-only']
const provider = 'fixture-gateway'
const settingsNs = 'fixture-pi'
const profileId = 'dsh:' + provider

type Gateway = ReturnType<typeof createDshGateway>
type Bridge = Awaited<ReturnType<Gateway['launch']>>
type Dispatch = Parameters<NonNullable<Parameters<typeof createDshGateway>[2]>>[1]
type RecordedRequest = { path: string; headers: IncomingMessage['headers']; body: unknown }
type Send = (status: number, value: unknown) => void
type Respond = (req: IncomingMessage, body: unknown, send: Send, res: ServerResponse) => void | Promise<void>

async function listen(upstream: Server) {
  await new Promise<void>((resolve, reject) => upstream.once('error', reject).listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  assert(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

function requestModel(body: unknown) {
  return body && typeof body === 'object' && 'model' in body ? body.model : undefined
}

async function fixture(t: TestContext, respond: Respond, policy?: Parameters<typeof createDshGateway>[4],
  resolveClient?: Parameters<typeof createDshGateway>[5]) {
  const requests: RecordedRequest[] = [], dispatches: Dispatch[] = []
  const conversions: string[] = [], credentialReads: string[] = []
  const dispatched = Promise.withResolvers<void>()
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body: unknown = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    assert(typeof req.url === 'string')
    requests.push({path:req.url,headers:req.headers,body})
    const send: Send = (status,value) => res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(value))
    await respond(req,body,send,res)
  })
  const origin = await listen(upstream)
  let basePath = '/edge/v1'
  const events = new Map<string, (value?: unknown) => void>()
  function emit(event: string, value?: unknown) {
    const listener = events.get(event)
    assert(listener)
    listener(value)
  }
  const models = modelIds.map(id=>({id,name:id}))
  let key: string | Promise<string> = 'fixture-host-key'
  const context: Parameters<typeof createDshGateway>[0] = {
    on(event,listener) { events.set(event,listener) },
    loader:{entries:()=>[{
      options:{id:settingsNs,name:'@deepseek-ai/dsh-llm-pi-ai'},
      fiber:{config:{providers:{[provider]:{
        api:'openai-completions',baseURL:origin+basePath,apiKeyEnv:'FIXTURE_REF',headers:{'x-tenant':'fixture-tenant'},models,
      }}}},
    }]},
    credentials:{async resolve(ref) {
      credentialReads.push(ref)
      assert.equal(ref,'FIXTURE_REF')
      return {value:await key}
    }},
    llm:{
      listProviders:()=>[{id:provider,name:provider}],
      listConfigurableProviders:()=>[{provider,settingsNs,settingsPath:['providers',provider]}],
      listModels:async()=>models,
      async *stream(options) {
        conversions.push(options.model)
        yield {type:'finish',reason:{kind:'stop'}}
      },
    },
  }
  const gateway = createDshGateway(context,undefined,(_session,route)=>{
    dispatches.push(route)
    dispatched.resolve()
  },undefined,policy,resolveClient)
  t.after(()=>{gateway.dispose();upstream.closeAllConnections();upstream.close()})
  return {gateway,requests,dispatches,dispatched:dispatched.promise,conversions,credentialReads,emit,
    setKey:(value: string | Promise<string>)=>{key=value},setBasePath:(path: string)=>{basePath=path}}
}

const modes = (rows: Bridge['models']) => rows.map(row=>row.routeMode)
const probeRequests = (requests: RecordedRequest[]) => requests.filter(request=>request.path.endsWith('_tokens'))
const messageBody = JSON.stringify({model:'cli-alias',max_tokens:30,messages:[{role:'user',content:'Real request'}]})

function waitForMode(bridge: Bridge, index: number, mode: Bridge['models'][number]['routeMode']) {
  return waitFor(() => bridge.models[index].routeMode===mode)
}

async function waitFor(condition: () => boolean) {
  for (let attempt=0; attempt<200; attempt++) {
    if (condition()) return
    await new Promise(resolve=>setTimeout(resolve,10))
  }
  assert.fail('The expected route state did not become available')
}

function slowMessages(bridge: Bridge) {
  assert('ANTHROPIC_BASE_URL' in bridge.env && 'ANTHROPIC_API_KEY' in bridge.env)
  const req = request(bridge.env.ANTHROPIC_BASE_URL+'/v1/messages',{
    method:'POST',headers:{'x-api-key':bridge.env.ANTHROPIC_API_KEY,'content-type':'application/json'},
  })
  req.flushHeaders()
  return {req,response:once(req,'response').then(async ([res]: unknown[])=>{
    assert(res instanceof IncomingMessage)
    const chunks: Buffer[] = []
    for await (const chunk of res) chunks.push(chunk)
    return {status:res.statusCode,body:Buffer.concat(chunks).toString()}
  })}
}

async function messages(bridge: Bridge) {
  assert('ANTHROPIC_BASE_URL' in bridge.env && 'ANTHROPIC_API_KEY' in bridge.env)
  const response = await fetch(bridge.env.ANTHROPIC_BASE_URL+'/v1/messages',{
    method:'POST',headers:{'x-api-key':bridge.env.ANTHROPIC_API_KEY,'content-type':'application/json'},
    body:messageBody,
  })
  await response.text()
  return response.status
}

test('an untrusted saved direct URL blocks launch, warm and existing sessions without reading credentials', async t => {
  let blocked = false
  const {gateway,requests,credentialReads,conversions,dispatches} = await fixture(t,()=>assert.fail('unexpected request'),
    ()=>blocked ? {mode:'direct',baseUrl:'https://elsewhere.example/path'} : {mode:'converted'})
  const bridge = await gateway.launch(profileId,'session')
  blocked = true
  gateway.invalidateRoutes('claude',provider)
  gateway.warm('claude',profileId)
  assert.equal(gateway.profiles()[0].routeBlocked,true)
  assert.equal(bridge.models[0].routeBlocked,true)
  await assert.rejects(gateway.launch(profileId,'session'),{status:409})
  await assert.rejects(bridge.setModel(modelIds[1]),{status:409})
  assert.equal(bridge.model,modelIds[0])
  assert.equal(await messages(bridge),409)
  assert.deepEqual({requests,credentialReads,conversions,dispatches},{requests:[],credentialReads:[],conversions:[],dispatches:[]})
  blocked = false
  gateway.invalidateRoutes('claude',provider)
  assert.equal(await messages(bridge),200)
})

test('clients sharing a wire protocol keep independent policies, probe caches and invalidation', async t => {
  let convertFirst = false
  const {gateway,requests} = await fixture(t,(_req,_body,send)=>send(200,{input_tokens:1}),
    id=>id==='first' && convertFirst ? {mode:'converted'} : undefined,
    id=>['first','second'].includes(id) ? {id,wire:'claude',external:true} : undefined)
  assert.equal(gateway.supports('claude'),false)
  await gateway.refresh()
  const mode = (id:string)=>gateway.profiles(id)[0].models[0].routeMode
  gateway.warm('first',profileId)
  await waitFor(()=>mode('first')==='direct')
  assert.equal(mode('second'),'auto')
  const firstPaths = probeRequests(requests).map(req=>req.path).sort()
  assert.ok(firstPaths.length)
  gateway.warm('second',profileId)
  await waitFor(()=>mode('second')==='direct')
  assert.deepEqual(probeRequests(requests).slice(firstPaths.length).map(req=>req.path).sort(),firstPaths)
  convertFirst = true
  gateway.invalidateRoutes('first',provider)
  assert.equal(mode('first'),'converted')
  assert.equal(mode('second'),'direct')
  convertFirst = false
  assert.equal(mode('first'),'auto')
})

test('default model selection shares discovery and updates labels and wire routing per engine', async t => {
  const {gateway,requests,dispatches,conversions} = await fixture(t,(req,body,send)=>{
    if (requestModel(body)===modelIds[0] && req.url==='/edge/anthropic/v1/messages/count_tokens') return send(200,{input_tokens:1})
    if (requestModel(body)===modelIds[0] && req.url==='/edge/v1/responses/input_tokens') return send(200,{object:'response.input_tokens',input_tokens:1})
    if (req.url==='/edge/anthropic/v1/messages') return send(200,{id:'native-message'})
    if (req.url==='/edge/v1/responses') return send(200,{id:'native-response'})
    send(404,{})
  })
  await gateway.refresh()
  assert.deepEqual(modes(gateway.profiles('claude')[0].models),['auto','auto'])
  assert.deepEqual<RecordedRequest[]>(requests,[])
  const [claude] = await Promise.all([gateway.launch(profileId,'claude'),gateway.launch(profileId,'second-claude')])
  assert.equal(claude.model,modelIds[0])
  assert.deepEqual(modes(gateway.profiles('codex')[0].models),['auto','auto'])
  assert.equal(await messages(claude),200)
  assert.deepEqual(modes(claude.models),['direct','auto'])
  assert.equal(requests.filter(item=>item.path==='/edge/anthropic/v1/messages/count_tokens').length,1)
  const codex = await gateway.launch(profileId,'codex',undefined,undefined,undefined,'codex')
  assert('OPENAI_BASE_URL' in codex.env && 'DSH_CODEX_API_KEY' in codex.env)
  const response = await fetch(codex.env.OPENAI_BASE_URL+'/responses',{
    method:'POST',headers:{authorization:'Bearer '+codex.env.DSH_CODEX_API_KEY,'content-type':'application/json'},
    body:JSON.stringify({model:'cli-alias',input:'Real request'}),
  })
  assert.equal(response.status,200)
  await response.text()
  assert.deepEqual(modes(codex.models),['direct','auto'])
  const sent = requests.find(request=>request.path==='/edge/v1/responses')
  assert(sent)
  assert.equal(requestModel(sent.body),modelIds[0])
  assert.equal(sent.headers.authorization,'Bearer fixture-host-key')
  for (const {path,body,headers} of probeRequests(requests)) {
    assert.equal(requestModel(body),modelIds[0])
    assert.equal(headers['x-tenant'],'fixture-tenant')
    if (path.endsWith('/count_tokens')) {
      assert.equal(headers['x-api-key'],'fixture-host-key')
      assert.equal(headers['anthropic-version'],'2023-06-01')
    } else assert.equal(headers.authorization,'Bearer fixture-host-key')
  }
  await claude.setModel(modelIds[1])
  await waitForMode(claude,1,'converted')
  assert.deepEqual(modes(claude.models),['direct','converted'])
  const probeCount = requests.length
  await gateway.refresh()
  assert.equal(await messages(claude),200)
  assert.equal(requests.length,probeCount)
  assert.deepEqual(dispatches.map(item=>item.routeMode),['direct','direct','converted'])
  assert.deepEqual(conversions,[modelIds[1]])
  assert.doesNotMatch(JSON.stringify({profiles:gateway.profiles('claude'),env:claude.env}),/fixture-host-key|fixture-tenant/u)
})

test('route errors and credential rotation invalidate verification before a later dispatch', async t => {
  let mode = 'initial'
  const {gateway,requests,dispatches,setKey} = await fixture(t,(req,_body,send)=>{
    if (req.url==='/edge/anthropic/v1/messages/count_tokens' && mode!=='rotated') return send(200,{input_tokens:1})
    if (req.url==='/edge/v1/messages/count_tokens' && mode==='rotated' && req.headers['x-api-key']==='fixture-key-new') return send(200,{input_tokens:1})
    if (req.url==='/edge/anthropic/v1/messages' && mode!=='rotated') return send(mode==='moved' ? 404 : 200,{})
    if (req.url==='/edge/v1/messages' && mode==='rotated') return send(200,{})
    send(404,{})
  })
  const bridge = await gateway.launch(profileId,'session')
  await waitForMode(bridge,0,'direct')
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  mode = 'moved'
  assert.equal(await messages(bridge),404)
  assert.deepEqual(modes(bridge.models),['auto','auto'])
  assert.equal(requests.filter(request=>request.path==='/edge/anthropic/v1/messages').length,1)
  mode = 'initial'
  // A real request can reverify a route immediately after an upstream failure.
  assert.equal(await messages(bridge),200)
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  assert.equal(requests.filter(request=>request.path==='/edge/anthropic/v1/messages').length,2)
  setKey('fixture-key-new')
  mode = 'rotated'
  assert.equal(await messages(bridge),200)
  const forwarded = requests.at(-1)
  assert(forwarded)
  assert.equal(forwarded.path,'/edge/v1/messages')
  assert.equal(forwarded.headers['x-api-key'],'fixture-key-new')
  assert.equal(requests.filter(request=>request.path==='/edge/anthropic/v1/messages').length,2)
  assert.deepEqual(dispatches.map(item=>item.routeMode),['direct','direct','direct'])
})

test('a configured endpoint change clears existing route labels and redirects later requests', async t => {
  const {gateway,requests,emit,setBasePath} = await fixture(t,(req,_body,send)=>{
    if (/^\/(edge|moved)\/anthropic\/v1\/messages\/count_tokens$/u.test(req.url ?? '')) return send(200,{input_tokens:1})
    if (req.url==='/moved/anthropic/v1/messages') return send(200,{})
    send(404,{})
  })
  const bridge = await gateway.launch(profileId,'session')
  await waitForMode(bridge,0,'direct')
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  setBasePath('/moved/v1')
  emit('settings/document-updated',settingsNs)
  await gateway.refresh()
  assert.deepEqual(modes(bridge.models),['auto','auto'])
  assert.equal(await messages(bridge),200)
  assert.equal(requests.at(-1)?.path,'/moved/anthropic/v1/messages')
  assert.equal(requests.filter(request=>request.path==='/moved/anthropic/v1/messages/count_tokens').length,1)
  assert.deepEqual(modes(bridge.models),['direct','auto'])
})

test('a successful discovery expires and a selected model is verified again', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.now()})
  const {gateway,requests} = await fixture(t,(req,_body,send)=>{
    if (req.url==='/edge/anthropic/v1/messages/count_tokens') return send(200,{input_tokens:1})
    send(404,{})
  })
  const bridge = await gateway.launch(profileId,'session')
  await waitForMode(bridge,0,'direct')
  const probeCount = probeRequests(requests).length
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  t.mock.timers.tick(30*60*1000)
  await gateway.refresh()
  assert.deepEqual(modes(bridge.models),['auto','auto'])
  assert.equal(probeRequests(requests).length,probeCount)
  await bridge.setModel(modelIds[0])
  await waitForMode(bridge,0,'direct')
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  assert.equal(probeRequests(requests).length,2*probeCount)
})

test('a stale direct label clears when the host credential lookup times out', {timeout:7000}, async t => {
  const {gateway,dispatches,setKey} = await fixture(t,(req,_body,send)=>{
    if (req.url==='/edge/anthropic/v1/messages/count_tokens') return send(200,{input_tokens:1})
    send(404,{})
  })
  const bridge = await gateway.launch(profileId,'session')
  await waitForMode(bridge,0,'direct')
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  const stalled = Promise.withResolvers<string>()
  t.after(()=>stalled.resolve('fixture-host-key'))
  setKey(stalled.promise)
  assert.equal(await messages(bridge),200)
  assert.deepEqual(modes(bridge.models),['converted','auto'])
  assert.deepEqual(dispatches.map(item=>item.routeMode),['converted'])
})

test('warm requests are bounded, nonblocking and reused across menu refreshes and foreground routing', {timeout:5000}, async t => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let blocked = true
  const {gateway,requests,credentialReads} = await fixture(t,async(req,body,send)=>{
    if (req.url==='/edge/anthropic/v1/messages') return send(200,{})
    if (req.url==='/edge/anthropic/v1/messages/count_tokens') {
      assert.equal(requestModel(body),modelIds[0])
      started.resolve()
      if (blocked) await release.promise
      return send(200,{input_tokens:1})
    }
    send(404,{})
  })
  t.after(()=>release.resolve())
  await gateway.refresh()
  gateway.warm('claude',profileId)
  await started.promise
  for (let repeat=0; repeat<30; repeat++) gateway.warm('claude',profileId)
  const bridge = await gateway.launch(profileId,'session')
  assert.deepEqual(modes(bridge.models),['auto','auto'])
  assert.equal(credentialReads.length,1)
  const generating = messages(bridge)
  blocked = false
  release.resolve()
  assert.equal(await generating,200)
  assert.deepEqual(modes(bridge.models),['direct','auto'])
  const reads = credentialReads.length
  for (let repeat=0; repeat<30; repeat++) gateway.warm('claude',profileId)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(credentialReads.length,reads)
  assert.equal(requests.filter(request=>request.path==='/edge/anthropic/v1/messages/count_tokens').length,1)
})

test('an unchanged directory refresh preserves a request reading its body and its native response stream', {timeout:5000}, async t => {
  const streamStarted = Promise.withResolvers<void>()
  const streamFinish = Promise.withResolvers<void>()
  t.after(()=>streamFinish.resolve())
  const {gateway,requests,dispatched,emit} = await fixture(t,async(req,_body,send,res)=>{
    if (req.url==='/edge/anthropic/v1/messages/count_tokens') return send(200,{input_tokens:1})
    if (req.url!=='/edge/anthropic/v1/messages') return send(404,{})
    res.writeHead(200,{'content-type':'text/event-stream'}).write('data: first\n\n')
    streamStarted.resolve()
    await streamFinish.promise
    res.end('data: final\n\n')
  })
  const bridge = await gateway.launch(profileId,'session')
  const {req,response} = slowMessages(bridge)
  t.after(()=>{ req.destroy() })
  await dispatched
  emit('llm/adapters-updated')
  emit('settings/document-updated',settingsNs)
  await gateway.refresh()
  req.end(messageBody)
  await streamStarted.promise
  gateway.invalidateRoutes('claude',provider)
  emit('settings/document-updated',settingsNs)
  await gateway.refresh()
  streamFinish.resolve()
  assert.deepEqual(await response,{status:200,body:'data: first\n\ndata: final\n\n'})
  assert.equal(requests.filter(item=>item.path==='/edge/anthropic/v1/messages').length,1)
})

test('changing the selected route during credential resolution blocks stale dispatch only for that source', {timeout:5000}, async t => {
  for (const scope of ['selected', 'other provider', 'other engine']) {
    await t.test(scope, async subtest => {
      let mode: 'direct' | 'converted' = 'direct'
      const {gateway, requests, conversions, credentialReads, setKey} = await fixture(subtest,
        (_req, _body, send) => send(200, {}), () => ({mode}))
      const bridge = await gateway.launch(profileId, 'session')
      const key = Promise.withResolvers<string>()
      setKey(key.promise)
      const pending = messages(bridge)
      try {
        await waitFor(() => credentialReads.length === 1)
        if (scope === 'selected') mode = 'converted'
        gateway.invalidateRoutes(scope === 'other engine' ? 'codex' : 'claude', scope === 'other provider' ? 'other' : provider)
      } finally { key.resolve('fixture-key') }
      assert.equal(await pending, scope === 'selected' ? 409 : 200)
      assert.equal(requests.length, scope === 'selected' ? 0 : 1)
      assert.deepEqual(conversions, [])
      if (scope === 'selected') {
        assert.equal(await messages(bridge), 200)
        assert.equal(requests.length, 0)
        assert.deepEqual(conversions, [modelIds[0]])
      }
    })
  }
})

test('an account replacement or credential rotation during body read blocks the old upstream dispatch', {timeout:5000}, async t => {
  for (const change of ['replacement','rotation','endpoint']) {
    await t.test(change,async subtest=>{
      const {gateway,requests,dispatched,emit,setKey,setBasePath} = await fixture(subtest,(req,_body,send)=>{
        if (req.url==='/edge/anthropic/v1/messages/count_tokens') return send(200,{input_tokens:1})
        return send(404,{})
      })
      const bridge = await gateway.launch(profileId,'session')
      const {req,response} = slowMessages(bridge)
      subtest.after(()=>{ req.destroy() })
      await dispatched
      if (change==='rotation') {
        setKey('fixture-rotated')
        emit('credentials/reference-updated','FIXTURE_REF')
      } else if (change==='replacement') {
        await gateway.launch(profileId,'session',modelIds[1])
      } else {
        setBasePath('/new/v1')
        emit('settings/document-updated',settingsNs)
      }
      req.end(messageBody)
      assert.equal((await response).status,409)
      assert.deepEqual(requests.filter(item=>item.path.endsWith('/v1/messages')),[])
      if (change==='replacement') assert.equal(await messages(bridge),401)
    })
  }
})

test('an unrelated policy change preserves an active discovery and its cached result', {timeout:5000}, async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {gateway,requests,conversions} = await fixture(t,async (req,_body,send)=>{
    if (req.url==='/edge/anthropic/v1/messages/count_tokens') {
      started.resolve()
      await release.promise
      return send(200,{input_tokens:1})
    }
    send(req.url==='/edge/anthropic/v1/messages' ? 200 : 404,{})
  })
  const bridge = await gateway.launch(profileId,'session')
  await started.promise
  gateway.invalidateRoutes('claude', provider + '-other')
  release.resolve()
  await waitForMode(bridge, 0, 'direct')
  const count = probeRequests(requests).length
  gateway.invalidateRoutes('codex', provider)
  assert.equal(bridge.routeMode, 'direct')
  assert.equal(await messages(bridge), 200)
  assert.equal(probeRequests(requests).length, count)
  assert.deepEqual(conversions, [])
})

test('a late miss from the previous policy neither falls back nor poisons the next request', {timeout:5000}, async t => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const {gateway,requests,conversions} = await fixture(t,async (_req,_body,send)=>{
    if (requests.length > 1) return send(200,{})
    started.resolve()
    await release.promise
    send(404,{})
  }, () => ({mode:'direct'}))
  const bridge = await gateway.launch(profileId,'session')
  const pending = messages(bridge)
  await started.promise
  gateway.invalidateRoutes('claude', provider)
  release.resolve()
  assert.equal(await pending, 409)
  assert.equal(await messages(bridge), 200)
  assert.equal(requests.length, 2)
  assert.deepEqual(conversions, [])
})

test('converted policy sends zero probes and origin circuit breaker halts repeated 404 probes across models', async t => {
  const requests: string[] = []
  const conversions: string[] = []
  const upstream = createServer((req, res) => {
    assert(typeof req.url === 'string')
    requests.push(req.url)
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}')
  })
  const origin = await listen(upstream)
  const models = ['m1', 'm2', 'm3'].map(id => ({ id, name: id }))
  let policy: { mode: 'converted' | 'auto' } = { mode: 'converted' }
  const ctx = {
    loader: { entries: () => [{
      options: { id: settingsNs, name: '@deepseek-ai/dsh-llm-pi-ai' },
      fiber: { config: { providers: { [provider]: {
        api: 'openai-completions', baseURL: origin + '/v1', apiKeyEnv: 'FIXTURE_REF', models,
      } } } },
    }] },
    credentials: { resolve: async () => ({ value: 'fixture-key' }) },
    llm: {
      listProviders: () => [{ id: provider, name: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs, settingsPath: ['providers', provider] }],
      listModels: async () => models,
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        conversions.push(options.model)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const gateway = createDshGateway(ctx, undefined, undefined, undefined, () => policy)
  t.after(() => { gateway.dispose(); upstream.closeAllConnections(); upstream.close() })
  const safeBridge = await gateway.launch(profileId, 'safe', 'm1')
  assert.equal(await messages(safeBridge), 200)
  assert.deepEqual<string[]>(requests, [])
  assert.deepEqual(conversions, ['m1'])

  policy = { mode: 'auto' }
  gateway.invalidateRoutes('claude', provider)
  await safeBridge.setModel('m1')
  assert.equal(await messages(safeBridge), 200)
  assert(!requests.some(url => url.includes('openapi.json')))
  await safeBridge.setModel('m2')
  assert.equal(await messages(safeBridge), 200)
  const countAfterTwoMisses = requests.length
  await safeBridge.setModel('m3')
  assert.equal(safeBridge.models[2].routeMode, 'converted')
  assert.equal(await messages(safeBridge), 200)
  assert.equal(requests.length, countAfterTwoMisses)
})

test('direct policy lazily tries the real request and falls back on 404/405/501 without retrying 429', async t => {
  let upstreamStatus = 404
  const upstreamCalls: { url: string | undefined; body: unknown }[] = []
  const conversions: string[] = []
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    upstreamCalls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(upstreamStatus, { 'content-type': 'application/json' }).end('{"error":{"message":"upstream"}}')
  })
  const origin = await listen(upstream)
  const models = ['m1', 'm2'].map(id => ({ id, name: id }))
  const ctx = {
    loader: { entries: () => [{
      options: { id: settingsNs, name: '@deepseek-ai/dsh-llm-pi-ai' },
      fiber: { config: { providers: { [provider]: {
        api: 'openai-completions', baseURL: origin + '/v1', apiKeyEnv: 'FIXTURE_REF', models,
      } } } },
    }] },
    credentials: { resolve: async () => ({ value: 'fixture-key' }) },
    llm: {
      listProviders: () => [{ id: provider, name: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs, settingsPath: ['providers', provider] }],
      listModels: async () => models,
      async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
        conversions.push(options.model)
        yield { type: 'text-delta', index: 0, text: 'fallback ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  type RecordedDispatch = Dispatch & { lastHttpError?: number }
  const dispatches: RecordedDispatch[] = []
  const gateway = createDshGateway(ctx, undefined, (_sid, info) => {
    const entry: RecordedDispatch = { ...info }
    dispatches.push(entry)
    return status => { entry.lastHttpError = status }
  }, undefined, () => ({ mode: 'direct', baseUrl: origin + '/custom' }))
  t.after(() => { gateway.dispose(); upstream.closeAllConnections(); upstream.close() })
  const bridge = await gateway.launch(profileId, 'lazy', 'm1')
  assert.equal(await messages(bridge), 200)
  assert.equal(upstreamCalls.length, 1)
  assert.equal(upstreamCalls[0].url, '/custom/v1/messages')
  assert.deepEqual(conversions, ['m1'])
  assert.equal(bridge.models[0].routeMode, 'converted')
  assert.deepEqual(dispatches, [{ provider, model: 'm1', routeMode: 'converted' }])
  // Cached as converted: second turn does not hit the 404 endpoint again.
  assert.equal(await messages(bridge), 200)
  assert.equal(upstreamCalls.length, 1)

  upstreamStatus = 429
  await bridge.setModel('m2')
  assert.equal(await messages(bridge), 429)
  assert.equal(upstreamCalls.length, 2)
  assert.deepEqual(conversions, ['m1', 'm1'])
  assert.deepEqual(dispatches.at(-1), { provider, model: 'm2', routeMode: 'direct', lastHttpError: 429 })
})

test('direct policy custom baseUrl overrides declared routes and AGY forced direct keeps custom aliases direct', async t => {
  const hits: (string | undefined)[] = []
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, index: 0, finishReason: 'STOP' }],
    }))
  })
  const origin = await listen(upstream)
  const models = [{ id: 'custom-gemini-alias', name: 'Custom Alias' }]
  const ctx = {
    loader: { entries: () => [{
      options: { id: settingsNs, name: '@deepseek-ai/dsh-llm-pi-ai' },
      fiber: { config: { providers: { [provider]: {
        api: 'google-generative-ai', baseURL: origin + '/default/v1beta', apiKeyEnv: 'FIXTURE_REF', models,
      } } } },
    }] },
    credentials: { resolve: async () => ({ value: 'fixture-key' }) },
    llm: {
      listProviders: () => [{ id: provider, name: provider }],
      listConfigurableProviders: () => [{ provider, settingsNs, settingsPath: ['providers', provider] }],
      listModels: async () => models,
      resolveModelInfo: async () => ({ reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }] } }),
      async *stream() { assert.fail('Forced direct AGY route should not fall back to converted') },
    },
  }
  const gateway = createDshGateway(ctx, undefined, undefined, undefined, () => ({ mode: 'direct', baseUrl: origin + '/override/v1beta' }))
  t.after(() => { gateway.dispose(); upstream.closeAllConnections(); upstream.close() })
  const bridge = await gateway.launch(profileId, 'agy-forced', 'custom-gemini-alias', 'high', undefined, 'agy')
  assert.equal(bridge.routeMode, 'direct')
  assert('GOOGLE_GEMINI_BASE_URL' in bridge.env && 'GEMINI_API_KEY' in bridge.env)
  const res = await fetch(bridge.env.GOOGLE_GEMINI_BASE_URL + '/v1beta/models/ignored:generateContent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': bridge.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(hits, ['/override/v1beta/models/custom-gemini-alias:generateContent'])
})
