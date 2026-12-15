import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { TestContext } from 'node:test'
import type { EngineRegistryConfig } from '../engines/registry-types.mjs'
import { builtInDshClient, nativeDshProtocols } from '../server/dsh-native-protocols.mjs'

type EngineModule = typeof import('./session-account-engine.mts')
type Choice = {id:string; label:string; account?:string}
type Named = {id:string; name:string}
type Profile = {id:string; disabled:boolean; isDefault:boolean; sessionConfigs?:(Named & {mcpName?:string})[]; routePolicy?:string; routeBlocked?:boolean; baseUrl?:string; authStyle?:string}
export type Profiles = {profiles:Profile[]}
export type Usage = {limits:{label:string}[]; status?:string}
type Message = {role:string; text:string; activityRef?:string; timestamp?:number; interrupted?:boolean; attachments?:{previewId:string}[]; manualHandoff?:{deliveryId:string}}
type Receipt = {deliveryId:string; source:{id:string; title:string}; sourceMessageIndex:number; createdAt:number; nativeMessage?:unknown}
type Row = {id:string; title:string; engine:string; native?:boolean; nativeSessionId?:string; related?:boolean; sessionGroup?:Named; resumeCommand?:string}
export type SessionList = {sessions:Row[]}
export type Snapshot = Row & {
  cwd:string; configId?:string; canSwitchConfig:boolean; busy:boolean; composerReady:boolean; canFork:boolean; forkTailIndex?:number
  messages:Message[]; manualHandoffs?:Receipt[]; queue:{text:string}[]; queuePaused?:boolean
  pendingHandoff?:unknown; handoffContext?:unknown; nativeConflict?:boolean
  account:Choice & {choices:Choice[]; canSwitch:boolean; isDefault:boolean; switchBlockedReason?:string}
  options:{id:string; category:string; currentValue:string; options:{value:string}[]}[]
}
type Routes = {
  '/session-groups':{groups:(Named & {cwd:string; nativeIds:string[]})[]}
  '/session-configs':{configs:Named[]; skills:string[]; mcpServers:string[]}
  '/engines':{engines:Profiles[]}
  '/sessions':SessionList
  '/handoff/message':{sessionId:string; engine:string; deliveryId:string}
  '/handoff/preview':{canSummarize:boolean;stats:{turnCount:number}}
}
export type Result<T> = {status:number; data:T & {error?:string; code?:string}}
type Stream = {snapshots:Snapshot[]; close():void}
type Request = Readable & {url:string; method:string; headers:Record<string,string>}
type Response = {headersSent?:boolean; writeHead(status:number):void; end(value:string):void; once():void; off():void}
type Handler = (req:Request,res:Response)=>Promise<void>
type Dispose = ()=>void | Promise<void>
type Apply = (ctx:{llm?:object; effect(fn:()=>Dispose):void; connection:{admit():{peer:{principal:{kind:'owner'}}}};
  webServer:{register(route:{handler:Handler}):()=>void}},config:EngineRegistryConfig & {sessionConfigs:object[]})=>void

export function required<T>(value:T | undefined):T {
  assert.ok(value !== undefined, 'Missing expected fixture entry')
  return value
}
export function last<T>(values:T[]) { return required(values.at(-1)) }

export async function fixture(t:TestContext, profiles:object, llm?:object, sessionConfigs:object[]=[], services:object={}) {
  const dir=await mkdtemp(join(tmpdir(),'direct-chat-accounts-'))
  const oldHome=process.env.HOME, oldProfile=process.env.USERPROFILE, old=process.env.DSH_HOME
  process.env.HOME=join(dir,'native-home')
  if (process.platform==='win32') process.env.USERPROFILE=process.env.HOME
  process.env.DSH_HOME=dir
  let dispose:Dispose | undefined
  t.after(async()=>{
    await dispose?.()
    if (oldProfile===undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE=oldProfile
    if (oldHome===undefined) delete process.env.HOME
    else process.env.HOME=oldHome
    if (old===undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME=old
    await rm(dir,{recursive:true,force:true,maxRetries:3})
  })
  const store=join(dir,'direct-chat')
  await mkdir(store)
  await writeFile(join(store,'profiles.json'),JSON.stringify(profiles))
  const modules=Object.keys(profiles).map(id=>{
    const url=new URL('./session-account-engine.mts',import.meta.url)
    url.searchParams.set('engine',id)
    url.searchParams.set('instance',randomUUID())
    if (llm) url.searchParams.set('llm','1')
    if (sessionConfigs.length) url.searchParams.set('configs','1')
    return url.href
  })
  const {apply}:{apply:Apply}=await import(`../index.mjs?${dir}`)
  const engineModules = modules.map(path=>{
    const client = llm && builtInDshClient(new URL(path).searchParams.get('engine') ?? '')
    return client ? {path,dsh:{engineId:client.id,protocol:nativeDshProtocols[client.wire]}} : path
  })
  let handler:Handler | undefined
  async function mount() {
    await unload()
    handler=undefined
    apply({...services,llm,effect(fn){dispose=fn()},connection:{admit(){return {peer:{principal:{kind:'owner'}}}}},
      webServer:{register(route){handler=route.handler;return ()=>{}}}}, {engines:[],engineModules,sessionConfigs})
    assert.ok(handler)
  }
  await mount()
  function call(method:'GET',path:`${string}/events` | `${string}/events?activity=deferred`,disconnect?:AbortSignal):Promise<Stream>
  function call(method:'POST',path:'/sessions',input:object):Promise<Result<Snapshot>>
  function call<P extends keyof Routes>(method:string,path:P,input?:object):Promise<Result<Routes[P]>>
  function call<T=Snapshot>(method:string,path:string,input?:object):Promise<Result<T>>
  async function call(method:string,path:string,input?:object):Promise<Stream | {status:number;data:unknown}> {
    const req=Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []),{
      method,url:'/api/direct-chat'+path,headers:{'content-type':'application/json'},
    })
    let status:number | undefined, data:unknown
    const res:Response={writeHead(code){status=code;this.headersSent=true},end(value){data=JSON.parse(value)},once(){},off(){}}
    assert.ok(handler)
    if (path.split('?')[0].endsWith('/events')) {
      const events = new EventEmitter()
      const disconnect = input instanceof AbortSignal ? input : undefined
      disconnect?.addEventListener('abort',()=>events.emit('close'),{once:true})
      Object.defineProperty(res,'destroyed',{get:()=>disconnect?.aborted})
      const snapshots:Snapshot[] = []
      await handler(req,Object.assign(res, {
        on: events.on.bind(events),
        end() { events.emit('close') },
        write(chunk:string) {
          if (!chunk.startsWith('data: ')) return
          const event:{type:string;data:Snapshot} = JSON.parse(chunk.slice(6))
          if (event.type !== 'snapshot') return
          snapshots.push(event.data)
        },
      }))
      return {snapshots, close:()=>events.emit('close')}
    }
    await handler(req,res)
    assert.ok(status)
    return {status,data}
  }
  const loadedModules:EngineModule[]=await Promise.all(modules.map(module=>import(module)))
  async function unload() {
    const stop = dispose
    dispose = undefined
    await stop?.()
  }
  return {dir,store,mount,unload,call,engine:loadedModules[0],
    engines:Object.fromEntries(loadedModules.map(module=>[module.engine.id,module]))}
}
