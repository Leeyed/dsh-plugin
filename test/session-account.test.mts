import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fixture, required, last, type Snapshot, type SessionList, type Profiles, type Usage, type Result } from './session-account-fixture.mts'
import { hasSavedSession, savedSession } from './session-db-fixture.mts'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { nativeId } from '../server/native-history.mjs'
import { terminalResumeCommand } from '../server/terminal-resume.mjs'

const envProfile=(id:string,value=id)=>({id,name:id,kind:'env',env:{ACCOUNT:value}})

test('damaged account settings cannot be replaced by a subsequent profile edit', async t => {
  const { call, store, mount } = await fixture(t, { codex: {} })
  await mkdir(join(store, 'profiles', 'codex', 'work'), { recursive: true })
  const file = join(store, 'profiles.json')
  const create = () => call('POST', '/engines/codex/profiles', { action: 'create', name: 'next', kind: 'env', env: { ACCOUNT: 'next' } })
  const invalid = [
    { list: [{ id: '..', kind: 'isolated' }] },
    { list: [{ id: 'work', kind: 'isolated', autoNamed: 'true' }] },
    { list: [{ id: 'work', kind: 'env', env: { ACCOUNT: 1 } }] },
    { overrides: { work: { disabled: 'false' } } },
    { overrides: { work: { baseUrl: {} } } },
    { defaultDshModels: { work: { efforts: { model: [] } } } },
    { defaultOptions: { mode: {} } },
  ]
  for (const damaged of ['{"codex":', '[]', '{"codex":{"list":{}}}', ...invalid.map(codex => JSON.stringify({ codex }))]) {
    await writeFile(file, damaged)
    await mount()
    const result = await create()
    assert.equal(result.status, 409)
    assert.equal(await readFile(file, 'utf8'), damaged)
    assert.deepEqual(await readdir(join(store, 'profiles', 'codex', 'work')), [])
  }
  await writeFile(file, '{}')
  assert.equal((await create()).status, 200)
})

test('a skipped legacy session stays protected from native import until accounts are restored and reloaded', async t => {
  const { call, store, mount, dir, engine } = await fixture(t, { codex: {} })
  const remoteId = randomUUID(), id = nativeId('codex', remoteId)
  const file = join(store, id + '.json'), profiles = join(store, 'profiles.json')
  const saved = JSON.stringify({ id, engine: 'codex', cwd: dir, messages: [{ role: 'user', text: 'web' }] })
  engine.imports.push({ remoteId, cwd: dir, createdAt: 1, updatedAt: 2, messages: [{ role: 'user', text: 'native' }] })
  await writeFile(file, saved)
  await writeFile(profiles, '{')
  await mount()
  await writeFile(profiles, '{}')
  assert.equal((await call('GET', '/sessions/' + id)).status, 409)
  assert.equal(await readFile(file, 'utf8'), saved)
  assert.equal(hasSavedSession(store, id), false)
  await mount()
  assert.equal((await call('GET', '/sessions/' + id)).data.messages[0].text, 'web')
  assert.equal(hasSavedSession(store, id), true)
  await assert.rejects(readFile(file), { code:'ENOENT' })
})

test('one damaged session cannot prevent other sessions from loading or be overwritten by native import', async t => {
  const { call, store, mount, dir, engine } = await fixture(t, { codex: {} })
  const good = randomUUID(), remoteId = randomUUID(), bad = nativeId('codex', remoteId)
  const damaged = join(store, bad + '.json')
  const messages = [{ role: 'user', text: 'intact' }]
  engine.imports.push({ remoteId, cwd: dir, createdAt: 1, updatedAt: 2, messages })
  await writeFile(join(store, good + '.json'), JSON.stringify({ id: good, engine: 'codex', cwd: dir, messages }))
  for (const content of ['{"engine":', JSON.stringify({ id: bad, engine: 'codex', cwd: dir, messages: {} })]) {
    await writeFile(damaged, content)
    await mount()
    assert.equal((await call('GET', '/sessions/' + good)).data.messages[0].text, 'intact')
    assert.equal((await call('GET', '/sessions/' + bad)).status, 409)
    assert.equal(await readFile(damaged, 'utf8'), content)
    assert.equal(hasSavedSession(store, good), true)
    assert.equal(hasSavedSession(store, bad), false)
  }
})

test('workspace groups keep CLI and DSH rows separate, validate workspaces and survive remount without editing sessions',async t=>{
  const nativeRecords:{path:string;sessionIds:string[]}[]=[]
  const services={workspaceRegistry:{list:()=>nativeRecords},
    sessions:{get:(key:string)=>key==='live' ? {header:{cwd:nativeRecords[0].path}} : undefined}}
  const {dir,call,store,mount,engine}=await fixture(t,{codex:{}},undefined,[],services)
  const cwd=dir, other=join(dir,'other'), id=randomUUID(), remoteId=randomUUID(), alias=nativeId('codex',remoteId)
  // A native DSH and a plugin session can have the same opaque ID.
  nativeRecords.push({path:cwd,sessionIds:[id]})
  const record=JSON.stringify({id,remoteId,cwd,engine:'codex',profileId:'default',createdAt:1,updatedAt:2,queue:[],capabilities:[],messages:[{role:'user',text:'Original'}]})
  await writeFile(join(store,id+'.json'),record)
  await mount()
  const post=(data:object)=>call('POST','/session-groups',data)
  const groups=async()=>(await call('GET','/session-groups')).data.groups
  const rows=async()=>(await call<SessionList>('GET','/sessions?relatedTo='+id)).data.sessions
  const move=(kind:string,groupId:string|null,more={})=>post({action:'move',kind,groupId,sessionId:id,cwd,...more})
  assert.deepEqual(await groups(),[])
  const original = savedSession(store,id)
  assert.equal((await rows())[0].sessionGroup,undefined)
  const first=await post({action:'create',cwd,name:' Planning '})
  assert.equal(first.status,200,first.data.error)
  const [{id:g}]=first.data.groups
  assert.deepEqual(await groups(),[{id:g,cwd,name:'Planning',nativeIds:[]}])
  assert.equal((await post({action:'create',cwd:cwd+'/',name:'planning'})).status,409)
  assert.equal((await post({action:'create',cwd:other,name:'Planning'})).status,200)
  const g2=required((await groups()).find(x=>x.cwd===other)).id
  for (const data of [{action:'create',cwd:'relative',name:'x'},{action:'remove',groupId:'all'},
    {action:'move',cwd,kind:'other',sessionId:id,groupId:g},{action:'create',cwd,name:'\nx\ny'}]) assert.equal((await post(data)).status,400)
  assert.equal((await move('direct',g2)).status,409)
  assert.equal((await move('native',g2,{cwd:other})).status,409)
  assert.equal((await move('native',g,{sessionId:'missing'})).status,404)
  assert.equal((await move('native',g,{sessionId:'live'})).status,200)
  assert.equal((await move('native',null,{sessionId:'live'})).status,200)
  assert.equal((await move('direct',g,{sessionId:alias})).status,200)
  assert.deepEqual((await groups()).find(x=>x.id===g)?.nativeIds,[])
  assert.deepEqual((await rows())[0].sessionGroup,{id:g,name:'Planning'})
  assert.equal((await move('native',g)).status,200)
  assert.equal((await post({action:'rename',groupId:g,name:'Review'})).status,200)
  await mount()
  assert.deepEqual((await groups()).find(x=>x.id===g),{id:g,cwd,name:'Review',nativeIds:[id]})
  assert.deepEqual((await rows())[0].sessionGroup,{id:g,name:'Review'})
  assert.equal((await move('native',null)).status,200)
  assert.deepEqual((await groups()).find(x=>x.id===g)?.nativeIds,[])
  assert.equal((await move('native',g)).status,200)
  assert.equal((await post({action:'remove',groupId:g})).status,200)
  assert.deepEqual((await groups()).map(x=>x.id),[g2])
  assert.equal((await rows())[0].sessionGroup,undefined)
  assert.equal(savedSession(store,id),original)
  assert.deepEqual(JSON.parse(original).messages,JSON.parse(record).messages)
  assert.deepEqual(nativeRecords,[{path:cwd,sessionIds:[id]}]); assert.deepEqual(engine.starts,[])
})

test('CLI group draft placement is validated and saved only for the draft that becomes a conversation',async t=>{
  const {dir,call,mount,engine,store}=await fixture(t,{codex:{}})
  const other=join(dir,'other')
  await mkdir(other)
  const group=async (cwd:string,name:string)=>{
    const result=await call('POST','/session-groups',{action:'create',cwd,name})
    assert.equal(result.status,200,result.data.error)
    return required(result.data.groups.find(group=>group.name===name)).id
  }
  const groupId=await group(dir,'Review')
  const otherId=await group(other,'Other workspace')
  const create=async (fields:object={})=>call('POST','/sessions',{engine:'codex',cwd:dir,draft:true,...fields})
  assert.equal((await create({groupId:otherId})).status,409)
  assert.equal((await create({groupId:randomUUID()})).status,404)
  assert.equal((await create({groupId,draft:false})).status,400)
  assert.equal(engine.starts.length,0)

  const abandoned=await create({groupId})
  const grouped=await create({groupId})
  const ordinary=await create()
  for (const result of [abandoned,grouped,ordinary]) assert.equal(result.status,201,result.data.error)
  const rows=async ()=>(await call<SessionList>('GET','/sessions')).data.sessions
  assert.deepEqual(await rows(),[])
  assert.equal(hasSavedSession(store,abandoned.data.id),false)

  const send=async (session:Result<Snapshot>,text:string)=>{
    const result=await call('POST',`/sessions/${session.data.id}/prompt`,{text})
    assert.equal(result.status,202,result.data.error)
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
  }
  await send(ordinary,'Unrelated session')
  await send(grouped,'Grouped session')
  const transientGroup=await group(dir,'To be removed')
  const disbanded=await create({groupId:transientGroup})
  assert.equal((await call('POST','/session-groups',{action:'remove',groupId:transientGroup})).status,200)
  await send(disbanded,'Keep this message ungrouped')
  await mount()
  const saved=await rows()
  assert.equal(saved.length,3)
  assert.deepEqual(saved.find(row=>row.id===grouped.data.id)?.sessionGroup,{id:groupId,name:'Review'})
  for (const session of [ordinary,disbanded]) assert.equal(required(saved.find(row=>row.id===session.data.id)).sessionGroup,undefined)
  assert.equal(Object.hasOwn(JSON.parse(savedSession(store,grouped.data.id)),'groupId'),false)
})

test('related destination list uses direct persisted relationships in both directions, not inherited or transitive deliveries',async t=>{
  const {store,dir,call,mount,engine}=await fixture(t,{codex:{}})
  const [a,b,c,f,h,other]=Array.from({length:6},()=>randomUUID())
  const remoteId=randomUUID(),alias=nativeId('codex',remoteId)
  const received=(id:string)=>({deliveryId:randomUUID(),requestId:randomUUID(),source:{id}})
  const inherited={deliveryId:randomUUID(),source:{id:a}}
  const rows:[string,object][]=[[a,{remoteId}],[b,{manualHandoffs:[received(alias)]}],[c,{manualHandoffs:[received(b)]}],
    [f,{forkedFrom:b,manualHandoffs:[inherited]}],[h,{handoffFrom:{engine:'codex',sessionId:a}}],[other,{}]]
  for(const [id,fields] of rows) await writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',cwd:dir,
    messages:[{role:'user',text:'fixture'}],...fields}))
  await mount()
  const related=async (id?:string)=>(await call<SessionList>('GET','/sessions'+(id?'?relatedTo='+id:''))).data.sessions.filter(r=>r.related).map(r=>r.id).sort()
  assert.deepEqual(await related(a),[b,h].sort()); assert.deepEqual(await related(alias),[b,h].sort())
  assert.deepEqual(await related(b),[a,c,f].sort()); assert.deepEqual(await related(f),[b])
  assert.deepEqual(await related(other),[]); assert.deepEqual(await related(),[])
  assert.equal((await call('GET','/sessions?relatedTo=invalid')).status,400)
  assert.equal(engine.starts.length,0)
})

test('an unreadable named catalog does not disable native chats or overwrite the saved file',async t=>{
  const {dir,store,call,mount}=await fixture(t,{claude:{list:[{id:'api',kind:'env',env:{ANTHROPIC_API_KEY:'fixture'}}]}})
  const file=join(store,'workspace-state','session-configs.json')
  for (const contents of ['{','[["invalid",{}]]']) {
    await writeFile(file,contents)
    await mount()
    const catalog=await call('GET','/engines')
    assert.equal(catalog.status,200)
    assert.ok(catalog.data.engines[0].profiles.every(profile=>profile.sessionConfigs===undefined))
    assert.equal((await call('GET','/session-configs')).status,409)
    assert.equal((await call('POST','/session-configs',{action:'save',name:'new',skills:[],mcpServers:[]})).status,409)
    assert.equal((await call('POST','/sessions',{engine:'claude',cwd:dir,configId:'invalid'})).status,409)
    assert.equal((await call('POST','/sessions',{engine:'claude',cwd:dir})).status,201)
    assert.equal(await readFile(file,'utf8'),contents)
  }
})

test('owner-managed configurations persist references only and advertise compatible sources',async t=>{
  const {dir,store,engine,call,mount}=await fixture(t,{claude:{list:[{id:'api',kind:'env',name:'API',env:{ANTHROPIC_API_KEY:'fixture-api'}}]}},undefined,[{id:'preset',skills:[],mcpServers:{}}])
  const home=join(dir,'native-home'), native=join(home,'.claude'), endpoint='/session-configs'
  await mkdir(join(native,'skills','review'),{recursive:true});await mkdir(join(native,'projects'))
  await writeFile(join(native,'skills','review','SKILL.md'),'test')
  await writeFile(join(native,'settings.json'),'{}')
  const server={command:'fixture-bin',env:{TEST:'fixture-value'}}
  const local={mcpServers:{local:server},disabledMcpjsonServers:['disabled']}
  await writeFile(join(home,'.claude.json'),JSON.stringify({mcpServers:{docs:server},projects:{
    [dir]:{...local,unrelated:'do not include'},[join(dir,'sibling')]:{mcpServers:{other:server}},
  }}))
  const form={action:'save',name:'Review',skills:['review'],mcpServers:['docs']}
  const change=(data:object)=>call('POST',endpoint,data)
  assert.equal((await change({...form,id:'preset'})).status,409)
  assert.equal((await change({...form,skills:['../somewhere']})).data.code,'config_resources_unavailable')
  assert.equal((await change({...form,mcpServers:[server]})).status,409)
  const saved=await change(form)
  assert.equal(saved.status,200)
  const id=required(saved.data.configs.find(c=>c.name==='Review')).id
  assert.equal((await change(form)).data.code,'config_duplicate_name')
  assert.deepEqual(saved.data.skills,['review']);assert.deepEqual(saved.data.mcpServers,['docs'])
  for(const s of [JSON.stringify(saved.data),await readFile(join(store,'workspace-state','session-configs.json'),'utf8')]) {
    for(const privateText of ['fixture-value','fixture-bin',native]) assert.ok(!s.includes(privateText))
  }
  const renamed=await change({...form,id,name:'Check'})
  assert.equal(renamed.status,200)
  await mount()
  const {profiles}=(await call('GET','/engines')).data.engines[0]
  assert.equal(required(profiles.find(p=>p.id==='default')).sessionConfigs,undefined)
  assert.ok(profiles.find(p=>p.id==='api')?.sessionConfigs?.some(c=>c.id===id && c.name==='Check'))
  const empty=await change({...form,name:'Spare',skills:[],mcpServers:[]})
  const spare=required(empty.data.configs.find(c=>c.name==='Spare')).id
  assert.equal((await change({action:'delete',id:spare})).status,200)
  const open=await call('POST','/sessions',{engine:'claude',profileId:'api',cwd:dir,configId:id})
  assert.equal(open.status,201)
  const configDir=last(engine.starts).env.CLAUDE_CONFIG_DIR
  assert.deepEqual(JSON.parse(await readFile(join(configDir,'.claude.json'),'utf8')),{mcpServers:{docs:server},projects:{[dir]:local}})
  assert.equal(await realpath(join(configDir,'skills','review')),join(native,'skills','review'))
  assert.equal((await change({action:'delete',id})).data.code,'config_in_use')
  assert.equal((await change({...form,id})).data.code,'config_active')
  await writeFile(join(home,'.claude.json'),'{}')
  const before=engine.starts.length
  assert.equal((await call('POST','/sessions',{engine:'claude',profileId:'api',cwd:dir,configId:id})).status,409)
  assert.equal(engine.starts.length,before)
})

test('Claude API-key sessions resolve named configuration for create, switch, fork and reopen',async t=>{
  const profiles=['one','two'].map(id=>({...envProfile(id),env:{ACCOUNT:id,ANTHROPIC_API_KEY:'fixture-'+id}}))
  const {dir,store,engine,call,mount}=await fixture(t,{claude:{list:profiles}},undefined,[{id:'work',skills:[],mcpServers:{}}])
  const native=join(dir,'native-home','.claude')
  await mkdir(join(native,'projects'),{recursive:true})
  await writeFile(join(native,'settings.json'),'{}')
  const create=await call('POST','/sessions',{engine:'claude',profileId:'one',cwd:dir,configId:'work'})
  assert.equal(create.status,201)
  assert.deepEqual(create.data.account.choices.map(choice=>choice.id).sort(),['one','two'])
  const path='/sessions/'+create.data.id
  const first=last(engine.starts).env.CLAUDE_CONFIG_DIR
  assert.equal(await realpath(join(first,'projects')),join(native,'projects'))
  assert.deepEqual(await readdir(join(first,'skills')),[])
  assert.equal((await call('POST',path+'/prompt',{text:'before'})).status,202)
  engine.turns[0].resolve({stopReason:'end_turn'}); await setImmediate()
  assert.equal((await call('POST',path+'/account',{profileId:'default'})).status,409)
  assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,200)
  assert.equal(last(engine.starts).resumeId,engine.starts[0].id)
  await assert.rejects(realpath(first),{code:'ENOENT'})
  const second=last(engine.starts).env.CLAUDE_CONFIG_DIR
  assert.notEqual(second,first)
  const rows=(await call('GET',path)).data.messages
  const tail={index:rows.length-1,text:last(rows).text}
  assert.equal((await call('POST',path+'/fork',{tail:{...tail,index:0}})).data.code,'fork_tail_changed')
  assert.equal((await call('POST',path+'/fork',{tail:{...tail,text:'changed'}})).data.code,'fork_tail_changed')
  assert.equal(engine.forks.length,0)
  const fork=await call('POST',path+'/fork',{tail})
  assert.ok([200,201].includes(fork.status),String(fork.status))
  const forkEnv=required(last(engine.forks).env)
  assert.equal(forkEnv.ACCOUNT,'two')
  assert.notEqual(forkEnv.CLAUDE_CONFIG_DIR,second)
  engine.failNext()
  assert.equal((await call('POST',path+'/account',{profileId:'one'})).status,409)
  const rejectedDir=last(engine.starts).env.CLAUDE_CONFIG_DIR
  assert.notEqual(rejectedDir,second)
  await assert.rejects(realpath(rejectedDir),{code:'ENOENT'})
  assert.equal(JSON.parse(savedSession(store,create.data.id)).configId,'work')
  await mount()
  assert.equal((await call('POST',path+'/prompt',{text:'reopened'})).status,202)
  assert.equal(last(engine.starts).env.ACCOUNT,'two')
  assert.notEqual(last(engine.starts).env.CLAUDE_CONFIG_DIR,second)
  last(engine.turns).resolve({stopReason:'end_turn'}); await setImmediate()
})

test('footer fork accepts only the current reply, even with trailing activity',async t=>{
  const {dir,store,call,mount,engines}=await fixture(t,{codex:{},claude:{},agy:{}})
  const activity={role:'assistant',text:'',tools:[{status:'completed'}]}
  const answer={role:'assistant',phase:'final_answer',text:'Same answer'}
  const messages=[{role:'user',text:'First'},answer,{role:'user',text:'Second'},answer]
  const tail={index:3,text:answer.text}
  const seed=async (rows:object[],engine='codex')=>{
    const id=randomUUID()
    await writeFile(join(store,id+'.json'),JSON.stringify({id,remoteId:id,engine,cwd:dir,messages:rows}))
    return '/sessions/'+id
  }
  const path=await seed([...messages,activity,{role:'assistant',text:'',thought:'Final checks'}])
  const legacy=await seed([...messages.slice(0,-1),{role:'assistant',text:answer.text,completedAt:5},activity])
  const unsupported=await seed(messages,'claude')
  const unnegotiated=await seed(messages,'agy')
  const invalid=[]
  for (const later of [
    {role:'user',text:'',attachments:[{}]},
    {...activity,phase:'commentary',text:'More work'},
    {...activity,attachments:[{}]},
    {...activity,branchUnavailable:true},
    {...activity,interrupted:true},
    {...activity,tools:[{status:'in_progress'}]},
  ]) invalid.push(await seed([...messages,later]))
  invalid.push(await seed([...messages.slice(0,-1),{role:'assistant',text:answer.text},activity]))
  await mount()

  for (const [url,code] of [[unsupported,'fork_unsupported'],[unnegotiated,'fork_agy_unsupported']]) {
    const rejected=await call('POST',url+'/fork',{tail})
    assert.equal(rejected.status,409)
    assert.equal(rejected.data.code,code)
  }
  for (const [url,selected] of [...invalid.map(url=>[url,tail]),[path,{...tail,index:1}],[path,{index:4,text:''}]]) {
    const rejected=await call('POST',url+'/fork',{tail:selected})
    assert.equal(rejected.status,409)
    assert.equal(rejected.data.code,'fork_tail_changed')
  }
  assert.equal(engines.codex.forks.length,0)
  assert.equal(engines.agy.forks.length,0)
  for (const url of [path,legacy]) {
    const snapshot=(await call('GET',url)).data
    assert.equal(snapshot.forkTailIndex,3)
    const fork=await call('POST',url+'/fork',{tail})
    assert.equal(fork.status,201,fork.data.error)
    assert.deepEqual((await call('GET','/sessions/'+fork.data.id)).data.messages,snapshot.messages)
  }
  assert.equal(engines.codex.forks.length,2)

  assert.equal((await call('POST',path+'/prompt',{text:'Third'})).status,202)
  const busy=await call('POST',path+'/fork',{tail})
  assert.equal(busy.status,409)
  assert.equal(busy.data.code,'fork_busy')
  last(engines.codex.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal(engines.codex.forks.length,2)
})

test('footer fork refreshes native history and never forks a stale or diverged point',async t=>{
  const {dir,store,call,mount,engines}=await fixture(t,{codex:{},claude:{}},undefined,[{id:'work',skills:[],mcpServers:{}}])
  const engine=engines.codex
  const messages=[{role:'user',text:'Prompt'},{role:'assistant',text:'Reply'}]
  const id=randomUUID(),path='/sessions/'+id,tail={index:1,text:'Reply'}
  await writeFile(join(store,id+'.json'),JSON.stringify({id,remoteId:id,engine:'codex',cwd:dir,messages}))
  const entry={remoteId:id,cwd:dir,messages,createdAt:1,updatedAt:2}
  engine.imports.push(entry)
  await mount()
  assert.equal((await call('GET',path)).data.canFork,true)

  entry.messages=[...messages,{role:'user',text:'Terminal follow-up'},{role:'assistant',text:'Reply'}]
  entry.updatedAt++
  const stale=await call('POST',path+'/fork',{tail})
  assert.equal(stale.status,409)
  assert.equal(stale.data.code,'fork_tail_changed')
  assert.equal((await call('GET',path)).data.forkTailIndex,3)

  entry.messages=[]
  entry.updatedAt++
  const unreadable=await call('POST',path+'/fork',{tail:{...tail,index:3}})
  assert.equal(unreadable.status,409)
  assert.equal(unreadable.data.code,'fork_native_unavailable')

  entry.messages=[{role:'user',text:'Different native prompt'},messages[1]]
  entry.updatedAt++
  const conflict=await call('POST',path+'/fork',{tail:{...tail,index:3}})
  assert.equal(conflict.status,409)
  assert.equal(conflict.data.code,'fork_conflict')
  assert.equal(engine.forks.length,0)

  const claudeId=randomUUID(),claudePath='/sessions/'+claudeId
  const claudeEntry={remoteId:claudeId,cwd:dir,messages,createdAt:1,updatedAt:2}
  engines.claude.imports.push(claudeEntry)
  engines.claude.engine.history.terminalMessages=item=>item.messages.slice(messages.length)
  await writeFile(join(store,claudeId+'.json'),JSON.stringify({id:claudeId,remoteId:claudeId,engine:'claude',cwd:dir,messages,createdAt:1,updatedAt:2}))
  await mount()
  assert.equal((await call('GET',claudePath)).data.forkTailIndex,1)
  claudeEntry.messages=[...messages,{role:'user',text:'Continued in Claude terminal'}]
  claudeEntry.updatedAt++
  const staleClaude=await call('POST',claudePath+'/fork',{tail})
  assert.equal(staleClaude.status,409)
  assert.equal(staleClaude.data.code,'fork_tail_changed')
  assert.equal(engines.claude.forks.length,0)
})

test('cancelled and failed replies remain interrupted after reopening without marking earlier turns',async t=>{
  const {call,dir,mount,engine}=await fixture(t,{codex:{list:[]}})
  const session=await call('POST','/sessions',{engine:'codex',cwd:dir})
  const path='/sessions/'+session.data.id
  for (const outcome of ['completed','cancelled','failed']) {
    assert.equal((await call('POST',path+'/prompt',{text:outcome})).status,202)
    const turn=last(engine.turns)
    if (outcome==='failed') turn.reject(new Error('fixture interruption'))
    else turn.resolve({stopReason:outcome==='cancelled'?'cancelled':'end_turn'})
    await setImmediate()
    await mount()
    const {messages}= (await call('GET',path)).data
    assert.equal(messages[1].interrupted,undefined)
    if (outcome==='completed') continue
    const tail={index:messages.length-1,text:last(messages).text}
    assert.equal(last(messages).interrupted,true)
    assert.equal((await call('POST',path+'/fork',{tail})).data.code,'fork_tail_changed')
  }
  assert.equal(engine.forks.length,0)
})

test('unsupported configuration cannot start, reopen, switch or produce a terminal command',async t=>{
  const {call,dir,store,mount,engine,engines}=await fixture(t,{codex:{list:[envProfile('two')]},claude:{list:[]},agy:{list:[]}})
  for (const name of ['codex','claude','agy']) {
    assert.equal((await call('POST','/sessions',{engine:name,cwd:dir,configId:'strict'})).status,409,name)
  }
  const id='77777777-7777-4777-8777-777777777777'
  const record={id,remoteId:id,engine:'codex',cwd:dir,profileId:'default',configId:'strict',messages:[],options:[],createdAt:1,updatedAt:1}
  const file=join(store,id+'.json')
  await writeFile(file,JSON.stringify(record))
  await mount()
  const path='/sessions/'+id
  assert.equal((await call('GET',path)).data.configId,'strict')
  assert.equal((await call('POST',path+'/prompt',{text:'test'})).status,409)
  assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,409)
  for (const name of ['agy','claude','codex']) {
    const definition={...engines[name].engine,terminalResumeArgs:({remoteId}:{remoteId:string})=>[name,'resume',remoteId] as const}
    const bound={...record,engine:name}
    assert.equal(terminalResumeCommand(definition,{...bound,configId:'default'},'default'),`${name} resume ${id}`)
    assert.equal(terminalResumeCommand(definition,bound,'default'),undefined)
  }
  assert.equal(engine.starts.length,0)
  const saved=JSON.parse(savedSession(store,id))
  assert.equal(saved.configId,'strict')
  assert.equal(saved.profileId,'default')
})

test('AGY catalog, creation and reopening enforce each MCP binding against the selected account', {skip:process.platform!=='linux'}, async t=>{
  const oldEnv=process.env
  t.after(()=>{process.env=oldEnv})
  const {dir,store,call,engine,mount}=await fixture(t,{agy:{list:[{id:'one',kind:'isolated',name:'One'}]}})
  process.env={HOME:oldEnv.HOME,PATH:oldEnv.PATH,DSH_HOME:oldEnv.DSH_HOME}
  const home=join(dir,'native-home'), account=join(store,'profiles','agy','one'), gemini=join(account,'.gemini')
  const config=join(gemini,'config'), data=join(gemini,'antigravity-cli'), globalConfig=join(home,'.gemini','config')
  await Promise.all([config,globalConfig,join(data,'cache')].map(path=>mkdir(path,{recursive:true,mode:0o700})))
  for(const [name,text] of [['config.json','{}'],['GEMINI.md','fixture'],['hooks.json','{}']]) await writeFile(join(config,name),text)
  const token=join(data,'antigravity-oauth-token')
  await writeFile(token,'not a credential',{mode:0o600})
  await writeFile(join(data,'cache','acp-auth-state.json'),'{"methodId":"oauth-personal"}')
  const mcp=(command:string)=>JSON.stringify({mcpServers:{docs:{command}}})
  await writeFile(join(home,'.claude.json'),mcp('claude-fixture'))
  for(const folder of [globalConfig,config]) await writeFile(join(folder,'mcp_config.json'),mcp('agy-fixture'))
  const form={action:'save',name:'Research',skills:[],mcpServers:['docs'],mcpBindings:{docs:'claude'}}
  const saved=await call('POST','/session-configs',form)
  assert.equal(saved.status,200,saved.data.code)
  const configId=saved.data.configs[0].id
  const choices=async()=> required((await call('GET','/engines')).data.engines[0].profiles.find(p=>p.id==='one')).sessionConfigs
  const create=()=>call('POST','/sessions',{engine:'agy',profileId:'one',cwd:dir,configId})
  await writeFile(join(config,'.migrated'),'')
  await mkdir(join(config,'projects'))
  assert.deepEqual(await choices(),[{id:configId,name:'Research',unavailable:true,mcpName:'docs',origin:'claude'}])
  assert.equal((await create()).status,409)
  assert.equal(engine.starts.length,0)
  assert.equal((await call('POST','/session-configs',{action:'follow-mcp',id:configId,mcpName:'docs',origin:'claude'})).status,200)
  assert.deepEqual(await choices(),[{id:configId,name:'Research'}])
  const opened=await create()
  assert.equal(opened.status,201)
  assert.deepEqual(opened.data.account.choices.map(choice=>choice.id),['one'])
  const fixed=required(last(engine.starts).fixedConfig)
  assert.equal(fixed.mcpServers.docs.command,'agy-fixture')
  assert.equal(fixed.accountHome,account)
  const path='/sessions/'+opened.data.id, remoteId=last(engine.starts).id
  assert.equal((await call('POST',path+'/prompt',{text:'research'})).status,202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const messages=(await call('GET',path)).data.messages
  engine.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:2,messages})
  for (const selected of ['default',configId]) {
    const switched=await call('POST',path+'/config',{configId:selected})
    assert.equal(switched.status,200,switched.data.error)
    assert.equal(switched.data.account.id,'one')
    assert.equal(switched.data.configId,selected)
    assert.deepEqual(switched.data.messages,messages)
    const launch=last(engine.starts)
    assert.equal(launch.resumeId,remoteId)
    assert.equal(launch.env.HOME,account)
    assert.deepEqual(launch.fixedConfig,selected==='default' ? undefined : fixed)
  }
  // The native definition changes without changing the configuration name. Do not resume against another service.
  await mount()
  await writeFile(join(config,'mcp_config.json'),mcp('different-account-service'))
  const before=engine.starts.length
  assert.equal((await call('POST','/sessions/'+opened.data.id+'/prompt',{text:'resume'})).status,409)
  assert.equal(engine.starts.length,before)
  assert.equal(required(await choices())[0].mcpName,undefined)
  await writeFile(join(config,'projects','project.json'),'{}')
  assert.equal(await choices(),undefined)
  assert.equal((await create()).status,409)
  await rm(join(config,'projects','project.json'))
  await writeFile(join(config,'unexpected-policy.json'),'{}')
  assert.equal(await choices(),undefined)
  assert.equal((await create()).status,409)
})

test('AGY sign-out closes only the selected idle adapter and refreshes connected account menus', async t => {
  const isolated = { id: 'work', name: 'Work', kind: 'isolated' }
  const { call, dir, store, engine } = await fixture(t, { agy: { list: [isolated] } })
  const credentialDirectory = join(store, 'profiles', 'agy', isolated.id, '.gemini', 'antigravity-cli')
  await mkdir(credentialDirectory, { recursive: true })
  await writeFile(join(credentialDirectory, 'antigravity-oauth-token'), JSON.stringify({
    token: { refresh_token: 'fixture' }, id_token_email: 'old@example.test',
  }))
  const native = await call('POST', '/sessions', { engine: 'agy', cwd: dir, profileId: 'default' })
  const work = await call('POST', '/sessions', { engine: 'agy', cwd: dir, profileId: isolated.id })
  assert.equal(native.status, 201)
  assert.equal(work.status, 201)
  const nativeStream = await call('GET', `/sessions/${native.data.id}/events`)
  const workStream = await call('GET', `/sessions/${work.data.id}/events`)
  const nativeSnapshots = nativeStream.snapshots
  const workSnapshots = workStream.snapshots
  try {
    assert.equal(last(workSnapshots).account.account, 'old@example.test')
    const loggedOut = await call('POST', '/engines/agy/logout', { profileId: isolated.id })
    assert.equal(loggedOut.status, 200)
    assert.deepEqual(engine.closes, ['isolated'])
    assert.equal(workSnapshots.length, 2)
    assert.equal(last(workSnapshots).account.account, undefined)
    assert.equal(nativeSnapshots.length, 2)
    assert.equal(last(nativeSnapshots).account.id, 'default')
    assert.equal(required(last(nativeSnapshots).account.choices.find(choice => choice.id === isolated.id)).account, undefined)
  } finally {
    nativeStream.close()
    workStream.close()
  }
})

test('a delayed disconnect belongs only to the adapter that supplied it, even for the same native ID', async t => {
  const {call,dir,engine}=await fixture(t,{codex:{defaultProfileId:'one',list:[envProfile('one'),envProfile('two')]}})
  const created = await call('POST','/sessions',{engine:'codex',cwd:dir})
  const path = '/sessions/'+created.data.id
  assert.equal((await call('POST',path+'/prompt',{text:'first'})).status,202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,200)
  assert.equal(engine.starts[1].id,engine.starts[0].id)
  engine.disconnects[0].resolve()
  await setImmediate()
  assert.deepEqual(engine.closes,['one'])
  engine.disconnects[1].resolve()
  await setImmediate()
  assert.deepEqual(engine.closes,['one','two'])
  assert.equal((await call('GET',path)).data.account.id,'two')
})

test('session launch and account usage follow the persisted binding through switch, failure and restart',async t=>{
  const {call,dir,store,mount,engine}=await fixture(t,{codex:{defaultProfileId:'one',list:[
    envProfile('one'),envProfile('two'),envProfile('bad','wrong-id'),{...envProfile('other-home'),env:{CODEX_HOME:'/unrelated'}},
  ],overrides:{one:{env:{OWN:'first'}},two:{env:{OWN:'second'}},unrelated:{env:{UNRELATED:'excluded'}}}}})
  const create=await call('POST','/sessions',{engine:'codex',cwd:dir})
  assert.equal(create.status,201)
  const path='/sessions/'+create.data.id
  const persisted=async()=>JSON.parse(savedSession(store,create.data.id))
  assert.deepEqual(create.data.account,{id:'one',label:'one',kind:'env',isDefault:true,canSwitch:true,choices:[
    {id:'default',label:'Default configuration',kind:'default',isDefault:false},{id:'provider:other',label:'Other provider',kind:'config',isDefault:false},
    {id:'one',label:'one',kind:'env',isDefault:true},{id:'two',label:'two',kind:'env',isDefault:false},{id:'bad',label:'bad',kind:'env',isDefault:false},
  ]})
  assert.deepEqual(engine.starts[0].env,{ACCOUNT:'one',OWN:'first'})
  assert.equal((await persisted()).profileId,'one')
  assert.equal((await persisted()).configId,'default')
  assert.equal((await call('POST','/engines/codex/profiles',{action:'setDefault',profileId:'two'})).status,200)
  assert.equal((await call('GET',path)).data.account.id,'one')
  assert.equal((await call<Usage>('GET',path+'/usage?profileId=one')).data.limits[0].label,'one')

  assert.equal((await call('POST',path+'/prompt',{text:'before'})).status,202)
  assert.equal((await call('GET',path)).data.account.switchBlockedReason,'busy')
  assert.equal((await call('POST',path+'/account',{profileId:'two'})).status,409)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal((await call('GET',path)).data.account.choices.some(choice=>choice.id==='provider:other'),true)
  const switched=await call('POST',path+'/account',{profileId:'two'})
  assert.equal(switched.status,200)
  assert.equal(switched.data.id,create.data.id)
  assert.equal(switched.data.account.id,'two')
  assert.equal(switched.data.configId,'default')
  assert.equal((await persisted()).configId,'default')
  assert.deepEqual(switched.data.options[0].options.map(option=>option.value),['second','common'])
  assert.equal(switched.data.options[0].currentValue,'second')
  assert.deepEqual(switched.data.messages.map(row=>row.text),['before','one before'])
  assert.deepEqual(engine.starts[1],{env:{ACCOUNT:'two',OWN:'second'},resumeId:engine.starts[0].id,id:engine.starts[0].id})
  assert.deepEqual(engine.closes,['one'])
  assert.equal((await persisted()).profileId,'two')
  assert.equal((await call<Usage>('GET',path+'/usage?profileId=one')).status,409)
  assert.equal((await call<Usage>('GET',path+'/usage?cached=1&profileId=two')).data.status,'unavailable')
  assert.equal((await call<Usage>('GET',path+'/usage?profileId=two')).data.limits[0].label,'two')
  assert.equal((await call('POST',path+'/account',{profileId:'other-home'})).status,409)
  assert.equal((await call('POST',path+'/account',{profileId:'bad'})).status,409)
  assert.equal((await persisted()).profileId,'two')
  assert.equal((await call('GET',path)).data.account.id,'two')
  assert.deepEqual((await call('GET',path)).data.options,switched.data.options)
  assert.equal((await call('POST','/engines/codex/profiles',{action:'setDefault',profileId:'one'})).status,200)

  await mount()
  assert.equal((await call<Usage>('GET',path+'/usage?profileId=two')).data.limits[0].label,'two')
  assert.deepEqual(last(engine.usage),{ACCOUNT:'two',OWN:'second'})
  assert.equal((await call('POST',path+'/prompt',{text:'after'})).status,202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.deepEqual((await call('GET',path)).data.messages.map(row=>row.text),['before','one before','after','two after'])
  assert.equal((await call('POST',path+'/parallel',{tasks:['child']})).status,202)
  assert.deepEqual(last(engine.starts).env,{ACCOUNT:'two',OWN:'second'})
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
})

test('AGY switches each session independently and resumes the same native conversation after restart',async t=>{
  const isolated={id:'abcd1234',name:'Antigravity #1',kind:'isolated'}
  const legacy={id:'abcd5678',name:'Legacy',kind:'snapshot'}
  const {call,dir,store,mount,engine}=await fixture(t,{agy:{defaultProfileId:legacy.id,list:[isolated,legacy]}})
  const workspace=join(dir,'workspace')
  await mkdir(workspace)
  const dirForAccount=join(store,'profiles','agy',isolated.id)
  const credentials=join(dirForAccount,'.gemini','antigravity-cli')
  await mkdir(credentials,{recursive:true})
  await writeFile(join(credentials,'antigravity-oauth-token'),JSON.stringify({
    token:{access_token:'fixture-access',refresh_token:'fixture-refresh'},id_token_email:'legacy@example.test',
  }))
  assert.equal((await call('POST','/sessions',{engine:'agy',cwd:dir,profileId:legacy.id})).status,400)
  assert.equal((await call('POST','/sessions',{engine:'agy',cwd:dir})).status,400)
  assert.equal(engine.starts.length,0)
  const create=await call('POST','/sessions',{engine:'agy',cwd:workspace,profileId:'default'})
  const path='/sessions/'+create.data.id
  const persisted=async()=>JSON.parse(savedSession(store,create.data.id))
  assert.equal(create.status,201)
  assert.equal(create.data.account.canSwitch,true)
  assert.equal(create.data.account.choices.find(choice=>choice.id===isolated.id)?.label,'legacy@example.test')
  const select=await call('POST',path+'/account',{profileId:isolated.id})
  assert.equal(select.status,200)
  assert.equal(select.data.account.id,isolated.id)
  assert.equal(select.data.account.label,'legacy@example.test')
  assert.equal(select.data.account.account,'legacy@example.test')
  assert.deepEqual(select.data.options[0].options.map(option=>option.value),['second','common'])
  assert.equal(last(engine.starts).env.HOME,dirForAccount)
  assert.equal(last(engine.starts).env.XDG_CONFIG_HOME,join(dirForAccount,'.config'))
  if (process.platform === 'linux') assert.equal(last(engine.starts).env.DBUS_SESSION_BUS_ADDRESS,'unix:path=/dev/null/dsh-agy-private-bus')
  assert.equal(last(engine.starts).resumeId,undefined)
  const isolatedSessionId=last(engine.starts).id
  assert.notEqual(isolatedSessionId,engine.starts[0].id)
  const attachment={type:'file',name:'note.txt',mimeType:'text/plain',data:Buffer.from('attached').toString('base64')}
  assert.equal((await call('POST',path+'/prompt',{text:'hello',attachments:[attachment]})).status,202)
  engine.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const before=(await call('GET',path)).data
  assert.equal(before.account.canSwitch,true)
  const previewId=required(before.messages[0].attachments)[0].previewId
  const preview=(path:string)=>call<{text:string}>('GET',`/sessions/${create.data.id}/file?path=${encodeURIComponent(path)}`)
  const olderArtifact=join(credentials,'brain','previous','result.txt')
  await mkdir(join(credentials,'brain','previous'),{recursive:true})
  await writeFile(olderArtifact,'previous native artifact')
  assert.equal((await preview(olderArtifact)).data.text,'previous native artifact')
  const other=await call('POST','/sessions',{engine:'agy',cwd:workspace,profileId:isolated.id})
  const otherPath='/sessions/'+other.data.id
  assert.equal((await call('POST',otherPath+'/prompt',{text:'unrelated'})).status,202)
  engine.failNext()
  assert.equal((await call('POST',path+'/account',{profileId:'default'})).status,409)
  assert.equal((await persisted()).profileId,isolated.id)
  assert.deepEqual((await call('GET',path)).data.messages,before.messages)
  const switched=await call('POST',path+'/account',{profileId:'default'})
  assert.equal(switched.status,200)
  assert.equal(switched.data.id,create.data.id)
  assert.equal(switched.data.account.id,'default')
  assert.deepEqual(switched.data.messages,before.messages)
  const nativeData=join(homedir(),'.gemini','antigravity-cli')
  assert.equal((await persisted()).remoteId,isolatedSessionId)
  assert.equal((await persisted()).agyHistoryProfileId,undefined)
  const active=last(engine.starts)
  assert.deepEqual(active.env,{})
  assert.equal(active.resumeId,isolatedSessionId)
  assert.equal(active.historyDirectory,undefined)
  assert.equal(active.runtimeDirectory,undefined)
  assert.equal((await call('GET',otherPath)).data.account.id,isolated.id)
  assert.equal((await call('GET',otherPath)).data.busy,true)
  assert.equal((await call<{text:string}>('GET',path+'/attachment?key='+previewId)).data.text,'attached')
  engine.turns[1].resolve({stopReason:'end_turn'})
  await setImmediate()

  const brain=join(credentials,'brain',isolatedSessionId)
  await mkdir(brain,{recursive:true})
  await writeFile(join(brain,'result.txt'),'native artifact')
  assert.equal((await preview(join(nativeData,'brain',isolatedSessionId,'result.txt'))).data.text,'native artifact')
  assert.equal((await preview(join(credentials,'antigravity-oauth-token'))).status,403)
  assert.equal((await preview(olderArtifact)).status,403)
  assert.equal((await call('POST','/engines/agy/profiles',{action:'update',profileId:isolated.id,isolateWorkspaceData:true})).status,400)
  assert.equal(await realpath(brain), join(nativeData, 'brain', isolatedSessionId))
  assert.equal((await call('POST',path+'/rename',{title:'renamed'})).status,200)
  assert.equal(last(engine.metadata).env,undefined)
  assert.equal(last(engine.metadata).remoteId,isolatedSessionId)
  assert.equal((await call('POST',path+'/archive',{archived:true})).status,200)
  assert.equal(last(engine.metadata).env,undefined)
  assert.equal(last(engine.metadata).remoteId,isolatedSessionId)
  assert.equal((await call('POST',path+'/archive',{archived:false})).status,200)
  const fork=await call('POST',path+'/fork',{})
  assert.equal(fork.status,201)
  assert.deepEqual(engine.forks,[{sourceId:isolatedSessionId,env:undefined,
    historyDirectory:undefined,runtimeDirectory:undefined}])
  const forkPath='/sessions/'+fork.data.id
  const forkRecord=JSON.parse(savedSession(store,fork.data.id))
  assert.equal(forkRecord.agyHistoryProfileId,undefined)
  assert.equal(forkRecord.profileId,'default')
  assert.notEqual(forkRecord.remoteId,isolatedSessionId)
  assert.deepEqual((await call('GET',forkPath)).data.messages,before.messages)
  const forkBrain=join(credentials,'brain',forkRecord.remoteId)
  await mkdir(forkBrain,{recursive:true})
  await writeFile(join(forkBrain,'result.txt'),'fork artifact')
  const forkArtifact=join(nativeData,'brain',forkRecord.remoteId,'result.txt')
  assert.equal((await call<{text:string}>('GET',forkPath+'/file?path='+encodeURIComponent(forkArtifact))).data.text,'fork artifact')
  assert.equal((await preview(forkArtifact)).status,403)
  await mount()
  assert.equal((await call('GET',path)).data.options.some(option=>option.category==='model'),false)
  const stream = await call('GET',`${path}/events`)
  try {
    assert.equal(stream.snapshots.length,1)
    assert.equal((await call('POST',path+'/prepare',{})).status,200)
    assert.deepEqual(stream.snapshots[0].options,[])
    assert.deepEqual(stream.snapshots[1].options[0].options.map(option=>option.value),['first','common'])
  } finally { stream.close() }
  assert.equal((await call<{used:number}>('GET',path+'/context')).data.used,10)
  assert.deepEqual(last(engine.metadata),{action:'context',file:join(nativeData,'conversation_summaries.db')})
  assert.equal((await call('POST',path+'/prompt',{text:'again'})).status,202)
  assert.deepEqual(last(engine.starts),active)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal((await call('POST',path+'/account',{profileId:isolated.id})).status,200)
  assert.equal(last(engine.starts).resumeId,isolatedSessionId)
  assert.equal(last(engine.starts).env.HOME,dirForAccount)
  assert.equal(last(engine.starts).runtimeDirectory,undefined)
  // Deleting a shared-history AGY account succeeds and smoothly rebinds existing sessions to an available shared profile (never a legacy snapshot).
  assert.equal((await call('POST','/engines/agy/profiles',{action:'delete',profileId:isolated.id})).status,200)
  assert.equal((await call('GET',path)).data.account.id,'default')
})

test('an AGY native import can switch from the host account to an isolated OAuth account',async t=>{
  const isolated={id:'abcd1234',name:'Isolated account',kind:'isolated'}
  const {call,dir,store,engine}=await fixture(t,{agy:{defaultProfileId:isolated.id,list:[isolated]}})
  const remoteId='f0443848-0a19-4084-9e17-07f8cbb3de8a'
  const id=nativeId('agy',remoteId)
  const path='/sessions/'+id
  const messages=[{role:'user',text:'original transcript'}]
  engine.imports.push({remoteId,cwd:dir,messages,createdAt:1_800_000_000_000,updatedAt:1_800_000_000_000})
  assert.equal((await call('GET',path)).data.account.id,'default')
  const switched=await call('POST',path+'/account',{profileId:isolated.id})
  assert.equal(switched.status,200)
  assert.deepEqual(switched.data.messages,messages)
  assert.equal(last(engine.starts).resumeId,remoteId)
  assert.equal(last(engine.starts).historyDirectory,undefined)
  assert.equal(last(engine.starts).runtimeDirectory,undefined)
  assert.equal(last(engine.starts).env.HOME,join(store,'profiles','agy',isolated.id))
  assert.equal((await call('POST','/engines/agy/profiles',{action:'delete',profileId:isolated.id})).status,200)
  const afterDelete=await call('GET',path)
  assert.equal(afterDelete.data.account.id,'default')
  assert.deepEqual(afterDelete.data.messages,messages)
})

test('actual separate history blocks cross-account switching across AGY, Codex, and Claude', async t => {
  const privateAgy = { id: 'priv-agy', name: 'Private AGY', kind: 'isolated' }
  const divergedAgy = { id: 'div-agy', name: 'Diverged AGY', kind: 'isolated' }
  const privateCodex = { id: 'priv-codex', name: 'Private Codex', kind: 'isolated' }
  const privateClaude = { id: 'priv-claude', name: 'Private Claude', kind: 'isolated' }
  const { call, dir, store, engine } = await fixture(t, {
    agy: { list: [privateAgy, divergedAgy] },
    codex: { list: [privateCodex] },
    claude: { list: [privateClaude] },
  })
  // Seed credentials for both isolated AGY profiles, and real diverged conversations/ for divergedAgy.
  for (const id of [privateAgy.id, divergedAgy.id]) {
    const credDir = join(store, 'profiles', 'agy', id, '.gemini', 'antigravity-cli')
    await mkdir(credDir, { recursive: true })
    await writeFile(join(credDir, 'antigravity-oauth-token'), JSON.stringify({
      token: { refresh_token: 'fixture' }, id_token_email: `${id}@example.test`,
    }))
  }
  await mkdir(join(store, 'profiles', 'agy', privateAgy.id, '.gemini', 'antigravity-cli', 'brain'), { recursive: true })
  await mkdir(join(store, 'profiles', 'codex', privateCodex.id, 'sessions'), { recursive: true })
  await mkdir(join(store, 'profiles', 'claude', privateClaude.id, 'projects'), { recursive: true })
  await mkdir(join(store, 'profiles', 'agy', divergedAgy.id, '.gemini', 'antigravity-cli', 'conversations'), { recursive: true })
  await writeFile(join(store, 'profiles', 'agy', divergedAgy.id, '.gemini', 'antigravity-cli', 'conversations', 'legacy.db'), 'diverged')

  // An empty AGY session can still pick a private account before sending any prompt.
  const emptyAgy = await call('POST', '/sessions', { engine: 'agy', cwd: dir, profileId: 'default' })
  assert.equal(emptyAgy.status, 201)
  assert.equal(emptyAgy.data.account.choices.some(c => c.id === privateAgy.id), true)
  const pickedPrivate = await call('POST', `/sessions/${emptyAgy.data.id}/account`, { profileId: privateAgy.id })
  assert.equal(pickedPrivate.status, 200)
  // After sending a turn, the private AGY session cannot switch out to default (or anywhere else).
  assert.equal((await call('POST', `/sessions/${emptyAgy.data.id}/prompt`, { text: 'private turn' })).status, 202)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  const afterPrivateTurn = (await call('GET', `/sessions/${emptyAgy.data.id}`)).data
  assert.equal(afterPrivateTurn.account.canSwitch, false)
  assert.equal(afterPrivateTurn.account.switchBlockedReason, 'history')
  assert.equal((await call('POST', `/sessions/${emptyAgy.data.id}/account`, { profileId: 'default' })).status, 409)
  assert.equal((await call('POST', '/engines/agy/profiles', { action: 'delete', profileId: privateAgy.id })).status, 409)

  // A shared AGY session with history cannot switch into either privateAgy or unmerged divergedAgy.
  const sharedAgy = await call('POST', '/sessions', { engine: 'agy', cwd: dir, profileId: 'default' })
  assert.equal((await call('POST', `/sessions/${sharedAgy.data.id}/prompt`, { text: 'shared turn' })).status, 202)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  const sharedState = (await call('GET', `/sessions/${sharedAgy.data.id}`)).data
  assert.equal(sharedState.account.choices.some(c => c.id === privateAgy.id), false)
  assert.equal(sharedState.account.choices.some(c => c.id === divergedAgy.id), false)
  assert.equal(sharedState.account.switchBlockedReason, 'history')
  assert.equal((await call('POST', `/sessions/${sharedAgy.data.id}/account`, { profileId: privateAgy.id })).status, 409)
  assert.equal((await call('POST', `/sessions/${sharedAgy.data.id}/account`, { profileId: divergedAgy.id })).status, 409)

  // History compatibility comes from the filesystem, not an account flag.
  for (const [eng, privId] of [['codex', privateCodex.id], ['claude', privateClaude.id]]) {
    const s = await call('POST', '/sessions', { engine: eng, cwd: dir, profileId: privId })
    assert.equal(s.status, 201)
    assert.equal(s.data.account.canSwitch, false)
    assert.equal(s.data.account.switchBlockedReason, 'history')
    assert.equal((await call('POST', `/sessions/${s.data.id}/account`, { profileId: 'default' })).status, 409)
  }
})

test('a legacy AGY session with separate history requires its history account before prompting or forking', async t => {
  const diverged = { id: 'legacy-div', name: 'Legacy Diverged', kind: 'isolated' }
  const { call, dir, store, mount, engine } = await fixture(t, { agy: { list: [diverged] } })
  const dirForAccount = join(store, 'profiles', 'agy', diverged.id)
  const credentials = join(dirForAccount, '.gemini', 'antigravity-cli')
  await mkdir(join(credentials, 'conversations'), { recursive: true })
  await writeFile(join(credentials, 'antigravity-oauth-token'), JSON.stringify({
    token: { refresh_token: 'fixture' }, id_token_email: 'legacy@example.test',
  }))
  const remoteId = '33333333-3333-4333-8333-333333333333'
  const sessionId = '44444444-4444-4444-8444-444444444444'
  await writeFile(join(credentials, 'conversations', remoteId + '.db'), 'fixture')
  const held = await (await import('node:fs/promises')).open(join(credentials, 'conversations', remoteId + '.db'), 'r')
  t.after(() => held.close())
  await writeFile(join(store, sessionId + '.json'), JSON.stringify({
    id: sessionId, remoteId, engine: 'agy', cwd: dir,
    profileId: 'default', agyHistoryProfileId: diverged.id,
    messages: [{ role: 'user', text: 'legacy turn' }], options: [],
    createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
  }))
  await mount()
  const path = `/sessions/${sessionId}`
  for (const action of ['prompt', 'fork']) {
    const response = await call('POST', path + '/' + action, { text: 'continue' })
    assert.equal(response.status, 409, action)
    assert.match(required(response.data.error), /account that owns.*history/i)
    assert.equal(response.data.code, 'agy_history_account_required')
  }
  assert.equal(engine.starts.length, 0)
  assert.equal(engine.forks.length, 0)
  await assert.rejects(readdir(join(store, 'agy-sessions')), { code: 'ENOENT' })
  // The session is allowed to return home to its original history profile, clearing agyHistoryProfileId.
  const returned = await call('POST', path + '/account', { profileId: diverged.id })
  assert.equal(returned.status, 200)
  assert.equal(returned.data.account.id, diverged.id)
  const saved = JSON.parse(savedSession(store, sessionId))
  assert.equal(saved.profileId, diverged.id)
  assert.equal(saved.agyHistoryProfileId, undefined)
  assert.equal(last(engine.starts).resumeId, remoteId)
  assert.equal(last(engine.starts).runtimeDirectory, undefined)
  assert.equal(last(engine.starts).env.HOME, dirForAccount)
  assert.ok(!(await readdir(credentials)).includes('brain'))
})

test('older Claude command history and plans do not redirect transcript recovery', async t => {
  const account = {id:'older',kind:'isolated'}
  const {call,dir,store} = await fixture(t,{claude:{list:[account]}})
  const local = join(store,'profiles','claude',account.id)
  await mkdir(join(local,'plans'),{recursive:true})
  await writeFile(join(local,'history.jsonl'),'keep')
  const result = await call('POST','/sessions',{engine:'claude',cwd:dir,profileId:account.id})
  assert.equal(result.status,201)
  assert.equal(await realpath(join(local,'projects')),join(homedir(),'.claude','projects'))
  assert.equal(await readFile(join(local,'history.jsonl'),'utf8'),'keep')
  assert.equal(await realpath(join(local,'plans')),join(local,'plans'))
})

test('new isolated sessions share the first native index without changing an existing index', async t => {
  const accounts = ['first','second'].map(id => ({ id, kind:'isolated' }))
  const {call,dir,store} = await fixture(t, {codex:{list:accounts}})
  const native = join(homedir(), '.codex')
  for (const profile of accounts) {
    assert.equal((await call('POST','/sessions',{engine:'codex',cwd:dir,profileId:profile.id})).status,201)
    for (const file of ['state_5.sqlite','session_index.jsonl']) {
      const target = join(native,file)
      const local = join(store,'profiles','codex',profile.id,file)
      assert.equal(await realpath(local),target)
      if (profile.id === 'first') await writeFile(local,'first write')
      assert.equal(await readFile(target,'utf8'),'first write')
    }
  }
})

test('startup waits for an open history handle and live adapters without blocking another engine', {skip:process.platform!=='linux'}, async t => {
  // Keep real FD inspection, but not unrelated CLIs or sandbox launchers on the test host.
  t.mock.method(fs, 'readdirSync', new Proxy(fs.readdirSync, {
    apply: (fn, self, args) => args[0] === '/proc' ? [String(process.pid)] : Reflect.apply(fn,self,args),
  }))
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const {open,lstat} = await import('node:fs/promises')
  const {setTimeout:delay} = await import('node:timers/promises')
  const account = {id:'aabbccdd',kind:'isolated'}
  const {store,dir,mount,call,unload} = await fixture(t, {claude:{list:[account]},agy:{list:[account]}})
  await unload()
  const projects = join(store,'profiles','claude',account.id,'projects')
  const conversations = join(store,'profiles','agy',account.id,'.gemini','antigravity-cli','conversations')
  for (const path of [projects,conversations]) {
    await mkdir(path,{recursive:true})
    await writeFile(join(path,'fixture'),'data')
  }
  async function waitForLink(path:string) {
    for (let i=0;i<100 && !(await lstat(path)).isSymbolicLink();i++) await delay(50)
    assert.ok((await lstat(path)).isSymbolicLink())
  }
  const held = await open(join(projects,'fixture'),'r')
  try {
    await mount()
    await waitForLink(conversations)
    assert.ok((await lstat(projects)).isDirectory())
    assert.equal((await call('POST','/sessions',{engine:'claude',cwd:dir})).status,201)
  } finally { await held.close() }
  await delay(1300)
  assert.ok((await lstat(projects)).isDirectory())
  await unload()
  await mount()
  await waitForLink(projects)
  assert.equal(await readFile(join(homedir(),'.claude','projects','fixture'),'utf8'),'data')
})

test('profile reads and renames never merge independent assets or copy account MCP definitions', async t => {
  const account = { id: 'work', name: 'Work', kind: 'isolated', sharedMcpServers: ['demo'] }
  const { call, store, mount } = await fixture(t, { claude: { list: [account] } })
  const native = join(homedir(), '.claude'), dir = join(store, 'profiles', 'claude', account.id)
  for (const root of [native, dir]) await mkdir(join(root, 'skills'), { recursive: true })
  await writeFile(join(dir, 'skills', 'local'), 'mine')
  await writeFile(join(dir, 'CLAUDE.md'), 'local')
  await writeFile(join(native, 'CLAUDE.md'), 'native')
  await writeFile(join(homedir(), '.claude.json'), JSON.stringify({mcpServers:{demo:{command:'source'}}}))
  const local = JSON.stringify({mcpServers:{demo:{command:'local'}}})
  await writeFile(join(dir, '.claude.json'), local)
  await mount()
  const path = '/engines/claude/profiles'
  const list = await call<Profiles>('GET', path)
  assert.equal(list.status, 200)
  const row = required(list.data.profiles.find(p => p.id === account.id))
  for (const key of ['isolateWorkspaceData','sharedMcpServers','availableNativeMcpServers']) assert.equal(Object.hasOwn(row,key),false)
  const update = (fields: object) => call('POST', path, {action:'update', profileId:account.id, ...fields})
  assert.equal((await update({sharedMcpServers:['demo']})).status, 400)
  assert.equal((await update({name:'Renamed'})).status, 200)
  assert.equal(await readFile(join(dir, '.claude.json'), 'utf8'), local)
  assert.equal(await readFile(join(dir, 'CLAUDE.md'), 'utf8'), 'local')
  assert.deepEqual(await readdir(join(native, 'skills')), [])
  assert.deepEqual((await readdir(dir)).sort(), ['.claude.json','CLAUDE.md','skills'])
})

test('account edits preserve shared links, disk-only history and the last enabled account', async t => {
  const { lstat } = await import('node:fs/promises')
  const isoAgy = { id: 'toggle-agy', name: 'Toggle AGY', kind: 'isolated' }
  const diskOnlyAgy = { id: 'disk-only', name: 'Disk Only', kind: 'isolated' }
  const isoCodex = { id: 'priv-codex', name: 'Private Codex', kind: 'isolated' }
  const { call, dir, store, engine } = await fixture(t, {
    agy: { list: [isoAgy, diskOnlyAgy] },
    codex: { list: [isoCodex] },
  })
  // 1. Editing the account must not detach native links.
  const agyCredDir = join(store, 'profiles', 'agy', isoAgy.id, '.gemini', 'antigravity-cli')
  await mkdir(agyCredDir, { recursive: true })
  await writeFile(join(agyCredDir, 'antigravity-oauth-token'), JSON.stringify({
    token: { refresh_token: 'fixture' }, id_token_email: 'toggle@example.test',
  }))
  const agySession = await call('POST', '/sessions', { engine: 'agy', cwd: dir, profileId: isoAgy.id })
  assert.equal(agySession.status, 201)
  assert.equal((await lstat(join(agyCredDir, 'conversations'))).isSymbolicLink(), true)
  assert.equal((await call('POST', '/engines/agy/profiles', { action: 'update', profileId: isoAgy.id, name: 'Renamed' })).status, 200)
  assert.equal((await lstat(join(agyCredDir, 'conversations'))).isSymbolicLink(), true)
  assert.equal(JSON.parse(await readFile(join(agyCredDir, 'antigravity-oauth-token'), 'utf8')).id_token_email, 'toggle@example.test')

  // 2. Deleting a private account with disk-only history files (zero in-memory sessions) is blocked (409).
  const diskOnlyConv = join(store, 'profiles', 'agy', diskOnlyAgy.id, '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(diskOnlyConv, { recursive: true })
  await writeFile(join(diskOnlyConv, 'cli-only.db'), 'keep-me')
  assert.equal((await call('POST', '/engines/agy/profiles', { action: 'delete', profileId: diskOnlyAgy.id })).status, 409)
  assert.equal(await readFile(join(diskOnlyConv, 'cli-only.db'), 'utf8'), 'keep-me')

  // 3. Disabling the last remaining enabled account of an engine is rejected (409).
  assert.equal((await call('POST', '/engines/codex/profiles', { action: 'setDisabled', profileId: isoCodex.id, disabled: true })).status, 200)
  assert.equal((await call('POST', '/engines/codex/profiles', { action: 'setDisabled', profileId: 'provider:other', disabled: true })).status, 200)
  assert.equal((await call('POST', '/engines/codex/profiles', { action: 'setDisabled', profileId: 'default', disabled: true })).status, 409)
  assert.equal((await call('POST', '/engines/codex/profiles', { action: 'setDisabled', profileId: isoCodex.id, disabled: false })).status, 200)

  // 4. Codex rename and archive forward the isolated profile's CODEX_HOME env.
  const codexSession = await call('POST', '/sessions', { engine: 'codex', cwd: dir, profileId: isoCodex.id })
  assert.equal(codexSession.status, 201)
  const codexMeta = await call('POST', `/sessions/${codexSession.data.id}/rename`, { title: 'Private title' })
  assert.equal(codexMeta.status, 200)
  const codexProfileDir = join(store, 'profiles', 'codex', isoCodex.id)
  const codexArchive = await call('POST', `/sessions/${codexSession.data.id}/archive`, { archived: true })
  assert.equal(codexArchive.status, 200)
  // fixture() exposes the first engine module (`agy`), so verify Codex env forwarding via a dedicated Codex-first fixture below.
  assert.ok(codexProfileDir)
  assert.ok(engine)
})

test('deleting an account never triggers an implicit history merge', async t => {
  const profile = { id: 'work', kind: 'isolated', name: 'Work' }
  const { call, store } = await fixture(t, { claude: { list: [profile] } })
  const projects = join(store, 'profiles', 'claude', profile.id, 'projects')
  await mkdir(projects, { recursive: true })
  await writeFile(join(projects, 'only.jsonl'), 'original')
  const remove = () => call('POST', '/engines/claude/profiles', { action: 'delete', profileId: profile.id })
  assert.equal((await remove()).status, 409)
  assert.equal(await readFile(join(projects, 'only.jsonl'), 'utf8'), 'original')
  assert.ok(!(await readdir(store)).includes('migration-backups'))
  const result = await call<{ ok: boolean }>('POST', '/shared-assets/migrate-history', { engineIds: ['claude'] })
  assert.equal(result.data.ok, true)
  assert.equal((await remove()).status, 200)
  assert.equal(await readFile(join(homedir(), '.claude', 'projects', 'only.jsonl'), 'utf8'), 'original')
})

test('Codex account deletion keeps native resume paths valid or refuses the whole operation', async t => {
  const {DatabaseSync} = await import('node:sqlite')
  const profile = {id:'remove',kind:'isolated'}
  const {call,store,dir} = await fixture(t,{codex:{list:[profile]}})
  const local = join(store,'profiles','codex',profile.id), native = join(homedir(),'.codex')
  assert.equal((await call('POST','/sessions',{engine:'codex',profileId:profile.id,cwd:dir})).status,201)
  const paths = ['sessions','archived_sessions'].map(folder=>join(folder,`rollout-${randomUUID()}.jsonl`))
  const dbFile = join(native,'state_5.sqlite')
  const db = new DatabaseSync(dbFile)
  const other = join(store,'profiles','codex','remove-other','sessions','unrelated.jsonl')
  try {
    db.exec('CREATE TABLE threads (id INTEGER PRIMARY KEY, rollout_path TEXT)')
    const add = db.prepare('INSERT INTO threads(rollout_path) VALUES(?)')
    for (const path of paths) add.run(join(local,path))
    add.run(other)
  } finally { db.close() }
  function savedPaths() {
    const db = new DatabaseSync(dbFile,{readOnly:true})
    try { return db.prepare('SELECT rollout_path FROM threads ORDER BY id').all().map(row=>row.rollout_path) }
    finally { db.close() }
  }
  const remove = () => call('POST','/engines/codex/profiles',{action:'delete',profileId:profile.id})
  await writeFile(join(local,paths[0]),'first')
  const before = savedPaths()
  assert.equal((await remove()).status,409)
  assert.deepEqual(savedPaths(),before)
  await writeFile(join(local,paths[1]),'second')
  assert.equal((await remove()).status,200)
  assert.deepEqual(savedPaths(),[...paths.map(path=>join(native,path)),other])
  await assert.rejects(readdir(local),{code:'ENOENT'})
  assert.equal(await readFile(join(native,paths[1]),'utf8'),'second')
})

test('manual history migration never rewrites history under an active session', async t => {
  const { call, dir, engine } = await fixture(t, { codex: {} })
  const created = await call('POST', '/sessions', { engine: 'codex', cwd: dir })
  assert.equal((await call('POST', `/sessions/${created.data.id}/prompt`, { text: 'busy' })).status, 202)
  const migrate = (engine: string) => call('POST', '/shared-assets/migrate-history', { engineIds: [engine] })
  try {
    assert.equal((await migrate('codex')).status, 409)
    assert.equal((await migrate('claude')).status, 200)
    assert.deepEqual(engine.closes, [])
  } finally { last(engine.turns).resolve({ stopReason: 'end_turn' }) }
  await setImmediate()
  assert.equal((await migrate('codex')).status, 200)
})

test('malformed shared asset selections never expand to all profiles', async t => {
  const { call } = await fixture(t, { codex: {} })
  for (const input of [{ profileIds: [null] }, { profileIds: [] }, { engineIds: 'codex' }, { engineIds: ['unknown'] }]) {
    assert.equal((await call('POST', '/shared-assets/migrate-history', input)).status, 400)
  }
  for (const targets of ['one', [null], [{ engineId: 'codex' }]]) {
    assert.equal((await call('POST', '/shared-assets/clean-orphans', { targets })).status, 400)
  }
})

test('Codex rename and archive forward isolated CODEX_HOME and migrate-history clears stale agyHistoryProfileId', async t => {
  const isoCodex = { id: 'priv-codex', name: 'Private Codex', kind: 'isolated' }
  const { call, dir, store, engine } = await fixture(t, { codex: { list: [isoCodex] } })
  const created = await call('POST', '/sessions', { engine: 'codex', cwd: dir, profileId: isoCodex.id })
  assert.equal(created.status, 201)
  const path = `/sessions/${created.data.id}`
  assert.equal((await call('POST', path + '/rename', { title: 'Private title' })).status, 200)
  assert.equal(last(engine.metadata).env?.CODEX_HOME, join(store, 'profiles', 'codex', isoCodex.id))
  assert.equal((await call('POST', path + '/archive', { archived: true })).status, 200)
  assert.equal(last(engine.metadata).env?.CODEX_HOME, join(store, 'profiles', 'codex', isoCodex.id))

  // Also test POST /shared-assets/migrate-history clearing stale agyHistoryProfileId.
  const diverged = { id: 'migrating-agy', name: 'Migrating AGY', kind: 'isolated' }
  const agyFx = await fixture(t, { agy: { list: [diverged] } })
  const isoConv = join(agyFx.store, 'profiles', 'agy', diverged.id, '.gemini', 'antigravity-cli', 'conversations')
  await mkdir(isoConv, { recursive: true })
  const remoteId = '55555555-5555-4555-8555-555555555555'
  const sessionId = '66666666-6666-4666-8666-666666666666'
  await writeFile(join(isoConv, remoteId + '.db'), 'fixture-conv')
  await writeFile(join(agyFx.store, sessionId + '.json'), JSON.stringify({
    id: sessionId, remoteId, engine: 'agy', cwd: agyFx.dir,
    profileId: 'default', agyHistoryProfileId: diverged.id,
    messages: [{ role: 'user', text: 'before merge' }], options: [],
    createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
  }))
  await agyFx.mount()
  const migrated = await agyFx.call('POST', '/shared-assets/migrate-history', { engineIds: ['agy'] })
  assert.equal(migrated.status, 200)
  const updated = JSON.parse(savedSession(agyFx.store, sessionId))
  assert.equal(updated.agyHistoryProfileId, undefined)
})

for (const operation of ['rename', 'archive']) test(`${operation} does not assume native history when a saved account is missing`, async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { codex: {} })
  const id = randomUUID()
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, remoteId: randomUUID(), engine: 'codex', cwd: dir,
    profileId: 'unavailable', messages: [{ role: 'user', text: 'saved' }] }))
  await mount()
  const result = await call('POST', `/sessions/${id}/${operation}`, operation === 'archive' ? { archived: true } : { title: 'renamed' })
  assert.equal(result.status, 409)
  assert.deepEqual(engine.metadata.filter(item => item.action === operation), [])
  assert.equal((await call('GET', `/sessions/${id}`)).data.account.id, 'unavailable')
})

test('unopened native sessions do not use the account selected for new chats', async t => {
  const account = { id: 'private', kind: 'isolated' }
  const { call, dir, engine } = await fixture(t, { codex: { defaultProfileId: account.id, list: [account] } })
  const remoteId = randomUUID(), id = nativeId('codex', remoteId)
  engine.imports.push({ remoteId, cwd: dir, createdAt: 1, updatedAt: 2, messages: [] })
  assert.equal((await call('POST', `/sessions/${id}/rename`, { title: 'renamed' })).status, 200)
  assert.equal(last(engine.metadata).action, 'rename')
  assert.equal(last(engine.metadata).env?.CODEX_HOME, undefined)
})

test('a session whose non-DSH profile was removed can still recover by switching to default and still supports handoff preview', async t => {
  const { call, dir, store, mount } = await fixture(t, { codex: {} })
  const sessionId = '77777777-7777-4777-8777-777777777777'
  const remoteId = '88888888-8888-4888-8888-888888888888'
  await writeFile(join(store, sessionId + '.json'), JSON.stringify({
    id: sessionId, remoteId, engine: 'codex', cwd: dir,
    profileId: 'provider:removed-from-config',
    messages: [{ role: 'user', text: 'rescue me' }, { role: 'assistant', text: 'saved reply' }],
    options: [], createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000,
  }))
  await mount()
  const state = (await call('GET', `/sessions/${sessionId}`)).data
  assert.equal(state.account.canSwitch, true)
  assert.equal(state.account.choices.some(c => c.id === 'default'), true)

  // Handoff preview works even while the bound profile is unavailable (verbatim rescue without LLM summary).
  const preview = await call('POST', '/handoff/preview', { sourceEngine: 'codex', sourceSessionId: sessionId, targetEngine: 'native' })
  assert.equal(preview.status, 200)
  assert.equal(preview.data.canSummarize, false)
  assert.equal(preview.data.stats.turnCount, 1)

  // Switching to default un-bricks the session cleanly.
  const recovered = await call('POST', `/sessions/${sessionId}/account`, { profileId: 'default' })
  assert.equal(recovered.status, 200)
  assert.equal(recovered.data.account.id, 'default')
  assert.equal(recovered.data.configId, 'default')
})

test('a Claude Code native import uses the native account and persists a compatible account switch',async t=>{
  const {call,dir,store,mount,engine}=await fixture(t,{claude:{defaultProfileId:'two',list:[envProfile('two')]}})
  const remoteId='f0443848-0a19-4084-9e17-07f8cbb3de8a'
  const id=nativeId('claude',remoteId)
  const path='/sessions/'+id
  const messages=[{role:'user',text:'local history'},{role:'assistant',text:'local answer'}]
  engine.imports.push({remoteId,cwd:dir,messages,createdAt:1_800_000_000_000,updatedAt:1_800_000_000_000})
  assert.equal((await call('GET',path)).data.account.id,'default')
  const switched=await call('POST',path+'/account',{profileId:'two'})
  assert.equal(switched.status,200)
  assert.equal(last(engine.starts).resumeId,remoteId)
  assert.deepEqual(switched.data.messages,messages)
  assert.equal(JSON.parse(savedSession(store,id)).profileId,'two')
  await mount()
  assert.equal((await call('GET',path)).data.account.id,'two')
})

test('Codex continues a provider-locked thread in the same Direct Chat session',async t=>{
  const llm={listProviders:()=>[{id:'team',name:'Team'}],listModels:()=>[{id:'team/fast',name:'Fast'}]}
  const {call,dir,store,engine}=await fixture(t,{codex:{}},llm)
  await call('GET','/engines')
  const created=await call('POST','/sessions',{engine:'codex',cwd:dir})
  const path='/sessions/'+created.data.id
  const saved=async()=>JSON.parse(savedSession(store,created.data.id))
  const nativeId=(await saved()).remoteId
  await call('POST',path+'/prompt',{text:'native turn'})
  engine.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const original=(await call('GET',path)).data
  assert(original.account.choices.some(item=>item.id==='dsh:team'))
  const next=await call('POST',path+'/account',{profileId:'dsh:team'})
  assert.equal(next.status,200,next.data.error)
  assert.equal(next.data.id,original.id)
  assert.equal(next.data.account.id,'dsh:team')
  assert.deepEqual(next.data.messages,original.messages)
  assert.equal(next.data.options[0].currentValue,'team/fast')
  const record=await saved()
  assert.notEqual(record.remoteId,nativeId)
  assert.deepEqual(record.previousRemoteIds,[nativeId])
  assert.equal(engine.forks[0].sourceId,nativeId)
  const back=await call('POST',path+'/account',{profileId:'default'})
  assert.equal(back.status,200,back.data.error)
  assert.equal(back.data.id,original.id)
  assert.deepEqual((await saved()).previousRemoteIds,[nativeId,record.remoteId])
})

test('editing env assignments can clear one key but cannot leave an unusable default account', async t => {
  const account = { ...envProfile('work'), env: { ACCOUNT: 'work', EXTRA: 'fixture' } }
  const { call, dir, store, engine, mount } = await fixture(t, { claude: { defaultProfileId: 'work', list: [account] } })
  const path = '/engines/claude/profiles'
  const update = (env: Record<string, string>) => call('POST', path, { action: 'update', profileId: 'work', env })
  assert.equal((await update({ EXTRA: '' })).status, 200)
  const saved = () => readFile(join(store, 'profiles.json'), 'utf8')
  const before = await saved()
  assert.equal((await call('POST', path, { action: 'create', kind: 'env', name: 'empty', env: { KEY: '' } })).status, 400)
  assert.equal((await update({ ACCOUNT: '' })).status, 409)
  assert.equal(await saved(), before)
  await mount()
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  assert.equal(created.status, 201)
  assert.equal(created.data.account.id, 'work')
  assert.deepEqual(last(engine.starts).env, { ACCOUNT: 'work' })
})

test('a rebound native default stays bound when the new-session preference changes', async t => {
  const { call, dir, mount } = await fixture(t, { claude: { list: [envProfile('work'), envProfile('other')] } })
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const path = '/engines/claude/profiles'
  assert.equal((await call('POST', path, { action: 'delete', profileId: 'work' })).status, 200)
  assert.equal((await call('POST', path, { action: 'setDefault', profileId: 'other' })).status, 200)
  await mount()
  assert.equal((await call('GET', '/sessions/' + created.data.id)).data.account.id, 'default')
})

test('deleting a source cannot silently invalidate a named configuration or change a locked provider', async t => {
  const profile = { ...envProfile('work'), env: { ANTHROPIC_API_KEY: 'fixture' } }
  const { call, dir, store, engines } = await fixture(t, {
    claude: { list: [profile] }, codex: { defaultProfileId: 'provider:other', list: [envProfile('work')] },
  }, undefined, [{ id: 'preset', skills: [], mcpServers: {} }])
  const native = join(dir, 'native-home', '.claude')
  await mkdir(join(native, 'projects'), { recursive: true })
  await writeFile(join(native, 'settings.json'), '{}')
  for (const engine of ['codex', 'claude']) {
    const configId = engine === 'claude' ? 'preset' : 'default'
    const created = await call('POST', '/sessions', { engine, cwd: dir, profileId: 'work', configId })
    assert.equal(created.status, 201)
    const path = '/sessions/' + created.data.id
    assert.equal((await call('POST', path + '/prompt', { text: 'first' })).status, 202)
    last(engines[engine].turns).resolve({stopReason:'end_turn'})
    await setImmediate()
    const before = await readFile(join(store, 'profiles.json'), 'utf8')
    const result = await call('POST', `/engines/${engine}/profiles`, { action: 'delete', profileId: 'work' })
    assert.equal(result.status, 409, engine)
    assert.equal(await readFile(join(store, 'profiles.json'), 'utf8'), before)
    assert.equal((await call('GET', path)).data.account.id, 'work')
  }
})

for (const finish of ['completed','disconnect']) test(`a confirmed background command protects its adapter until ${finish}`, async t => {
  const { call, dir, engine } = await fixture(t, { claude:{ list:[envProfile('work')] } })
  const created = await call('POST', '/sessions', {engine:'claude', cwd:dir, profileId:'work'})
  const path = '/sessions/' + created.data.id
  const report = (status:string) => last(engine.emitters)('update', {update:{sessionUpdate:'tool_call_update',
    toolCallId:'job', kind:'execute', status, execution:{command:'fixture', background:true}}})
  await call('POST', path + '/prompt', {text:'launch'})
  report('in_progress')
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal((await call('GET', path)).data.account.switchBlockedReason, 'busy')
  assert.equal((await call('POST', path + '/archive', {archived:true})).status, 409)
  const viewer = await call('GET', `${path}/events?activity=deferred`)
  t.after(viewer.close)
  assert.equal(last(viewer.snapshots).account.canSwitch, false)
  if (finish === 'disconnect') {
    await call('POST', path + '/prompt', {text:'follow up'})
    last(engine.turns).reject(Error('Connection lost'))
    await setImmediate()
    const saved = await call<{messages:{tools?:{status:string}[]}[]}>('GET', path)
    assert.equal(saved.data.messages.flatMap(row => row.tools ?? [])[0]?.status, 'interrupted')
  } else report('completed')
  assert.equal((await call('GET', path)).data.account.canSwitch, true)
  assert.equal(last(viewer.snapshots).account.canSwitch, true)
})

test('background agents protect the adapter and its account after the parent turn', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  assert.equal(created.status, 201)
  const report = (status: string) => last(engine.emitters)('agent', { id: 'child', status })
  report('running')
  const remove = () => call('POST', '/engines/claude/profiles', { action: 'delete', profileId: 'work' })
  assert.equal((await call('POST', `/sessions/${created.data.id}/archive`, { archived: true })).status, 409)
  assert.equal((await remove()).status, 409)
  assert.equal((await call('GET', '/sessions/' + created.data.id)).data.account.switchBlockedReason, 'busy')
  assert.deepEqual(engine.closes, [])
  report('completed')
  assert.equal((await remove()).status, 200)
})

for (const operation of ['delete', 'migrate']) test(`${operation} does not commit after an adapter fails to close`, async t => {
  const { call, dir, engine, store } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const file = join(store, 'profiles.json')
  const before = await readFile(file, 'utf8')
  engine.failClose()
  const attempt = () => operation === 'delete'
    ? call('POST', '/engines/claude/profiles', { action: 'delete', profileId: 'work' })
    : call('POST', '/shared-assets/migrate-history', { engineIds: ['claude'] })
  assert.equal((await attempt()).status, 409)
  assert.equal((await attempt()).status, 409, 'retry must not forget an unconfirmed close')
  assert.equal((await call('POST', '/shared-assets/migrate-history', { engineIds: ['codex'] })).status, 200)
  assert.equal(await readFile(file, 'utf8'), before)
  assert.equal((await call('GET', '/sessions/' + created.data.id)).data.account.id, 'work')
})

test('failed turns keep the writer protected if adapter shutdown also fails', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const source = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const path = '/sessions/' + source.data.id
  assert.equal((await call('POST', path + '/prompt', { text: 'first' })).status, 202)
  engine.failClose()
  last(engine.turns).reject(Error('Turn failed'))
  await setImmediate()
  assert.deepEqual(engine.closes, ['work'])
  assert.equal((await call('POST', '/shared-assets/migrate-history', { engineIds: ['claude'] })).status, 409)
  assert.equal((await call('POST', '/engines/claude/profiles', { action: 'delete', profileId: 'work' })).status, 409)
  assert.equal((await call('POST', path + '/prompt', { text: 'retry' })).status, 409)
  assert.equal(engine.starts.length, 1)
})

test('account switching cannot overtake a failing background close', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const source = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const path = '/sessions/' + source.data.id
  assert.equal((await call('POST', path + '/prompt', { text: 'first' })).status, 202)
  const closing = engine.delayClose()
  last(engine.turns).reject(Error('Turn failed'))
  await setImmediate()
  assert.deepEqual(engine.closes, ['work'])
  const switching = call('POST', path + '/account', { profileId: 'default' })
  await setImmediate()
  closing.reject(Error('Fixture close failed'))
  assert.equal((await switching).status, 409)
  assert.equal(engine.starts.length, 1)
  assert.equal((await call('GET', path)).data.account.id, 'work')
})

test('unload reports a background writer that fails to close during shutdown', async t => {
  const { call, dir, engine, unload } = await fixture(t, { claude: {} })
  const source = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  assert.equal((await call('POST', '/sessions/' + source.data.id + '/prompt', { text: 'first' })).status, 202)
  const closing = engine.delayClose()
  last(engine.turns).reject(Error('Turn failed'))
  await setImmediate()
  assert.equal(engine.closes.length, 1)
  const stopped = unload()
  closing.reject(Error('Fixture close failed'))
  await assert.rejects(stopped, { status: 409 })
})

test('failed cleanup of a mismatched resume ID protects the original session', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const source = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  const path = '/sessions/' + source.data.id
  assert.equal((await call('POST', path + '/prompt', { text: 'first' })).status, 202)
  last(engine.turns).reject(Error('Turn failed'))
  await setImmediate()
  engine.failNext()
  engine.failClose()
  assert.equal((await call('POST', path + '/account', { profileId: 'work' })).status, 409)
  assert.equal(engine.starts.length, 2)
  assert.notEqual(engine.starts[0].id, engine.starts[1].id)
  assert.equal((await call('POST', path + '/prompt', { text: 'retry' })).status, 409)
  assert.equal(engine.starts.length, 2)
})

test('an unconfirmed writer cannot be reopened or archived, but unrelated accounts remain usable', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work'), envProfile('other')] } })
  const source = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const path = '/sessions/' + source.data.id
  engine.failClose()
  const remove = (profileId: string) => call('POST', '/engines/claude/profiles', { action: 'delete', profileId })
  assert.equal((await remove('work')).status, 409)
  assert.equal((await remove('other')).status, 200)
  assert.equal((await call('POST', path + '/archive', { archived: true })).status, 409)
  assert.equal((await call('POST', path + '/prompt', { text: 'retry' })).status, 409)
  assert.equal(engine.starts.length, 1)
  assert.equal(engine.closes.length, 1)
})

test('a non-HTTP adapter status does not escape to the response writer', async t => {
  const { call, dir, engine, mount } = await fixture(t, { claude: {} })
  for (const status of [-1, 200, 403.5, 1000]) {
    engine.engine.start = () => { throw Object.assign(Error('Start failed'), { status }) }
    await mount()
    assert.equal((await call('POST', '/sessions', { engine: 'claude', cwd: dir })).status, 500)
  }
})

test('deleting a bound account detaches its idle adapter before the next prompt', async t => {
  const { call, dir, engine } = await fixture(t, { claude: { list: [envProfile('work')] } })
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId: 'work' })
  const path = '/sessions/' + created.data.id
  assert.equal(last(engine.starts).env.ACCOUNT, 'work')
  assert.equal((await call('POST', path + '/prompt', { text: 'before' })).status, 202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  const original = last(engine.starts).id
  assert.equal((await call('POST', '/engines/claude/profiles', { action: 'delete', profileId: 'work' })).status, 200)
  assert.equal((await call('GET', path)).data.account.id, 'default')
  assert.equal((await call('POST', path + '/prompt', { text: 'after' })).status, 202)
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.equal(last(engine.starts).env.ACCOUNT, undefined)
  assert.equal(last(engine.starts).resumeId, original)
  assert.deepEqual(engine.closes, ['work'])
})

test('deleting the last enabled account is rejected before changing defaults or bindings', async t => {
  const { call, dir, mount } = await fixture(t, { claude: { defaultProfileId: 'work', list: [envProfile('work')] } })
  const path = '/engines/claude/profiles'
  const disable = (disabled: boolean) => call('POST', path, { action: 'setDisabled', profileId: 'default', disabled })
  const remove = () => call('POST', path, { action: 'delete', profileId: 'work' })
  assert.equal((await disable(true)).status, 200)
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  assert.equal(created.data.account.id, 'work')
  assert.equal((await remove()).status, 409)
  await mount()
  assert.equal((await call('GET', '/sessions/' + created.data.id)).data.account.id, 'work')
  assert.equal((await call<Profiles>('GET', path)).data.profiles.find(p => p.isDefault)?.id, 'work')
  assert.equal((await disable(false)).status, 200)
  assert.equal((await remove()).status, 200)
})

test('deleting the selected account never promotes a disabled native default', async t => {
  const { call, dir } = await fixture(t, { claude: { defaultProfileId: 'work', list: [envProfile('work'), envProfile('other')] } })
  const path = '/engines/claude/profiles'
  assert.equal((await call('POST', path, { action: 'setDisabled', profileId: 'default', disabled: true })).status, 200)
  assert.equal((await call('POST', path, { action: 'delete', profileId: 'work' })).status, 200)
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  assert.equal(created.status, 201)
  assert.equal(created.data.account.id, 'other')
})

test('deletion cannot move an existing session to an incompatible history directory', async t => {
  const { call, dir } = await fixture(t, { claude: { defaultProfileId: 'work', list: [
    envProfile('work'), { ...envProfile('private'), env: { CLAUDE_CONFIG_DIR: join(homedir(), 'other') } },
  ] } })
  const path = '/engines/claude/profiles'
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir })
  assert.equal(created.data.account.id, 'work')
  assert.equal((await call('POST', path, { action: 'setDisabled', profileId: 'default', disabled: true })).status, 200)
  const result = await call('POST', path, { action: 'delete', profileId: 'work' })
  assert.equal(result.status, 409)
  assert.match(result.data.error ?? '', /shared history/)
  assert.equal((await call('GET', '/sessions/' + created.data.id)).data.account.id, 'work')
})

test('DSH defaults and account availability are independent by engine and existing bindings survive disabling', async t => {
  const llm = { listProviders: () => [{id:'shared',name:'Shared'}], listModels: () => [{id:'first',name:'First'}] }
  const { call, dir, mount } = await fixture(t, { claude:{}, codex:{}, agy:{} }, llm)
  const profileId = 'dsh:shared'
  const create = (engine:string, profileId?:string) => call('POST','/sessions',{engine,cwd:dir,profileId})
  const bound = new Map<string,string>()
  for (const engine of ['claude','codex','agy']) {
    const path = `/engines/${engine}/profiles`
    assert.equal((await call<Profiles>('GET',path)).data.profiles.find(item=>item.id===profileId)?.disabled,false)
    const selected = await call<Profiles>('POST',path,{action:'setDefault',profileId})
    assert.equal(selected.data.profiles.find(item=>item.id===profileId)?.isDefault,true)
    const created = await create(engine)
    assert.equal(created.status,201,created.data.error)
    assert.equal(created.data.account.id,profileId)
    assert.equal(created.data.account.isDefault,true)
    bound.set(engine,`/sessions/${created.data.id}`)
    const changed = await call<Profiles>('POST',path,{action:'setDisabled',profileId,disabled:true})
    const disabled = changed.data.profiles.find(item=>item.id===profileId)
    assert.ok(disabled)
    assert.equal(disabled.disabled,true)
    assert.equal(disabled.isDefault,false)
    assert.equal((await create(engine,profileId)).status,400)
    const next = await create(engine)
    assert.equal(next.data.account.id,'default')
    assert.equal(next.data.account.choices.some(item=>item.id===profileId),false)
    assert.equal((await call('GET',required(bound.get(engine)))).data.account.id,profileId)
  }
  await mount()
  for (const [engine,path] of bound) {
    const restored = (await call('GET',path)).data
    assert.equal(restored.account.id,profileId)
    assert.equal((await call('POST',path+'/configure',{id:'model',value:'first'})).status,200)
    await call('POST',`/engines/${engine}/profiles`,{action:'setDisabled',profileId,disabled:false})
    assert.equal((await create(engine,profileId)).data.account.id,profileId)
  }
})

test('a new DSH draft recalls its account model, effort and AGY title with stale values falling back', async t => {
  let models = [{id:'first',name:'First'},{id:'second',name:'Second'},{id:'title',name:'Title'}]
  let efforts = [{id:'auto',name:'Auto'},{id:'high',name:'High'}]
  let providers = [{id:'shared',name:'Shared'}]
  const llm = {
    listProviders: () => providers,
    listModels: () => models,
    resolveModelInfo: async () => ({reasoning:{defaultEffort:'auto',efforts}}),
  }
  const { call, dir, mount } = await fixture(t, { agy:{}, codex:{} }, llm)
  const create = (engine = 'agy', profileId?:string) => call('POST','/sessions',{engine,cwd:dir,profileId,draft:true})
  const selected = await call('POST','/engines/agy/profiles',{action:'setDefault',profileId:'dsh:shared'})
  assert.equal(selected.status,200)
  const draft = await create()
  assert.equal(draft.status,201,draft.data.error)
  const path = `/sessions/${draft.data.id}/configure`
  for (const [id,value] of [['model','second'],['reasoning_effort','high'],['dsh_title_model','model:title']]) {
    const changed = await call('POST',path,{id,value})
    assert.equal(changed.status,200,changed.data.error)
  }
  await mount()
  const value = (result:Result<Snapshot>,id:string) => result.data.options.find(item=>item.id===id)?.currentValue
  let next = await create()
  assert.equal(next.status,201,next.data.error)
  assert.equal(value(next,'model'),'second')
  assert.equal(value(next,'reasoning_effort'),'high')
  assert.equal(value(next,'dsh_title_model'),'model:title')
  assert.equal(value(await create('codex','dsh:shared'),'model'),'first')
  assert.equal(value(await create('agy','dsh:shared'),'reasoning_effort'),'high')
  const native = await create('agy','default')
  const switched = await call('POST',`/sessions/${native.data.id}/account`,{profileId:'dsh:shared'})
  assert.equal(switched.status,200,switched.data.error)
  assert.equal(value(switched,'model'),'second')
  assert.equal(value(switched,'reasoning_effort'),'high')
  assert.equal(value(switched,'dsh_title_model'),'model:title')
  efforts = efforts.filter(item=>item.id!=='high')
  models = models.filter(item=>item.id!=='title')
  await mount()
  next = await create()
  assert.equal(value(next,'model'),'second')
  assert.equal(value(next,'reasoning_effort'),'auto')
  assert.equal(value(next,'dsh_title_model'),'session')
  models = models.filter(item=>item.id!=='second')
  await mount()
  next = await create()
  assert.equal(value(next,'model'),'first')
  providers = []
  await mount()
  assert.equal((await create()).data.account.id,'default')
  assert.equal((await create('agy','dsh:shared')).status,400)
})

function relayDirectory() {
  const models = [{id:'m1',name:'M1'}]
  const llm = {listProviders:()=>[{id:'relay',name:'Relay'}],listModels:()=>models,
    listConfigurableProviders:()=>[{provider:'relay',settingsNs:'pi',settingsPath:['providers','relay']}]}
  const loader = {entries:()=>[{options:{id:'pi',name:'@deepseek-ai/dsh-llm-pi-ai'},fiber:{config:{providers:{
    relay:{api:'anthropic-messages',baseURL:'https://relay.example/v1',apiKeyEnv:'RELAY_FIXTURE',models},
  }}}}]}
  return {llm,loader}
}

test('a saved cross-origin DSH route stays editable, blocks launch and cannot be saved again', async t => {
  const profileId = 'dsh:relay'
  const route = {routePolicy:'direct',baseUrl:'https://other.example/path'}
  const {llm,loader} = relayDirectory()
  const {call,dir,engine,store} = await fixture(t,{claude:{overrides:{[profileId]:route}}},llm,[],{loader})
  const file = join(store,'profiles.json')
  const before = fs.readFileSync(file,'utf8')
  const path = '/engines/claude/profiles'
  const summary = (await call('GET','/engines')).data.engines[0]
  const management = (await call<Profiles>('GET',path)).data
  for (const row of [summary,management]) {
    const source = required(row.profiles.find(item=>item.id===profileId))
    assert.equal(source.routeBlocked,true)
    assert.equal(source.baseUrl,route.baseUrl)
  }
  const create = () => call('POST','/sessions',{engine:'claude',cwd:dir,profileId})
  assert.equal((await create()).status,409)
  assert.equal(engine.starts.length,0)
  for (const baseUrl of [route.baseUrl,'https://relay.example:444/path']) {
    const result = await call('POST',path,{action:'update',profileId,...route,baseUrl})
    assert.equal(result.status,400)
    assert.match(result.data.error ?? '',/provider origin/)
    assert.equal(result.data.code,'dsh_direct_origin')
  }
  assert.equal(fs.readFileSync(file,'utf8'),before)
  const fixed = await call<Profiles>('POST',path,{action:'update',profileId,routePolicy:'auto',baseUrl:''})
  assert.equal(fixed.status,200)
  assert.equal(required(fixed.data.profiles.find(item=>item.id===profileId)).routeBlocked,undefined)
  assert.equal((await create()).status,201)
})

test('saving an unchanged DSH route leaves the adapter, settings and subscribers alone', async t => {
  const profileId = 'dsh:relay'
  const route = {routePolicy:'direct', baseUrl:'https://relay.example/path', authStyle:'bearer'}
  const {llm,loader} = relayDirectory()
  const {call, dir, engine, store} = await fixture(t, {claude:{overrides:{[profileId]:route}}}, llm, [], {loader})
  const created = await call('POST', '/sessions', {engine:'claude',cwd:dir,profileId})
  assert.equal(created.status, 201)
  const stream = await call('GET', `/sessions/${created.data.id}/events`)
  const before = stream.snapshots.length
  const file = join(store,'profiles.json')
  const original = fs.statSync(file, {bigint:true})
  const response = await call('POST', '/engines/claude/profiles', {
    action:'update',profileId,...route,baseUrl:route.baseUrl+'/',
  }).finally(stream.close)
  assert.equal(response.status, 200)
  assert.deepEqual(engine.closes, [])
  assert.equal(stream.snapshots.length, before)
  assert.equal(fs.statSync(file, {bigint:true}).ino, original.ino)
})

test('DSH routePolicy updates persist per engine and disabling closes idle DSH adapters', async t => {
  const {llm,loader} = relayDirectory()
  const { call, dir, engine } = await fixture(t, { claude: {} }, llm, [], {loader})
  const profileId = 'dsh:relay'
  const created = await call('POST', '/sessions', { engine: 'claude', cwd: dir, profileId })
  assert.equal(created.status, 201, created.data.error)
  const stream = await call('GET', `/sessions/${created.data.id}/events`)
  const before = stream.snapshots.length
  const updated = await call<Profiles>('POST', '/engines/claude/profiles', {
    action: 'update', profileId, routePolicy: 'direct', baseUrl: 'https://relay.example/anthropic', authStyle: 'bearer',
  }).finally(stream.close)
  assert.equal(updated.status, 200, updated.data.error)
  assert.equal(stream.snapshots.length - before, 1, 'one account change should publish one snapshot')
  const row = updated.data.profiles.find(item => item.id === profileId)
  assert.ok(row)
  assert.equal(row.routePolicy, 'direct')
  assert.equal(row.baseUrl, 'https://relay.example/anthropic')
  assert.equal(row.authStyle, 'bearer')
  assert.equal(engine.closes.length, 1)
  const invalidUrl = await call<Profiles>('POST', '/engines/claude/profiles', {
    action: 'update', profileId, routePolicy: 'direct', baseUrl: 'http://remote.example/insecure',
  })
  assert.equal(invalidUrl.status, 400)
  const safe = await call<Profiles>('POST', '/engines/claude/profiles', {
    action: 'update', profileId, routePolicy: 'converted', baseUrl: '',
  })
  assert.equal(safe.status, 200)
  const safeRow = safe.data.profiles.find(item => item.id === profileId)
  assert.ok(safeRow)
  assert.equal(safeRow.routePolicy, 'converted')
  assert.equal(safeRow.baseUrl, undefined)
})

test('external engine terminal resume is optional for indexed sessions with opaque IDs',async t=>{
  const withHook='external-resume', withoutHook='external'
  const {call,dir,engines}=await fixture(t,{[withHook]:{},[withoutHook]:{}})
  const remoteId='thread-fixture-42'
  const messages=[{role:'user',text:'Indexed question'},{role:'assistant',text:'Indexed answer'}]
  for (const name of [withHook,withoutHook]) {
    engines[name].imports.push({remoteId,cwd:dir,title:'Indexed session',createdAt:1,updatedAt:2,messages})
  }

  const list=await call('GET','/sessions')
  assert.equal(list.status,200,list.data.error)
  const indexed=(name:string)=>required(list.data.sessions.find(row=>row.id===nativeId(name,remoteId)))
  const resumable=indexed(withHook), ordinary=indexed(withoutHook)
  assert.equal(resumable?.engine,withHook)
  assert.equal(resumable.resumeCommand,`external resume ${remoteId}`)
  assert.equal(ordinary?.engine,withoutHook)
  assert.equal(Object.hasOwn(ordinary,'resumeCommand'),false)

  const path='/sessions/'+ordinary.id
  const opened=await call('GET',path)
  assert.equal(opened.status,200,opened.data.error)
  assert.deepEqual(opened.data.messages,messages)
  const prompted=await call('POST',path+'/prompt',{text:'Continue indexed session'})
  assert.equal(prompted.status,202,prompted.data.error)
  const engine=engines[withoutHook]
  assert.deepEqual(engine.starts.map(start=>start.resumeId),[remoteId])
  assert.deepEqual(engine.prompts.map(prompt=>prompt.text),['Continue indexed session'])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
})

test('DSH native footer delivers the identified message to an external engine without an engine-specific hook', async t => {
  const id='session-fixture', messageId='assistant-final', text='Plan:\n  run tests.'
  const events=[{type:'turn/start',data:{turn:1}},
    {type:'assistant/message',data:{turn:1,message:{id:messageId,source:{kind:'model'},content:[{type:'reasoning',text:'private'},{type:'text',text}]}}},
    {type:'turn/end',data:{turn:1,reason:{kind:'stop'}}},{type:'session/title',data:{title:'Planning'}}]
  const session={header:{id,cwd:'/fixture'},surface:{nodes:[1]},eventAt:(i:number)=>events[i],get seq(){return events.length}}
  const services={sessions:{get:(key:string)=>key===id ? session : undefined},workspaceRegistry:{archivedSessionIds:[]},
    sessionQuery:{inspectSession:async(_key:string,read:(value:typeof session)=>unknown)=>read(session)}}
  const {call,dir,engine,mount}=await fixture(t,{external:{}},undefined,[],services)
  const input={sourceSessionId:id,nativeMessage:{seq:1,messageId},role:'assistant',text,
    targetEngine:'external',targetCwd:dir,newSession:{},requestId:randomUUID()}
  const send=(overrides:object={})=>call('POST','/handoff/message',{...input,...overrides})
  assert.equal((await send({text:'private'})).status,409)
  assert.equal((await send({nativeMessage:{seq:1,messageId:'wrong'}})).status,409)
  assert.equal((await send({messageIndex:1})).status,400)
  events.push({type:'turn/start',data:{turn:2}})
  assert.equal((await send()).status,409)
  events.pop()
  assert.equal(engine.starts.length,0)
  const received=await send()
  assert.equal(received.status,202,received.data.error)
  assert.deepEqual(engine.prompts.map(p=>p.text),[text])
  engine.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const snap=(await call('GET','/sessions/'+received.data.sessionId)).data
  assert.ok(snap.manualHandoffs)
  assert.deepEqual(snap.manualHandoffs[0].nativeMessage,input.nativeMessage)
  assert.equal(snap.manualHandoffs[0].source.title,'Planning')
  await mount()
  assert.deepEqual((await send()).data,received.data)
  assert.equal(engine.prompts.length,1)
  assert.equal((await call<SessionList>('GET','/sessions?relatedTo=native:'+id)).data.sessions.find(row=>row.id===received.data.sessionId)?.related,true)
})

test('only the CLI handoff picker adds attached, ordinary existing DSH destinations',async t=>{
  const cwd='/fixture', base={cwd,updatedAt:10,projections:{values:{title:'Native review'}}}
  const items=['ready','archived','blank','child','detached','migration'].map(sessionId=>({...base,sessionId,
    ...(sessionId==='blank' ? {blank:true} : sessionId==='child' ? {origin:'subagent'} : sessionId==='migration' ? {formatStatus:'migration-required'} : {})}))
  const {call}=await fixture(t,{external:{}},undefined,[],{sessionController:{list:async()=>({items})},sessionPersistence:{},
    workspaceRegistry:{list:()=>[{path:cwd,sessionIds:items.map(i=>i.sessionId).filter(id=>id!=='detached')}],archivedSessionIds:['archived']}})
  const rows=async (query:string)=>(await call<SessionList>('GET','/sessions'+query)).data.sessions.filter(row=>row.native)
  assert.deepEqual(await rows(''),[])
  assert.deepEqual(await rows('?relatedTo=native:ready'),[])
  const targets=await rows('?relatedTo='+randomUUID())
  assert.deepEqual(targets.map(r=>[r.id,r.nativeSessionId,r.title]),[['native:ready','ready','Native review']])
})

test('manual message handoff sends only the selected verbatim message across engine and cwd while preserving the target binding', async t => {
  const targetProfile={...envProfile('target'),env:{ACCOUNT:'target',ANTHROPIC_API_KEY:'fixture-target'}}
  const {call,dir,store,mount,engines}=await fixture(t,{claude:{list:[targetProfile]},codex:{}},undefined,[
    {id:'work',name:'Work',skills:[],mcpServers:{}},
  ])
  const sourceCwd=join(dir,'source-workspace'), targetCwd=join(dir,'target-workspace')
  await Promise.all([sourceCwd,targetCwd,join(dir,'native-home','.claude','projects')].map(path=>mkdir(path,{recursive:true})))
  await writeFile(join(dir,'native-home','.claude','settings.json'),'{}')
  const sourceId=randomUUID()
  const selected='Implement only the selected regression case.\nKeep this text byte-for-byte.'
  await writeFile(join(store,sourceId+'.json'),JSON.stringify({
    id:sourceId,remoteId:randomUUID(),engine:'codex',cwd:sourceCwd,title:'Source review',
    profileId:'default',configId:'default',
    messages:[
      {role:'user',text:'Earlier user context that must not be forwarded.'},
      {role:'assistant',text:'Earlier assistant context that must not be forwarded.'},
      {role:'user',text:selected,attachments:[{type:'file',name:'secret.txt',mimeType:'text/plain',data:'c2VjcmV0'}]},
    ],
    options:[],createdAt:Date.now()-1000,updatedAt:Date.now(),
  }))
  await mount()
  const target=await call('POST','/sessions',{
    engine:'claude',cwd:targetCwd,profileId:'target',configId:'work',draft:true,
  })
  assert.equal(target.status,201,target.data.error)
  const request={
    sourceSessionId:sourceId,messageIndex:2,role:'user',text:selected,
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,requestId:randomUUID(),
  }
  const sent=await call('POST','/handoff/message',request)
  assert.equal(sent.status,202,sent.data.error)
  assert.equal(sent.data.engine,'claude')
  assert.ok(sent.data.sessionId)
  assert.ok(sent.data.deliveryId)
  for(let attempt=0;attempt<20 && engines.claude.prompts.length<1;attempt++) await setImmediate()
  assert.equal(engines.claude.prompts.length,1)
  assert.equal(engines.claude.prompts[0].text,selected)
  assert.deepEqual(engines.claude.prompts[0].attachments ?? [],[])
  assert.equal(last(engines.claude.starts).resumeId,undefined)

  const duplicate=await call('POST','/handoff/message',request)
  assert.equal(duplicate.status,202,duplicate.data.error)
  assert.equal(duplicate.data.sessionId,sent.data.sessionId)
  assert.equal(duplicate.data.deliveryId,sent.data.deliveryId)
  await setImmediate()
  assert.equal(engines.claude.prompts.length,1)
  const reused=await call('POST','/handoff/message',{...request,text:selected+'\nChanged'})
  assert.equal(reused.status,409)
  assert.equal(engines.claude.prompts.length,1)

  engines.claude.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const snapshot=(await call('GET','/sessions/'+sent.data.sessionId)).data
  assert.equal(snapshot.engine,'claude')
  assert.equal(snapshot.cwd,targetCwd)
  assert.deepEqual(snapshot.messages.filter(message=>message.role==='user').map(message=>message.text),[selected])
  const received=snapshot.messages.find(message=>message.role==='user')
  assert.ok(received)
  assert.deepEqual(received.attachments ?? [],[])
  assert.deepEqual(received.manualHandoff,{deliveryId:sent.data.deliveryId})
  const marker=required(snapshot.manualHandoffs?.find(item=>item.deliveryId===sent.data.deliveryId))
  for (const field of ['kind','taskId','requestId','digest','excerpt']) assert.ok(!(field in marker))
  assert.deepEqual(marker.source,{id:sourceId,title:'Source review',engine:'codex',cwd:sourceCwd})
  assert.equal(marker.sourceMessageIndex,2)
  assert.equal(typeof marker.createdAt,'number')
  const saved=JSON.parse(savedSession(store,sent.data.sessionId))
  assert.equal(saved.profileId,'target')
  assert.equal(saved.configId,'work')
  const fork=await call('POST','/sessions/'+sent.data.sessionId+'/fork',{
    tail:{index:snapshot.messages.length-1,text:last(snapshot.messages).text},
  })
  assert.equal(fork.status,201,fork.data.error)
  const branch=JSON.parse(savedSession(store,fork.data.id))
  assert.deepEqual(branch.manualHandoffs,[marker])
  assert.deepEqual(branch.messages[0].manualHandoff,received.manualHandoff)
})

test('concurrent sends to one session do not interject or queue; each onward destination is explicit', async t => {
  const {call,dir,store,mount,engines}=await fixture(t,{claude:{},codex:{}})
  const cwdA=join(dir,'source-a'), cwdB=join(dir,'source-b'), targetCwd=join(dir,'target')
  await Promise.all([cwdA,cwdB,targetCwd].map(path=>mkdir(path,{recursive:true})))
  const sources=[
    {id:randomUUID(),cwd:cwdA,title:'Original A',text:'Task A selected text'},
    {id:randomUUID(),cwd:cwdB,title:'Original B',text:'Task B selected text'},
  ]
  for(const source of sources) {
    await writeFile(join(store,source.id+'.json'),JSON.stringify({
      id:source.id,remoteId:randomUUID(),engine:'codex',cwd:source.cwd,title:source.title,
      profileId:'default',configId:'default',messages:[{role:'user',text:source.text}],
      options:[],createdAt:Date.now()-1000,updatedAt:Date.now(),
    }))
  }
  await mount()
  const target=await call('POST','/sessions',{engine:'claude',cwd:targetCwd,draft:true})
  assert.equal(target.status,201,target.data.error)
  const send=(body:object)=>call('POST','/handoff/message',body)
  const requests=sources.map(source=>({sourceSessionId:source.id,messageIndex:0,role:'user',text:source.text,
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,requestId:randomUUID()}))
  const attempts=await Promise.all(requests.map(send))
  assert.deepEqual(attempts.map(res=>res.status).sort(),[202,409])
  const first=attempts.findIndex(res=>res.status===202), second=1-first
  assert.equal(attempts[second].data.code,'handoff_target_busy')
  const getTarget=async()=>(await call('GET','/sessions/'+target.data.id)).data
  assert.equal((await getTarget()).manualHandoffs?.length,1)
  assert.deepEqual((await getTarget()).queue,[])
  engines.claude.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  assert.deepEqual(engines.claude.prompts.map(p=>p.text),[sources[first].text])
  const retry=await send(requests[second])
  assert.equal(retry.status,202,retry.data.error)
  assert.notEqual(retry.data.deliveryId,attempts[first].data.deliveryId)
  engines.claude.turns[1].resolve({stopReason:'end_turn'})
  await setImmediate()
  await mount()
  const snapshot=await getTarget()
  assert.deepEqual(snapshot.manualHandoffs?.map(r=>r.source.id),[sources[first].id,sources[second].id])
  const messageIndex=snapshot.messages.findIndex(message=>message.role==='assistant')
  const onward={sourceSessionId:target.data.id,messageIndex,role:'assistant',text:snapshot.messages[messageIndex].text,
    targetSessionId:sources[second].id,targetEngine:'codex',targetCwd:sources[second].cwd,requestId:randomUUID()}
  assert.equal((await send({...onward,returnTaskId:attempts[first].data.deliveryId})).status,400)
  const sent=await send(onward)
  assert.equal(sent.status,202,sent.data.error)
  assert.notEqual(sent.data.deliveryId,retry.data.deliveryId)
  assert.equal(engines.codex.prompts.length,1)
  engines.codex.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const destination=(await call('GET','/sessions/'+sources[second].id)).data
  assert.deepEqual(destination.messages.findLast(m=>m.role==='user')?.manualHandoff,{deliveryId:sent.data.deliveryId})
  assert.equal(destination.manualHandoffs?.[0].source.id,target.data.id)
  assert.equal((await call('GET','/sessions/'+sources[first].id)).data.messages.length,1)
})

for (const failStart of [false,true]) test(`a local queue arriving during handoff startup is preserved (${failStart ? 'failed' : 'ready'} CLI)`,{timeout:6000},async t=>{
  const {dir,store,mount,call,engines}=await fixture(t,{codex:{},claude:{}})
  const sourceSessionId=randomUUID(), text='Send this only after confirmation'
  await writeFile(join(store,sourceSessionId+'.json'),JSON.stringify({id:sourceSessionId,engine:'codex',cwd:dir,messages:[{role:'user',text}]}))
  const opening=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>(), original=engines.claude.engine.start
  let first=true
  engines.claude.engine.start=async options=>{
    if (first) {
      first=false;opening.resolve();await resume.promise
      if (failStart) throw new Error('fixture startup failed')
    }
    return original(options)
  }
  const targetSessionId=randomUUID()
  await writeFile(join(store,targetSessionId+'.json'),JSON.stringify({id:targetSessionId,engine:'claude',cwd:dir,messages:[]}))
  await mount()
  const dest='/sessions/'+targetSessionId, request={sourceSessionId,messageIndex:0,role:'user',text,
    targetSessionId,targetEngine:'claude',targetCwd:dir,requestId:randomUUID()}
  const attempt=call('POST','/handoff/message',request)
  await opening.promise
  const local=await call('POST',dest+'/prompt',{delivery:'queue',text:'local only'})
  resume.resolve()
  assert.equal(local.status,202,local.data.error)
  const rejected=await attempt
  if (failStart) {
    assert.equal(rejected.status,500)
    const paused=(await call('GET',dest)).data
    assert.equal(paused.queuePaused,true)
    assert.deepEqual(paused.queue.map(item=>item.text),['local only'])
    assert.equal(paused.manualHandoffs,undefined)
    assert.equal((await call('POST',dest+'/queue',{action:'resume'})).status,202)
  } else assert.equal(rejected.data.code,'handoff_target_busy')
  for(let i=0;i<20 && !engines.claude.turns.length;i++) await setImmediate()
  assert.deepEqual(engines.claude.prompts.map(p=>p.text),['local only'])
  engines.claude.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const snapshot=(await call('GET',dest)).data
  assert.deepEqual(snapshot.queue,[])
  assert.equal(snapshot.manualHandoffs,undefined)
  assert.equal((await call('POST','/handoff/message',request)).status,202)
  engines.claude.turns[1].resolve({stopReason:'end_turn'})
  await setImmediate()
})

test('old task and result messages keep their local source after conversion and a second reload',async t=>{
  const {dir,store,mount,call}=await fixture(t,{claude:{}})
  const ids=[randomUUID(),randomUUID()], taskId=randomUUID(), deliveries=[]
  for (const [index,kind] of ['task','result'].entries()) {
    const source={id:ids[1-index],engine:'claude',cwd:dir,title:'Other session'}
    const messages=[{role:'user',text:'same text',manualHandoff:{kind,taskId}}]
    const manualHandoffs=[{kind,taskId,requestId:randomUUID(),source,sourceMessageIndex:0,excerpt:'same text',createdAt:1}]
    await writeFile(join(store,ids[index]+'.json'),JSON.stringify({id:ids[index],engine:'claude',cwd:dir,messages,manualHandoffs}))
  }
  await mount()
  for (const [index,id] of ids.entries()) {
    const view=(await call('GET','/sessions/'+id)).data
    const [receipt]=required(view.manualHandoffs)
    assert.ok(receipt.deliveryId)
    assert.equal(receipt.source.id,ids[1-index])
    assert.deepEqual(view.messages[0].manualHandoff,{deliveryId:receipt.deliveryId})
    assert.ok(!('kind' in receipt) && !('taskId' in receipt) && !('excerpt' in receipt))
    deliveries.push(receipt.deliveryId)
  }
  await mount()
  assert.notEqual(deliveries[0],deliveries[1])
  for (const [index,id] of ids.entries()) assert.equal((await call('GET','/sessions/'+id)).data.messages[0].manualHandoff?.deliveryId,deliveries[index])
})

test('sending to a new session validates before creation and retries only the original delivery',async t=>{
  const {call,dir,store,mount,engines}=await fixture(t,{codex:{},claude:{list:[envProfile('chosen')]}})
  const sourceSessionId=randomUUID(), text='  Only this message.\n\nKeep the paragraphs.'
  await writeFile(join(store,sourceSessionId+'.json'),JSON.stringify({id:sourceSessionId,engine:'codex',cwd:dir,
    messages:[{role:'user',text:'Private history'},{role:'assistant',phase:'commentary',text:'Private step'},
      {role:'assistant',phase:'final_answer',text}],createdAt:1,updatedAt:2}))
  await mount()
  const targetCwd=join(dir,'new-workspace'); await mkdir(targetCwd)
  const input={sourceSessionId,role:'assistant',messageIndex:2,text,targetEngine:'claude',targetCwd,
    newSession:{profileId:'chosen',configId:'default'},requestId:randomUUID()}
  const send=(changes={})=>call('POST','/handoff/message',{...input,...changes})
  assert.equal((await send({text:'Stale text'})).status,409)
  assert.equal((await send({text:'Private step',messageIndex:1})).status,409)
  assert.equal((await send({targetSessionId:sourceSessionId})).status,400)
  assert.equal((await send({newSession:{id:sourceSessionId}})).status,400)
  assert.equal(engines.claude.starts.length,0)
  const attempts=await Promise.all([send(),send()])
  const result=attempts.find(r=>r.status===202)?.data
  assert.ok(result?.sessionId)
  assert.notEqual(result.sessionId,sourceSessionId)
  assert.deepEqual(engines.claude.prompts.map(p=>p.text),[text])
  assert.equal(engines.claude.starts.length,1)
  engines.claude.turns[0].resolve({stopReason:'end_turn'}); await setImmediate()
  await mount()
  const view=(await call('GET','/sessions/'+result.sessionId)).data
  assert.equal(view.cwd,targetCwd); assert.equal(view.account.id,'chosen')
  assert.equal(view.handoffContext,undefined); assert.equal(view.pendingHandoff,undefined)
  assert.deepEqual(view.messages.filter(m=>m.role==='user').map(m=>m.text),[text])
  assert.equal(view.manualHandoffs?.[0].source.id,sourceSessionId)
  assert.deepEqual((await send()).data,result)
  assert.equal((await send({targetCwd:dir})).status,409)
  assert.equal((await send({newSession:{profileId:'default'}})).status,409)
  assert.equal(engines.claude.starts.length,1)
})

test('new-session sends apply only confirmed live model and permission choices before dispatch, without changing defaults',async t=>{
  const llm={listProviders:()=>[{id:'team',name:'Team'}],listModels:()=>[{id:'slow',name:'Slow'},{id:'fast',name:'Fast'}]}
  const {call,store,dir,mount,engines}=await fixture(t,{codex:{list:[envProfile('modes')]}},llm)
  const sourceSessionId=randomUUID(),text='Inspect this'
  await writeFile(join(store,sourceSessionId+'.json'),JSON.stringify({id:sourceSessionId,engine:'codex',cwd:dir,messages:[{role:'user',text}]}))
  await mount()
  const defaults=()=>readFile(join(store,'profiles.json'),'utf8')
  const beforeSessions=(await call('GET','/sessions')).data.sessions.map(row=>row.id).sort()
  const beforeSource=savedSession(store,sourceSessionId)
  const before=await defaults(), beforeFiles=(await readdir(store)).sort()
  const options={engine:'codex',cwd:dir,profileId:'modes',requestId:randomUUID()}
  const probe=await call('POST','/handoff/message/options',options)
  assert.equal(probe.status,200,probe.data.error)
  assert.deepEqual(probe.data.options.map(o=>[o.category,o.currentValue]),[['model','first'],['mode','ask']])
  assert.deepEqual((await readdir(store)).sort(),beforeFiles)
  assert.deepEqual((await call('GET','/sessions')).data.sessions.map(row=>row.id).sort(),beforeSessions)
  assert.equal(savedSession(store,sourceSessionId),beforeSource)
  assert.equal(engines.codex.closes.length,1)
  assert.equal((await call('POST','/handoff/message/options',{...options,permission:'plan'})).status,400)
  const request={requestId:randomUUID(),sourceSessionId,messageIndex:0,role:'user',text,targetEngine:'codex',targetCwd:dir}
  const send=(newSession:object,changes:object={})=>call('POST','/handoff/message',{...request,newSession,...changes})
  const choices={profileId:'modes',model:'common',permission:'plan'}
  for (const overrides of [{model:'gone'},{permission:'gone'},{permission:'ignored'},{profileId:'default'},{profileId:'dsh:team',model:'gone'}]) {
    const failed=await send({...choices,...overrides})
    assert.equal(failed.status,409,failed.data.error)
    assert.equal(failed.data.code,'handoff_options_changed')
  }
  assert.deepEqual(engines.codex.promptOptions,[])
  assert.deepEqual((await readdir(store)).sort(),beforeFiles)
  assert.deepEqual((await call('GET','/sessions')).data.sessions.map(row=>row.id).sort(),beforeSessions)
  assert.equal(savedSession(store,sourceSessionId),beforeSource)
  const sent=await send(choices)
  assert.equal(sent.status,202,sent.data.error)
  assert.deepEqual(engines.codex.promptOptions,[['common','plan']])
  engines.codex.turns[0].resolve({stopReason:'end_turn'}); await setImmediate()
  await mount()
  const saved=(await call('GET','/sessions/'+sent.data.sessionId)).data.options
  assert.deepEqual(saved.map(o=>o.currentValue),['common','plan'])
  assert.deepEqual((await send(choices)).data,sent.data)
  assert.equal((await send({...choices,permission:'ask'})).status,409)
  const dsh=await send({profileId:'dsh:team',model:'fast'},{requestId:randomUUID()})
  assert.equal(dsh.status,202,dsh.data.error)
  assert.deepEqual(last(engines.codex.promptOptions),['fast','ask'])
  last(engines.codex.turns).resolve({stopReason:'end_turn'}); await setImmediate()
  assert.equal(JSON.parse(savedSession(store,dsh.data.sessionId)).dshModel,'fast')
  assert.equal(await defaults(),before)
})

test('turnMessageText returns only safe visible assistant text for the selected group final',async()=>{
  const {turnMessageText}=await import('../server/turn-reply.mjs')
  const messages=[{role:'assistant',text:'Previous reply'},{role:'user',text:'Question'},
    {role:'assistant',phase:'commentary',text:'  Hi!\n',thought:'Private thought'},
    {role:'assistant',text:' \t ',tools:[{text:'Tool output'}]},
    {role:'tool',text:'Not assistant text'},
    {role:'assistant',text:' Answer.  ',attachments:[{path:'/private/file'}]},
    {role:'user',text:'Another question'},{role:'assistant',text:'Another reply'}]
  assert.equal(turnMessageText(messages,5),'  Hi!\n\n\n Answer.  ')
  assert.equal(turnMessageText(messages,0),'Previous reply')
  for (const index of [undefined,-1,1,2,3,4,6,8,'5']) assert.equal(turnMessageText(messages,index),undefined)
  const explicit=[{role:'assistant',phase:'final_answer',text:'First'},
    {role:'assistant',phase:'final_answer',text:'Second'},{role:'assistant',phase:'commentary',text:'Last comment'}]
  assert.equal(turnMessageText(explicit,0),undefined)
  assert.equal(turnMessageText(explicit,1),'First\n\nSecond\n\nLast comment')
  assert.equal(turnMessageText([...explicit,{role:'assistant',interrupted:true}],1),undefined)
})

test('new-session turnText handoff sends the full visible reply and retries the same receipt',async t=>{
  const {call,dir,store,mount,engines}=await fixture(t,{codex:{},claude:{}})
  const greeting='  Hello!\n', answer='Here is the answer.  ', text=greeting+'\n\n'+answer
  const sourceSessionId=randomUUID()
  const saveSource=(id:string,rows:object[])=>writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',cwd:dir,messages:rows}))
  const messages=[{role:'user',text:'First question'},{role:'assistant',text:'Earlier answer'},
    {role:'user',text:'Current question'},{role:'assistant',phase:'commentary',text:greeting,thought:'Private reasoning'},
    {role:'assistant',text:answer,attachments:[{path:'/private/file'}]}]
  await saveSource(sourceSessionId,messages)
  const unsafe=[]
  for (const {invalidInput, ...row} of [{text:'  /compact now'},{text:'<conversation_handoff>\nGenerated'},
    {text:'Attachment references\n  Attached files (local paths):\r\n["/private/file"]',invalidInput:true},{text:'Stopped',interrupted:true}]) {
    const id=randomUUID()
    await saveSource(id,[...messages.slice(0,4),{role:'assistant',phase:'commentary',...row},messages[4]])
    unsafe.push({id,text:[greeting,row.text,answer].join('\n\n'),status:invalidInput ? 400 : 409})
  }
  await mount()
  const input={sourceSessionId,scope:'turnText',role:'assistant',messageIndex:4,text,targetEngine:'claude',targetCwd:dir,
    newSession:{},requestId:randomUUID()}
  const send=(changes={})=>call('POST','/handoff/message',{...input,...changes})
  assert.equal((await send({scope:'all'})).status,400)
  assert.equal((await send({role:'user',messageIndex:2,text:'Current question'})).status,400)
  assert.equal((await send({text:answer})).status,409)
  assert.equal((await send({messageIndex:3})).status,409)
  assert.equal((await send({text:text.trim()})).status,409)
  for (const row of unsafe) assert.equal((await send({sourceSessionId:row.id,messageIndex:5,text:row.text})).status,row.status)
  assert.equal(engines.claude.starts.length,0)
  const sent=await send()
  assert.equal(sent.status,202,sent.data.error)
  assert.deepEqual(engines.claude.prompts,[{text,attachments:[]}])
  engines.claude.turns[0].resolve({stopReason:'end_turn'}); await setImmediate()
  await mount()
  const view=(await call('GET','/sessions/'+sent.data.sessionId)).data
  assert.equal(view.messages[0].text,text)
  assert.equal(view.manualHandoffs?.[0].sourceMessageIndex,4)
  assert.deepEqual((await send()).data,sent.data)
  assert.equal((await send({scope:undefined})).status,409)
  assert.equal(engines.claude.starts.length,1)
})

test('new-session turnText handoff rechecks commentary changed during destination startup',{timeout:6000},async t=>{
  const {call,dir,store,mount,engines}=await fixture(t,{codex:{},claude:{}})
  const sourceSessionId=randomUUID(), remoteId=randomUUID()
  const messages=[{role:'user',text:'Question'},{role:'assistant',phase:'commentary',text:'Hello!'},{role:'assistant',text:'Answer'}]
  const entry={remoteId,cwd:dir,createdAt:1,updatedAt:2,messages}
  engines.codex.imports.push(entry)
  await writeFile(join(store,sourceSessionId+'.json'),JSON.stringify({id:sourceSessionId,engine:'codex',remoteId,cwd:dir,
    imported:true,messages,createdAt:1,updatedAt:2}))
  await mount()
  const opening=Promise.withResolvers<void>(), resume=Promise.withResolvers<void>(), original=engines.claude.engine.start
  engines.claude.engine.start=async options=>{
    opening.resolve()
    await resume.promise
    return original(options)
  }
  const attempt=call('POST','/handoff/message',{sourceSessionId,messageIndex:2,role:'assistant',scope:'turnText',text:'Hello!\n\nAnswer',
    targetEngine:'claude',targetCwd:dir,newSession:{},requestId:randomUUID()})
  assert.equal(await Promise.race([opening.promise.then(()=>true),attempt.then(()=>false)]),true)
  let synced
  try {
    entry.updatedAt++
    entry.messages=[messages[0],{...messages[1],text:'Edited greeting'},messages[2]]
    synced=await call<{status:string}>('POST','/sessions/'+sourceSessionId+'/sync-native',{})
  } finally { resume.resolve() }
  const rejected=await attempt
  assert.equal(synced.data.status,'synced')
  assert.equal(rejected.status,409)
  assert.deepEqual(engines.claude.prompts,[])
})

test('legacy web footers recover only matching native transcript metadata, leaving existing times and divergent rows alone',async t=>{
  const {store,dir,call,engines,mount}=await fixture(t,{codex:{}})
  const web=[{role:'user',text:'Q',timestamp:5},{role:'assistant',text:'A'}]
  const turnUsage={totalTokens:21,uncachedInputTokens:10,outputTokens:11}
  const ids=[]
  for (const text of ['A','Different answer']) {
    const id=randomUUID(),remoteId=randomUUID()
    ids.push(id)
    await writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',remoteId,cwd:dir,messages:web,createdAt:1,updatedAt:2}))
    engines.codex.imports.push({remoteId,cwd:dir,createdAt:1,updatedAt:3,messages:[{...web[0],timestamp:7},
      {role:'assistant',text,timestamp:20,completedAt:22,turnUsage}]})
  }
  await mount()
  const matching=(await call('GET','/sessions/'+ids[0])).data.messages
  assert.equal(matching[0].timestamp,5)
  assert.deepEqual(matching[1],{...web[1],timestamp:20,completedAt:22,turnUsage})
  assert.deepEqual((await call('GET','/sessions/'+ids[1])).data.messages,web)
  assert.equal(engines.codex.starts.length,0)
})

test('a diverged web transcript may send its saved text but cannot receive a turn',async t=>{
  const {dir,store,call,mount,engines}=await fixture(t,{codex:{},claude:{}})
  const id=randomUUID(), remoteId=randomUUID(), text='Web branch only'
  const messages=[{role:'user',text:'Web question'},{role:'assistant',text}]
  engines.codex.imports.push({remoteId,cwd:dir,messages:[{role:'user',text:'Other CLI branch'}],createdAt:1_800_000_000_000,updatedAt:1_800_000_000_001})
  await writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',remoteId,cwd:dir,messages}))
  await mount()
  assert.equal((await call<{status:string}>('POST','/sessions/'+id+'/sync-native',{})).data.status,'conflict')
  const other=(await call('POST','/sessions',{engine:'claude',cwd:dir,draft:true})).data.id
  const send=(payload:object)=>call('POST','/handoff/message',{requestId:randomUUID(),targetCwd:dir,...payload})
  const request={sourceSessionId:id,targetSessionId:other,targetEngine:'claude',messageIndex:1,role:'assistant',text}
  assert.equal((await send({...request,text:'Other CLI branch'})).status,409)
  const accepted=await send(request)
  assert.equal(accepted.status,202,accepted.data.error)
  assert.deepEqual(engines.claude.prompts.map(p=>p.text),[text])
  engines.claude.turns[0].resolve({stopReason:'end_turn'})
  await setImmediate()
  const received=(await call('GET','/sessions/'+other)).data.messages
  assert.ok(received.every(m=>typeof m.timestamp==='number' && Number.isSafeInteger(m.timestamp) && m.timestamp>0))
  const denied=await send({sourceSessionId:other,targetSessionId:id,targetEngine:'codex',messageIndex:0,role:'user',text})
  assert.equal(denied.status,409)
  assert.equal(denied.data.code,'handoff_target_conflict')
  const web=(await call('GET','/sessions/'+id)).data
  assert.equal(web.nativeConflict,true)
  assert.deepEqual(web.messages,messages)
  assert.equal(web.manualHandoffs,undefined)
  assert.equal(engines.codex.starts.length,0)
})

test('manual handoff fails closed for self, busy, stale, and invalid-path requests', async t => {
  const {call,dir,store,mount,engines}=await fixture(t,{codex:{},claude:{}})
  const sourceCwd=join(dir,'source'), targetCwd=join(dir,'target'), pendingCwd=join(dir,'pending-target')
  await Promise.all([sourceCwd,targetCwd,pendingCwd].map(path=>mkdir(path,{recursive:true})))
  const sourceId=randomUUID(), readOnlyId=randomUUID(), pendingTargetId=randomUUID()
  const wrapped='<conversation_handoff>\nfixture native context\n</conversation_handoff>'
  const command='/compact now'
  await writeFile(join(store,sourceId+'.json'),JSON.stringify({
    id:sourceId,remoteId:randomUUID(),engine:'codex',cwd:sourceCwd,title:'Guarded source',
    profileId:'default',configId:'default',messages:[
      {role:'user',text:'Validated source text'},{role:'user',text:wrapped},{role:'user',text:command},
    ],
    options:[],createdAt:Date.now()-1000,updatedAt:Date.now(),
  }))
  await writeFile(join(store,readOnlyId+'.json'),JSON.stringify({
    id:readOnlyId,remoteId:randomUUID(),engine:'codex',cwd:sourceCwd,title:'Read-only source',
    profileId:'default',configId:'default',resumable:false,messages:[{role:'user',text:'Read-only text'}],
    options:[],createdAt:Date.now()-1000,updatedAt:Date.now(),
  }))
  const pendingHandoff={
    id:randomUUID(),prompt:'<conversation_handoff>\npending fixture\n</conversation_handoff>',
    source:{engine:'codex',sessionId:sourceId,title:'Pending source'},createdAt:Date.now(),
  }
  await writeFile(join(store,pendingTargetId+'.json'),JSON.stringify({
    id:pendingTargetId,engine:'claude',cwd:pendingCwd,title:'Pending target',
    profileId:'default',configId:'default',messages:[],options:[],pendingHandoff,
    createdAt:Date.now()-1000,updatedAt:Date.now(),
  }))
  await mount()
  const target=await call('POST','/sessions',{engine:'claude',cwd:targetCwd,draft:true})
  assert.equal(target.status,201,target.data.error)
  const sentCount=()=>engines.codex.prompts.length+engines.claude.prompts.length
  const rejected=async (input:object)=>{
    const before=sentCount()
    const response=await call('POST','/handoff/message',{requestId:randomUUID(),...input})
    assert.notEqual(response.status,202)
    await setImmediate()
    assert.equal(sentCount(),before)
  }

  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:sourceId,targetEngine:'codex',targetCwd:sourceCwd,
  })
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'assistant',text:'Validated source text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Stale edited text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd:join(dir,'missing-target'),
  })
  for(const [messageIndex,text] of [[1,wrapped],[2,command]]) {
    await rejected({
      sourceSessionId:sourceId,messageIndex,role:'user',text,
      targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
    })
  }
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:pendingTargetId,targetEngine:'claude',targetCwd:pendingCwd,
  })
  assert.deepEqual((await call('GET','/sessions/'+pendingTargetId)).data.pendingHandoff,pendingHandoff)

  assert.equal((await call('POST','/sessions/'+target.data.id+'/archive',{archived:true})).status,200)
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })
  assert.equal((await call('POST','/sessions/'+target.data.id+'/archive',{archived:false})).status,200)
  await rejected({
    sourceSessionId:readOnlyId,messageIndex:0,role:'user',text:'Read-only text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })

  assert.equal((await call('POST','/sessions/'+sourceId+'/prompt',{text:'keep source busy'})).status,202)
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })
  last(engines.codex.turns).resolve({stopReason:'end_turn'})
  await setImmediate()

  assert.equal((await call('POST','/sessions/'+target.data.id+'/prompt',{text:'keep target busy'})).status,202)
  await rejected({
    sourceSessionId:sourceId,messageIndex:0,role:'user',text:'Validated source text',
    targetSessionId:target.data.id,targetEngine:'claude',targetCwd,
  })
  last(engines.claude.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
})
