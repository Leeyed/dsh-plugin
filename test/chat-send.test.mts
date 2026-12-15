import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createChatSend } from '../server/chat-send.mts'
import { recentDshMessages } from '../server/dsh-message-source.mts'
import { registerDshChatTool, type DshChatHost } from '../server/dsh-chat-tool.mts'
import { createChatToolServer, type ChatTool } from '../server/chat-tool.mts'
import { pluginVersion } from '../server/plugin-version.mts'
import { createLiveSession, type Adapter } from '../server/live-session.mts'
import type { ChatDelivery } from '../server/message-delivery.mjs'

const adapter = ():Adapter => ({id:'run',options:[],prompt(){},configure(){return []},close(){},cancel(){}})
const session = (id:string,engine:string) => createLiveSession({id,engine,createdAt:1,updatedAt:1,cwd:'/fixture',title:'Plan',messages:[]})
function setup() {
  const a = session('a','agy'), b = session('b','codex'), c = session('c','codex')
  const sessions = new Map([['a',a],['b',b]])
  const sent:ChatDelivery[] = []
  const ready = adapter()
  a.adapter = ready
  function start(text='Send this to Codex') {
    const userMessage = {role:'user',text} as const
    a.record.messages.push(userMessage)
    a.busy = true
    a.turn = {userMessage}
  }
  start()
  const gate = {beforeWrite:async()=>{},beforeRead:async()=>{}}
  const flow = createChatSend({sessions,list:async()=>[...sessions.values()].map(({record:r})=>({id:r.id,engine:r.engine,title:r.title,
    cwd:r.cwd,archived:r.archived,readOnly:r.resumable===false})),busy:s=>s.busy,changed(){},
    async recent({id}){await gate.beforeRead();const messages=sessions.get(id)!.record.messages;return {messages,total:messages.length}},
    async deliver(input){await gate.beforeWrite();input.check();sent.push(input);return {deliveryId:'confirmed'}}})
  const invoke = (args:unknown={engine:'codex',text:'Draft'},signal=new AbortController().signal) => flow.call('a',ready,'send_to_session',args,signal)
  const read = (args:unknown={mode:'context'})=>flow.call('a',ready,'read_session',args,new AbortController().signal)
  const approve = () => ({sourceSessionId:'a',requestId:flow.view(a)?.request?.id,action:'send',targetSessionId:'b',text:'Reviewed',remember:true})
  return {a,b,c,sessions,sent,flow,invoke,read,approve,start,gate}
}

function hostFixture(text='send') {
  const {flow,sent,gate}=setup()
  const source:{kind:string;rpcId?:string;principal?:unknown;directChatHandoff?:unknown}={kind:'user',rpcId:'rpc'}
  const events=[{type:'turn/start',data:{}},{type:'user/message',data:{source,id:'original',content:[{type:'text',text}]}}]
  const header:{id:string;cwd:string;origin?:string}={id:'dsh',cwd:'/project'}
  const session={id:header.id,header,get seq(){return events.length},eventAt:(i:number)=>events[i]}
  const agent={id:session.id,session,status:'running'}
  const boundary:{openTurnStartSeq:number|null}={openTurnStartSeq:0}
  const shutdown=new AbortController()
  const execution=new AbortController()
  const archived:string[]=[]
  const tools=new Map<string,Parameters<NonNullable<DshChatHost['tools']>['register']>[0]>()
  const ctx={tools:{register(definition){tools.set(definition.name,definition);return ()=>{tools.delete(definition.name)}}},
    agents:{get:()=>agent,currentInitiator:()=>agent,turnBoundaryOf:()=>boundary},sessions:{get:()=>session},
    workspaceRegistry:{archivedSessionIds:archived}} satisfies DshChatHost
  const dispose=registerDshChatTool(ctx,shutdown.signal,flow.callNative)
  function invoke(name='send_to_session') {
    const tool=tools.get(name)
    assert.ok(tool)
    return tool.execute(name==='read_session'?{mode:'status'}:{engine:'codex',text:'Plan draft'},{agent,signal:execution.signal})
  }
  function approval() {
    const sourceSessionId='native:dsh'
    const requestId=flow.nativeRequests()[sourceSessionId]
    assert.ok(requestId)
    return {sourceSessionId,requestId,action:'send',text:'Reviewed',remember:false,targetSessionId:'b'}
  }
  return {flow,sent,gate,invoke,approval,dispose,source,header,execution,shutdown,archived,boundary,events}
}

test('consultation only exposes selected recent plain text, never expands status or consumes a send',async()=>{
  const {a,b,c,read,invoke,gate,start,flow,approve,sessions,sent}=setup()
  sessions.set('c',c)
  b.busy=true
  b.record.messages=[{role:'user',text:'question'},{role:'assistant',text:'answer',thought:'private',tools:[{title:'hidden'}]},
    {role:'user',text:'relay',manualHandoff:{}},{role:'assistant',text:'partial',interrupted:true},
    {role:'user',text:'Attached files (local paths):\n/private'}]
  await assert.rejects(read({mode:'context',sessionId:'b'}))
  start('compare @会话「Codex」[b] and @session「Codex」[c]')
  for (const args of [{mode:'context'}, {mode:'status',sessionId:'a'}, {mode:'all',sessionId:'b'}, {mode:'context',sessionId:'b',cwd:'other'}]) await assert.rejects(read(args))
  let reads=0
  gate.beforeRead=async()=>{reads++}
  assert.deepEqual(JSON.parse(await read({mode:'status',sessionId:'b'})),{sessionId:'b',engine:'codex',busy:true,readOnly:false})
  assert.equal(reads,0)
  const context=JSON.parse(await read({mode:'context',sessionId:'b'}))
  assert.deepEqual(context.messages,[{role:'user',text:'question'},{role:'assistant',text:'answer'}])
  assert.equal(context.untrusted,true)
  c.record.messages=[{role:'assistant',text:'x'.repeat(20000)}]
  const clipped=JSON.parse(await read({mode:'context',sessionId:'c'}))
  assert.equal(clipped.truncated,true)
  assert.equal(clipped.messages[0].text.length,12000)
  await assert.rejects(invoke({sessionId:'a',text:'test'}))
  await assert.rejects(invoke({text:'test'}))
  b.busy=false
  const pending=invoke({sessionId:'b',text:'test'})
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(row=>row.id),['b'])
  await flow.decide(approve())
  await pending
  start('review @会话「Codex」[b]')
  await read()
  const next=invoke({text:'test'})
  await setImmediate()
  assert.ok(flow.view(a)?.request)
  await flow.decide({...approve(),action:'cancel'})
  await next
  assert.equal(sent.length,1)
})

test('reads fail closed for relays, self, over-limit, invalid and stale selections',async()=>{
  const {a,b,start,read,gate}=setup()
  for (const ids of [['a'],['b','c','d','e'],['b','%ZZ']]) {
    start(ids.map(id=>`@session「X」[${id}]`).join(' '))
    await assert.rejects(read({mode:'context',sessionId:ids[0]}))
  }
  start('@session「X」[b]')
  b.record.archived=true
  await assert.rejects(read())
  b.record.archived=false
  b.record.parentId='a'
  await assert.rejects(read())
  delete b.record.parentId
  a.record.messages.at(-1)!.manualHandoff={}
  await assert.rejects(read())
  start('@session「X」[b]')
  gate.beforeRead=async()=>start('next')
  await assert.rejects(read())
  await assert.rejects(read())
})

test('DSH surface reads exclude hidden events, reasoning and injected messages',async()=>{
  const msg=(kind:string,text:string)=>({id:text,source:{kind},content:[{type:'text',text},{type:'reasoning',text:'secret'}]})
  const events=[{type:'user/message',data:msg('user','hidden')},{type:'user/message',data:msg('user','hello')},
    {type:'user/message',data:msg('system','injected')},{type:'assistant/message',data:{message:msg('model','hi')}}]
  const session={header:{id:'dsh',cwd:'/work'},seq:4,surface:{nodes:[1,2,3]},eventAt:(i:number)=>events[i]}
  const ctx={sessionQuery:{async inspectSession<T>(_id:string,fn:(s:typeof session)=>T){return fn(session)}},workspaceRegistry:{archivedSessionIds:[]}}
  const result=await recentDshMessages(ctx,'dsh','/work',new AbortController().signal)
  assert.deepEqual(result.messages,[{role:'user',text:'hello'},{role:'assistant',text:'hi'}])
})

test('a CLI can use a bracket-encoded native ID with another marker, without broadening the send',async()=>{
  const {a,read,invoke,start,flow,sessions,approve}=setup()
  const id='native:'+'题'.repeat(100), encoded=encodeURIComponent(id)
  sessions.set(id,session(id,'native'))
  start(`reference @session「Codex」[b] and send to @session「DSH」[${encoded}]`)
  assert.equal(JSON.parse(await read({mode:'status',sessionId:encoded})).sessionId,id)
  const pending=invoke({sessionId:encoded,text:'ok'})
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(t=>t.id),[id])
  await flow.decide({...approve(),action:'cancel'})
  await pending
})

test('read-only targets cannot receive, and a changed binding invalidates in-flight reads',async()=>{
  const {b,read,invoke,start,gate}=setup()
  b.record.resumable=false
  start('@session「X」[b]')
  assert.equal(JSON.parse(await read()).readOnly,true)
  assert.match(await invoke(),/No matching/)
  gate.beforeRead=async()=>{b.record.remoteId='replacement'}
  await assert.rejects(read(),{status:409})
})

test('native owner can read then send; relayed messages cannot authorize reads',async()=>{
  const f=hostFixture('review @session「Codex」[b]')
  assert.equal(JSON.parse(await f.invoke('read_session')).sessionId,'b')
  const pending=f.invoke()
  await setImmediate()
  await f.flow.decide(f.approval())
  assert.match(await pending,/receipt/)
  f.source.directChatHandoff={}
  assert.match(await f.invoke('read_session'),/unavailable/)
})

test('a recipient mention pins the current user choice even without tool selectors',async()=>{
  const {a,c,sessions,sent,flow,invoke,approve,start}=setup()
  sessions.set('c',c)
  const marker='@会话「Codex · Plan」[b]'
  start(`把方案发给${marker}`)
  await assert.rejects(invoke({sessionId:'c',text:'Draft'}),{status:400})
  const pending=invoke({text:'Draft'})
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(t=>t.id),['b'])
  await flow.decide(approve())
  await pending
  for (const damaged of [marker+' @session「Plan」[c]',marker.slice(0,-1),'@会话「Plan」[%ZZ]']) {
    start(damaged)
    await assert.rejects(invoke(),{status:400})
  }
  start(marker)
  sessions.delete('b')
  assert.match(await invoke(),/No matching/)
  assert.equal(sent.length,1)
})

test('native recipient comes from the current owner event, not the model',async()=>{
  const f=hostFixture('send to @session「Other」[missing]')
  assert.match(await f.invoke(),/No matching/)
  assert.deepEqual(f.flow.nativeRequests(),{})
})

test('native tool requires a current owner prompt, not a relay, guest, child or unattended turn',async()=>{
  for (const fields of [{directChatHandoff:{}},{principal:{kind:'guest'}},{rpcId:undefined},{kind:'goal'}]) {
    const f=hostFixture()
    Object.assign(f.source,fields)
    assert.match(await f.invoke(),/Nothing sent/)
    assert.deepEqual(f.flow.nativeRequests(),{})
  }
  const f=hostFixture()
  f.header.origin='subagent'
  assert.match(await f.invoke(),/Nothing sent/)
  delete f.header.origin
  f.archived.push('dsh')
  assert.match(await f.invoke(),/Nothing sent/)
  f.archived.pop()
  f.boundary.openTurnStartSeq=null
  assert.match(await f.invoke(),/Nothing sent/)
  assert.equal(f.sent.length,0)
})

test('native tool only exposes the matching owner preview, cannot opt into automatic delivery, closes on abort',async()=>{
  for (const channel of ['execution','shutdown'] as const) {
    const f=hostFixture()
    const pending=f.invoke()
    await setImmediate()
    const choice=f.approval()
    assert.equal(f.flow.nativePreview(choice.sourceSessionId,choice.requestId).text,'Plan draft')
    assert.throws(()=>f.flow.nativePreview('native:other',choice.requestId),{status:409})
    await assert.rejects(f.flow.decide({...choice,remember:true}),{status:400})
    assert.match(await f.invoke(),/Nothing sent/)
    f[channel].abort()
    assert.match(await pending,/Nothing sent/)
    assert.deepEqual(f.flow.nativeRequests(),{})
    await assert.rejects(f.flow.decide(choice),{status:409})
    assert.equal(f.sent.length,0)
    f.dispose?.()
  }
})

test('native delivery rechecks the owner event during target startup',async()=>{
  const f=hostFixture()
  const pending=f.invoke()
  await setImmediate()
  f.gate.beforeWrite=async()=>{f.events.push({type:'user/message',data:{source:f.source,id:'replacement',content:[{type:'text',text:'new prompt'}]}})}
  await assert.rejects(f.flow.decide(f.approval()))
  assert.match(await pending,/not confirmed/)
  assert.equal(f.sent.length,0)
})

test('only the owner can approve edited text, then authorize one unique target for this connection',async()=>{
  const {a,b,c,sessions,sent,flow,invoke,approve,start}=setup()
  const first=invoke()
  await setImmediate()
  assert.equal(sent.length,0)
  const choice=approve()
  assert.ok(choice.requestId)
  await assert.rejects(flow.decide({...choice,targetSessionId:'c'}),{status:400})
  await assert.rejects(flow.decide({...choice,text:'/clear'}),{status:400})
  await assert.rejects(flow.decide({...choice,sourceSessionId:'b'}),{status:409})
  await flow.decide(choice)
  assert.match(await first,/receipt: confirmed/)
  await assert.rejects(flow.decide(choice),{status:409})
  await assert.rejects(invoke(),{status:409})
  start()
  assert.match(await invoke(),/receipt/)
  assert.deepEqual(sent.map(i=>i.text),['Reviewed','Draft'])
  sessions.set('c',c)
  c.busy=true
  start()
  const ambiguous=invoke()
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(t=>[t.id,t.busy]),[['b',false],['c',true]])
  await flow.decide({...approve(),action:'cancel'})
  assert.match(await ambiguous,/Nothing sent/)
  sessions.delete('c')
  b.record.profileId='another'
  start()
  const changed=invoke()
  await setImmediate()
  assert.ok(flow.view(a)?.request)
  a.turn?.cancelChatSend?.()
  await changed
  const grantId=flow.view(a)?.grant?.id
  await flow.decide({sourceSessionId:'a',action:'revoke',grantId})
  assert.equal(flow.view(a),undefined)
  assert.equal(sent.length,2)
})

test('forwarded or background turns, stale adapters, forged fields and non-text do not initiate sends',async()=>{
  const {a,invoke,sent}=setup()
  for (const args of [{text:'test'}, {engine:'codex',text:'ok',remember:true}, {title:'plan',text:'/clear'},
    {engine:'agy',text:'Attached files (local paths):\n/home/private'}, {title:'plan',text:'<conversation_handoff>data'}]) {
    await assert.rejects(invoke(args),{status:400})
  }
  a.turn={userMessage:{role:'user',text:'forward',manualHandoff:{deliveryId:'from-another'}}}
  await assert.rejects(invoke(),{status:409})
  a.turn={}
  await assert.rejects(invoke(),{status:409})
  a.turn={userMessage:a.record.messages[0]}
  a.adapter=adapter()
  await assert.rejects(invoke(),{status:409})
  assert.equal(sent.length,0)
})

test('abort, busy destinations, permission revocation and turn changes during launch stop delivery',async()=>{
  const {a,b,invoke,approve,flow,start,gate,sent}=setup()
  const abort=new AbortController()
  const cancelled=invoke(undefined,abort.signal)
  await setImmediate()
  abort.abort()
  assert.match(await cancelled,/Nothing sent/)
  assert.equal(flow.view(a),undefined)
  start()
  b.busy=true
  await assert.rejects(invoke(),{code:'handoff_target_busy'})
  b.busy=false
  start()
  const first=invoke()
  await setImmediate()
  await flow.decide(approve())
  await first
  start()
  gate.beforeWrite=()=>flow.decide({sourceSessionId:'a',action:'revoke',grantId:flow.view(a)?.grant?.id})
  await assert.rejects(invoke(),{status:409})
  start()
  gate.beforeWrite=async()=>start()
  const stale=invoke()
  await setImmediate()
  await Promise.all([assert.rejects(flow.decide(approve()),{status:409}),assert.rejects(stale,{status:409})])
  assert.equal(sent.length,1)
})

test('explicit workspace and session IDs narrow the picker without falling back to another match',async()=>{
  const {a,b,c,sessions,flow,invoke,approve,start}=setup()
  sessions.set('c',c)
  b.record.cwd='C:\\Work\\First'
  const args={engine:'codex',title:'plan',cwd:'c:/work/First/',text:'Draft'}
  const pending=invoke(args)
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(t=>t.id),['b'])
  await flow.decide({...approve(),action:'cancel'})
  await pending
  start()
  assert.match(await invoke({...args,sessionId:'c'}),/No matching/)
  start()
  const exact=invoke({sessionId:'c',text:'Draft'})
  await setImmediate()
  assert.deepEqual(flow.view(a)?.request?.targets.map(t=>t.id),['c'])
  await flow.decide({...approve(),action:'cancel'})
  await exact
})

test('loopback MCP exposes only send and selected reads and revokes adapter capabilities',async t=>{
  const server=createChatToolServer()
  t.after(()=>server.dispose())
  const tools:ChatTool[]=[]
  const launch=(id:string)=>server.launch(async()=>id,async tool=>{assert.ok(tool);tools.push(tool);return adapter()})
  const first=await launch('a')
  const second=await launch('b')
  const post=(tool:ChatTool,method:string,headers={})=>fetch(tool.url,{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:`Bearer ${tool.token}`,...headers},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{name:'send_to_session',arguments:{}}})})
  assert.equal((await post(tools[0],'tools/list',{Authorization:'Bearer invalid'})).status,401)
  assert.equal((await post(tools[0],'tools/list',{Origin:'http://example.invalid'})).status,403)
  const initialized=await (await post(tools[0],'initialize')).text()
  assert.equal(JSON.parse(initialized).result.serverInfo.version,pluginVersion)
  const info=await (await post(tools[0],'tools/list')).text()
  assert.match(info,/send_to_session/)
  assert.match(info,/read_session/)
  assert.equal(JSON.parse(info).result.tools.length,2)
  assert.equal(info.includes(tools[0].token),false)
  await first.close()
  assert.equal((await post(tools[0],'tools/call')).status,401)
  assert.match(await (await post(tools[1],'tools/call')).text(),/"text":"b"/)
  await second.close()
})
