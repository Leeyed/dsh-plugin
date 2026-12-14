import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, readFile, rename, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { nativeId } from '../server/native-history.mjs'
import { createLiveSession } from '../server/live-session.mjs'
import { createSessionResidency } from '../server/session-residency.mjs'
import { createTranscriptView } from '../server/session-transcript.mjs'
import { fixture, last } from './session-account-fixture.mts'
import { hasSavedSession } from './session-db-fixture.mts'

const idleMs = 10 * 60_000

for (const scenario of ['reader','reopen','unload','replacement','probe failure']) {
  test(`a pending idle check cannot release a session after ${scenario}`, async t => {
    const session = createLiveSession({id:randomUUID(),engine:'fourth',cwd:'/',createdAt:1,updatedAt:2,messages:[]})
    session.importViewOnly = true
    const {record} = session
    const sessions = new Map([[record.id,session]])
    const controller = new AbortController()
    const probe = Promise.withResolvers<void>()
    let attempts = 0, releases = 0, discarded = 0
    const cache = createSessionResidency(sessions,{
      load:() => undefined,residentIds:() => new Map<string,never>().keys(),release:() => false,committed:() => false,
    },createTranscriptView(),() => false,controller.signal,{
      refresh:async () => { if (++attempts === 1) await probe.promise },
      release:() => { releases++; return null },forget:() => { discarded++ },
    })
    t.mock.timers.enable({apis:['setTimeout']})
    cache.scheduleRelease(session)
    t.mock.timers.tick(idleMs)
    assert.equal(attempts,1)
    const gate = Promise.withResolvers<void>()
    const read = () => cache.reading(async load => { await load(record); await gate.promise })
    const pending = scenario === 'reader' || scenario === 'reopen' ? read() : undefined
    if (scenario === 'reopen') { gate.resolve(); await pending }
    if (scenario === 'replacement') sessions.set(record.id,createLiveSession({...record}))
    if (scenario === 'unload') controller.abort()
    if (scenario === 'probe failure') probe.reject(new Error('unavailable'))
    else probe.resolve()
    await setImmediate()
    assert.equal(releases,0)
    assert.equal(discarded,0)
    gate.resolve()
    await pending
    t.mock.timers.tick(idleMs)
    await setImmediate()
    const expected = scenario === 'unload' || scenario === 'replacement' ? 0 : 1
    assert.equal(releases,expected)
    assert.equal(discarded,expected)
  })
}

async function imported(t: TestContext, name = 'codex') {
  const context = await fixture(t,{[name]:{}})
  const {engine,dir,call} = context
  const remoteId = randomUUID(), id = nativeId(name,remoteId), path = `/sessions/${id}`
  engine.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:2,messages:[
    {role:'user',text:'question'}, {role:'assistant',text:'reply',thought:'details'},
  ]})
  await call('GET','/sessions')
  t.mock.timers.enable({apis:['setTimeout']})
  const tick = async (ms = idleMs) => { t.mock.timers.tick(ms); await setImmediate() }
  const view = async () => {
    const {data,status} = await call('GET',path+'?activity=deferred')
    assert.equal(status,200)
    const ref = data.messages[1].activityRef
    assert.ok(ref)
    return ref
  }
  return {...context,id,path,view,tick}
}

test('simultaneous first views share a single import and the same deferred activity', async t => {
  const {engine,view,tick} = await imported(t)
  const read = t.mock.method(engine.engine.history,'messages')
  const refs = await Promise.all([view(),view(),view()])
  assert.equal(read.mock.callCount(),1)
  assert.equal(new Set(refs).size,1)
  await tick()
  await view()
  assert.equal(read.mock.callCount(),2)
})

for (const name of ['codex','claude']) {
  test(`${name}: a preview follows appends and replacements before the index clock advances`, async t => {
    const {engine,dir,call,store} = await fixture(t,{[name]:{}})
    const remoteId = randomUUID(), id = nativeId(name,remoteId)
    const file = join(dir,remoteId+'.jsonl')
    const entry = {remoteId,file,cwd:dir,createdAt:1,updatedAt:2,messages:[]}
    engine.imports.push(entry)
    await writeFile(file,'one')
    const view = () => call('GET',`/sessions/${id}?activity=deferred`)
    const read = t.mock.method(engine.engine.history,'messages',async () => {
      const text = await readFile(file,'utf8')
      return [{role:'assistant',text,thought:'details: '+text}]
    })
    const first = (await view()).data.messages[0].activityRef
    const detail = () => call<{thought:string}>('GET',`/sessions/${id}/activity?index=0&ref=${first}`)
    assert.equal((await view()).data.messages[0].activityRef,first)
    assert.equal(read.mock.callCount(),1)
    await appendFile(file,' two')
    await utimes(file,1000,1000)
    assert.equal((await detail()).data.thought,'details: one')
    const updated = (await view()).data.messages[0]
    assert.equal(updated.text,'one two')
    assert.notEqual(updated.activityRef,first)
    assert.equal((await detail()).status,409)
    await rename(file,file+'.old')
    assert.equal((await view()).data.messages[0].activityRef,updated.activityRef)
    await writeFile(file,'new two')
    await utimes(file,1000,1000)
    assert.equal((await view()).data.messages[0].text,'new two')
    assert.equal(read.mock.callCount(),3)
    assert.equal(hasSavedSession(store,id),false)
    assert.equal(engine.starts.length,0)
  })

  test(`${name}: concurrent first previews cannot reuse a read from an older file version`, async t => {
    const {engine,dir,call} = await fixture(t,{[name]:{}})
    const remoteId = randomUUID(), id = nativeId(name,remoteId)
    const file = join(dir,remoteId+'.jsonl')
    const entry = {remoteId,file,cwd:dir,createdAt:1,updatedAt:2,messages:[]}
    engine.imports.push(entry)
    await writeFile(file,'one')
    const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>()
    const read = t.mock.method(engine.engine.history,'messages',async () => {
      const text = await readFile(file,'utf8')
      if (text === 'one') { started.resolve(); await gate.promise }
      return [{role:'user',text}]
    })
    const view = () => call('GET',`/sessions/${id}`)
    const slow = view()
    await started.promise
    await appendFile(file,' two')
    const fresh = view()
    try {
      await setImmediate()
      assert.equal(read.mock.callCount(),2)
      assert.equal((await fresh).data.messages[0].text,'one two')
    } finally { gate.resolve() }
    assert.equal((await slow).data.messages[0].text,'one two')
    assert.equal((await view()).data.messages[0].text,'one two')
    assert.equal(read.mock.callCount(),2)
  })
}

test('failed concurrent imports are not cached for the next view', async t => {
  const {engine,view,call,path} = await imported(t)
  const read = t.mock.method(engine.engine.history,'messages')
  read.mock.mockImplementationOnce(() => { throw new Error('fixture read failed') })
  const results = await Promise.all([call('GET',path),call('GET',path)])
  assert.deepEqual(results.map(result => result.status),[500,500])
  assert.equal(read.mock.callCount(),1)
  await view()
  assert.equal(read.mock.callCount(),2)
})

test('a slow initial read cannot replace a newer native view obtained for a prompt', async t => {
  const {engine,call,path} = await imported(t)
  const wait = Promise.withResolvers<object[]>()
  const started = Promise.withResolvers<void>()
  let reads = 0
  t.mock.method(engine.engine.history,'messages',() => {
    if (++reads === 1) { started.resolve(); return wait.promise }
    return [{role:'user',text:'new'}]
  })
  const slow = call('GET',path)
  await started.promise
  try {
    const result = await call('POST',path+'/prompt',{text:''})
    assert.equal(result.status,400)
  } finally { wait.resolve([{role:'user',text:'old'}]) }
  assert.equal((await slow).data.messages[0].text,'new')
  assert.equal((await call('GET',path)).data.messages[0].text,'new')
})

for (const name of ['codex','claude','agy','fourth']) test(`${name}: GET-only imports expire after their last reader without a local copy`, async t => {
  const {view,tick,engine,store,id,call,path} = await imported(t,name)
  const first = await view()
  await tick(idleMs - 1)
  assert.equal(await view(),first)
  await tick(1)
  assert.equal(await view(),first)
  await tick()
  const detail = () => call('GET',`${path}/activity?index=1&ref=${first}`)
  assert.equal((await detail()).status,404)
  assert.notEqual(await view(),first)
  assert.equal((await detail()).status,409)
  assert.equal(hasSavedSession(store,id),false)
  assert.equal(engine.starts.length,0)
})

test('archiving a preview without an events subscription still expires its view', async t => {
  const {view,call,path,tick} = await imported(t)
  const ref = await view()
  const result = await call('POST',path+'/archive',{archived:true})
  assert.equal(result.status,200,result.data.error)
  await tick()
  assert.equal((await call('GET',`${path}/activity?index=1&ref=${ref}`)).status,404)
})

test('failed idle shutdown does not start another writer or drop the existing preview', async t => {
  const {view,call,path,tick,engine} = await imported(t)
  const ref = await view()
  await call('GET',path+'/mcp')
  engine.failClose()
  await tick()
  assert.equal(engine.closes.length,1)
  assert.equal((await call('GET',`${path}/activity?index=1&ref=${ref}`)).status,200)
  assert.equal((await call('POST',path+'/prompt',{text:'retry'})).status,409)
  assert.equal(engine.starts.length,1)
})

test('a standalone MCP request releases the adapter; an active subscription prevents release', async t => {
  const {path,call,tick,engine} = await imported(t)
  assert.equal((await call('GET',path+'/mcp')).status,200)
  assert.equal(engine.starts.length,1)
  await tick()
  assert.equal(engine.closes.length,1)
  const stream = await call('GET',`${path}/events`)
  try {
    await call('GET',path+'/mcp')
    await tick()
    assert.equal(engine.closes.length,1)
  } finally { stream.close() }
  await tick()
  assert.equal(engine.closes.length,2)
})

test('disconnect during a slow initial import does not register a ghost viewer or open an adapter', async t => {
  const {engine,call,path,view,tick} = await imported(t,'agy')
  const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>()
  const read = t.mock.method(engine.engine.history,'messages',async () => {
    started.resolve()
    await gate.promise
    return engine.imports[0].messages
  })
  const disconnect = new AbortController()
  const stream = call('GET',`${path}/events`,disconnect.signal)
  await started.promise
  disconnect.abort()
  gate.resolve()
  assert.equal((await stream).snapshots.length,0)
  assert.equal(engine.starts.length,0)
  await tick()
  await view()
  assert.equal(read.mock.callCount(),2)
})

test('only the last viewer cancels inspection and a late result cannot publish into a reconnect', async t => {
  const {engine,call,dir,mount,unload} = await fixture(t,{codex:{}})
  await unload()
  const remoteId = randomUUID(), path = `/sessions/${nativeId('codex',remoteId)}`
  engine.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:2,messages:[{role:'user',text:'question'}]})
  const probes: {signal:AbortSignal; finish:(value:string)=>void}[] = []
  Object.assign(engine.engine,{
    inspect:({signal}:{signal:AbortSignal}) => new Promise(resolve => {
      probes.push({signal,finish:currentValue=>resolve({options:[{id:'model',currentValue}]})})
    }),
  })
  await mount()
  const subscribe = () => call('GET',`${path}/events`)
  const prepare = () => call('POST',`${path}/prepare`,{})
  const a = await subscribe(), b = await subscribe()
  assert.equal(probes.length,0)
  const first = Promise.all([prepare(),prepare()])
  await setImmediate()
  assert.equal(probes.length,1)
  a.close()
  assert.equal(probes[0].signal.aborted,false)
  b.close()
  assert.equal(probes[0].signal.aborted,true)
  const next = await subscribe()
  assert.equal(last(next.snapshots).composerReady,false)
  const current = prepare()
  await setImmediate()
  assert.equal(probes.length,2)
  probes[0].finish('stale')
  await first
  assert.equal(next.snapshots.some(s=>s.options[0]?.currentValue==='stale'),false)
  const other = await subscribe()
  assert.equal(probes.length,2)
  probes[1].finish('current')
  assert.equal((await current).status,200)
  assert.equal(last(next.snapshots).options[0]?.currentValue,'current')
  assert.equal(last(next.snapshots).composerReady,true)
  next.close()
  other.close()
  await subscribe()
  const pending = prepare()
  await setImmediate()
  await unload()
  assert.equal(probes[2].signal.aborted,true)
  probes[2].finish('ignored')
  await pending
  assert.equal(engine.starts.length,0)
})

test('reopening an idle import waits for its writer to close and retains the new reader', async t => {
  const {path,call,tick,engine,view} = await imported(t)
  const first = await view()
  await call('GET',path+'/mcp')
  const stream = await call('GET',`${path}/events`)
  stream.close()
  const gate = engine.delayClose()
  try {
    await tick()
    assert.equal(engine.closes.length,1)
    const reopening = call('GET',path+'/mcp')
    await setImmediate()
    assert.equal(engine.starts.length,1)
    gate.resolve()
    assert.equal((await reopening).status,200)
    assert.equal(engine.starts.length,2)
    assert.equal(await view(),first)
  } finally { gate.resolve() }
  await tick()
  assert.equal(engine.closes.length,2)
})

for (const state of ['queued','waiting','running','in_progress']) test(`a ${state} child keeps its owner until a full idle window after completion`, async t => {
  const {path,call,tick,engine} = await imported(t)
  const stream = await call('GET',`${path}/events`)
  await call('GET',path+'/mcp')
  const status = (status: string) => last(engine.emitters)('agent',{id:'child',status})
  status(state)
  stream.close()
  const sync = await call<{status:string}>('POST',path+'/sync-native',{})
  assert.equal(sync.data.status,'busy')
  await tick()
  await tick(idleMs - 1)
  assert.equal(engine.closes.length,0)
  status('completed')
  await tick(1)
  assert.equal(engine.closes.length,0)
  await tick(idleMs - 1)
  assert.equal(engine.closes.length,1)
})

for (const name of ['claude','agy','fourth']) test(`${name}: browsing indexed messages opens no writer until explicit composer preparation`, async t => {
  const {path,call,engine,tick} = await imported(t,name)
  const stream = await call('GET',`${path}/events?activity=deferred`)
  try {
    await setImmediate()
    assert.equal(engine.starts.length,0)
    assert.equal(last(stream.snapshots).messages[0].text,'question')
    assert.equal(last(stream.snapshots).composerReady,false)
    const prepare = () => call('POST',path+'/prepare',{})
    const results = await Promise.all([prepare(),prepare()])
    assert.deepEqual(results.map(result=>result.status),[200,200])
    assert.equal(engine.starts.length,1)
    assert.equal(engine.turns.length,0)
    assert.equal(last(stream.snapshots).composerReady,true)
    assert.equal(last(stream.snapshots).messages.length,2)
  } finally { stream.close() }
  await tick()
  assert.equal(engine.closes.length,1)
})

for (const queued of [false,true]) test(`a wake during ${queued?'queued':'direct'} input preparation keeps its own turn`, async t => {
  const {path,call,engine} = await imported(t,'claude')
  const prompt = (text:string,delivery?:string) => call('POST',path+'/prompt',{text,delivery})
  await prompt('launch')
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const gate = engine.delayPromptValidation()
  const sending = prompt('second',queued?'queue':undefined)
  await gate.entered.promise
  const wake = Promise.withResolvers<{stopReason:string}>()
  const accepted = last(engine.continuations)(wake.promise)
  gate.release.resolve()
  const response = await sending
  assert.equal(accepted,true)
  assert.equal(response.status,queued?202:409)
  await setImmediate()
  const active = (await call('GET',path)).data
  assert.equal(active.busy,true)
  assert.deepEqual(active.queue.map(row=>row.text),queued?['second']:[])
  assert.equal(engine.prompts.length,1)
  last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'wake'}}})
  wake.resolve({stopReason:'end_turn'})
  await setImmediate()
  if (queued) {
    assert.equal(engine.prompts.length,2)
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
  }
  const done = (await call('GET',path)).data
  assert.equal(done.busy,false)
  assert.deepEqual(done.messages.map(m=>m.text),['question','reply','launch','default launch','wake',...(queued?['second','default second']:[])])
})

for (const source of ['CLI','DSH','failed CLI','failed DSH','failed wake']) for (const finishEarly of [false,true]) {
  test(`${source} option change and native wake hold queued input until both finish (wake first: ${finishEarly})`,async t=>{
    const dsh = source.endsWith('DSH'), failed = source === 'failed CLI' || source === 'failed DSH'
    const wakeFailed = source === 'failed wake'
    const llm = {listProviders:()=>[{id:'team',name:'Team'}],listModels:()=>[{id:'first',name:'First'},{id:'common',name:'Common'}]}
    const {call,dir,engine,mount} = await fixture(t,{claude:{}},dsh ? llm : undefined)
    const start=engine.engine.start
    const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>()
    engine.engine.start=async options=>{
      const adapter=await start(options)
      const configure=adapter.configure
      adapter.configure=async (id,value)=>{
        const updated=await configure(id,value)
        if (id!=='model' || value!=='common') return updated
        entered.resolve()
        await release.promise
        if (failed) throw Error('No model acknowledgement')
        return updated
      }
      return adapter
    }
    await mount()
    const created=await call('POST','/sessions',{engine:'claude',cwd:dir,profileId:dsh?'dsh:team':'default'})
    assert.equal(created.status,201,created.data.error)
    const path='/sessions/'+created.data.id
    const prompt=(text:string,delivery?:string)=>call('POST',path+'/prompt',{text,delivery})
    assert.equal((await prompt('launch')).status,202)
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
    const setting=call('POST',path+'/configure',{id:'model',value:'common'})
    await entered.promise
    const wake=Promise.withResolvers<{stopReason:string}>()
    const finishWake = () => wakeFailed ? wake.reject(Error('Wake failed')) : wake.resolve({stopReason:'end_turn'})
    try {
      assert.equal(last(engine.continuations)(wake.promise),true)
      assert.equal((await call('GET',path)).data.busy,true)
      last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'wake'}}})
      assert.equal((await prompt('queued','queue')).status,202)
      if (finishEarly) { finishWake(); await setImmediate() }
      assert.equal((await call('GET',path)).data.options.find(option=>option.id==='model')?.currentValue,'first')
      assert.equal((await prompt('race')).status,409)
      assert.equal(engine.turns.length,1)
    } finally { release.resolve(); await setting }
    if (wakeFailed && finishEarly) assert.equal((await setting).status,409)
    else if (failed) assert.match((await setting).data.error ?? '',/No model acknowledgement/)
    else assert.equal((await setting).status,200)
    if (!finishEarly) {
      assert.equal(engine.closes.length,0)
      assert.equal((await call('GET',path)).data.busy,true)
      assert.equal((await prompt('race')).status,409)
      assert.equal(engine.turns.length,1)
      finishWake()
    }
    if (wakeFailed) {
      await setImmediate()
      const paused=(await call('GET',path)).data
      assert.equal(paused.busy,false)
      assert.equal(paused.queuePaused,true)
      assert.deepEqual(paused.queue.map(item=>item.text),['queued'])
      assert.equal(engine.turns.length,1)
      assert.equal((await call('POST',path+'/queue',{action:'resume'})).status,202)
    }
    for (let i=0;i<100 && engine.turns.length<2;i++) await setImmediate()
    assert.equal(engine.turns.length,2)
    assert.equal(engine.closes.length,failed || wakeFailed ? 1 : 0)
    assert.equal(last(engine.promptOptions)[0],failed || (wakeFailed && finishEarly) ? 'first' : 'common')
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
    const done=(await call('GET',path)).data
    assert.equal(done.busy,false)
    assert.deepEqual(done.messages.map(m=>m.text),['launch','default launch','wake','queued','default queued'])
  })
}

test('a failed option change preserves the background owner and rejects sends with unconfirmed options', async t=>{
  const {call,dir,engine,mount}=await fixture(t,{claude:{}})
  const start=engine.engine.start
  engine.engine.start=async options=>{
    const adapter=await start(options)
    const configure=adapter.configure
    adapter.configure=async (id,value)=>{
      const configOptions=await configure(id,value)
      options.emit('update',{update:{sessionUpdate:'config_option_update',configOptions}})
      throw Error('No model acknowledgement')
    }
    return adapter
  }
  await mount()
  const created=await call('POST','/sessions',{engine:'claude',cwd:dir})
  const path='/sessions/'+created.data.id
  const prompt=(text:string)=>call('POST',path+'/prompt',{text})
  await prompt('launch')
  const report=(status:string)=>last(engine.emitters)('update',{update:{sessionUpdate:'tool_call_update',
    toolCallId:'job',kind:'execute',status,execution:{command:'fixture',background:true}}})
  report('in_progress')
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const changed=await call('POST',path+'/configure',{id:'model',value:'common'})
  assert.match(changed.data.error ?? '',/No model acknowledgement/)
  assert.equal((await prompt('must not dispatch')).status,409)
  assert.equal(engine.closes.length,0)
  assert.equal((await call('GET',path)).data.options[0].currentValue,'first')
  report('completed')
  const wake=Promise.withResolvers<{stopReason:string}>()
  assert.equal(last(engine.continuations)(wake.promise),true)
  wake.resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal(engine.closes.length,1)
  assert.equal((await prompt('retry')).status,202)
  assert.deepEqual(engine.prompts.map(item=>item.text),['launch','retry'])
  assert.equal(last(engine.promptOptions)[0],'first')
  last(engine.turns).resolve({stopReason:'end_turn'})
})

test('idle CLI exit detaches the dead writer, interrupts live child evidence and reopens on demand', async t => {
  const {path,engine,call} = await imported(t)
  await call('POST',path+'/prompt',{text:'launch'})
  const old = last(engine.emitters)
  old('agent',{id:'child',status:'running'})
  old('agent',{id:'settled',status:'completed'})
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const close = engine.delayClose()
  last(engine.disconnects).resolve()
  await setImmediate()
  const sending = call('POST',path+'/prompt',{text:'next'})
  await setImmediate()
  close.resolve()
  assert.equal(engine.prompts.length,1)
  assert.equal((await sending).status,202)
  assert.equal(engine.starts.length,2)
  assert.equal(engine.starts[1].resumeId,engine.starts[0].id)
  old('agent',{id:'child',status:'running'})
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const state = await call<{agents:{id:string;status:string}[]}>('GET',path)
  assert.deepEqual(state.data.agents.map(a=>a.status),['interrupted','completed'])
})

test('a native continuation survives a disconnected viewer and is committed without another user message', async t => {
  const {path,call,tick,engine,mount} = await imported(t,'claude')
  const stream=await call('GET',`${path}/events`)
  await call('POST',path+'/prompt',{text:'launch'})
  stream.close()
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const resume = last(engine.continuations)
  const work = Promise.withResolvers<{stopReason:string}>()
  assert.equal(resume(work.promise),true)
  await tick()
  assert.equal(engine.closes.length,0)
  assert.equal((await call('GET',path)).data.busy,true)
  last(engine.emitters)('update',{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'resumed'}}})
  work.resolve({stopReason:'end_turn'})
  await setImmediate()
  await tick()
  assert.equal(engine.closes.length,1)
  assert.equal(resume(work.promise),false)
  assert.equal(engine.prompts.length,1)
  await mount()
  const saved = (await call('GET',path)).data
  assert.equal(saved.busy,false)
  assert.deepEqual(saved.messages.map(m=>m.text),['question','reply','launch','default launch','resumed'])
})

test('an imported session with a committed queue survives idle release after the queue is cleared', async t => {
  const {path,call,tick,engine,view,store,id} = await imported(t)
  const first = await view()
  const stream = await call('GET',`${path}/events`)
  try {
    engine.failNext()
    const pending = await call<{queue:{id:string}[]}>('POST',path+'/prompt',{delivery:'queue',text:'retry'})
    assert.equal(pending.status,202)
    await setImmediate()
    assert.equal(hasSavedSession(store,id),true)
    assert.equal((await call('POST',path+'/queue',{action:'remove',id:pending.data.queue[0].id})).status,200)
  } finally { stream.close() }
  await tick()
  assert.equal((await call('GET',`${path}/activity?index=1&ref=${first}`)).status,200)
  assert.equal(await view(),first)
})
