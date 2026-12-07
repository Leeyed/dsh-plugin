import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'

const cli = String.raw`#!/usr/bin/env node
import { appendFileSync, createReadStream, existsSync, writeSync } from 'node:fs'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
if (args.includes('--version')) {
  console.log('2.1.200 (Claude Code)')
  process.exit(0)
}
if (args.join(' ') === 'auth status') {
  console.log(JSON.stringify({ loggedIn: true }))
  process.exit(0)
}
const resume = args.find(arg => arg.startsWith('--resume='))
const id = (args.find(arg => arg.startsWith('--session-id=')) ?? resume).split('=')[1]
const pin = args.find(arg => arg.startsWith('--model='))?.slice('--model='.length)
if (pin && (process.env.ANTHROPIC_MODEL !== pin || !process.env.ANTHROPIC_API_KEY ||
    !process.env.ANTHROPIC_BASE_URL?.startsWith('http://127.0.0.1:'))) process.exit(1)
appendFileSync('launches.jsonl', JSON.stringify({ id, resumed: Boolean(resume), pin }) + '\n')

let model = pin ?? 'default'
const send = frame => writeSync(1, JSON.stringify(frame) + '\n')
const lines = createInterface({ input: createReadStream(null, { fd: 0 }) })
lines.on('line', async line => {
  const request = JSON.parse(line)
  if (request.type === 'control_request') {
    let response = {}
    if (request.request.subtype === 'initialize') response = {
      models: [{ value: 'default', displayName: 'Default' }, { value: 'sonnet', displayName: 'Sonnet', supportsEffort: true }],
      commands: [{ name: 'model' }, { name: 'effort' }, { name: 'compact' }],
    }
    if (pin && request.request.subtype === 'apply_flag_settings') process.exit(2)
    if (request.request.subtype === 'set_model') {
      model = request.request.model
      if (pin) {
        send({ type: 'control_response', response: { subtype: 'error', request_id: request.request_id, error: 'Rejected model' } })
        return
      }
    }
    send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } })
  } else if (request.type === 'user') {
    const finish = async () => {
      if (!pin) return send({ type: 'result', subtype: 'success', session_id: id, result: model + ' reply' })
      const response = await fetch(process.env.ANTHROPIC_BASE_URL + '/v1/messages', {
        method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY },
        body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: request.message.content }] }),
      })
      const reply = (await response.json()).content.map(item => item.text).join('')
      send({ type: 'result', subtype: 'success', session_id: id, result: model + ' CLI / ' + reply })
    }
    if (JSON.stringify(request.message.content).includes('hold turn')) {
      const timer = setInterval(() => {
        if (!existsSync('release-turn')) return
        clearInterval(timer)
        finish()
      }, 10)
    } else await finish()
  }
})
`

test('Claude dsh model and effort selection stay within a provider and survive resume, fork, and parallel sessions', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'direct-chat-claude-dsh-'))
  const store = join(directory, 'direct-chat')
  const originalEnv = { DSH_HOME: process.env.DSH_HOME, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  process.env.DSH_HOME = directory
  process.env.PATH = directory + delimiter + originalEnv.PATH
  process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
  let dispose
  t.after(async () => {
    await dispose?.()
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(directory, { recursive: true, force: true })
  })
  await mkdir(store)
  const defaultOptions = { model: 'sonnet', thought_level: 'low' }
  await writeFile(join(store,'profiles.json'), JSON.stringify({ claude: { defaultOptions } }))
  await writeFile(join(directory, 'claude'), cli, { mode: 0o700 })
  const { apply } = await import(`../index.mjs?claude-dsh=${directory}`)
  let handler
  const listeners = new Map()
  const models = [{ id:'fixture-model',name:'Fixture model' }, { id:'other:model',name:'Other model' },
    { id:'rejected-model',name:'Rejected model' }, { id:'plain-model',name:'Plain model' },
    { id:'late-model',name:'Late model' }]
  const high = { id:'high',name:'High',description:'Use more reasoning' }
  const reasoning = {
    'fixture-model': { defaultEffort:'off', efforts:[{ id:'off',name:'Off' }, high] },
    'other:model': { defaultEffort:'medium', efforts:[{ id:'medium',name:'Medium' }, high] },
    'late-model': { defaultEffort:'off', efforts:[{ id:'off',name:'Off' }, high] },
  }
  const lateModel = Promise.withResolvers()
  let holdModel = model => model==='late-model' ? lateModel.promise : undefined
  const imageModels = new Set(['plain-model','late-model'])
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/33sAAAAASUVORK5CYII='
  const imageRef = {attachmentId:'fixture-image',mediaType:'image/png',bytes:68,width:1,height:1}
  const admittedImages = []
  let upstreamContent
  const routes = []
  async function mount(includeProvider) {
    await dispose?.()
    apply({
      effect(fn) { dispose = fn() },
      on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event) },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { register(route) { handler = route.handler; return () => {} } },
      attachments: {
        imageLimits: { mediaTypes:['image/png','image/webp'] },
        async admitPromptContent(parts) {
          admittedImages.push(...parts)
          return parts.map(()=>({type:'image',attachment:imageRef}))
        },
      },
      llm: {
        listProviders: () => includeProvider ? [{ id:'fixture/provider', name:'Fixture' }, { id:'separate',name:'Separate' }] : [],
        async listModels(provider) { return provider==='fixture/provider' ? models : [{ id:'separate-model',name:'Separate model' }] },
        async resolveModelInfo(_provider, model) {
          await holdModel(model)
          return { reasoning:reasoning[model],inputModalities:imageModels.has(model) ? ['text','image'] : ['text'] }
        },
        async *stream({provider,model,reasoningEffort,messages}) {
          routes.push([provider,model,reasoningEffort])
          upstreamContent = messages.at(-1).content
          yield { type:'block-start', index:0, blockType:'text' }
          yield { type:'text-delta', index:0, text:model+' reply' }
          yield { type:'block-end', index:0, block:{type:'text',text:model+' reply'} }
          yield { type:'finish', reason:{kind:'stop'} }
        },
      },
    }, { engines: ['claude'] })
  }
  async function request(method, path, input) {
    const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []), {
      method, url: '/api/direct-chat' + path, headers: { 'content-type': 'application/json' },
    })
    const res = {
      writeHead(status) { this.status = status; this.headersSent = true },
      end(value) { this.data = JSON.parse(value) },
    }
    await handler(req, res)
    return res
  }
  async function events(path) {
    const res = new EventEmitter()
    res.frames = []
    res.writeHead = status => assert.equal(status, 200)
    res.end = () => res.emit('close')
    res.write = chunk => {
      if (chunk.startsWith('data: ')) res.frames.push(JSON.parse(chunk.slice(6)))
    }
    await handler({ method:'GET',url:'/api/direct-chat'+path+'/events',headers:{} }, res)
    return res
  }
  const create = (profileId,dshModel) => request('POST', '/sessions', { engine: 'claude', cwd: directory, profileId,dshModel })
  const modelOption = session => session.options.find(option => option.id === 'model')
  const effortOption = session => session.options.find(option => option.category === 'thought_level')
  const setEffort = (path, value) => request('POST', path+'/configure', { id:'reasoning_effort', value })
  const launched = async () => (await readFile(join(directory,'launches.jsonl'),'utf8')).trim().split('\n').map(row=>JSON.parse(row))
  async function settled(path) {
    for (let i = 0; i < 100; i++) {
      const session = (await request('GET',path)).data
      if (!session.busy) return session
      await setTimeout(10)
    }
    assert.fail('The fixture turn did not finish')
  }

  await mount(true)
  const catalog = (await request('GET','/engines')).data.engines[0]
  const profile = catalog.profiles.find(item=>item.kind==='dsh')
  assert.deepEqual(profile, { id:'dsh:fixture%2Fprovider', name:'dsh · Fixture',
    kind:'dsh', provider:'fixture/provider', models:models.map(model=>({...model,routeMode:'converted'})) })
  assert.equal(catalog.defaultProfileId,'default')
  const native = await create('default')
  assert.equal(native.status,201)
  assert.equal(modelOption(native.data).currentValue,'sonnet')
  assert.equal(effortOption(native.data).currentValue,'default')
  assert.equal(native.data.capabilities.image,true)
  assert.equal((await create(profile.id,'separate-model')).status,400)
  assert.equal((await create(profile.id,{})).status,400)
  assert.equal((await create(profile.id+':unknown')).status,400)
  const chosen = await create(profile.id,models[1].id)
  assert.equal(chosen.status,201,chosen.data.error)
  assert.equal(modelOption(chosen.data).currentValue,models[1].id)
  assert.equal(effortOption(chosen.data).currentValue,'medium')
  const chosenPath = '/sessions/'+chosen.data.id
  assert.equal((await setEffort(chosenPath,'high')).status,200)
  const plain = await request('POST',chosenPath+'/configure',{id:'model',value:'plain-model'})
  assert.equal(plain.status,200)
  assert.equal(effortOption(plain.data),undefined)
  assert.equal(plain.data.capabilities.image,true)
  assert.deepEqual(plain.data.capabilities.imageMimeTypes,['image/png','image/webp'])
  assert.equal((await setEffort(chosenPath,'high')).status,409)

  const bound = await create(profile.id,models[0].id)
  assert.equal(bound.status,201,bound.data.error)
  const path = '/sessions/' + bound.data.id
  assert.equal(bound.data.account.id,profile.id)
  assert.equal(bound.data.account.label,profile.name)
  assert.equal(bound.data.capabilities.image,false)
  assert.deepEqual(modelOption(bound.data).options,models.map(({id,name})=>({ value:id,name,routeMode:'converted' })))
  assert.equal(modelOption(bound.data).currentValue,models[0].id)
  assert.deepEqual(effortOption(bound.data), { id:'reasoning_effort', name:'Reasoning effort', category:'thought_level',
    type:'select', currentValue:'off', options:[{ value:'off',name:'Off' }, { value:high.id,name:high.name,description:high.description }] })
  const commands = bound.data.updates.find(item=>item.update?.sessionUpdate==='available_commands_update')?.update.availableCommands
  assert.deepEqual(commands?.map(command=>command.name),['compact'])
  assert.equal((await request('POST',path+'/configure',{id:'model',value:'separate-model'})).status,409)
  assert.equal((await request('POST',path+'/configure',{id:'model',value:models[0].id})).status,200)
  assert.equal((await request('GET',path+'/usage')).data.reason,'noSubscriptionQuota')
  assert.equal((await setEffort(path,'low')).status,409)
  const stream = await events(path)
  assert.equal(stream.frames.shift().type,'snapshot')
  const explicitEffort = await setEffort(path,'high')
  assert.equal(explicitEffort.status,200,explicitEffort.data.error)
  assert.equal(effortOption(explicitEffort.data).currentValue,'high')
  assert.deepEqual(stream.frames.splice(0),[{ type:'options',data:explicitEffort.data.options }])

  assert.equal((await request('POST',path+'/prompt',{text:'hold turn'})).status,202)
  const running = (await request('GET',path)).data
  assert.equal(running.busy,true)
  assert.equal(typeof running.runStartedAt,'number')
  assert.equal((await request('POST',path+'/configure',{id:'model',value:models[1].id})).status,409)
  assert.equal((await setEffort(path,'off')).status,409)
  assert.equal((await request('POST',path+'/account',{profileId:'default'})).status,409)
  await writeFile(join(directory,'release-turn'),'')
  const first = await settled(path)
  assert.deepEqual(first.messages.map(message=>message.text),['hold turn','fixture-model CLI / fixture-model reply'])
  assert.equal(first.account.canSwitch,true)
  assert(first.account.choices.some(choice=>choice.id==='dsh:separate'))
  stream.frames.length=0
  const late = await request('POST',path+'/configure',{id:'model',value:'late-model'})
  assert.equal(late.status,200,late.data.error)
  assert.equal(modelOption(late.data).currentValue,'late-model')
  assert.equal(effortOption(late.data),undefined)
  assert.equal(late.data.capabilities.image,false)
  assert.deepEqual(stream.frames.splice(0),[{type:'options',data:late.data.options}])
  lateModel.resolve()
  for (let i=0; i<100 && !stream.frames.length; i++) await setTimeout(10)
  assert.deepEqual(stream.frames.map(frame=>frame.type),['options','capabilities'])
  const [metadata, media] = stream.frames.splice(0)
  assert.equal(effortOption({options:metadata.data}).currentValue,'off')
  assert.deepEqual(media.data.imageMimeTypes,['image/png','image/webp'])
  const imagePrompt = await request('POST',path+'/prompt',{text:'',attachments:[
    {type:'image',mimeType:'image/png',data:png,name:'fixture.png'},
  ]})
  assert.equal(imagePrompt.status,202,imagePrompt.data.error)
  assert.equal((await settled(path)).messages.at(-1).text,'fixture-model CLI / late-model reply')
  const sentImages=(await settled(path)).messages.findLast(message=>message.role==='user')
  assert.deepEqual(sentImages.dshRoutes,[{provider:'fixture/provider',model:'late-model',routeMode:'converted'}])
  assert.equal(admittedImages[0].type,'image')
  assert.equal(admittedImages[0].data,png)
  assert.deepEqual(upstreamContent,[{type:'image',attachment:imageRef}])
  stream.frames.length=0
  const changed = await request('POST',path+'/configure',{id:'model',value:models[1].id})
  assert.equal(changed.status,200,changed.data.error)
  assert.equal(modelOption(changed.data).currentValue,models[1].id)
  assert.equal(effortOption(changed.data).currentValue,'high')
  assert.equal(changed.data.account.id,profile.id)
  assert.equal(changed.data.capabilities.image,false)
  assert.deepEqual(stream.frames.splice(0),[{type:'options',data:changed.data.options},{type:'capabilities',data:changed.data.capabilities}])
  assert.equal((await request('POST',path+'/prompt',{text:'',attachments:[
    {type:'image',mimeType:'image/png',data:'AAAA',name:'fixture.png'},
  ]})).status,400)
  stream.emit('close')
  assert.equal((await request('POST',path+'/prompt',{text:'after switch'})).status,202)
  assert.equal((await settled(path)).messages.at(-1).text,'fixture-model CLI / other:model reply')
  assert.equal((await setEffort(path,'high')).status,200)
  const saved = JSON.parse(await readFile(join(store,bound.data.id+'.json'),'utf8'))
  assert.equal(saved.profileId,profile.id)
  assert.equal(saved.dshModel,models[1].id)
  assert.equal(saved.dshReasoningEffort,'high')
  assert.deepEqual(JSON.parse(await readFile(join(store,'profiles.json'),'utf8')).claude.defaultOptions,defaultOptions)
  const [nativeLaunch,chosenLaunch,firstLaunch] = await launched()
  assert.equal(nativeLaunch.pin,undefined)
  assert.equal(chosenLaunch.pin,models[1].id)
  assert.equal(firstLaunch.pin,models[0].id)
  assert.equal(firstLaunch.resumed,false)
  assert.equal((await launched()).length,3)

  // Recreate the earlier on-disk profile shape with encoded provider and model IDs.
  const legacy = { ...saved, profileId:profile.id+':'+encodeURIComponent(models[1].id),
    dshProfileName:profile.name+' / '+models[1].name }
  delete legacy.dshModel
  modelOption(legacy).options = [{ value:models[1].id,name:models[1].id }]
  await writeFile(join(store,bound.data.id+'.json'),JSON.stringify(legacy))

  await mount(true)
  const restored = (await request('GET',path)).data
  assert.equal(restored.account.label,profile.name)
  assert.equal(restored.account.id,profile.id)
  assert.equal(modelOption(restored).currentValue,models[1].id)
  assert.deepEqual(modelOption(restored).options,models.map(({id,name})=>({ value:id,name,routeMode:'converted' })))
  assert.equal(effortOption(restored).currentValue,'high')
  const loading = Promise.withResolvers()
  const metadataStarted = Promise.withResolvers()
  holdModel = model => {
    if (model!==models[1].id) return
    metadataStarted.resolve()
    return loading.promise
  }
  const opening = setEffort(path,'high')
  await metadataStarted.promise
  const disconnected = await events(path)
  disconnected.emit('close')
  const duringOpen = await events(path)
  const [initial] = duringOpen.frames.splice(0)
  assert.equal(initial.type,'snapshot')
  assert.equal(initial.data.busy,false)
  assert.equal(initial.data.runStartedAt,undefined)
  assert.equal(initial.data.account.canSwitch,true)
  assert.equal((await setEffort(path,'medium')).status,409)
  assert.equal((await request('POST',path+'/prompt',{text:'too soon'})).status,409)
  assert.equal((await request('POST',path+'/account',{profileId:'default'})).status,409)
  loading.resolve()
  assert.equal((await opening).status,200)
  assert.deepEqual(disconnected.frames.map(frame=>frame.type),['snapshot'])
  assert.equal(effortOption(duringOpen.frames.at(-1).data).currentValue,'high')
  assert.equal(duringOpen.frames.at(-1).type,'snapshot')
  duringOpen.emit('close')
  assert.equal((await request('POST',path+'/prompt',{text:'second turn'})).status,202)
  assert.equal((await settled(path)).messages.at(-1).text,'other:model CLI / other:model reply')
  assert.deepEqual((await launched()).at(-1),{...firstLaunch,pin:models[1].id,resumed:true})

  const transcriptDirectory = join(process.env.CLAUDE_CONFIG_DIR,'projects',directory.replace(/[^A-Za-z0-9-]/g,'-'))
  await mkdir(transcriptDirectory,{recursive:true})
  const parentUuid = randomUUID()
  const transcript = [
    { type:'user',sessionId:firstLaunch.id,uuid:parentUuid,parentUuid:null,cwd:directory,message:{content:'hold turn'} },
    { type:'assistant',sessionId:firstLaunch.id,uuid:randomUUID(),parentUuid,message:{content:'fixture-model reply'} },
  ]
  await writeFile(join(transcriptDirectory,firstLaunch.id+'.jsonl'),transcript.map(item=>JSON.stringify(item)).join('\n')+'\n')
  const fork = await request('POST',path+'/fork',{})
  assert.equal(fork.status,201,fork.data.error)
  const forked = (await request('GET','/sessions/'+fork.data.id)).data
  assert.equal(forked.account.id,profile.id)
  const forkLaunch = (await launched()).at(-1)
  assert.equal(modelOption(forked).currentValue,models[1].id)
  assert.equal(effortOption(forked).currentValue,'high')
  assert.equal(forkLaunch.pin,models[1].id)
  assert.notEqual(forkLaunch.id,firstLaunch.id)

  const parallel = await request('POST',path+'/parallel',{tasks:['parallel turn']})
  assert.equal(parallel.status,202)
  const child = await settled('/sessions/'+parallel.data.agents.find(agent=>agent.kind==='parallel').sessionId)
  assert.equal(child.account.id,profile.id)
  assert.equal(effortOption(child).currentValue,'high')
  assert.equal(child.messages.at(-1).text,'other:model CLI / other:model reply')

  const external = await request('POST',path+'/configure',{id:'model',value:'rejected-model'})
  assert.equal(external.status,200,external.data.error)
  assert.equal(modelOption(external.data).currentValue,'rejected-model')
  assert.equal(JSON.parse(await readFile(join(store,bound.data.id+'.json'),'utf8')).dshModel,'rejected-model')
  assert.equal((await request('POST',path+'/prompt',{text:'use external model'})).status,202)
  assert.equal((await settled(path)).messages.at(-1).text,'other:model CLI / rejected-model reply')
  assert.deepEqual(routes,[['fixture/provider','fixture-model','high'], ['fixture/provider','late-model',undefined],
    ...Array.from({length:3},()=>['fixture/provider','other:model','high']), ['fixture/provider','rejected-model',undefined]])

  const switchTo = async profileId => {
    const result = await request('POST',path+'/account',{profileId})
    assert.equal(result.status,200,result.data.error)
    assert.equal(result.data.account.id,profileId)
    assert.equal(result.data.id,bound.data.id)
    const last = (await launched()).at(-1)
    assert.equal(last.id,firstLaunch.id)
    assert.equal(last.resumed,true)
    return result.data
  }
  const switched = await switchTo('dsh:separate')
  assert.equal(modelOption(switched).currentValue,'separate-model')
  assert.equal(effortOption(switched),undefined)
  assert.equal((await request('POST',path+'/prompt',{text:'after account switch'})).status,202)
  const next = await settled(path)
  assert.deepEqual(next.messages.slice(0,first.messages.length),first.messages)
  assert.deepEqual(routes.at(-1),['separate','separate-model',undefined])
  await switchTo('default')
  const returned = await switchTo(profile.id)
  assert.equal(modelOption(returned).currentValue,'rejected-model')
  reasoning['rejected-model'] = { defaultEffort:'adaptive', efforts:[{ id:'adaptive', name:'Adaptive' }] }
  listeners.get('llm/adapters-updated')()
  let afterSettings
  for (let i=0; i<100; i++) {
    afterSettings = (await request('GET',path)).data
    if (effortOption(afterSettings)?.currentValue==='adaptive') break
    await setTimeout(10)
  }
  assert.equal(effortOption(afterSettings).currentValue,'adaptive')
  assert.equal(modelOption(afterSettings).currentValue,'rejected-model')

  await mount(false)
  const missing = (await request('GET',path)).data
  assert.equal(missing.account.label,profile.name)
  assert.equal(missing.account.canSwitch,true)
  assert(missing.account.choices.some(choice=>choice.id==='default'))
  const unavailable = await request('POST',path+'/prompt',{text:'third turn'})
  assert.equal(unavailable.status,409)
  assert.match(unavailable.data.error,/selected dsh model is unavailable/i)
  assert.equal((await launched()).length,9)
  const rescued = await request('POST',path+'/account',{profileId:'default'})
  assert.equal(rescued.status,200,rescued.data.error)
  assert.equal(rescued.data.account.id,'default')
})
