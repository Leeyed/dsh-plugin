import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { configuredDshNativeRoutes } from '../server/dsh-native-catalog.mjs'
import { nativeDshRoute } from '../server/dsh-native-selection.mjs'

const provider = 'fixture-catalog'
const adapterPackage = '@deepseek-ai/dsh-llm-pi-ai'
const adapterSettings = 'fixture-pi'

type CatalogOptions = { providerId?: string; declaresApiKey?: boolean; adapterPresent?: boolean; packageService?: boolean; modelExport?: string }
async function catalogContext(t: TestContext, profile: Record<string, unknown>, {
  providerId = provider, declaresApiKey = true, adapterPresent = true, packageService = true, modelExport,
}: CatalogOptions = {}) {
  const dir = await mkdtemp(join(tmpdir(),'direct-chat model-catalog-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const adapterDir = join(dir,'node_modules',adapterPackage)
  const adapterManifest = join(adapterDir,'package.json')
  const piPackage = '@earendil-works/pi-ai'
  const piDir = join(adapterDir,'node_modules',piPackage)
  const manifestPath = join(piDir,'package.json')
  const manifest = {name:piPackage,exports:{'./providers/all':{import:'./catalog.cjs'}}}
  const baseUrl = pathToFileURL(join(dir,'cordis.yml')).href
  const models = [
    {id:'messages',api:'anthropic-messages',baseUrl:'https://messages.example/native',thinkingLevelMap:{max:'max-native'},compat:{supportsStrictTools:true},
      headers:{'x-project':'catalog','x-model':'messages'}},
    {id:'responses',api:'openai-responses',baseUrl:'https://responses.example/v2'},
    {id:'chat',api:'openai-completions',baseUrl:'https://chat.example/v1'},
    {id:'private',api:'openai-codex-responses',baseUrl:'https://private.example/api'},
    {id:'own-auth',api:'anthropic-messages',baseUrl:'https://messages.example/native',headers:{Authorization:'fixture-header'}},
    {id:'own-transport',api:'openai-responses',baseUrl:'https://responses.example/v2',headers:{Host:'example.invalid'}},
    {id:'unselected',api:'openai-responses',baseUrl:'https://responses.example/v2'},
  ]
  await mkdir(piDir,{recursive:true})
  await writeFile(adapterManifest,JSON.stringify({name:adapterPackage}))
  await writeFile(manifestPath,JSON.stringify(manifest))
  await writeFile(join(piDir,'catalog.cjs'),[
    modelExport ?? `exports.getBuiltinModels = provider => provider === ${JSON.stringify(providerId)} ? ${JSON.stringify(models)} : [];`,
    `exports.builtinProviders = () => [{id:${JSON.stringify(providerId)},baseUrl:'https://provider.example',auth:{${declaresApiKey ? 'apiKey:{}' : 'oauth:{}'}}}];`,
  ].join('\n'))
  return {
    loader:{entries:()=>[{
      options:{id:adapterSettings,name:adapterPackage},parent:{tree:{ctx:{baseUrl}}},
      fiber:{effectiveConfig:{providers:{get:()=>({[providerId]:profile})}}},
    }]},
    pluginPackages:packageService ? {packageOf(name: string,from: string) {
      if (name===adapterPackage) {
        assert.equal(from,baseUrl)
        return adapterPresent ? {manifestPath:adapterManifest} : undefined
      }
      assert.equal(name,piPackage)
      assert.equal(from,pathToFileURL(adapterManifest).href)
      return {manifestPath,manifest}
    }} : undefined,
    llm:{
      listProviders:()=>[{id:providerId}],
      listConfigurableProviders:()=>[{provider:providerId,settingsNs:adapterSettings,settingsPath:['providers',providerId],declared:false}],
    },
  }
}

test('a broken optional catalog does not interrupt independent provider routes', async t => {
  for (const [label, modelExport] of [
    ['missing export', ''], ['unavailable models', 'exports.getBuiltinModels = () => { throw new Error("offline") }'],
    ['invalid list', 'exports.getBuiltinModels = () => ({})'], ['invalid item', 'exports.getBuiltinModels = () => [null]'],
  ]) await t.test(label, async t => {
    const ctx = await catalogContext(t, {apiKeyEnv:'FIXTURE'}, {modelExport})
    const official = 'deepseek-official'
    const routes = configuredDshNativeRoutes({ ...ctx,
      llm: { listProviders: () => [...ctx.llm.listProviders(), {id: official}],
        listConfigurableProviders: () => [...ctx.llm.listConfigurableProviders(), { provider: official, settingsNs: 'official', settingsPath: [] }] },
      loader: { entries: () => [...ctx.loader.entries(), { options: { id: 'official', name: '@deepseek-ai/dsh-llm-deepseek-api-key' },
        fiber: {config: {baseURL: 'https://official.example'}} }] },
    })
    assert.equal(routes.has(provider), false)
    assert.equal(nativeDshRoute(routes, 'claude', official, 'fixture')?.baseURL, 'https://official.example')
  })
})

test('installed pi-ai routes resolve each advertised model’s protocol, endpoint and effort', async t => {
  const compat = {chatTemplateKwargs:{},chatTemplateArgs:{}}
  const ctx = await catalogContext(t,{apiKeyEnv:'FIXTURE_PI_KEY',headers:{'X-Project':'fixture'},compat})
  const rows = [{provider,models:['messages','responses','chat','private','own-auth','own-transport'].map(id=>({id}))}]
  const routes = configuredDshNativeRoutes(ctx,undefined,rows)
  const claude = nativeDshRoute(routes,'claude',provider,'messages')
  const codex = nativeDshRoute(routes,'codex',provider,'responses')
  assert.equal(claude?.baseURL,'https://messages.example/native')
  assert.equal(claude?.efforts?.get('messages')?.max,'max-native')
  assert.equal(claude?.ref,'FIXTURE_PI_KEY')
  assert.equal(claude?.headers?.get('x-project'),'fixture')
  assert.equal(claude?.headers?.get('x-model'),'messages')
  assert.equal(codex?.baseURL,'https://responses.example/v2')
  assert.equal(routes.get(provider)?.modelRoutes?.get('chat')?.baseURL,'https://chat.example/v1')
  for (const engine of ['claude','codex']) {
    for (const id of ['chat','private','own-auth','own-transport','unselected']) {
      assert.equal(nativeDshRoute(routes,engine,provider,id),undefined)
    }
  }
  assert.equal(nativeDshRoute(routes,'claude',provider,'responses'),undefined)
  assert.equal(nativeDshRoute(routes,'codex',provider,'messages'),undefined)
})

test('a native Loader without a package service still resolves the adapter’s nested catalog', async t => {
  const ctx = await catalogContext(t,{apiKeyEnv:'FIXTURE_PI_KEY'},{packageService:false})
  const routes = configuredDshNativeRoutes(ctx)
  assert.equal(nativeDshRoute(routes,'claude',provider,'messages')?.baseURL,'https://messages.example/native')
})

test('profile values win over installed defaults while wire-changing model overrides stay converted', async t => {
  const ctx = await catalogContext(t,{
    apiKeyEnv:'FIXTURE_PI_KEY',api:'openai-responses',baseURL:'https://override.example/v1',
    modelOverrides:{
      messages:{contextWindow:1000},
      chat:{compat:{supportsStrictTools:false}},
    },
  })
  const routes = configuredDshNativeRoutes(ctx)
  assert.equal(nativeDshRoute(routes,'codex',provider,'responses')?.baseURL,'https://override.example/v1')
  assert.equal(nativeDshRoute(routes,'codex',provider,'messages')?.baseURL,'https://override.example/v1')
  assert.equal(nativeDshRoute(routes,'codex',provider,'chat'),undefined)
})

test('explicit model declarations narrow the catalog and can disable inherited reasoning mappings', async t => {
  const ctx = await catalogContext(t,{
    apiKeyEnv:'FIXTURE_PI_KEY',models:[{id:'messages',reasoningEfforts:false,compat:{chatTemplateArgs:{}}}],
  })
  const routes = configuredDshNativeRoutes(ctx)
  const messages = nativeDshRoute(routes,'claude',provider,'messages')
  assert.equal(messages?.baseURL,'https://messages.example/native')
  assert.equal(messages?.efforts?.has('messages'),false)
  assert.equal(nativeDshRoute(routes,'codex',provider,'responses'),undefined)
})

test('missing catalog facts, keyless routes and provider-specific transports stay converted', async t => {
  for (const [profile,options] of [
    [{apiKeyEnv:'FIXTURE_PI_KEY'},{adapterPresent:false}],
    [{},{}],
    [{apiKeyEnv:'FIXTURE_PI_KEY',compat:{supportsStrictTools:false}},{}],
    [{apiKeyEnv:'FIXTURE_PI_KEY'},{declaresApiKey:false}],
    [{apiKeyEnv:'FIXTURE_PI_KEY'},{providerId:'github-copilot'}],
    [{apiKeyEnv:'FIXTURE_PI_KEY'},{providerId:'cloudflare-ai-gateway'}],
  ] satisfies [Record<string, unknown>, CatalogOptions][]) {
    const ctx = await catalogContext(t,profile,options)
    const routes = configuredDshNativeRoutes(ctx)
    assert.equal(nativeDshRoute(routes,'claude',options.providerId ?? provider,'messages'),undefined)
    assert.equal(nativeDshRoute(routes,'codex',options.providerId ?? provider,'responses'),undefined)
  }
})

test('opencode and opencode-go derive cross-protocol gateway endpoints with session header and forbidden fallback', async t => {
  for (const gateway of ['opencode', 'opencode-go']) {
    const ctx = await catalogContext(t,{apiKeyEnv:'FIXTURE_PI_KEY'},{providerId:gateway})
    const routes = configuredDshNativeRoutes(ctx)
    const claudeOnResponsesModel = nativeDshRoute(routes,'claude',gateway,'responses')
    assert.equal(claudeOnResponsesModel?.baseURL,'https://messages.example/native')
    assert.equal(claudeOnResponsesModel?.protocol,'anthropic-messages')
    assert.equal(claudeOnResponsesModel?.sessionHeader,'x-opencode-session')
    assert.equal(claudeOnResponsesModel?.fallbackOnForbidden,true)
    assert.equal(claudeOnResponsesModel?.lazyFallback,true)

    const codexOnMessagesModel = nativeDshRoute(routes,'codex',gateway,'messages')
    assert.equal(codexOnMessagesModel?.baseURL,'https://responses.example/v2')
    assert.equal(codexOnMessagesModel?.protocol,'openai-responses')
    assert.equal(codexOnMessagesModel?.sessionHeader,'x-opencode-session')
    assert.equal(codexOnMessagesModel?.fallbackOnForbidden,true)
    assert.equal(codexOnMessagesModel?.lazyFallback,true)
  }
})
