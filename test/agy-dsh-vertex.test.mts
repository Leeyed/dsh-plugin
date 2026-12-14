import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { test } from 'node:test'
import { createDshGateway } from '../server/dsh-gateway.mjs'
import { applyExplicitDshRoutes } from '../server/dsh-explicit-routes.mjs'
import { configuredDshNativeRoutes } from '../server/dsh-native-catalog.mjs'
import { nativeDshProbeRoute, nativeDshRoute } from '../server/dsh-native-selection.mjs'

const provider = 'vertex-fixture'
const profileId = 'dsh:' + provider
const settingsNs = 'pi-fixture'
const carbon = 'gemini-4-carbon'
const argon = 'gemini-4-argon'
const flash = 'publishers/google/models/gemini-2.5-flash-lite'
const other = 'publishers/third-party/models/gemini-2.5-flash'
const generationModels = [carbon,argon,flash]
const rejectedModels = [other,'projects/tenant/locations/eu/endpoints/123','gemini-2.5-flash-live','gemini-embedding-001']
const models = [...generationModels,...rejectedModels].map(id=>({id,name:id}))
const key = 'vertex-fixture-key'
const contents = [{role:'user',parts:[{text:'Refine the tests'}]}]
const sse = 'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"OK","thoughtSignature":"Zml4dHVyZQ=="}]},"finishReason":"STOP"}]}\n\n'

type Conversion = [string, string | undefined]
function context(config: Record<string, unknown>, resolve?: (ref: string) => Promise<{value: string} | undefined>, conversions: Conversion[] = []) {
  return {
    loader:{entries:()=>[{
      options:{id:settingsNs,name:'@deepseek-ai/dsh-llm-pi-ai'},
      fiber:{config:{providers:{[provider]:{api:'google-vertex',models,...config}}}},
    }]},
    credentials:resolve ? {resolve} : undefined,
    llm:{
      listProviders:()=>[{id:provider,name:'Vertex'}],listModels:async()=>models,
      listConfigurableProviders:()=>[{provider,settingsNs,settingsPath:['providers',provider]}],
      resolveModelInfo:async()=>({reasoning:{defaultEffort:'low',efforts:[{id:'low',name:'Low'},
        {id:'minimal',name:'Minimal'},{id:'medium',name:'Medium'}]}}),
      async *stream(options: {model: string; reasoningEffort?: string}) {
        conversions.push([options.model,options.reasoningEffort])
        yield {type:'finish',reason:{kind:'stop'}} as const
      },
    },
  }
}

test('Vertex requires an explicit credential reference and admits publisher Gemini generation models', () => {
  const baseURL = 'https://aiplatform.us.rep.googleapis.com'
  const routes = configuredDshNativeRoutes(context({apiKeyEnv:'VERTEX_FIXTURE_KEY',baseURL}))
  for (const model of generationModels) {
    assert.equal(nativeDshRoute(routes,'agy',provider,model)?.baseURL,baseURL)
    for (const engine of ['claude','codex']) {
      assert.equal(nativeDshRoute(routes,engine,provider,model),undefined)
      assert.equal(nativeDshProbeRoute(routes,engine,provider,model),undefined)
    }
  }
  for (const id of rejectedModels) assert.equal(nativeDshRoute(routes,'agy',provider,id),undefined)
  for (const config of [{baseURL},{apiKeyEnv:'VERTEX_FIXTURE_KEY'},
    {baseURL:baseURL+'?key=fixture',apiKeyEnv:'VERTEX_FIXTURE_KEY'}]) {
    assert.equal(configuredDshNativeRoutes(context(config)).has(provider),false)
  }
  const explicit = {provider,protocol:'google-generative-ai',baseURL:baseURL+'/operator/v1beta',models:[argon]}
  applyExplicitDshRoutes(routes,[explicit])
  assert.equal(nativeDshRoute(routes,'agy',provider,argon)?.protocol,explicit.protocol)
  assert.equal(nativeDshRoute(routes,'agy',provider,argon)?.baseURL,explicit.baseURL)
  assert.equal(nativeDshRoute(routes,'agy',provider,argon)?.requiresVertexApiKey,true)
  assert.equal(nativeDshRoute(routes,'agy',provider,carbon)?.baseURL,baseURL)
})

for (const basePath of ['', '/edge/v1beta1']) {
  test(`AGY Vertex uses SDK Express wire paths for ${basePath || 'the provider origin'}`, async t=>{
    const upstream: {url?: string; headers: IncomingHttpHeaders; body: unknown}[] = []
    const conversions: Conversion[] = []
    const server = createServer(async (req,res)=>{
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk)
      upstream.push({url:req.url,headers:req.headers,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))})
      if (req.url?.includes('streamGenerateContent')) res.writeHead(200,{'content-type':'text/event-stream'}).end(sse)
      else res.writeHead(429,{'content-type':'application/json'}).end('{"error":{"message":"exceeded fixture quota"}}')
    })
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
    t.after(()=>{server.closeAllConnections();server.close()})
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const baseURL = `http://127.0.0.1:${address.port}${basePath}`
    const expected = (basePath || '/v1') + '/publishers/google/models/'
    let current: string | undefined | (() => string) = key
    const ctx = context({apiKeyEnv:'VERTEX_FIXTURE_KEY',baseURL,headers:{'x-project':'vertex-fixture'}},async ref=>{
      assert.equal(ref,'VERTEX_FIXTURE_KEY')
      const value = typeof current==='function' ? current() : current
      return value===undefined ? undefined : {value}
    },conversions)
    let forced = false
    const gateway = createDshGateway(ctx, undefined, undefined, undefined, () => forced ? {mode:'direct', baseUrl:baseURL} : undefined)
    t.after(()=>gateway.dispose())
    const selectedModel = basePath ? argon : carbon
    const bridge = await gateway.launch(profileId,'vertex',selectedModel,undefined,undefined,'agy',undefined)
    assert.deepEqual(bridge.models.map(({routeMode}: {routeMode:string})=>routeMode),['direct','direct','direct',...rejectedModels.map(()=> 'converted')])
    assert.equal(upstream.length,0)
    const env = bridge.env
    assert.ok('GOOGLE_GEMINI_BASE_URL' in env && typeof env.GOOGLE_GEMINI_BASE_URL === 'string' && typeof env.GEMINI_API_KEY === 'string')
    const post = (method: string,query: string,body: object={contents}) => fetch(`${env.GOOGLE_GEMINI_BASE_URL}/v1beta/models/cli-alias:${method}${query}`, {
      method:'POST',headers:{'content-type':'application/json','x-goog-api-key':env.GEMINI_API_KEY,
        authorization:'Bearer untrusted-client-header'},body:JSON.stringify(body),
    })

    const body = {contents,generationConfig:{thinkingConfig:{thinkingLevel:'LOW'}}}
    const stream = await post('streamGenerateContent','?alt=sse&key=untrusted-query',body)
    assert.equal(stream.status,200)
    assert.equal(await stream.text(),sse)
    assert.equal(upstream[0].url,expected+selectedModel+':streamGenerateContent?alt=sse')
    assert.deepEqual(upstream[0].body,body)

    bridge.setEffort('medium')
    const unsupportedReasoning = await post('generateContent','')
    assert.equal(unsupportedReasoning.status,200,await unsupportedReasoning.text())
    assert.deepEqual(conversions,[[selectedModel,'medium']])

    await bridge.setModel(flash)
    bridge.setEffort('minimal')
    const flashBody = {contents,generationConfig:{temperature:0,thinkingConfig:{thinkingLevel:'HIGH'}}}
    const quota = await post('generateContent','?prettyPrint=false',flashBody)
    assert.equal(quota.status,429)
    assert.deepEqual(await quota.json(),{error:{message:'exceeded fixture quota'}})
    assert.equal(upstream[1].url,expected+'gemini-2.5-flash-lite:generateContent?prettyPrint=false')
    assert.deepEqual(upstream[1].body,{...flashBody,generationConfig:{temperature:0,thinkingConfig:{thinkingBudget:128,includeThoughts:true}}})
    for (const {headers} of upstream) {
      assert.equal(headers['x-goog-api-key'],key)
      assert.equal(headers['x-project'],'vertex-fixture')
      assert.equal(headers.authorization,undefined)
    }

    for (const placeholder of ['gcp-vertex-credentials','<service-account>','auth_tokens/real-time-only',undefined]) {
      current = placeholder
      const conversion = await post('generateContent','')
      assert.equal(conversion.status,200,await conversion.text())
      assert.deepEqual(conversions.at(-1),[flash,'minimal'])
    }
    let resolves = 0
    current = () => ++resolves===1 ? key : 'gcp-vertex-credentials'
    const changed = await post('generateContent','')
    assert.equal(changed.status,409,await changed.text())
    assert.equal(upstream.length,2)
    assert.equal(conversions.length,5)

    forced = true
    current = 'gcp-vertex-credentials'
    const withheld = await post('generateContent','')
    assert.equal(withheld.status,200,await withheld.text())
    assert.equal(upstream.length,2)
    assert.equal(conversions.length,6)
    current = key
    const direct = await post('streamGenerateContent','?alt=sse')
    assert.equal(direct.status,200)
    assert.equal(await direct.text(),sse)
    assert.equal(upstream.length,3)
    assert.equal(upstream[2].headers['x-goog-api-key'],key)
  })
}
