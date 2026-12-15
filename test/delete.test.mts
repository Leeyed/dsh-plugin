import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { nativeId } from '../server/native-history.mjs'
import { engine as agy } from '../engines/agy.mjs'
import { mount, type Apply } from './delete-fixture.mts'
import { copyFixtureRuntime, fixtureHome } from './fixture-runtime.mts'
import { writeCli } from './fixtures/node-cli.mts'
import { hasSavedSession } from './session-db-fixture.mts'

type DeleteInput = { remoteId: string; env?: NodeJS.ProcessEnv }
type FixtureRegistry = {
  invocation?: DeleteInput
  onRemove(fn: (input: DeleteInput) => void | Promise<void>): void
  settleTurn(result: { stopReason: 'cancelled' }): void
}

test('a custom CLI can verify deletion on confirmation even when the host CLI lacks it', async t => {
  const {temp,store,defer}=await fixtureHome(t,'dchat-delete-path-')
  await copyFixtureRuntime(temp)
  await mkdir(store,{recursive:true})
  const log=join(temp,'calls')
  await writeCli(temp, 'codex', `
    import { appendFileSync } from 'node:fs'
    const help=process.argv.includes('--help')
    appendFileSync(${JSON.stringify(log)},help?'probe ':'delete ')
    if(help) console.log('delete --force')
  `, 'mjs')
  await writeFile(join(temp,'registry.mjs'),`
    import {engine} from './engines/codex.mjs'
    const provider={id:engine.id,label:engine.label,deleteSession:engine.deleteSession,
      checksDeleteOnLaunch:engine.checksDeleteOnLaunch,supportsDelete:()=>false}
    export const createEngineRegistry=()=>({ready:Promise.resolve(),has:id=>id===provider.id,get:id=>id===provider.id?provider:undefined,list:()=>[provider]})
  `)
  await writeFile(join(store,'profiles.json'),JSON.stringify({codex:{list:[{id:'custom',kind:'env',env:{PATH:temp}}]}}))
  const custom=randomUUID(), ordinary=randomUUID()
  for(const id of [custom,ordinary]) await writeFile(join(store,id+'.json'),JSON.stringify({id,engine:'codex',
    remoteId:randomUUID(),cwd:temp,profileId:id===custom?'custom':'default',messages:[{role:'user',text:'fixture'}],options:[]}))
  const {apply}: {apply:Apply}=await import(pathToFileURL(join(temp,'index.mjs')).href)
  const host=mount(apply)
  defer(host.dispose)
  const rows=await host.rows()
  assert.equal(rows.find(row=>row.id===ordinary)?.actions?.delete,false)
  assert.equal(rows.find(row=>row.id===custom)?.actions?.delete,true)
  await assert.rejects(access(log),{code:'ENOENT'})
  assert.equal((await host.call('DELETE','/'+custom,{confirmId:custom})).status,200)
  assert.equal(await readFile(log,'utf8'),'probe delete ')
})

test('confirmed native deletion serializes changes and clears only the verified thread and aliases', async t => {
  const { temp, store, defer } = await fixtureHome(t, 'dchat-delete-')
  const root=record('codex')
  const alias={...root,id:randomUUID()}
  const child=record('codex',root.id)
  const retained=record('codex',root.id)
  const parallel=record('codex',root.id)
  const unsupported=record('claude')
  const unsafe={...record('codex'),remoteId:'session-name'}
  const damaged=record('codex')
  // A handoff target that was opened but never received a turn: the DSH record
  // keeps a remoteId while the native Codex thread no longer exists.
  const orphan=record('codex')
  const rootLocal=nativeId('codex',root.remoteId)
  const childLocal=nativeId('codex',child.remoteId)

  function record(engine: string, parentId?: string) {
    const id=randomUUID()
    return {id,engine,parentId,remoteId:randomUUID(),cwd:temp,title:id,messages:[{role:'user',text:'fixture'}],options:[]}
  }
  function indexed(r: ReturnType<typeof record>, nativeParent?: string) {
    return {...r,id:nativeId(r.engine,r.remoteId),parentId:undefined,nativeParent}
  }
  const nativeRows=[indexed(root),indexed(child,root.remoteId),indexed(retained,root.remoteId),indexed(unsupported)]
  await mkdir(join(store,'workspace-state'),{recursive:true})
  for(const item of [root,alias,child,retained,parallel,unsupported,unsafe,orphan,damaged]) {
    await writeFile(join(store,item.id+'.json'),JSON.stringify(item))
    await mkdir(join(store,'media',item.id),{recursive:true})
    await writeFile(join(store,'media',item.id,'copy'),'fixture')
  }
  const prefs=join(store,'workspace-state','preferences.json')
  const archive=join(store,'workspace-state','archive.json')
  await writeFile(prefs,JSON.stringify([[root.id,{title:'Primary'}],[alias.id,{title:'Alias'}],[parallel.id,{title:'Independent'}]]))
  await writeFile(archive,JSON.stringify([[root.id,false],[parallel.id,false]]))
  await copyFixtureRuntime(temp)
  await writeFile(join(temp,'server','native-history.mjs'), `
    export { nativeId, nativeUuid, openNativeDatabase } from ${JSON.stringify(new URL('../server/native-history.mjs',import.meta.url).href)}
    export const entries=new Map(${JSON.stringify(nativeRows.map(row=>[row.id,row]))})
    export const nativeCatalog=()=>({
      async list(){return new Map(entries)},async refreshEngine(){},
      async findInDirectory(engine,remoteId){return [...entries.values()].find(row=>row.engine===engine&&row.remoteId===remoteId)},
      async children(engine,id){return [...entries.values()].filter(row=>row.engine===engine&&row.nativeParent===id)},
      async metrics(){},async messages(entry){return entry.messages},
    })
  `)
  await writeFile(join(temp,'registry.mjs'), `
    import {entries} from './server/native-history.mjs'
    export let remove, invocation, settleTurn
    export const onRemove=fn=>{remove=fn}
    async function start({resumeId}) {
      return {id:resumeId, options:[], async close(){}, prompt(){
        const result=Promise.withResolvers();settleTurn=result.resolve;return result.promise
      }}
    }
    const codex={id:'codex',label:'Codex',start,
      history:{async list({remoteId}){return [...entries.values()].filter(row=>row.remoteId===remoteId)}},
      supportsDelete:async()=>true, deleteSession(input){invocation=input;return remove(input)}}
    const claude={id:'claude',label:'Claude Code',start}
    const engines=new Map([[codex.id,codex],[claude.id,claude],['agy',{...codex,id:'agy',label:'Antigravity'}]])
    export const createEngineRegistry=()=>({ready:Promise.resolve(),has:id=>engines.has(id),get:id=>engines.get(id),list:()=>[...engines.values()]})
  `)
  const { apply }: { apply: Apply } = await import(pathToFileURL(join(temp, 'index.mjs')).href)
  const registry: FixtureRegistry = await import(pathToFileURL(join(temp, 'registry.mjs')).href)
  const { entries }: { entries: Map<string, unknown> } = await import(pathToFileURL(join(temp, 'server', 'native-history.mjs')).href)
  let mounted: ReturnType<typeof mount> | undefined = mount(apply)
  defer(() => mounted?.dispose())
  const { call, rows } = mounted
  const path='/'+root.id
  const remove=(id: string,body={confirmId:id},authenticated=true)=>call('DELETE','/'+id,body,authenticated)
  assert.equal((await rows()).find(row=>row.id===root.id)?.actions?.delete,true)
  assert.equal((await rows()).find(row=>row.id===unsafe.id)?.actions?.delete,false)
  assert.equal((await rows()).find(row=>row.id===unsupported.id)?.actions?.delete,false)
  assert.equal((await remove(root.id,{confirmId:alias.id})).status,400)
  assert.equal((await remove('not-a-session')).status,400)
  assert.equal((await remove(randomUUID())).status,404)
  assert.equal((await remove(root.id,undefined,false)).status,401)
  assert.equal((await remove(child.id)).status,409)
  assert.equal((await remove(unsupported.id)).status,409)
  const db = new DatabaseSync(join(store,'sessions.sqlite'))
  try { db.prepare('DELETE FROM messages WHERE id=?').run(damaged.id) } finally { db.close() }
  assert.equal((await remove(damaged.id)).status,409)
  assert.ok(hasSavedSession(store,damaged.id))
  assert.equal(registry.invocation,undefined)

  assert.equal((await call('POST','/'+parallel.id+'/prompt',{text:'pending'})).status,202)
  assert.equal((await remove(root.id)).status,409)
  registry.settleTurn({stopReason:'cancelled'})
  await new Promise(resolve=>setImmediate(resolve))

  registry.onRemove(()=>{throw Error('Native deletion failed')})
  assert.equal((await remove(root.id)).status,500)
  assert.equal(hasSavedSession(store,root.id),true)
  await access(join(store,'media',alias.id,'copy'))
  assert.ok((await rows()).some(row=>row.id===root.id))

  registry.onRemove(()=>{throw Object.assign(Error('Unsupported CLI'), {status:409})})
  assert.equal((await remove(orphan.id)).status,409)
  assert.equal(hasSavedSession(store,orphan.id),true)
  registry.onRemove(()=>{throw Object.assign(Error('Cannot access history'), {code:'EACCES'})})
  assert.equal((await remove(orphan.id)).status,500)
  assert.equal(hasSavedSession(store,orphan.id),true)
  registry.onRemove(()=>{throw Error('Codex refused to delete this session')})
  assert.equal((await rows()).find(row=>row.id===orphan.id)?.actions?.delete,true)
  assert.equal((await remove(orphan.id)).status,200)
  assert.equal(hasSavedSession(store,orphan.id),false)
  await assert.rejects(access(join(store,'media',orphan.id)),{code:'ENOENT'})

  const started=Promise.withResolvers<void>()
  const finish=Promise.withResolvers<void>()
  registry.onRemove(async input=>{
    assert.equal(input.remoteId,root.remoteId)
    started.resolve()
    await finish.promise
    entries.delete(rootLocal)
    entries.delete(childLocal)
  })
  const deletion=remove(alias.id)
  await started.promise
  assert.equal((await remove(root.id)).status,409)
  assert.equal((await call('POST',path+'/prompt',{text:'pending'})).status,409)
  assert.equal((await call('POST',path+'/rename',{title:'pending'})).status,409)
  assert.equal((await call('GET','/'+rootLocal)).status,409)
  assert.equal((await call('POST','/'+parallel.id+'/prompt',{text:'pending'})).status,409)
  finish.resolve()
  const result=await deletion
  assert.equal(result.status,200)
  const removed=[root.id,alias.id,rootLocal,child.id,childLocal]
  assert(result.data && typeof result.data === 'object' && 'deletedIds' in result.data && Array.isArray(result.data.deletedIds))
  assert.deepEqual(new Set(result.data.deletedIds),new Set(removed))
  for (const id of removed) {
    assert.equal((await call('GET','/'+id)).status,404)
    assert.equal(hasSavedSession(store,id),false)
    await assert.rejects(access(join(store,'media',id)),{code:'ENOENT'})
  }
  assert.deepEqual((await remove(alias.id)).data,result.data)
  for(const keep of [parallel,retained,unsupported,unsafe]) assert.equal(hasSavedSession(store,keep.id),true)
  assert.deepEqual(JSON.parse(await readFile(prefs,'utf8')),[[parallel.id,{title:'Independent'}]])
  assert.deepEqual(JSON.parse(await readFile(archive,'utf8')),[[parallel.id,false]])

  // Deleting a session bound to an isolated Codex account forwards its CODEX_HOME env to provider.deleteSession.
  await mounted.dispose()
  mounted = undefined
  const isolatedId = 'iso-codex'
  const isolatedSession = { ...record('codex'), profileId: isolatedId }
  await writeFile(join(store, 'profiles.json'), JSON.stringify({
    codex: { list: [{ id: isolatedId, name: 'Private Codex', kind: 'isolated' }] },
  }))
  await writeFile(join(store, isolatedSession.id + '.json'), JSON.stringify(isolatedSession))
  const missing = { ...record('codex'), profileId: 'unavailable' }
  await writeFile(join(store, missing.id + '.json'), JSON.stringify(missing))
  const legacyAgy = record('agy')
  await writeFile(join(store, legacyAgy.id + '.json'), JSON.stringify(legacyAgy))
  const oldRuntime = join(store, 'agy-sessions', legacyAgy.remoteId, 'account-default')
  await mkdir(oldRuntime, { recursive: true })
  const detached = join(oldRuntime, 'antigravity-oauth-token')
  await writeFile(detached, 'detached fixture', { mode: 0o600 })
  mounted = mount(apply)
  const isolatedHost = mounted
  let deletedEnv: NodeJS.ProcessEnv | undefined
  registry.onRemove(async input => { deletedEnv = input.env })
  const previous = registry.invocation
  assert.equal((await isolatedHost.call('DELETE', '/' + missing.id, { confirmId: missing.id })).status, 409)
  assert.equal(registry.invocation, previous)
  assert.equal(hasSavedSession(store,missing.id),true)
  const delIso = await isolatedHost.call('DELETE', '/' + isolatedSession.id, { confirmId: isolatedSession.id })
  assert.equal(delIso.status, 200)
  assert.equal(deletedEnv?.CODEX_HOME, join(store, 'profiles', 'codex', isolatedId))
  registry.onRemove(({remoteId})=>agy.deleteSession({remoteId,env:{HOME:join(temp,'missing-index')}}))
  assert.equal((await isolatedHost.call('DELETE', '/' + legacyAgy.id, { confirmId: legacyAgy.id })).status, 409)
  assert.equal(hasSavedSession(store,legacyAgy.id),true)
  registry.onRemove(()=>{throw Object.assign(Error('No such conversation'), {status:404})})
  assert.equal((await isolatedHost.call('DELETE', '/' + legacyAgy.id, { confirmId: legacyAgy.id })).status, 200)
  assert.equal(await readFile(detached, 'utf8'), 'detached fixture')
})
