import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createDshGateway } from '../server/dsh-gateway.mjs'

test('resetting routes permits a fresh warm while the old credential read is pending', {timeout: 5000}, async t => {
  const oldRead = Promise.withResolvers<void>()
  const releaseOld = Promise.withResolvers<void>()
  const freshProbe = Promise.withResolvers<void>()
  let staleProbes = 0
  const server = createServer((req, res) => {
    if (req.headers['x-api-key'] === 'previous-fixture') staleProbes++
    else if (req.headers['x-api-key'] === 'current-fixture') freshProbe.resolve()
    res.writeHead(200, {'content-type':'application/json'}).end('{"input_tokens":1}')
  })
  await new Promise<void>((resolve, reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const provider = 'fixture', model = 'fixture-model', settingsNs = 'fixture-pi'
  const models = [{id:model, name:model}]
  let reads = 0
  const gateway = createDshGateway({
    llm: {listProviders:()=>[{id:provider, name:provider}], listModels:async()=>models,
      listConfigurableProviders:()=>[{provider,settingsNs,settingsPath:['providers',provider]}]},
    loader:{entries:()=>[{options:{id:settingsNs,name:'@deepseek-ai/dsh-llm-pi-ai'},fiber:{config:{providers:{
      [provider]:{api:'openai-completions',baseURL:`http://127.0.0.1:${address.port}`,apiKeyEnv:'FIXTURE',models},
    }}}}]},
    credentials:{async resolve() {
      if (++reads > 1) return {value:'current-fixture'}
      oldRead.resolve()
      await releaseOld.promise
      return {value:'previous-fixture'}
    }},
  }, undefined, undefined, undefined, undefined)
  t.after(() => { gateway.dispose(); releaseOld.resolve(); server.closeAllConnections(); server.close() })
  await gateway.refresh()
  gateway.warm('claude','dsh:fixture',model)
  await oldRead.promise
  gateway.invalidateRoutes('claude',provider)
  gateway.warm('claude','dsh:fixture',model)
  await setImmediate()
  assert.equal(reads, 2, 'a stale authorization must not reserve the warm slot')
  await freshProbe.promise
  releaseOld.resolve()
  const until = Date.now() + 2000
  while (gateway.profiles('claude')[0]?.models[0]?.routeMode !== 'direct' && Date.now() < until) await setImmediate()
  assert.equal(gateway.profiles('claude')[0]?.models[0]?.routeMode, 'direct')
  assert.equal(staleProbes, 0)
})
