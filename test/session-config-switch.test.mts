import assert from 'node:assert/strict'
import { mkdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fixture, last } from './session-account-fixture.mts'
import { savedSession } from './session-db-fixture.mts'

async function conversation(t: TestContext) {
  const profiles = ['modes','two'].map(id=>({id, name:id, kind:'env', env:{ACCOUNT:id,ANTHROPIC_API_KEY:'fixture'}}))
  const f = await fixture(t, {claude:{list:profiles}})
  const {call,dir,store,engine} = f
  const root = join(dir,'native-home','.claude')
  await mkdir(root,{recursive:true})
  await writeFile(join(root,'settings.json'),'{}')
  const form = {action:'save',skills:[],mcpServers:[]}
  await call('POST','/session-configs',{...form,name:'Review'})
  const [{id:a},{id:b}] = (await call('POST','/session-configs',{...form,name:'Build'})).data.configs
  const {data:created} = await call('POST','/sessions',{engine:'claude',cwd:dir,profileId:'modes'})
  const path = '/sessions/'+created.id, remoteId = engine.starts[0].id
  const change = (configId:string)=>call('POST',path+'/config',{configId})
  assert.equal(created.canSwitchConfig,false)
  assert.equal((await change(a)).status,409)
  for (const [id,value] of [['model','common'],['permission-policy','plan']]) {
    assert.equal((await call('POST',path+'/configure',{id,value})).status,200)
  }
  assert.equal((await call('POST',path+'/prompt',{text:'first'})).status,202)
  assert.equal((await change(a)).status,409)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const {data:before} = await call('GET',path)
  engine.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:2,messages:before.messages})
  const readStored = () => savedSession(store,created.id)
  return {...f,path,change,readStored,before,remoteId,a,b,form}
}

test('changing only the configuration resumes the same native conversation, options and source', async t=>{
  const {call,path,change,engine,before,remoteId,a,b,readStored,mount} = await conversation(t)
  assert.equal(before.canSwitchConfig,true)
  assert.equal((await call('POST',path+'/config',{configId:a,profileId:'two'})).status,400)
  assert.equal((await change('missing')).status,409)
  assert.equal((await change('default')).status,200)
  assert.equal(engine.closes.length,0)
  for (const configId of [a,b,'default',a]) {
    const {status,data} = await change(configId)
    assert.equal(status,200,data.error)
    assert.equal(data.configId,configId)
    assert.equal(data.id,before.id)
    assert.equal(data.cwd,before.cwd)
    assert.equal(data.account.id,'modes')
    assert.deepEqual(data.messages,before.messages)
    assert.deepEqual(data.options,before.options)
    const launch = last(engine.starts)
    assert.equal(launch.resumeId,remoteId)
    assert.equal(launch.env.ACCOUNT,'modes')
    assert.equal(Boolean(launch.env.CLAUDE_CONFIG_DIR),configId!=='default')
    assert.equal(JSON.parse(readStored()).remoteId,remoteId)
  }
  await mount()
  assert.equal((await call('GET',path)).data.configId,a)
  assert.equal((await call('POST',path+'/prompt',{text:'again'})).status,202)
  assert.equal(last(engine.starts).resumeId,remoteId)
  assert.ok(last(engine.starts).env.CLAUDE_CONFIG_DIR)
  assert.deepEqual(last(engine.promptOptions),['common','plan'])
  last(engine.turns).resolve({stopReason:'end_turn'})
})

test('a pending configuration change protects both configurations, the account and the writer',async t=>{
  const {call,path,change,engine,a,b,form} = await conversation(t)
  assert.equal((await change(a)).status,200)
  const closing = engine.delayClose()
  const switching = change(b)
  try {
    for (let n=0;n<100 && engine.closes.length<2;n++) await setImmediate()
    assert.equal(engine.closes.length,2)
    const {data} = await call('GET',path)
    assert.equal(data.configId,a)
    assert.equal(data.canSwitchConfig,false)
    assert.equal(data.account.canSwitch,false)
    for (const id of [a,b]) {
      assert.equal((await call('POST','/session-configs',{...form,id,name:'Edit'})).data.code,'config_active')
      assert.equal((await call('POST','/session-configs',{action:'delete',id})).data.code,'config_in_use')
    }
    assert.equal((await change('default')).status,409)
    assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,409)
    assert.equal((await call('POST',path+'/prompt',{text:'race'})).status,409)
    assert.equal((await call('DELETE',path,{confirmId:data.id})).status,409)
    assert.equal((await call('POST',path+'/archive',{archived:true})).status,409)
  } finally { closing.resolve(); await switching }
  assert.equal((await switching).status,200)
  assert.equal((await call('POST','/session-configs',{action:'delete',id:a})).status,200)
})

test('a missing history or wrong resume ID cannot commit a configuration or replace the old history',async t=>{
  const {call,path,change,engine,a,b,readStored,remoteId} = await conversation(t)
  const entry = engine.imports.pop()!
  assert.equal((await change(a)).status,409)
  assert.equal(engine.closes.length,0)
  engine.imports.push(entry)
  assert.equal((await change(a)).status,200)
  const original = readStored()
  engine.failNext()
  assert.equal((await change(b)).status,409)
  await assert.rejects(realpath(last(engine.starts).env.CLAUDE_CONFIG_DIR),{code:'ENOENT'})
  assert.equal(readStored(),original)
  assert.equal((await call('GET',path)).data.configId,a)
  assert.equal((await call('POST','/session-configs',{action:'delete',id:b})).status,200)
  assert.equal((await call('POST',path+'/prompt',{text:'retry'})).status,202)
  assert.equal(last(engine.starts).resumeId,remoteId)
  assert.ok(last(engine.starts).env.CLAUDE_CONFIG_DIR)
  last(engine.turns).resolve({stopReason:'end_turn'})
})

test('the configuration lock covers native history verification and rejects a running native writer',async t=>{
  const {engine,call,path,change,a,b} = await conversation(t)
  const checking=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
  const list=engine.engine.history.list
  t.mock.method(engine.engine.history,'list',async (options:{remoteId?:string})=>{
    if (options.remoteId) {
      checking.resolve()
      await release.promise
    }
    return list().map(entry=>({...entry,status:'running'}))
  })
  const switching=change(a)
  try {
    await checking.promise
    assert.equal((await call('POST','/session-configs',{action:'delete',id:a})).data.code,'config_in_use')
    assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,409)
    assert.equal((await change(b)).status,409)
  } finally { release.resolve() }
  assert.equal((await switching).status,409)
  assert.deepEqual(engine.closes,[])
})

for (const finishEarly of [false,true]) test(`native wake during config verification wins even if it finishes ${finishEarly?'before':'after'} verification`,async t=>{
  const {engine,call,path,change,a,readStored} = await conversation(t)
  const checking=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
  const list=engine.engine.history.list
  t.mock.method(engine.engine.history,'list',async (options:{remoteId?:string})=>{
    if (options.remoteId) { checking.resolve(); await release.promise }
    return list()
  })
  const switching=change(a)
  await checking.promise
  const resume=last(engine.continuations)
  const wake=Promise.withResolvers<{stopReason:string}>()
  try {
    assert.equal(resume(wake.promise),true)
    last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'resumed'}}})
    if (finishEarly) { wake.resolve({stopReason:'end_turn'}); await setImmediate() }
  } finally { release.resolve(); await switching }
  assert.equal((await switching).status,409)
  assert.deepEqual(engine.closes,[])
  assert.equal((await call('GET',path)).data.busy,!finishEarly)
  wake.resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal(JSON.parse(readStored()).messages.at(-1).text,'resumed')
  assert.equal((await change(a)).status,200)
  assert.equal(resume(Promise.resolve({stopReason:'end_turn'})),false)
})

test('a candidate that ignores the saved permission mode is closed and never committed',async t=>{
  const {engine,call,path,change,a,readStored,mount} = await conversation(t)
  const start=engine.engine.start
  engine.engine.start=async options=>{
    const candidate=await start(options)
    const configure=candidate.configure
    candidate.configure=(id,value)=>configure(id,id==='permission-policy'?'ignored':value)
    return candidate
  }
  await mount()
  const original=readStored()
  const failed=await change(a)
  assert.equal(failed.status,409)
  assert.equal(failed.data.code,'config_options_changed')
  assert.equal(readStored(),original)
  assert.deepEqual(engine.closes,['modes','modes'])
  assert.equal((await call('GET',path)).data.configId,'default')
})

test('a source disabled while closing the old CLI cannot launch a candidate',async t=>{
  const {engine,call,path,change,a} = await conversation(t)
  const closing=engine.delayClose()
  const switching=change(a)
  try {
    for (let n=0;n<100 && !engine.closes.length;n++) await setImmediate()
    assert.equal(engine.closes.length,1)
    const result=await call('POST','/engines/claude/profiles',{action:'setDisabled',profileId:'modes',disabled:true})
    assert.equal(result.status,200)
  } finally { closing.resolve() }
  assert.equal((await switching).data.code,'config_source_changed')
  assert.equal(engine.starts.length,1)
  const {data}=await call('GET',path)
  assert.equal(data.configId,'default')
  assert.equal(data.account.id,'modes')
  assert.equal(data.canSwitchConfig,false)
})

test('a missing skill does not force a fallback or prevent explicit recovery to native default',async t=>{
  const {dir,call,path,change,engine,remoteId,mount} = await conversation(t)
  const skill=join(dir,'native-home','.claude','skills','audit')
  await mkdir(skill,{recursive:true})
  const file=join(skill,'SKILL.md')
  await writeFile(file,'fixture')
  const saved=await call('POST','/session-configs',{action:'save',name:'Audit',skills:['audit'],mcpServers:[]})
  const {id}=last(saved.data.configs)
  assert.equal((await change(id)).status,200)
  await mount()
  await unlink(file)
  assert.equal((await call('POST',path+'/prompt',{text:'do not fall back'})).status,409)
  assert.equal((await call('GET',path)).data.configId,id)
  const recovered=await change('default')
  assert.equal(recovered.status,200,recovered.data.error)
  assert.equal(recovered.data.configId,'default')
  assert.equal(last(engine.starts).resumeId,remoteId)
  assert.equal(last(engine.starts).env.CLAUDE_CONFIG_DIR,undefined)
})
