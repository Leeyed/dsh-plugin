import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyExplicitDshRoutes } from '../server/dsh-explicit-routes.mjs'
import { configuredDshNativeRoutes } from '../server/dsh-native-catalog.mjs'
import { nativeDshRoute } from '../server/dsh-native-selection.mjs'

const provider = 'pi-provider'
const settingsNs = 'pi-configured'

function routesFor(overrides: Record<string, unknown> = {}) {
  const profile = {
    api:'anthropic-messages', baseURL:'https://api.example/anthropic', apiKeyEnv:'PI_KEY_REF',
    headers:{'X-Project':'native-project'}, reasoning:'high',
    models:[
      {id:'allowed',reasoningEfforts:{high:'native-high'}},{id:'other'},{id:'default'},
      {id:'overridden',compat:{supportsAdditionalTools:false}},
    ],
    ...overrides,
  }
  const ctx = {
    llm:{listProviders:()=>[{id:provider}],listConfigurableProviders:()=>[{provider,settingsNs,settingsPath:['providers',provider]}]},
    loader:{entries:()=>[{options:{id:settingsNs,name:'@deepseek-ai/dsh-llm-pi-ai'},fiber:{config:{providers:{[provider]:profile}}}}]},
  }
  return configuredDshNativeRoutes(ctx)
}

function requiredRoute(routes: ReturnType<typeof routesFor>, engine: string, model: string) {
  const route = nativeDshRoute(routes,engine,provider,model)
  assert.ok(route)
  return route
}

test('explicit same-origin endpoints share validated pi settings and respect model compatibility', () => {
  const routes = routesFor()
  const messages = {provider,protocol:'anthropic-messages',baseURL:'https://API.example:443/messages-base/'}
  const responses = {provider,protocol:'openai-responses',baseURL:'https://api.example/responses-base/v1',models:['allowed','overridden']}
  assert.equal(applyExplicitDshRoutes(routes,[messages,responses]),routes)

  const claude = requiredRoute(routes,'claude','other')
  const codex = requiredRoute(routes,'codex','allowed')
  assert.equal(claude.baseURL,'https://api.example/messages-base')
  assert.equal(codex.baseURL,'https://api.example/responses-base/v1')
  for (const route of [claude,codex]) {
    assert.equal(route.ref,'PI_KEY_REF')
    assert(route.headers instanceof Headers)
    assert.equal(route.headers.get('x-project'),'native-project')
    assert.equal(route.efforts?.get('allowed')?.high,'native-high')
    assert.equal(route.reasoning,'high')
  }
  assert.equal(nativeDshRoute(routes,'codex',provider,'other'),undefined)
  assert.equal(nativeDshRoute(routes,'codex',provider,'overridden'),undefined)
  assert.equal(nativeDshRoute(routes,'claude',provider,'overridden'),undefined)
  assert.equal(nativeDshRoute(routes,'agy',provider,'allowed'),undefined)
})

test('explicit endpoints require safe URLs, validated pi settings, and a supported protocol', () => {
  const entry = {provider,protocol:'openai-responses',baseURL:'https://api.example/v1'}
  const routes = routesFor()
  routes.set('deepseek-official',{kind:'official',baseURL:'https://api.example/anthropic'})
  applyExplicitDshRoutes(routes,[
    null,
    {...entry,provider:'missing-provider'},
    {...entry,provider:'deepseek-official'},
    {...entry,protocol:'openai-completions'},
    {...entry,models:null},
    {...entry,models:[42]},
    ...[
      '/relative', 'http://api.example/v1','https://api.example:8443/v1','https://other.example/v1',
      'https://user:password@api.example/v1','https://api.example/v1?query=1','https://api.example/v1#fragment',
      'https://api.example/v1?','https://api.example/v1#',
    ].map(baseURL=>({...entry,baseURL})),
  ])
  for (const id of [provider,'deepseek-official']) {
    const route = routes.get(id)
    assert.ok(route)
    assert.equal(route.explicitRoutes,undefined)
  }
  assert.equal(requiredRoute(routes,'claude','allowed').baseURL,'https://api.example/anthropic')

  for (const settings of [{apiKeyEnv:undefined},{compat:{supportsAdditionalTools:false}},{headers:{authorization:'fixture'}}]) {
    assert.equal(applyExplicitDshRoutes(routesFor(settings),[entry]).has(provider),false)
  }
})

test('explicit endpoints are limited to models whose catalog routes share the endpoint origin', () => {
  const routes = routesFor({models:[]})
  const configured = routes.get(provider)
  assert.ok(configured)
  const {baseURL,...route} = configured
  assert.equal(baseURL,'https://api.example/anthropic')
  routes.set(provider,{
    ...route, modelRoutes:new Map([
      ['allowed',{...route,baseURL,headers:new Headers({'x-project':'catalog-model-project'})}],
      ['same-origin',{...route,baseURL:'https://api.example/other-base'}],
      ['other-origin',{...route,baseURL:'https://other.example/messages'}],
    ]),
  })
  applyExplicitDshRoutes(routes,[
    {provider,protocol:'anthropic-messages',baseURL:'https://api.example/native-messages'},
    {provider,protocol:'openai-responses',baseURL:'https://api.example/v1',models:['allowed','other-origin','unknown']},
  ])
  assert.equal(requiredRoute(routes,'claude','same-origin').baseURL,'https://api.example/native-messages')
  assert.equal(requiredRoute(routes,'claude','other-origin').baseURL,'https://other.example/messages')
  const codex = requiredRoute(routes,'codex','allowed')
  assert.equal(codex.baseURL,'https://api.example/v1')
  assert(codex.headers instanceof Headers)
  assert.equal(codex.headers.get('x-project'),'catalog-model-project')
  for (const model of ['other-origin','same-origin','unknown']) {
    assert.equal(nativeDshRoute(routes,'codex',provider,model),undefined)
  }
})

test('a later endpoint for the same protocol takes precedence only for models it matches', () => {
  const routes = routesFor()
  const defaults = {provider,protocol:'openai-responses',baseURL:'https://api.example/v1'}
  applyExplicitDshRoutes(routes,[
    defaults,
    {...defaults,baseURL:'https://api.example/v2',models:['allowed','other']},
    {...defaults,baseURL:'https://api.example/v3',models:['other']},
  ])
  assert.equal(requiredRoute(routes,'codex','allowed').baseURL,'https://api.example/v2')
  assert.equal(requiredRoute(routes,'codex','other').baseURL,'https://api.example/v3')
  assert.equal(requiredRoute(routes,'codex','default').baseURL,'https://api.example/v1')
})

test('an operator can bind a second HTTPS endpoint to the exact configured credential origin', () => {
  const entry = {provider,protocol:'openai-responses',baseURL:'https://responses.example/v2',models:['allowed']}
  for (const source of [undefined,'https://typo.example','https://api.example/path','http://api.example']) {
    const routes = routesFor()
    applyExplicitDshRoutes(routes,[{...entry,credentialOrigin:source}])
    assert.equal(nativeDshRoute(routes,'codex',provider,'allowed'),undefined)
  }
  const routes = routesFor()
  const binding = {...entry,credentialOrigin:'https://api.example'}
  applyExplicitDshRoutes(routes,[{...binding,baseURL:'http://127.0.0.1/v2'}])
  assert.equal(nativeDshRoute(routes,'codex',provider,'allowed'),undefined)
  applyExplicitDshRoutes(routes,[binding])
  const allowed = requiredRoute(routes,'codex','allowed')
  assert.equal(allowed.baseURL,entry.baseURL)
  assert.equal(allowed.ref,'PI_KEY_REF')
  assert.equal(nativeDshRoute(routes,'codex',provider,'other'),undefined)
})

test('an unsupported authStyle creates no override and supported styles survive route selection', () => {
  const entry = {provider,protocol:'anthropic-messages',baseURL:'https://api.example/override'}
  const routes = routesFor()
  applyExplicitDshRoutes(routes,[{...entry,authStyle:'basic'}])
  const configured = routes.get(provider)
  assert.ok(configured)
  assert.equal(configured.explicitRoutes,undefined)
  assert.equal(requiredRoute(routes,'claude','allowed').baseURL,'https://api.example/anthropic')

  for (const authStyle of ['bearer','x-api-key']) {
    applyExplicitDshRoutes(routes,[{...entry,authStyle}])
    const selected = requiredRoute(routes,'claude','allowed')
    assert.equal(selected.baseURL,entry.baseURL)
    assert.equal(selected.authStyle,authStyle)
  }
})
